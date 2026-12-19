import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import type { ComponentSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';
import { stampedProjectYaml } from '../helpers/stamped-config.js';
// The real modules of the component and of each direct dependency: no fakes.
import { StageGate } from '../../src/validator/stages.js';
import { PromotionGate } from '../../src/validator/promotion-gate.js';
import { pinExternals } from '../../src/core/surface-portal.js';
import { advise, compose } from '../../src/core/family-validation.js';
import * as gitHistory from '../../src/io/git-history.js';
import * as gitHead from '../../src/io/git-head.js';
import * as validatorCore from '../../src/core/adapters/validator-core.js';
import { policyPartsOf } from '../../src/core/spec-validator.js';
import { projectApprovals } from '../../src/core/family-validation.js';

// ---------------------------------------------------------------------------
// Integration sim for stage_gate: the real gate over a real wairon project in
// a real git repository (a bare origin and a working clone), its lock taken by
// the real lock workflow, read back through the real git history and head
// adapters, the real core adapter (configuration, design digests, staged
// sources), the real spec validator (policy parts) and the real family
// validator (approvals), with the real promotion gate asking it. A real
// consumer project beside the producer pins its staging stage: the gate
// resolves the version staging holds for it, the pin takes it, the advisory
// pass sees the stage move on, and the impact step finds the consumer.
// Nothing is mocked: what the gate judges from git objects must agree with
// the digests the lock recorded.
// ---------------------------------------------------------------------------

const now = '2026-12-18T10:00:00.000Z';
const dirs: string[] = [];
const tmp = (label: string): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wairon-stagesim-${label}-`)));
  dirs.push(d);
  return d;
};
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=t@x.io', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

let root = '';
/** The staging version the first promotion made. */
let promoted = '';
let origin = '';
/** A consumer project beside the producer, pinning its staging stage. */
let consumers = '';
let consumer = '';
const commit = (msg: string): string => {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '--allow-empty', '-m', msg);
  return git(root, 'rev-parse', 'HEAD');
};
const push = (branch: string): void => void git(root, 'push', '-q', 'origin', `${branch}:${branch}`);
const checkout = (branch: string, create = false): void => void git(root, 'checkout', '-q', ...(create ? ['-b'] : []), branch);
const merge = (from: string, msg = `merge ${from}`): string => {
  git(root, 'merge', '-q', '--no-ff', '-m', msg, from);
  return git(root, 'rev-parse', 'HEAD');
};

const iface = (description: string): InterfaceSpec => ({
  id: 'iping', name: 'iping', description: 'the ping contract', component: 'ping',
  methods: [{ name: 'ping', description, signature: 'ping(): void', returns: 'void', params: [], endpoint: { transport: 'HTTP', method: 'GET', path: '/ping' } }],
  status: 'draft', createdAt: now, updatedAt: now,
} as InterfaceSpec);

/** The design as it stands, locked by the real lock workflow. */
async function lock(): Promise<void> {
  invalidateSpecCache();
  setProjectRoot(root);
  const record = await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
  expect(record).not.toBeNull();
  invalidateSpecCache();
}

/** A design change on dev: the contract's description, locked and committed. */
async function design(description: string): Promise<string> {
  checkout('dev');
  setProjectRoot(root);
  saveInterfaceSpec(iface(description));
  await lock();
  return commit(`design: ${description}`);
}

beforeAll(async () => {
  origin = tmp('origin');
  git(origin, 'init', '-q', '--bare', '-b', 'dev');
  root = tmp('work');
  git(root, 'clone', '-q', origin, '.');
  git(root, 'config', 'core.autocrlf', 'false');
  git(root, 'checkout', '-q', '-b', 'dev');
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), stampedProjectYaml({
    schemaVersion: '1.0.0', id: 'shop', name: 'shop', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
    stages: [{ name: 'dev', branch: 'dev' }, { name: 'staging', branch: 'staging' }, { name: 'prod', branch: 'prod' }],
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
  commit('the first design');
  push('dev');
  checkout('staging', true);
  push('staging');
  checkout('prod', true);
  push('prod');
  checkout('dev');
  // The consumer: its own project, declaring the producer from its sibling folder at stage staging.
  consumers = tmp('consumers');
  consumer = path.join(consumers, 'shop-web');
  fs.mkdirSync(path.join(consumer, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(consumer, '.wai', 'project.yaml'), stampedProjectYaml({
    schemaVersion: '1.0.0', id: 'shop-web', name: 'shop-web', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
    externals: { shop: { source: path.relative(consumer, root).split(path.sep).join('/'), stage: 'staging' } },
  }));
  setProjectRoot(consumer);
  invalidateSpecCache();
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop-web', vision: 'a shop front', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  setProjectRoot(root);
  invalidateSpecCache();
}, 180_000);

/** Run with the consumer's root bound, the producer's restored after. */
function atConsumer<T>(fn: () => T): T {
  setProjectRoot(consumer);
  invalidateSpecCache();
  try {
    return fn();
  } finally {
    setProjectRoot(root);
    invalidateSpecCache();
  }
}

afterAll(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows */ }
  }
});

describe('sim: stage_gate over real collaborators', { timeout: 180_000 }, () => {
  it('the real collaborators answer what the gate reads', () => {
    expect(gitHead.head(root)?.commit).toBe(git(root, 'rev-parse', 'HEAD'));
    expect(gitHistory.pathInRepository(root)).toBe('');
    expect(validatorCore.loadProjectConfig()?.stages?.map((s) => s.name)).toEqual(['dev', 'staging', 'prod']);
    expect(Object.keys(policyPartsOf({ '.wai/project.yaml': fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8') }))).toContain('rules');
    expect(projectApprovals(0).find((a) => a.key === '')?.state).toBe('approved');
  });

  it('passes dev\'s guard and a --no-ff promotion of a design the real lock approved, held by dev', async () => {
    const d = await design('Pings the service, twice.');
    push('dev');
    expect(new PromotionGate(root).check('dev', 'human')).toMatchObject({ passed: true, problems: [] });
    checkout('staging');
    const s = merge('dev');
    push('staging');
    promoted = s;
    const check = new PromotionGate(root).check('staging', 'agent');
    expect(check).toMatchObject({ stage: 'staging', commit: s, passed: true, heldBy: `dev at ${d}`, problems: [], leftovers: [] });
    expect(check.impact?.lookedFor).toBe(false);
  });

  it('resolves, pins and advises a real consumer pinning the staging stage, and finds it in the impact step', async () => {
    // The version staging holds for the consumer: the promotion just made, read from the sibling's repository.
    const versions = atConsumer(() => new StageGate(consumer).producerVersions(true));
    expect(versions).toEqual([{ alias: 'shop', stage: 'staging', branch: 'staging', commit: promoted, key: expect.objectContaining({ stateId: expect.any(String) }), repository: root, dir: '' }]);
    // The pin takes it: its stage and its version commit recorded.
    const pins = atConsumer(() => pinExternals(undefined, versions));
    expect(pins[0]).toMatchObject({ alias: 'shop' });
    const lock = fs.readFileSync(path.join(consumer, '.wai', 'inputs.lock.yaml'), 'utf8');
    expect(lock).toMatch(/stage: staging/);
    expect(lock).toContain(promoted);
    expect(atConsumer(() => advise()).filter((i) => i.code === 'EXTERNAL_DRIFTED')).toEqual([]);
    // The producer's impact step finds it in the searched folder, judged against the release at the commit.
    const impact = new PromotionGate(root).impact('staging', new StageGate(root).keysAt([promoted])[promoted], null, [consumers], promoted);
    expect(impact).toMatchObject({ lookedFor: true, searched: [consumers], broken: [], overridden: true });
    expect(impact.consumers.map((c) => [c.project, c.alias, c.broken])).toEqual([['shop-web', 'shop', []]]);
    // A stage the producer's ladder lacks is EXTERNAL_STAGE_UNKNOWN from the consumer's advisory pass.
    const yaml = path.join(consumer, '.wai', 'project.yaml');
    const declared = fs.readFileSync(yaml, 'utf8');
    fs.writeFileSync(yaml, declared.replace('stage: staging', 'stage: qa'));
    try {
      const unknown = atConsumer(() => advise()).filter((i) => i.code === 'EXTERNAL_STAGE_UNKNOWN');
      expect(unknown).toHaveLength(1);
      expect(unknown[0]).toMatchObject({ severity: 'warning', advisory: true, specId: 'system', at: 'shop' });
      expect(unknown[0].message).toMatch(/its stages are "dev", "staging", "prod"/);
      // The family run's composition says the same, never that the use could not be compared.
      const composed = atConsumer(() => compose('')).findings;
      expect(composed.map((i) => i.code)).toEqual(['EXTERNAL_STAGE_UNKNOWN']);
      expect(composed[0]).toMatchObject({ severity: 'warning', specId: 'system', at: 'shop' });
    } finally {
      fs.writeFileSync(yaml, declared);
    }
    // staging moves on to a newer version: the consumer's pin drifts by version.
    await design('Pings the service, three times.');
    push('dev');
    checkout('staging');
    const next = merge('dev');
    push('staging');
    const drifted = atConsumer(() => advise()).filter((i) => i.code === 'EXTERNAL_DRIFTED');
    expect(drifted).toHaveLength(1);
    expect(drifted[0].message).toContain(`The stage "staging" of the external "shop"`);
    expect(drifted[0].message).toContain(next.slice(0, 12));
    expect(drifted[0].message).toContain(promoted.slice(0, 12));
    // Back to the version the rest of the sim builds on.
    git(root, 'reset', '-q', '--hard', promoted);
    git(root, 'push', '-q', '-f', 'origin', 'staging:staging');
    checkout('dev');
  });

  // A spec of the nested layout (specs/<subsystem>/<component>/.interface.yaml) is digested by the kind
  // its shape shows, so moving only its timestamps or code linkage after the lock keeps it held.
  it('holds a commit whose spec bytes moved outside the design view, reading the real digests', () => {
    checkout('dev');
    const found = path.join(root, '.wai', 'specs', 'core', 'ping', '.interface.yaml');
    fs.writeFileSync(found, fs.readFileSync(found, 'utf8').replace(/updatedAt: .*/, "updatedAt: '2026-12-19T00:00:00.000Z'"));
    const c = commit('timestamps only');
    const verdict = new StageGate(root).heldAt(c);
    expect(verdict).toMatchObject({ holds: true, problems: [] });
  });

  it('fails a design edit merged without a lock, and a fast-forward of staging onto dev', () => {
    checkout('dev');
    saveInterfaceSpec(iface('Edited after the lock.'));
    invalidateSpecCache();
    const edited = commit('unlocked edit');
    push('dev');
    const verdict = new StageGate(root).heldAt(edited);
    expect(verdict.holds).toBe(false);
    expect(verdict.problems.join('\n')).toMatch(/changed since the lock/);
    checkout('staging');
    merge('dev');
    push('staging');
    const check = new PromotionGate(root).check('staging', 'human');
    expect(check.passed).toBe(false);
    expect(check.problems.at(-1)).toMatch(/lock dev and merge the locked design/);
    expect(check.impact).toBeUndefined();
    // staging moved onto dev's tip: a fast-forward promotes nothing.
    git(root, 'reset', '-q', '--hard', 'dev');
    git(root, 'push', '-q', '-f', 'origin', 'staging:staging');
    expect(new PromotionGate(root).check('staging', 'human').problems[0]).toMatch(/fast-forward promotes nothing/);
  });

  it('holds prod only by a version staging released, and lists every stage\'s versions', async () => {
    // Re-lock dev, then promote it through staging and on to prod.
    checkout('dev');
    await lock();
    const d = commit('re-lock');
    push('dev');
    checkout('staging');
    git(root, 'reset', '-q', '--hard', promoted);
    git(root, 'push', '-q', '-f', 'origin', 'staging:staging');
    const s = merge('dev');
    push('staging');
    checkout('prod');
    const p = merge('staging', 'promote to prod');
    push('prod');
    const gate = new StageGate(root);
    const key = gate.keysAt([d])[d];
    expect(gate.releasedAt('dev', key)).toBe(d);
    expect(gate.releasedAt('staging', key)).toBe(s);
    expect(gate.heldBelow('prod', p, key, true)).toBe(`staging at ${s}`);
    expect(new PromotionGate(root).check('prod', 'human')).toMatchObject({ passed: true, heldBy: `staging at ${s}` });
    const listed = gate.versions(true);
    expect(listed.find((h) => h.stage === 'prod')?.holds).toBe(p);
    expect(listed.find((h) => h.stage === 'staging')?.holds).toBe(s);
  });

  it('reads origin/<branch> by its full ref: a local branch named origin/<branch> never stands in for it', () => {
    const before = new StageGate(root).versions(true).find((h) => h.stage === 'staging')?.holds;
    expect(before).toBeDefined();
    // git's DWIM resolves `origin/staging` to refs/heads/origin/staging before refs/remotes/origin/staging.
    const first = git(root, 'rev-list', '--max-parents=0', 'HEAD');
    git(root, 'branch', 'origin/staging', first);
    try {
      expect(new StageGate(root).versions(true).find((h) => h.stage === 'staging')?.holds).toBe(before);
    } finally {
      git(root, 'branch', '-D', 'origin/staging');
    }
  });
});
