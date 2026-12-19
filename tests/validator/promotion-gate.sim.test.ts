import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addStagePlacement, removeStagePlacement, runWithHostedRecordListing, runWithProjectBinding, setProjectRoot, type HostedRecordLookup, type HostedRecordRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import type { ComponentSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';
import { heldBefore, type PromotionRun } from '../../src/models/stages.js';
import { stampedProjectYaml } from '../helpers/stamped-config.js';
// The real modules of the component and of each direct dependency: no fakes.
import { PromotionGate } from '../../src/validator/promotion-gate.js';
import { StageGate } from '../../src/validator/stages.js';
import { stageStore } from '../../src/core/stage-store.js';
import { listConsumers, stagedSources } from '../../src/core/external-producers.js';

// ---------------------------------------------------------------------------
// Integration sim for promotion_gate.promote — the one gated promotion into a
// stage store — over real collaborators: a real git-less wairon project
// locked by the real lock workflow, the real family validator (approvals),
// the real surfaces portal (dev's snapshot, the consumers), the real stage
// portal, recorder and store over real folders. Then the same project under a
// hosting server's stage placement: its stage folder outside the tree, the
// record listing a hosted promotion's impact reads, and a hosted consumer that
// pins its stage reading the version through the hosted record lookup.
// ---------------------------------------------------------------------------

const now = '2026-12-19T10:00:00.000Z';
const dirs: string[] = [];
const tmp = (label: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wairon-promotesim-${label}-`)));
  dirs.push(d);
  return d;
};

let root = '';
let consumer = '';
let hostedFolder = '';
let consumerFolder = '';

const iface = (description: string): InterfaceSpec => ({
  id: 'iping', name: 'iping', description: 'the ping contract', component: 'ping',
  methods: [{ name: 'ping', description, signature: 'ping(): void', returns: 'void', params: [], endpoint: { transport: 'HTTP', method: 'GET', path: '/ping' } }],
  status: 'draft', createdAt: now, updatedAt: now,
} as InterfaceSpec);

async function lock(): Promise<void> {
  invalidateSpecCache();
  setProjectRoot(root);
  const record = await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
  expect(record).not.toBeNull();
  invalidateSpecCache();
}

const run = (extra: Partial<PromotionRun> = {}, request: Record<string, unknown> = {}): PromotionRun => ({
  request: { stage: 'staging', promotedBy: 'robbe', ...request },
  dryRun: false,
  requireHuman: true,
  ...extra,
});

/** What a hosting server's request carries: the record lookup (roots only) and, for a promotion, the record listing. */
interface Hosted { lookup: HostedRecordLookup; records?: HostedRecordRoot[] }

function hosted(records = false): Hosted {
  return {
    lookup: (id) => (id === 'shop' ? root : id === 'shop-web' ? consumer : null),
    ...(records ? { records: [{ id: 'shop', root }, { id: 'shop-web', root: consumer }] } : {}),
  };
}

const sameDir = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The hosting server's stage placement: each record's root to its own stage folder outside its tree. */
const placement = (dir: string): string | null => (sameDir(dir, root) ? hostedFolder : sameDir(dir, consumer) ? consumerFolder : null);

function atHosted<T>(at: string, stages: Hosted, fn: () => T): T {
  invalidateSpecCache();
  const placed = addStagePlacement(placement);
  try {
    return runWithProjectBinding(at, { topRoot: at, parentReach: false, hostedLookup: stages.lookup }, () => (
      stages.records ? runWithHostedRecordListing(stages.records, fn) : fn()));
  } finally {
    removeStagePlacement(placed);
    invalidateSpecCache();
  }
}

beforeAll(async () => {
  root = tmp('shop');
  hostedFolder = tmp('stages-shop');
  consumerFolder = tmp('stages-web');
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), stampedProjectYaml({
    schemaVersion: '1.0.0', id: 'shop', name: 'shop', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
    stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }],
  }));
  setProjectRoot(root);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'shop', vision: 'a shop', boundaries: [], globalRequirements: [],
    publicInterfaces: [{ as: 'api', name: 'API', from: 'core', component: 'ping', details: 'api', audience: 'external' }],
    createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', {
    id: 'core', name: 'core', description: 'the core', parentSystem: 'shop', publicInterfaces: [{ details: 'api', component: 'ping' }],
    trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'ping', name: 'ping', description: 'answers pings', subsystem: 'core', componentType: 'Portal', transport: 'HTTP',
    owns: [], dependsOn: [], status: 'draft', createdAt: now, updatedAt: now,
  } as unknown as ComponentSpec);
  saveInterfaceSpec(iface('Pings the service.'));
  await lock();
  // A hosted consumer: its own record, pinning the shop record's staging stage by its hosted source.
  consumer = tmp('shop-web');
  fs.mkdirSync(path.join(consumer, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(consumer, '.wai', 'project.yaml'), stampedProjectYaml({
    schemaVersion: '1.0.0', id: 'shop-web', name: 'shop-web', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
    externals: { shop: { source: 'hosted:shop', stage: 'staging' } },
  }));
  setProjectRoot(consumer);
  invalidateSpecCache();
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop-web', vision: 'a shop front', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  setProjectRoot(root);
  invalidateSpecCache();
}, 180_000);

afterAll(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows */ }
  }
});

describe('sim: promotion_gate.promote over real collaborators', { timeout: 180_000 }, () => {
  it('answers a dry run, then writes dev\'s locked design as version 1 with one history entry', () => {
    const dry = new PromotionGate(root).promote(run({ dryRun: true }));
    expect(dry).toMatchObject({ stage: 'staging', answeredOnly: 'a dry run was asked for', promotion: { wrote: false, version: { number: 1 } } });
    expect(stageStore.record('staging')).toBeNull();
    const done = new PromotionGate(root).promote(run({}, { reason: 'first release' }));
    expect(done.refusal).toBeUndefined();
    expect(done.promotion).toMatchObject({ wrote: true, version: { number: 1, from: 'dev' } });
    expect(done.impact).toMatchObject({ lookedFor: false, overridden: true });
    const record = stageStore.record('staging')!;
    expect(record.entries).toEqual([expect.objectContaining({ kind: 'promoted', number: 1, by: 'robbe', overrideReason: 'first release' })]);
    expect(fs.existsSync(path.join(root, '.wai', 'stages', 'staging', '1.waitree'))).toBe(true);
    // Again: the stage already holds the key, nothing to do.
    expect(new PromotionGate(root).promote(run()).promotion?.held).toBe(true);
  });

  it('answers an agent\'s promotion under a human approver as a dry run, and writes it under an agent approver', () => {
    const agent = new PromotionGate(root).promote(run({}, { stage: 'prod', via: 'claude' }));
    expect(agent.answeredOnly).toMatch(/approver human/);
    expect(stageStore.record('prod')).toBeNull();
    const written = new PromotionGate(root).promote(run({ requireHuman: false }, { stage: 'prod', via: 'claude', promotedBy: 'ci' }));
    expect(written.promotion).toMatchObject({ wrote: true, version: { number: 1, from: 'staging' } });
    expect(stageStore.record('prod')!.entries[0]).toMatchObject({ kind: 'promoted', by: 'ci', via: 'claude' });
  });

  it('refuses a design changed since its lock, then reverts to a version held before', async () => {
    saveInterfaceSpec(iface('Pings the service twice.'));
    invalidateSpecCache();
    expect(new PromotionGate(root).promote(run()).refusal).toMatch(/dev's design is not releasable: dev's design changed since its approval/);
    await lock();
    expect(new PromotionGate(root).promote(run()).promotion).toMatchObject({ wrote: true, version: { number: 2 }, replaces: 1 });
    const back = new PromotionGate(root).promote(run({}, { version: 1 }));
    expect(back.promotion).toMatchObject({ wrote: true, replaces: 2 });
    const record = stageStore.record('staging')!;
    expect(record.entries.map((e) => [e.kind, e.number])).toEqual([['promoted', 1], ['promoted', 2], ['reverted', 1]]);
    expect(heldBefore(record)).toEqual([2]);
  });

  it('under a hosting server\'s stage placement writes only the placed stage folder and judges the hosted consumers the binding lists', () => {
    const before = fs.readdirSync(path.join(root, '.wai', 'stages')).sort();
    const outcome = atHosted(root, hosted(true), () => new PromotionGate(root).promote(run({ requireHuman: false })));
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.promotion).toMatchObject({ wrote: true, version: { number: 1 } });
    expect(outcome.impact).toMatchObject({ lookedFor: true, searched: ['shop', 'shop-web'], broken: [], overridden: true });
    expect(outcome.impact!.consumers.map((c) => [c.project, c.alias])).toEqual([['shop-web', 'shop']]);
    expect(outcome.impact!.note).toMatch(/read the 2 hosted record\(s\)/);
    expect(fs.existsSync(path.join(hostedFolder, 'staging', '1.yaml'))).toBe(true);
    // The stage gate lists what the placed stage folder holds, not the local one (which holds 1 after a revert, 2 before).
    const holdings = atHosted(root, hosted(), () => new StageGate(root).versions(true));
    expect(holdings.find((h) => h.stage === 'staging')).toMatchObject({ holds: '1', versions: [expect.objectContaining({ version: '1' })] });
    // The project's own .wai/stages/ is untouched by the hosted promotion.
    expect(fs.readdirSync(path.join(root, '.wai', 'stages')).sort()).toEqual(before);
    // The listing is the hosting server's records: listConsumers reads it, never a folder.
    const found = atHosted(root, hosted(true), () => listConsumers());
    expect(found.map((c) => [c.project, c.found, c.stage])).toEqual([['shop-web', 'search', 'staging']]);
    expect(atHosted(root, hosted(false), () => listConsumers())).toEqual([]);
  });

  it('reads a hosted producer\'s stage through the hosted record lookup and its placed folder, refusing outside a hosted server', () => {
    const [source] = atHosted(consumer, hosted(), () => stagedSources(true));
    expect(source).toMatchObject({ alias: 'shop', stage: 'staging', ladder: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] });
    expect(source.record?.holds.number).toBe(1);
    expect(source.repository).toBeUndefined();
    const versions = atHosted(consumer, hosted(), () => new StageGate(consumer).producerVersions(true));
    expect(versions[0]).toMatchObject({ alias: 'shop', stage: 'staging', number: 1 });
    expect(versions[0].surface).toBeDefined();
    // A record the lookup does not answer, and no hosting server at all.
    const unknown = atHosted(consumer, { lookup: () => null }, () => stagedSources(true));
    expect(unknown[0].problem).toMatch(/unknown or outside this request's reach/);
    setProjectRoot(consumer);
    invalidateSpecCache();
    try {
      expect(stagedSources(true)[0].problem).toMatch(/hosted-only producer `shop`/);
    } finally {
      setProjectRoot(root);
      invalidateSpecCache();
    }
  });
  it('reads a path producer at a stage from its own record\'s placed store on a hosting server, and refuses a root no record holds', () => {
    // A consumer naming the producer by path: under the placement its stage store is the record's own folder.
    const byPath = tmp('shop-path');
    fs.mkdirSync(path.join(byPath, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(byPath, '.wai', 'project.yaml'), stampedProjectYaml({
      schemaVersion: '1.0.0', id: 'shop-path', name: 'shop-path', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
      externals: { shop: { source: path.relative(byPath, root).split(path.sep).join('/'), stage: 'staging' } },
    }));
    setProjectRoot(byPath);
    invalidateSpecCache();
    try {
      saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop-path', vision: 'a shop by path', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
      // Locally: the producer's own .wai/stages/ (three entries: promoted 1, 2, reverted to 1).
      invalidateSpecCache();
      const [local] = stagedSources(true);
      expect(local.record?.entries).toHaveLength(3);
      // On a hosting server: the producer's record's placed folder (the one hosted promotion).
      const [placed] = atHosted(byPath, hosted(), () => stagedSources(true));
      expect(placed.problem).toBeUndefined();
      expect(placed.repository).toBeUndefined();
      expect(placed.record?.entries).toHaveLength(1);
      // A placement that holds no record for the producer's root refuses; never its <root>/.wai/stages/.
      const none = addStagePlacement(() => null);
      try {
        invalidateSpecCache();
        const [refused] = runWithProjectBinding(byPath, { topRoot: byPath, parentReach: false }, () => stagedSources(true));
        expect(refused.problem).toMatch(/stage store cannot be read: no stage folder is placed/);
      } finally {
        removeStagePlacement(none);
      }
    } finally {
      setProjectRoot(root);
      invalidateSpecCache();
    }
  });

  it('skips a listed record whose tree cannot be read, without naming it, and judges the rest', () => {
    const broken = tmp('shop-broken');
    fs.mkdirSync(path.join(broken, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(broken, '.wai', 'project.yaml'), stampedProjectYaml({
      schemaVersion: '1.0.0', id: 'shop-broken', name: 'shop-broken', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
      externals: { shop: { source: 'hosted:shop', stage: 'staging' } },
    }));
    // A tree whose graph cannot be read: its spec folder is a file.
    fs.rmSync(path.join(broken, '.wai', 'specs'), { recursive: true, force: true });
    fs.writeFileSync(path.join(broken, '.wai', 'specs'), 'not a folder');
    // A broken tree that composes the producer as a member by path: its family graph cannot be read either.
    const parent = tmp('shop-parent');
    fs.mkdirSync(path.join(parent, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(parent, '.wai', 'project.yaml'), stampedProjectYaml({
      schemaVersion: '1.0.0', id: 'shop-parent', name: 'shop-parent', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
      members: { shop: path.relative(parent, root).split(path.sep).join('/') },
    }));
    fs.writeFileSync(path.join(parent, '.wai', 'specs'), 'not a folder');
    const listed = { ...hosted(), records: [{ id: 'shop', root }, { id: 'shop-broken', root: broken }, { id: 'shop-parent', root: parent }, { id: 'shop-web', root: consumer }] };
    const found = atHosted(root, listed, () => listConsumers());
    expect(found.map((c) => c.project)).toEqual(['shop-web']);
    expect(JSON.stringify(found)).not.toContain(broken);
  });

  it('refuses an agent\'s unratified lock when a human is required, by the lock record', () => {
    const lockFile = path.join(root, '.wai', 'lock.json');
    const saved = fs.readFileSync(lockFile, 'utf8');
    try {
      const record = JSON.parse(saved) as { lockedBy?: { id: string; source: string } };
      record.lockedBy = { id: 'claude', source: 'agent' };
      fs.writeFileSync(lockFile, JSON.stringify(record, null, 2));
      invalidateSpecCache();
      // A version not held yet (the description moved) so the gate reaches the releasable check.
      const refused = new PromotionGate(root).promote(run({ requireHuman: true, dryRun: true }));
      expect(refused.refusal).toMatch(/dev's design is not releasable: the lock is an agent's and is not ratified/);
      const agentOk = new PromotionGate(root).promote(run({ requireHuman: false, dryRun: true }));
      expect(agentOk.refusal ?? '').not.toMatch(/not ratified/);
    } finally {
      fs.writeFileSync(lockFile, saved);
      invalidateSpecCache();
    }
  });
});
