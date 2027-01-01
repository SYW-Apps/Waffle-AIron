import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { writeSpecFile } from '../../src/core/spec-files.js';
import { invalidateSpecCache, loadInterfaceSpec, saveSpec, updateSpec } from '../../src/core/specs.js';
import { updateSpecGated, writeSpec } from '../../src/core/authoring.js';
import { renameComponent } from '../../src/core/provision.js';
import { computeStateId } from '../../src/core/statehash.js';
import {
  ComponentSpecSchema,
  InterfaceSpecSchema,
  SubsystemSpecSchema,
  SystemSpecSchema,
  TypeSpecSchema,
  type InterfaceSpec,
} from '../../src/models/index.js';
import { interfaceDesignView } from '../../src/models/specs.js';

// ---------------------------------------------------------------------------
// An effect a contract method takes from its source method is in force on the
// loaded model and never written: a file holds only an effect its author
// stated, one equal to the source's included.
// ---------------------------------------------------------------------------

const STAMP = '2026-10-03T00:00:00.000Z';
const specs = (dir: string, ...parts: string[]): string => path.join(dir, '.wai', 'specs', ...parts);

let dirs: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function bind(root: string): void {
  invalidateSpecCache();
  setProjectRoot(root);
}

const RUN_PARAMS = [{ name: 'values', type: 'list<string>' }, { name: 'mode', type: 'string', optional: true }];

/**
 * One project: `portal` depends on `engine`; engine's `run` carries params and
 * a drifted text; the portal's `execute` takes its signature from `engine.run`
 * and `onChange` from the signature type `change_listener`.
 */
function buildTree(portalMethods: Record<string, unknown>[] = [
  { name: 'execute', description: 'Execute through the engine', signatureFrom: 'engine.run' },
  { name: 'onChange', description: 'Hear a change', signatureFrom: 'change_listener' },
]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-sigsrc-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), [
    'schemaVersion: 1.0.0', 'name: Sig', 'targets: []', `createdAt: '${STAMP}'`, `updatedAt: '${STAMP}'`, '',
  ].join('\n'));
  writeSpecFile(specs(dir, '.index.yaml'), SystemSpecSchema.parse({
    schemaVersion: '1.0.0', name: 'Sig', vision: 'signatures', boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(dir, 'core', '.index.yaml'), SubsystemSpecSchema.parse({
    id: 'core', name: 'core', description: 'core', parentSystem: 'Sig', publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  for (const [id, dependsOn] of [['portal', ['engine']], ['engine', []]] as const) {
    writeSpecFile(specs(dir, 'core', id, '.index.yaml'), ComponentSpecSchema.parse({
      id, name: id, description: id, subsystem: 'core', componentType: 'Orchestrator', owns: [], dependsOn,
      status: 'complete', createdAt: STAMP, updatedAt: STAMP,
    }));
  }
  writeSpecFile(specs(dir, 'core', 'engine', '.interface.yaml'), InterfaceSpecSchema.parse({
    id: 'iengine', name: 'iengine', description: 'engine', component: 'engine', status: 'complete', createdAt: STAMP, updatedAt: STAMP,
    methods: [{ name: 'run', description: 'Run the engine', signature: 'run(mode, values): void', returns: 'void', params: RUN_PARAMS, effect: 'write' }],
  }));
  writeSpecFile(specs(dir, 'core', 'portal', '.interface.yaml'), InterfaceSpecSchema.parse({
    id: 'iportal', name: 'iportal', description: 'portal', component: 'portal', status: 'complete', createdAt: STAMP, updatedAt: STAMP,
    methods: portalMethods,
  }));
  writeSpecFile(specs(dir, 'types', 'change_listener.yaml'), TypeSpecSchema.parse({
    kind: 'signature', id: 'change_listener', name: 'ChangeListener', description: 'A change callback',
    params: [{ name: 'event', type: 'string' }], returns: 'void', createdAt: STAMP, updatedAt: STAMP,
  }));
  return dir;
}

const readYaml = (file: string): any => yaml.load(fs.readFileSync(file, 'utf8'));
const methodOf = (spec: InterfaceSpec | null, name: string) => spec?.methods.find((m) => m.name === name);

const portalFile = (dir: string) => specs(dir, 'core', 'portal', '.interface.yaml');
const stored = (dir: string) => readYaml(portalFile(dir)).methods[0];
const execute = () => loadInterfaceSpec('iportal')!.methods.find((m) => m.name === 'execute')!;
const SOURCED = { name: 'execute', description: 'Execute through the engine', signatureFrom: 'engine.run' };
const tree = (extra: Record<string, unknown> = {}) => { const dir = buildTree([{ ...SOURCED, ...extra }]); bind(dir); return dir; };

describe('an inherited effect', () => {
  it('is in force when loaded and never written by a re-save, a one-line edit or a rename', () => {
    const dir = tree();
    expect(execute().effect).toBe('write');
    saveSpec('interface', loadInterfaceSpec('iportal')!);
    expect(stored(dir)).toEqual(SOURCED);
    const report = updateSpec('interface', 'iportal', { methods: [{ name: 'execute', description: 'Run it' }] });
    expect(report.changes.map((c) => c.path)).toEqual(['methods.execute.description']);
    expect(stored(dir)).toEqual({ ...SOURCED, description: 'Run it' });
    invalidateSpecCache();
    renameComponent('engine', 'motor');
    invalidateSpecCache();
    expect(stored(dir)).toEqual({ ...SOURCED, description: 'Run it', signatureFrom: 'motor.run' });
    expect(execute().effect).toBe('write');
  });

  it('is shown in the design view without its mark, and marks no content', () => {
    tree();
    const view = interfaceDesignView(loadInterfaceSpec('iportal')!) as InterfaceSpec;
    expect(view.methods[0].effect).toBe('write');
    expect(view.methods[0]).not.toHaveProperty('effectInherited');
    const inherited = computeStateId().digest;
    // The same tree with the effect stated reads the same, but for the statement itself.
    updateSpec('interface', 'iportal', { methods: [{ name: 'execute', effect: 'write' }] });
    invalidateSpecCache();
    expect(computeStateId().digest).toBe(inherited);
  });

  it('a stated effect equal to the source\'s stays stated', () => {
    const dir = tree({ effect: 'write' });
    updateSpec('interface', 'iportal', { methods: [{ name: 'execute', description: 'Run it' }] });
    expect(stored(dir).effect).toBe('write');
  });
});

const effectNotices = (notices: string[]) => notices.filter((n) => /effect/.test(n) && !/effects? in force before/.test(n));
const MOVED_TO_NONE = 'The effect of iportal.execute moves from `write` to no effect in force, which this write does not state. To keep it, state `effect: write` on the method.';
/** The delta that takes the method off its source: a signature of its own. */
const OFF_SOURCE = { name: 'execute', unset: ['signatureFrom'], params: [], returns: 'void' };

describe('a write that moves an effect in force', () => {
  it('names it, in a dry run as in the write, and decides nothing itself', () => {
    const dir = tree();
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [OFF_SOURCE] }, true).notices)).toEqual([MOVED_TO_NONE]);
    expect(execute().effect).toBe('write');
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [OFF_SOURCE] }).notices)).toEqual([MOVED_TO_NONE]);
    expect(stored(dir)).not.toHaveProperty('effect');
  });

  it('says nothing when the write states the effect, or moves none', () => {
    tree();
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [{ name: 'execute', description: 'Run it' }] }).notices)).toEqual([]);
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [{ ...OFF_SOURCE, effect: 'write' }] }).notices)).toEqual([]);
    expect(execute().effect).toBe('write');
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [{ name: 'execute', effect: 'read' }] }).notices)).toEqual([]);
  });

  it('names the effect a stated one gives way to when it is unset', () => {
    tree({ effect: 'read' });
    expect(effectNotices(updateSpecGated('interface', 'iportal', { methods: [{ name: 'execute', unset: ['effect'] }] }).notices)).toEqual([
      'The effect of iportal.execute moves from `read` to `write`, which this write does not state. To keep it, state `effect: read` on the method.',
    ]);
  });

  it('names one a method gains from its first source, without advising to keep what never was', () => {
    const dir = buildTree([{ name: 'execute', description: 'Execute', params: [], returns: 'void' }]);
    bind(dir);
    const notices = effectNotices(updateSpecGated('interface', 'iportal', { methods: [{ name: 'execute', signatureFrom: 'engine.run', unset: ['params', 'returns', 'signature'] }] }).notices);
    expect(notices).toEqual(['The effect of iportal.execute moves from no effect in force to `write`, which this write does not state. State `effect` on the method where another one should hold.']);
  });

  it('is named by a restatement of the whole contract too, dry and real', () => {
    tree();
    const contract = { id: 'iportal', name: 'iportal', description: 'portal', component: 'portal', methods: [{ name: 'execute', description: 'Execute', params: [], returns: 'void' }] };
    const restate = (dryRun: boolean, methods = contract.methods as Record<string, unknown>[]) => (
      effectNotices(writeSpec({ kind: 'interface', spec: { ...contract, methods } as never, fields: ['id', 'name', 'description', 'component', 'methods'], memberFields: ['name', 'description', 'params', 'returns', 'signatureFrom', 'effect'], dryRun }).notices));
    expect(restate(true)).toEqual([MOVED_TO_NONE]);
    expect(execute().effect).toBe('write');
    expect(restate(false, [{ ...contract.methods[0], effect: 'write' }])).toEqual([]);
    expect(execute().effect).toBe('write');
    expect(restate(false)).toEqual([MOVED_TO_NONE]);
    expect(execute().effect).toBeUndefined();
  });
});
