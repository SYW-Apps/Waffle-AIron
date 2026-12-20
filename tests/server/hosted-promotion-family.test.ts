import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { createProjectRecord, existingProjectRoot, recordStageFolder, registerMemberRecord } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import * as hostedPromotion from '../../src/server/hosted-promotion.js';
import { promoteStage } from '../../src/server/projectlifecycle.js';
import { addStagePlacement, getProjectRoot, removeStagePlacement, runWithProjectBinding, runWithProjectRoot, setProjectRoot, type StagePlacement } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { computeApprovalId, validateAsComplete } from '../../src/core/validation.js';
import { runLock } from '../../src/commands/lock.js';
import { pinExternals } from '../../src/core/surface-portal.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { mintUserToken, allow } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';
import type { PromotionRun } from '../../src/models/stages.js';

// ---------------------------------------------------------------------------
// A hosted family promotion (2c.3a): demo ⊃ lib ⊃ core as member records and
// a `hosted:ext` member, each laddered dev → staging → prod. The hosted
// promotion authorizes, locks and promotes the whole subtree; the tree write
// locks are recorded (in the order taken and released) by a thin wrapper over
// the real host core adapter.
// ---------------------------------------------------------------------------

const trace = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock('../../src/server/adapters/core.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/adapters/core.js')>();
  const { getProjectRoot: rootNow } = await import('../../src/utils/fs.js');
  return {
    ...real,
    lockTree: () => {
      trace.events.push(`lock ${path.basename(rootNow())}`);
      real.lockTree();
    },
    unlockTree: () => {
      trace.events.push(`unlock ${path.basename(rootNow())}`);
      real.unlockTree();
    },
  };
});

const LADDER = [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }];

function amendConfig(root: string, extra: Record<string, unknown>): void {
  const file = path.join(root, '.wai', 'project.yaml');
  const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, yaml.dump({ ...config, ...extra }, { noRefs: true, lineWidth: 200 }));
  invalidateSpecCache();
}

describe('hosted promotion of a family', () => {
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let placement: StagePlacement | null = null;
  let roots: Record<string, string>;

  const lookup = (id: string): string | null => existingProjectRoot(dataDir, id);

  async function lockAt(id: string, pins: string[] = id === 'demo' ? ['ext'] : []): Promise<void> {
    const root = roots[id];
    setProjectRoot(root);
    invalidateSpecCache();
    await runWithProjectBinding(root, { topRoot: root, parentReach: true, hostedLookup: lookup }, async () => {
      if (pins.length > 0) pinExternals(pins);
      const captured = computeApprovalId();
      const config = projectConfigRepositoryAt(root).load();
      const gate = validateAsComplete({ rules: config?.rules, projectType: config?.projectType });
      const record = await runLock({ yes: true }, gate, captured);
      expect(record, id).not.toBeNull();
    });
    setProjectRoot(null);
    invalidateSpecCache();
  }

  beforeEach(() => {
    trace.events = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-family-')));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    const demo = createProjectRecord(dataDir, 'demo').rootPath;
    const ext = createProjectRecord(dataDir, 'ext').rootPath;
    const lib = path.join(demo, 'lib');
    const core = path.join(lib, 'core');
    roots = { demo, ext, lib, core };
    for (const [id, root] of Object.entries(roots)) {
      fs.mkdirSync(root, { recursive: true });
      runWithProjectRoot(root, () => hostCore.provisionProject(id));
      amendConfig(root, { stages: LADDER });
    }
    amendConfig(demo, { members: { lib: 'lib', ext: 'hosted:ext' } });
    amendConfig(lib, { members: { core: 'core' } });
    registerMemberRecord(dataDir, { id: 'lib', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'demo', memberPath: 'lib' });
    registerMemberRecord(dataDir, { id: 'core', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'lib', memberPath: 'core' });
  });

  afterEach(() => {
    if (placement) removeStagePlacement(placement);
    placement = null;
    vi.restoreAllMocks();
    setProjectRoot(null);
    invalidateSpecCache();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  const place = (): void => {
    placement = addStagePlacement((dir) => recordStageFolder(dataDir, dir));
  };

  it('members lists the whole subtree: member records at every depth and `hosted:` members, in record-id order', () => {
    expect(hostedPromotion.members(cfg, 'demo')).toEqual([
      { alias: 'core', recordId: 'core', projectId: 'core', parentRecordId: 'lib' },
      { alias: 'ext', recordId: 'ext', projectId: 'ext' },
      { alias: 'lib', recordId: 'lib', projectId: 'lib' },
    ]);
    expect(hostedPromotion.members(cfg, 'lib')).toEqual([{ alias: 'core', recordId: 'core', projectId: 'core' }]);
  });

  it('a member record is refused before anything is locked, naming its parent', () => {
    place();
    const run: PromotionRun = { request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: true, requireHuman: false };
    expect(() => hostedPromotion.promote(cfg, 'lib', run, [])).toThrow(/member record of "demo"[\s\S]*promotes only with its root/);
    expect(trace.events).toEqual([]);
  });

  it('takes every lock in record-id order and releases them all, the last first, when the family changed under the locks', () => {
    place();
    const run: PromotionRun = { request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: true, requireHuman: false };
    // Authorized without ext: the family read under the locks differs.
    const authorized = hostedPromotion.members(cfg, 'demo').filter((m) => m.recordId !== 'ext');
    expect(() => hostedPromotion.promote(cfg, 'demo', run, authorized)).toThrow(/the family changed since the promotion was authorized/);
    expect(trace.events).toEqual(['lock core', 'lock demo', 'lock lib', 'unlock lib', 'unlock demo', 'unlock core']);
  });

  it('promotes the whole family into each record\'s own stage folder, releasing every lock; the audit lists each moved member', async () => {
    for (const id of ['core', 'lib', 'ext', 'demo']) await lockAt(id);
    place();
    allow(dataDir, 'u-human', 'project:read', 'project', 'demo');
    for (const id of ['demo', 'lib', 'core', 'ext']) {
      allow(dataDir, 'u-human', 'stage:promote', 'project', id);
    }
    allow(dataDir, 'u-human', 'approval:decide', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'tok-human', userId: 'u-human', projects: ['*'] });
    trace.events = [];
    const outcome = promoteStage(cfg, token, 'demo', 'staging');
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.members!.map((m) => [m.alias, m.promotion?.wrote])).toEqual([['lib', true], ['core', true], ['ext', true]]);
    for (const id of ['demo', 'lib', 'core', 'ext']) {
      expect(fs.existsSync(path.join(dataDir, 'stages', id, 'staging.yaml')), id).toBe(true);
    }
    expect(trace.events.filter((e) => e.startsWith('lock'))).toEqual(['lock core', 'lock demo', 'lock ext', 'lock lib']);
    expect(trace.events.filter((e) => e.startsWith('unlock'))).toEqual(['unlock lib', 'unlock ext', 'unlock demo', 'unlock core']);
    const [event] = queryAuditEvents(dataDir, { action: 'stage.promoted' });
    const metadata = JSON.parse(event.metadata!) as { members: Array<{ alias: string; record: string; version: number }> };
    expect(metadata.members.map((m) => [m.alias, m.record, m.version])).toEqual([['lib', 'lib', 1], ['core', 'core', 1], ['ext', 'ext', 1]]);
    expect(getProjectRoot()).not.toBe(roots.lib);
  }, 120_000);

  it('a project id no declaration stands for is counted in the refusal, never named (the hosted naming rule)', async () => {
    for (const id of ['core', 'lib', 'ext', 'demo']) await lockAt(id);
    place();
    allow(dataDir, 'u-human', 'project:read', 'project', 'demo');
    for (const id of ['demo', 'lib', 'core', 'ext']) allow(dataDir, 'u-human', 'stage:promote', 'project', id);
    allow(dataDir, 'u-human', 'approval:decide', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'tok-human', userId: 'u-human', projects: ['*'] });
    expect(promoteStage(cfg, token, 'demo', 'staging').refusal).toBeUndefined();
    // ext is no longer declared: staging's version still records it, so moving it up is refused as a changed family.
    amendConfig(roots.demo, { members: { lib: 'lib' } });
    const refused = promoteStage(cfg, token, 'demo', 'prod');
    expect(refused.refusal).toMatch(/^a project member refuses[\s\S]*it records 1 member project\(s\) you cannot read, no longer a project member of the root[\s\S]*promote from dev/);
    expect(refused.refusal).not.toContain('"ext"');
    expect(refused.members ?? []).toEqual([]);
    for (const id of ['demo', 'lib', 'core']) expect(fs.existsSync(path.join(dataDir, 'stages', id, 'prod.yaml')), id).toBe(false);
  }, 120_000);

  it('a member whose version records a project member it no longer declares counts that id in its refusal, never names it (the hosted naming rule)', async () => {
    for (const id of ['core', 'lib', 'ext', 'demo']) await lockAt(id);
    place();
    allow(dataDir, 'u-human', 'project:read', 'project', 'demo');
    for (const id of ['demo', 'lib', 'core', 'ext']) allow(dataDir, 'u-human', 'stage:promote', 'project', id);
    allow(dataDir, 'u-human', 'approval:decide', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'tok-human', userId: 'u-human', projects: ['*'] });
    expect(promoteStage(cfg, token, 'demo', 'staging').refusal).toBeUndefined();
    // lib no longer declares core: staging's version of lib still records it, so moving lib up is refused.
    amendConfig(roots.lib, { members: {} });
    const refused = promoteStage(cfg, token, 'demo', 'prod');
    expect(refused.refusal).toMatch(/"lib"'s version records other project members \(1 member project\(s\) you cannot read\) than it now declares \(none\)/);
    expect(refused.refusal).not.toContain('core');
    for (const m of refused.members ?? []) expect(Object.keys(m.members ?? {}), m.alias).not.toContain('core');
    for (const id of ['demo', 'lib', 'core']) expect(fs.existsSync(path.join(dataDir, 'stages', id, 'prod.yaml')), id).toBe(false);
  }, 120_000);

  it('a member record promoted alone names its parent only to a caller who may read it', () => {
    place();
    allow(dataDir, 'u-m', 'stage:promote', 'project', 'lib');
    allow(dataDir, 'u-m', 'project:read', 'project', 'demo', 'no');
    allow(dataDir, 'u-m', 'stage:promote', 'project', 'demo', 'no');
    const token = mintUserToken(dataDir, { id: 'tok-m', userId: 'u-m', projects: ['*'] });
    let message = '';
    try { promoteStage(cfg, token, 'lib', 'staging', undefined, true); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/"lib" is a member record: a contained member promotes only with its root — promote the root of its family/);
    expect(message).not.toContain('demo');
    allow(dataDir, 'u-m', 'project:read', 'project', 'demo', 'yes');
    expect(() => promoteStage(cfg, token, 'lib', 'staging', undefined, true)).toThrow(/"lib" is a member record of "demo"[\s\S]*promote "demo"/);
    expect(trace.events).toEqual([]);
  });

  it('a diamond: a `hosted:` member two projects declare is authorized, judged and moved once', async () => {
    // lib declares ext too: ext has two parents, demo and lib (the hosted members list keeps the first, lib).
    amendConfig(roots.lib, { members: { core: 'core', ext: 'hosted:ext' } });
    expect(hostedPromotion.members(cfg, 'demo').map((m) => [m.recordId, m.parentRecordId])).toEqual([['core', 'lib'], ['ext', 'lib'], ['lib', undefined]]);
    await lockAt('core');
    await lockAt('ext');
    await lockAt('lib', ['ext']);
    await lockAt('demo');
    place();
    allow(dataDir, 'u-human', 'project:read', 'project', 'demo');
    for (const id of ['demo', 'lib', 'core', 'ext']) allow(dataDir, 'u-human', 'stage:promote', 'project', id);
    allow(dataDir, 'u-human', 'approval:decide', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'tok-human', userId: 'u-human', projects: ['*'] });
    const outcome = promoteStage(cfg, token, 'demo', 'staging');
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.members!.map((m) => m.alias).sort()).toEqual(['core', 'ext', 'lib']);
    for (const m of outcome.members!) expect(m.promotion?.wrote, m.alias).toBe(true);
    const ext = yaml.load(fs.readFileSync(path.join(dataDir, 'stages', 'ext', 'staging.yaml'), 'utf8')) as { entries: unknown[] };
    expect(ext.entries).toHaveLength(1);

    // A `../` member added to the root afterwards: refused for what it is when the family moves up, nothing written.
    const sibling = path.join(path.dirname(roots.demo), 'aside');
    fs.mkdirSync(sibling, { recursive: true });
    runWithProjectRoot(sibling, () => hostCore.provisionProject('aside'));
    amendConfig(sibling, { stages: LADDER });
    amendConfig(roots.demo, { members: { lib: 'lib', ext: 'hosted:ext', aside: '../aside' } });
    trace.events = [];
    let message = '';
    try { promoteStage(cfg, token, 'demo', 'prod'); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/"aside" is a `\.\.\/` member, which a hosting server can neither read nor move/);
    expect(message).not.toMatch(/ask again|cannot read/);
    expect(trace.events).toEqual([]);
    for (const id of ['demo', 'lib', 'core', 'ext']) expect(fs.existsSync(path.join(dataDir, 'stages', id, 'prod.yaml')), id).toBe(false);
    // Declared deeper in the subtree (a git source of lib's), it is refused without naming it.
    amendConfig(roots.demo, { members: { lib: 'lib', ext: 'hosted:ext' } });
    amendConfig(roots.lib, { members: { core: 'core', ext: 'hosted:ext', tool: `file:///nowhere/tool.git#${'a'.repeat(40)}` } });
    expect(() => hostedPromotion.members(cfg, 'demo')).toThrow(/^a project of its family declares a git-source or `\.\.\/` member or part, which a hosting server can neither read nor move/);
    // A part stored outside is refused alike, with the real reason: it cannot be archived with its project.
    amendConfig(roots.lib, { members: { core: 'core', ext: 'hosted:ext' } });
    amendConfig(roots.demo, { members: { lib: 'lib', ext: 'hosted:ext', docs: { source: '../docs', as: 'part' } } });
    expect(() => hostedPromotion.members(cfg, 'demo')).toThrow(/^"docs" is a `\.\.\/` part, which a hosting server can neither read nor move, nor archive with its project/);
  }, 180_000);

  it('refuses a caller who may not promote a member, naming a direct member and one whose parent it may read, counting the rest', () => {
    place();
    allow(dataDir, 'u-part', 'project:read', 'project', 'demo');
    allow(dataDir, 'u-part', 'stage:promote', 'project', 'demo');
    allow(dataDir, 'u-part', 'stage:promote', 'project', 'ext');
    // Member records inherit their family's grants: lib's are denied outright.
    allow(dataDir, 'u-part', 'stage:promote', 'project', 'lib', 'no');
    allow(dataDir, 'u-part', 'stage:promote', 'project', 'core', 'no');
    allow(dataDir, 'u-part', 'project:read', 'project', 'lib', 'no');
    const token = mintUserToken(dataDir, { id: 'tok-part', userId: 'u-part', projects: ['*'] });
    // lib is direct (named); core sits below lib, which the caller may neither promote nor read (counted).
    expect(() => promoteStage(cfg, token, 'demo', 'staging')).toThrow(/needs stage:promote over each \("lib", and 1 member project\(s\) you cannot read\)/);
    // Reading lib makes core nameable.
    allow(dataDir, 'u-part', 'project:read', 'project', 'lib', 'yes');
    expect(() => promoteStage(cfg, token, 'demo', 'staging')).toThrow(/needs stage:promote over each \("core", "lib"\)/);
    expect(trace.events).toEqual([]);
  });
});
