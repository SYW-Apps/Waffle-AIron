import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSpec, saveSystemSpec, loadComponentSpec, loadInterfaceSpec } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { relocateMethodAllows } from '../../src/core/allow-relocation.js';
import { relocateMethodAllows as portalRelocate } from '../../src/core/index.js';
import { relocateMethodAllows as adapterRelocate } from '../../src/commands/adapters/core.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import { runDoctor } from '../../src/commands/doctor.js';

// ---------------------------------------------------------------------------
// The doctor's UNUSED_METHOD allow relocation (core_orchestrator.relocateMethodAllows):
// a component allow of the code (left behind when wairon 6.0.0 moved the finding to
// the contract, at the method) moves onto the contract methods the gate reports.
// ---------------------------------------------------------------------------

const STAMP = '2026-11-01T00:00:00.000Z';
let roots: string[] = [];
let packs = '';
const originalCwd = process.cwd();

beforeEach(() => {
  packs = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-allow-packs-'));
  process.env.WAIRON_PACKS_DIR = packs;
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  delete process.env.WAIRON_PACKS_DIR;
  for (const r of [...roots, packs]) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* win file locks */ } }
  roots = [];
});

/** The file of a spec on disk, found by its id and kind (the layout nests components and contracts under their subsystem). */
const specsDir = (root: string, folder: string, name: string): string => {
  const id = name.endsWith('.yaml') ? name.slice(0, -5) : name;
  const dir = path.join(root, '.wai', 'specs');
  for (const f of fs.readdirSync(dir, { recursive: true }) as string[]) {
    if (!f.endsWith('.yaml')) continue;
    const doc: any = yaml.load(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (doc?.id !== id) continue;
    if (folder === 'components' ? doc.componentType !== undefined : doc.component !== undefined) return path.join(dir, f);
  }
  throw new Error('no spec file ' + folder + '/' + name);
};
const read = (file: string): any => yaml.load(fs.readFileSync(file, 'utf8'));

const comp = (id: string, lint?: unknown): any => ({
  id, name: id, description: 'd', subsystem: 'core', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP, ...(lint ? { lint } : {}),
});
const intf = (id: string, component: string, methods: string[], lint?: unknown): any => ({
  id, name: id, description: 'd', component, status: 'draft', createdAt: STAMP, updatedAt: STAMP,
  methods: methods.map((name) => ({ name, description: name, signature: `${name}(): void`, params: [], returns: 'void' })),
  ...(lint ? { lint } : {}),
});

/** billing: start is the lifecycle root; stop and audit never fire a caller. ghost: unreached altogether. */
function tree(opts: { billingAllow?: unknown; contractLint?: unknown } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-allow-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'bill', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: STAMP, updatedAt: STAMP,
  });
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'Bill', vision: 'v', boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP });
  saveSpec('subsystem', {
    id: 'core', name: 'core', description: 'd', parentSystem: 'Bill', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP,
    lifecycle: [{ phase: 'init', component: 'billing', method: 'start' }],
  } as any);
  saveSpec('component', comp('billing', opts.billingAllow ?? { allow: [{ code: 'UNUSED_METHOD', reason: 'driven by the scheduler' }] }));
  saveSpec('component', comp('ghost', { allow: [{ code: 'UNUSED_METHOD', reason: 'nobody calls it yet' }] }));
  saveSpec('interface', intf('ibilling', 'billing', ['start', 'stop', 'audit'], opts.contractLint));
  saveSpec('interface', intf('ighost', 'ghost', ['haunt']));
  invalidateSpecCache();
  return root;
}

const firing = () => validateProject().issues.filter((i) => i.code === 'UNUSED_METHOD');
const findings = () => validateProject().issues.filter((i) => i.code === 'UNUSED_METHOD' || i.code === 'UNUSED_COMPONENT');

describe('relocateMethodAllows — the plan', () => {
  it('plans a move to every firing method of the component\'s contracts, and leaves an allow no method fires for', () => {
    const root = tree();
    expect(firing().map((i) => i.specId)).toEqual(['ibilling', 'ibilling']);
    const plan = relocateMethodAllows(firing(), false);
    expect(plan).toEqual([
      { component: 'billing', reason: 'driven by the scheduler', moves: { ibilling: ['stop', 'audit'] }, left: false },
      { component: 'ghost', reason: 'nobody calls it yet', moves: {}, left: true },
    ]);
    // Without apply nothing is written, and nothing is mutated in the cache.
    expect(read(specsDir(root, 'components', 'billing.yaml')).lint.allow).toHaveLength(1);
    expect(loadComponentSpec('billing')?.lint?.allow).toHaveLength(1);
    expect(loadInterfaceSpec('ibilling')?.lint).toBeUndefined();
  });

  it('plans only the method an allow names, and leaves an allow naming a method that does not fire', () => {
    tree({ billingAllow: { allow: [
      { code: 'UNUSED_METHOD', at: 'stop', reason: 'only stop' },
      { code: 'UNUSED_METHOD', at: 'start', reason: 'start is called' },
      { code: 'SOME_OTHER_CODE', reason: 'untouched' },
    ] } });
    const plan = relocateMethodAllows(firing(), false).filter((p) => p.component === 'billing');
    expect(plan).toEqual([
      { component: 'billing', at: 'stop', reason: 'only stop', moves: { ibilling: ['stop'] }, left: false },
      { component: 'billing', at: 'start', reason: 'start is called', moves: {}, left: true },
    ]);
  });

  it('marks a left allow unreached when the given findings report its component UNUSED_COMPONENT, and a stale one not', () => {
    tree({ billingAllow: { allow: [{ code: 'UNUSED_METHOD', at: 'start', reason: 'start is called' }] } });
    expect(findings().filter((i) => i.code === 'UNUSED_COMPONENT').map((i) => i.specId)).toEqual(['ghost']);
    const plan = relocateMethodAllows(findings(), false);
    expect(plan).toEqual([
      { component: 'billing', at: 'start', reason: 'start is called', moves: {}, left: true },
      { component: 'ghost', reason: 'nobody calls it yet', moves: {}, left: true, unreached: true },
    ]);
  });

  it('is forwarded 1:1 by the portal and the CLI adapter', () => {
    expect(portalRelocate).toBe(relocateMethodAllows);
    expect(adapterRelocate).toBe(relocateMethodAllows);
  });
});

describe('relocateMethodAllows — apply', () => {
  it('writes one allow per method onto the contract, removes the component allow, and silences the findings', () => {
    const root = tree();
    relocateMethodAllows(firing(), true);
    const contract = read(specsDir(root, 'interfaces', 'ibilling.yaml'));
    expect(contract.lint.allow).toEqual([
      { code: 'UNUSED_METHOD', at: 'stop', reason: 'driven by the scheduler' },
      { code: 'UNUSED_METHOD', at: 'audit', reason: 'driven by the scheduler' },
    ]);
    expect(read(specsDir(root, 'components', 'billing.yaml')).lint).toBeUndefined();
    // The ghost allow stays where it is.
    expect(read(specsDir(root, 'components', 'ghost.yaml')).lint.allow).toHaveLength(1);
    expect(firing()).toEqual([]);
  });

  it('is idempotent: a second run plans only the allow left, and writes nothing', () => {
    const root = tree();
    relocateMethodAllows(firing(), true);
    const before = fs.readFileSync(specsDir(root, 'interfaces', 'ibilling.yaml'), 'utf8');
    const again = relocateMethodAllows(firing(), true);
    expect(again.map((p) => [p.component, p.left])).toEqual([['ghost', true]]);
    expect(fs.readFileSync(specsDir(root, 'interfaces', 'ibilling.yaml'), 'utf8')).toBe(before);
  });

  it('keeps a contract allow already naming the method, never adding a second', () => {
    const root = tree({ contractLint: { allow: [{ code: 'UNUSED_METHOD', at: 'stop', reason: 'the contract author\'s own' }] } });
    // stop's finding is covered by the contract's own allow, so the gate no longer lists it; it
    // still counts as firing, so the component allow covering it moves (a half-done move finishes),
    // and the contract keeps its own allow, never a second.
    const plan = relocateMethodAllows(firing(), true).filter((p) => p.component === 'billing');
    expect(plan[0]!.moves).toEqual({ ibilling: ['stop', 'audit'] });
    expect(read(specsDir(root, 'components', 'billing.yaml')).lint).toBeUndefined();
    expect(read(specsDir(root, 'interfaces', 'ibilling.yaml')).lint.allow).toEqual([
      { code: 'UNUSED_METHOD', at: 'stop', reason: 'the contract author\'s own' },
      { code: 'UNUSED_METHOD', at: 'audit', reason: 'driven by the scheduler' },
    ]);
  });

  it('never double-adds when the findings list a method the contract already allows', () => {
    const root = tree({ contractLint: { allow: [{ code: 'UNUSED_METHOD', at: 'stop', reason: 'own' }] } });
    // Hand the stale finding in explicitly: the contract already allows stop.
    const stale = [{ severity: 'warning', code: 'UNUSED_METHOD', specId: 'ibilling', at: 'stop', message: 'Method "stop" on component "billing" is defined but never called by any narrative step.' }];
    relocateMethodAllows(stale as any, true);
    expect(read(specsDir(root, 'interfaces', 'ibilling.yaml')).lint.allow).toEqual([{ code: 'UNUSED_METHOD', at: 'stop', reason: 'own' }]);
    expect(read(specsDir(root, 'components', 'billing.yaml')).lint).toBeUndefined();
  });
});

describe('wairon doctor --fix relocates the allows', () => {
  it('prints each move and each allow left, and the gate no longer reports the findings', async () => {
    const root = tree();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.chdir(root);
    setProjectRoot(root);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });
    const out = (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toMatch(/billing: UNUSED_METHOD allow → ibilling at stop, audit/);
    expect(out).toMatch(/ghost: UNUSED_METHOD allow left in place/);
    expect(out).toMatch(/ghost is itself unreached[^\n]*model its caller, or retarget the allow to UNUSED_COMPONENT with its reason/);
    expect(out).not.toMatch(/ghost: UNUSED_METHOD allow[^\n]*remove it/);
    expect(out).not.toMatch(/ghost: UNUSED_METHOD allow[^\n]*can go/);
    invalidateSpecCache();
    expect(firing()).toEqual([]);
    expect(read(specsDir(root, 'interfaces', 'ibilling.yaml')).lint.allow.map((a: any) => a.at)).toEqual(['stop', 'audit']);
  });
});

describe('the stale component allow of UNUSED_METHOD on an unreached component', () => {
  const advice = () => validateProject().issues.filter((i) => i.code === 'UNUSED_LINT_ALLOW' && i.specId === 'ghost').map((i) => i.message);

  it('says to model the caller or retarget the allow to UNUSED_COMPONENT, never that it can go', () => {
    tree();
    const [msg] = advice();
    expect(msg).toContain('itself unreached');
    expect(msg).toContain("model the component's caller, or retarget the allow to UNUSED_COMPONENT with its reason");
    expect(msg).not.toContain('can go');
  });

  it('says the allow adds nothing and can go when an UNUSED_COMPONENT allow already covers the component', () => {
    tree();
    saveSpec('component', comp('ghost', { allow: [
      { code: 'UNUSED_METHOD', reason: 'nobody calls it yet' },
      { code: 'UNUSED_COMPONENT', reason: 'the caller lands next sprint' },
    ] }));
    invalidateSpecCache();
    const [msg] = advice();
    expect(msg).toContain('already covers that finding');
    expect(msg).toContain('adds nothing and can go');
  });
});
