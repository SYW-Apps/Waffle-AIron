import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSpec, saveSystemSpec, loadComponentSpec, loadInterfaceSpec } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { relocateAllows } from '../../src/core/allow-relocation.js';
import { relocateAllows as portalRelocate } from '../../src/core/index.js';
import { relocateAllows as adapterRelocate } from '../../src/commands/adapters/core.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import { runDoctor } from '../../src/commands/doctor.js';

// ---------------------------------------------------------------------------
// The doctor's UNUSED_METHOD allow relocation (core_orchestrator.relocateAllows):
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

describe('relocateAllows — the plan', () => {
  it('plans a move to every firing method of the component\'s contracts, and leaves an allow no method fires for', () => {
    const root = tree();
    expect(firing().map((i) => i.specId)).toEqual(['ibilling', 'ibilling']);
    const plan = relocateAllows(firing(), false, []);
    expect(plan).toEqual([
      { code: 'UNUSED_METHOD', component: 'billing', reason: 'driven by the scheduler', moves: { ibilling: ['stop', 'audit'] }, left: false },
      { code: 'UNUSED_METHOD', component: 'ghost', reason: 'nobody calls it yet', moves: {}, left: true },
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
    const plan = relocateAllows(firing(), false, []).filter((p) => p.component === 'billing');
    expect(plan).toEqual([
      { code: 'UNUSED_METHOD', component: 'billing', at: 'stop', reason: 'only stop', moves: { ibilling: ['stop'] }, left: false },
      { code: 'UNUSED_METHOD', component: 'billing', at: 'start', reason: 'start is called', moves: {}, left: true },
    ]);
  });

  it('marks a left allow unreached when the given findings report its component UNUSED_COMPONENT, and a stale one not', () => {
    tree({ billingAllow: { allow: [{ code: 'UNUSED_METHOD', at: 'start', reason: 'start is called' }] } });
    expect(findings().filter((i) => i.code === 'UNUSED_COMPONENT').map((i) => i.specId)).toEqual(['ghost']);
    const plan = relocateAllows(findings(), false, []);
    expect(plan).toEqual([
      { code: 'UNUSED_METHOD', component: 'billing', at: 'start', reason: 'start is called', moves: {}, left: true },
      { code: 'UNUSED_METHOD', component: 'ghost', reason: 'nobody calls it yet', moves: {}, left: true, unreached: true },
    ]);
  });

  it('is forwarded 1:1 by the portal and the CLI adapter', () => {
    expect(portalRelocate).toBe(relocateAllows);
    expect(adapterRelocate).toBe(relocateAllows);
  });
});

describe('relocateAllows — apply', () => {
  it('writes one allow per method onto the contract, removes the component allow, and silences the findings', () => {
    const root = tree();
    relocateAllows(firing(), true, []);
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
    relocateAllows(firing(), true, []);
    const before = fs.readFileSync(specsDir(root, 'interfaces', 'ibilling.yaml'), 'utf8');
    const again = relocateAllows(firing(), true, []);
    expect(again.map((p) => [p.component, p.left])).toEqual([['ghost', true]]);
    expect(fs.readFileSync(specsDir(root, 'interfaces', 'ibilling.yaml'), 'utf8')).toBe(before);
  });

  it('keeps a contract allow already naming the method, never adding a second', () => {
    const root = tree({ contractLint: { allow: [{ code: 'UNUSED_METHOD', at: 'stop', reason: 'the contract author\'s own' }] } });
    // stop's finding is covered by the contract's own allow, so the gate no longer lists it; it
    // still counts as firing, so the component allow covering it moves (a half-done move finishes),
    // and the contract keeps its own allow, never a second.
    const plan = relocateAllows(firing(), true, []).filter((p) => p.component === 'billing');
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
    relocateAllows(stale as any, true, []);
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

describe('relocateAllows — recoded allows', () => {
  const recoded = [{ code: 'TYPE_FORM_UNSUPPORTED', defaultSeverity: 'warning' as const, summary: 's', recodedFrom: [{ code: 'TYPE_EXPRESSION_INVALID', since: '7.0.0' }] }];
  const fired = (specId: string, at: string, code = 'TYPE_FORM_UNSUPPORTED'): any => ({ severity: 'warning', code, specId, at, message: 'm' });
  const allows = (root: string): any[] => read(specsDir(root, 'components', 'billing.yaml')).lint.allow;
  const withAllows = (list: unknown[]): string => tree({ billingAllow: { allow: list } });

  it('plans a retarget in place when the new code fires at the allow site on its spec, writing nothing without apply', () => {
    const root = withAllows([{ code: 'TYPE_EXPRESSION_INVALID', at: 'ibilling.start.params.x', reason: 'tuple kept' }]);
    const plan = relocateAllows([fired('billing', 'ibilling.start.params.x')], false, recoded).filter((p) => p.recodedTo);
    expect(plan).toEqual([{ component: 'billing', at: 'ibilling.start.params.x', reason: 'tuple kept', moves: {}, left: false, code: 'TYPE_EXPRESSION_INVALID', recodedTo: 'TYPE_FORM_UNSUPPORTED' }]);
    expect(allows(root)[0].code).toBe('TYPE_EXPRESSION_INVALID');
  });

  it('applies the retarget keeping at and reason, and is idempotent', () => {
    const root = withAllows([{ code: 'TYPE_EXPRESSION_INVALID', at: 'a.b', reason: 'tuple kept' }]);
    relocateAllows([fired('billing', 'a.b')], true, recoded);
    expect(allows(root)).toEqual([{ code: 'TYPE_FORM_UNSUPPORTED', at: 'a.b', reason: 'tuple kept' }]);
    const before = fs.readFileSync(specsDir(root, 'components', 'billing.yaml'), 'utf8');
    const again = relocateAllows([fired('billing', 'a.b')], true, recoded).filter((p) => p.recodedTo);
    expect(again).toEqual([]);
    expect(fs.readFileSync(specsDir(root, 'components', 'billing.yaml'), 'utf8')).toBe(before);
  });

  it('drops the old allow when the spec already allows the new code at that site', () => {
    const root = withAllows([
      { code: 'TYPE_EXPRESSION_INVALID', at: 'a.b', reason: 'old' },
      { code: 'TYPE_FORM_UNSUPPORTED', at: 'a.b', reason: 'new' },
    ]);
    relocateAllows([], true, recoded);
    expect(allows(root)).toEqual([{ code: 'TYPE_FORM_UNSUPPORTED', at: 'a.b', reason: 'new' }]);
  });

  it('retargets only declared transitions, only at the same site, only on the same spec', () => {
    const root = withAllows([
      { code: 'TYPE_EXPRESSION_INVALID', at: 'a.b', reason: 'site differs' },
      { code: 'TYPE_POSITION_INVALID', at: 'c.d', reason: 'not declared' },
      { code: 'TYPE_EXPRESSION_INVALID', at: 'e.f', reason: 'other spec' },
    ]);
    const plan = relocateAllows([fired('billing', 'x.y'), fired('billing', 'c.d'), fired('ghost', 'e.f')], true, recoded);
    expect(plan.filter((p) => p.recodedTo)).toEqual([]);
    expect(allows(root).map((a) => a.code)).toEqual(['TYPE_EXPRESSION_INVALID', 'TYPE_POSITION_INVALID', 'TYPE_EXPRESSION_INVALID']);
  });
});

describe('relocateAllows — a recoded allow naming no site', () => {
  const recoded = [{ code: 'EXTERNAL_LEAKAGE', defaultSeverity: 'warning' as const, summary: 's', recodedFrom: [{ code: 'TECH_LEAKAGE', since: '7.0.0' }] }];
  it('retargets it when the new code fires on the spec with no site, keeping the reason and naming no site', () => {
    const root = tree({ billingAllow: { allow: [{ code: 'TECH_LEAKAGE', reason: 'names the vendor on purpose' }] } });
    const plan = relocateAllows([{ severity: 'warning', code: 'EXTERNAL_LEAKAGE', specId: 'billing', message: 'm' } as any], true, recoded).filter((p) => p.recodedTo);
    expect(plan).toEqual([{ component: 'billing', reason: 'names the vendor on purpose', moves: {}, left: false, code: 'TECH_LEAKAGE', recodedTo: 'EXTERNAL_LEAKAGE' }]);
    expect(read(specsDir(root, 'components', 'billing.yaml')).lint.allow).toEqual([{ code: 'EXTERNAL_LEAKAGE', reason: 'names the vendor on purpose' }]);
  });

  it('leaves it when the new code fires only at a site', () => {
    tree({ billingAllow: { allow: [{ code: 'TECH_LEAKAGE', reason: 'kept' }] } });
    const plan = relocateAllows([{ severity: 'warning', code: 'EXTERNAL_LEAKAGE', specId: 'billing', at: 'x', message: 'm' } as any], false, recoded).filter((p) => p.recodedTo);
    expect(plan).toEqual([]);
  });
});

describe('relocateAllows — the gate-skipping probe', () => {
  const recoded = [{ code: 'TYPE_FORM_UNSUPPORTED', defaultSeverity: 'warning' as const, summary: 's', recodedFrom: [{ code: 'TYPE_EXPRESSION_INVALID', since: '7.0.0' }] }];
  const probe = () => relocateAllows([], false, recoded);

  it('plans nothing, so the doctor skips the gate, for a project with neither kind of allow', () => {
    tree({ billingAllow: { allow: [{ code: 'HOLLOW_TYPE', reason: 'unrelated' }] } });
    saveSpec('component', comp('ghost'));
    invalidateSpecCache();
    expect(probe()).toEqual([]);
  });

  it('plans something for a recodable allow alone, so the gate runs', () => {
    tree({ billingAllow: { allow: [{ code: 'TYPE_EXPRESSION_INVALID', at: 'a.b', reason: 'r' }] } });
    saveSpec('component', comp('ghost'));
    invalidateSpecCache();
    expect(probe().map((p) => p.recodedTo)).toEqual(['TYPE_FORM_UNSUPPORTED']);
  });

  it('plans something for a component allow of UNUSED_METHOD alone', () => {
    tree();
    expect(probe().length).toBeGreaterThan(0);
  });
});

describe('relocateAllows — recoded severities', () => {
  const recoded = [{ code: 'EXTERNAL_LEAKAGE', defaultSeverity: 'warning' as const, summary: 's', recodedFrom: [{ code: 'TECH_LEAKAGE', since: '7.0.0' }] }];
  const rules = (root: string): any => (yaml.load(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')) as any).rules;
  /** The tree of the other tests with severities set in project.yaml. */
  const withRules = (set: Record<string, unknown>): string => {
    const root = tree();
    const file = path.join(root, '.wai', 'project.yaml');
    const doc: any = yaml.load(fs.readFileSync(file, 'utf8'));
    doc.rules = set;
    fs.writeFileSync(file, yaml.dump(doc));
    invalidateSpecCache();
    return root;
  };

  it('plans a severity move per recoded code the project sets, with its reason, needing no firing finding', () => {
    withRules({ sddRuleSeverity: { TECH_LEAKAGE: 'notice', UNUSED_METHOD: 'warning' }, severityReasons: { TECH_LEAKAGE: 'the adapter names its own vendor' } });
    const plan = relocateAllows([], false, recoded).filter((p) => p.severity !== undefined);
    expect(plan).toEqual([{
      component: 'project.yaml', reason: 'the adapter names its own vendor', moves: {}, left: false,
      code: 'TECH_LEAKAGE', recodedTo: 'EXTERNAL_LEAKAGE', severity: 'notice',
    }]);
  });

  it('writes nothing without apply, and re-keys with its reason when applied, then is idempotent', () => {
    const root = withRules({ sddRuleSeverity: { TECH_LEAKAGE: 'notice' }, severityReasons: { TECH_LEAKAGE: 'the adapter names its own vendor' } });
    const file = path.join(root, '.wai', 'project.yaml');
    const before = fs.readFileSync(file, 'utf8');
    relocateAllows([], false, recoded);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    relocateAllows([], true, recoded);
    expect(rules(root).sddRuleSeverity).toEqual({ EXTERNAL_LEAKAGE: 'notice' });
    expect(rules(root).severityReasons).toEqual({ EXTERNAL_LEAKAGE: 'the adapter names its own vendor' });

    invalidateSpecCache();
    const after = fs.readFileSync(file, 'utf8');
    expect(relocateAllows([], true, recoded).filter((p) => p.severity !== undefined)).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe(after);
  });

  it('keeps the severity a project already set for the new code, and removes the old one', () => {
    const root = withRules({
      sddRuleSeverity: { TECH_LEAKAGE: 'off', EXTERNAL_LEAKAGE: 'notice' },
      severityReasons: { TECH_LEAKAGE: 'old reason', EXTERNAL_LEAKAGE: 'new reason' },
    });
    relocateAllows([], true, recoded);
    expect(rules(root).sddRuleSeverity).toEqual({ EXTERNAL_LEAKAGE: 'notice' });
    expect(rules(root).severityReasons).toEqual({ EXTERNAL_LEAKAGE: 'new reason' });
  });

  it('leaves a project that sets no severity for a recoded code alone', () => {
    const root = withRules({ sddRuleSeverity: { UNUSED_METHOD: 'warning' } });
    expect(relocateAllows([], false, recoded).filter((p) => p.severity !== undefined)).toEqual([]);
    expect(rules(root).sddRuleSeverity).toEqual({ UNUSED_METHOD: 'warning' });
  });
});
