import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  applyRestatement, updateSpecGated, writeSpec, eachMethodOnce, withoutSpecCode, type SpecRestatement,
} from '../../src/core/authoring.js';
import {
  invalidateSpecCache, saveSpec, saveSystemSpec, ineffectiveDeltaPaths, moveMethods,
} from '../../src/core/specs.js';
import { widthNotices } from '../../src/models/type-grammar.js';
import { findTestsReferencing } from '../../src/core/source-analysis.js';
import { upgradeCommandAt } from '../../src/server/http.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec, TypeSpec } from '../../src/models/specs.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// The types-and-allows round, core half: the refusal's closing sentence, the
// width note, the derived signature, a vocabulary type id, a topic edit that
// orphans an allow, the move's file notice, one test entry per method, and the
// files a spec names as code never being tests.
// ---------------------------------------------------------------------------

const STAMP = '2026-12-01T00:00:00.000Z';
const INTERFACE_FIELDS = ['id', 'name', 'description', 'component', 'methods', 'status'];
const METHOD_FIELDS = ['name', 'description', 'signature', 'returns', 'signatureFrom', 'params', 'guarantees', 'effect', 'invokedBy', 'findings', 'ext'];
const TYPE_FIELDS = ['kind', 'id', 'name', 'description', 'subsystem', 'group', 'fields', 'methods', 'componentClass', 'invariants', 'database', 'table', 'linkedEntity', 'sourcePath', 'symbol', 'params', 'returns', 'values'];
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const contract = (methods: Record<string, unknown>[]): SpecRestatement => ({
  kind: 'interface',
  spec: { id: 'ibilling', name: 'IBilling', description: 'd', component: 'billing', methods } as unknown as InterfaceSpec,
  fields: INTERFACE_FIELDS,
  memberFields: METHOD_FIELDS,
});
const typeOf = (id: string): SpecRestatement => ({
  kind: 'type',
  spec: { kind: 'value-object', id, name: id, description: 'd', subsystem: 'core', fields: [], methods: [] } as unknown as TypeSpec,
  fields: TYPE_FIELDS,
});
const billing = { id: 'billing' } as ComponentSpec;
const core = { id: 'core' } as SubsystemSpec;

function tree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-round-auth-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', name: 'round', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: { conformance: { testRoots: ['tests'] } }, extensions: { packs: [], useGlobalPacks: false }, createdAt: STAMP, updatedAt: STAMP,
  });
  setProjectRoot(root);
  invalidateSpecCache();
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'Bill', vision: 'v', boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP });
  saveSpec('subsystem', { id: 'core', name: 'core', description: 'd', parentSystem: 'Bill', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as SubsystemSpec);
  saveSpec('component', { id: 'billing', name: 'billing', description: 'd', subsystem: 'core', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as ComponentSpec);
  return root;
}

describe('typeProblemRefusal — the closing sentence', () => {
  it('omits "no canonical spelling" when every problem names a replacement', () => {
    const application = applyRestatement(contract([{ name: 'count', description: 'd', params: [], returns: 'number' }]), null, billing);
    expect(application.refusal).toContain('int or float?');
    expect(application.refusal).not.toContain('no canonical spelling');
  });

  it('keeps it when a problem names no replacement', () => {
    const application = applyRestatement(contract([{ name: 'save', description: 'd', params: [{ name: 'x', type: 'Line — trailing prose' }], returns: 'void' }]), null, billing);
    expect(application.refusal).toContain('TYPE_EXPRESSION_INVALID');
    expect(application.refusal).toContain('no canonical spelling');
  });
});

describe('width notes', () => {
  it('widthNotices names the dropped width beside the respelling, and only for sized numbers', () => {
    const notes = widthNotices([
      { path: 'methods.m.params.n', written: 'u32', stored: 'int' },
      { path: 'methods.m.params.f', written: 'f64[]', stored: 'list<float>' },
      { path: 'methods.m.params.b', written: 'boolean', stored: 'bool' },
      { path: 'methods.m.params.i', written: 'integer', stored: 'int' },
    ]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain("the grammar has no widths: state u32 in the position's description");
    expect(notes[1]).toContain('state f64 in');
  });

  it('a restatement says it in the receipt notices', () => {
    tree();
    const receipt = writeSpec(contract([{ name: 'bill', description: 'd', params: [{ name: 'cents', type: 'u64' }], returns: 'void' }]));
    expect(receipt.notices.some((n) => n.includes('methods.bill.params.cents') && n.includes('state u64 in the position'))).toBe(true);
  });

  it('a delta says it in the change report notices', () => {
    tree();
    writeSpec(contract([{ name: 'bill', description: 'd', params: [{ name: 'cents', type: 'string' }], returns: 'void' }]));
    invalidateSpecCache();
    const report = updateSpecGated('interface', 'ibilling', { methods: [{ name: 'bill', params: [{ name: 'cents', type: 'i32' }] }] });
    expect(report.notices.some((n) => n.includes('state i32 in the position'))).toBe(true);
  });
});

describe('a signature written on a method with params', () => {
  it('is named as derived, not as unkept', () => {
    const method = { name: 'bill', params: [{ name: 'cents', type: 'int' }], returns: 'void', signature: 'bill(cents: int): void' };
    const lines = ineffectiveDeltaPaths({ methods: [{ name: 'bill', signature: 'bill(x)' }] }, { methods: [method] }, { methods: [method] });
    expect(lines).toEqual(['methods.bill.signature — derived from params and returns: "bill(cents: int): void"; change those instead']);
  });
});

describe('a new type whose id is type vocabulary', () => {
  it.each(['number', 'string', 'date', 'list'])('refuses %s', (id) => {
    tree();
    const application = applyRestatement(typeOf(id), null, core);
    expect(application.refusal).toContain('TYPE_NAME_SHADOWED_BY_VOCABULARY');
    expect(application.refusal).toContain(`"${id}"`);
    expect(application.refusal).toContain('no bare reference could name it');
  });

  it('accepts an ordinary id, and an existing type restated under its own id is not judged', () => {
    tree();
    expect(applyRestatement(typeOf('money'), null, core).refusal).toBeUndefined();
    const existing = { ...(typeOf('date').spec as TypeSpec), createdAt: STAMP, updatedAt: STAMP } as TypeSpec;
    expect(applyRestatement(typeOf('date'), existing, core).refusal).toBeUndefined();
  });
});

describe('a topic edit that orphans an allow', () => {
  it('writes anyway and names the allow', () => {
    tree();
    saveSpec('component', {
      id: 'billing', name: 'billing', description: 'd', subsystem: 'core', componentType: 'Orchestrator', owns: [], dependsOn: [],
      emits: [{ topic: 'invoices' }, { topic: 'receipts' }],
      lint: { allow: [{ code: 'UNCONSUMED_TOPIC', at: 'invoices', reason: 'billed elsewhere' }, { code: 'UNCONSUMED_TOPIC', at: 'receipts', reason: 'r' }] },
      status: 'draft', createdAt: STAMP, updatedAt: STAMP,
    } as ComponentSpec);
    invalidateSpecCache();
    const report = updateSpecGated('component', 'billing', { emits: [{ topic: 'invoices', action: 'delete' }] });
    expect(report.written).toBe(true);
    const notices = report.notices.filter((n) => n.startsWith('lint.allow'));
    expect(notices).toEqual(["lint.allow UNCONSUMED_TOPIC at \"invoices\" on billing covers nothing now — move it to the topic's new name with its reason, or remove it"]);
  });
});

describe('moveMethods — the file notice', () => {
  function seedMove(targetImpl: Record<string, unknown>): void {
    tree();
    const comp = (id: string): void => saveSpec('component', { id, name: id, description: 'd', subsystem: 'core', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as ComponentSpec);
    comp('a'); comp('b');
    const method = { description: 'd', signature: 'run(): void', returns: 'void', params: [] };
    saveSpec('interface', { id: 'ia', name: 'ia', description: 'd', component: 'a', methods: [{ name: 'run', ...method }], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as InterfaceSpec);
    saveSpec('interface', { id: 'ib', name: 'ib', description: 'd', component: 'b', methods: [{ name: 'other', ...method, signature: 'other(): void' }], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as InterfaceSpec);
    saveSpec('implementation', { id: 'a_impl', name: 'a_impl', description: 'd', contract: 'ia', sourcePath: 'src/a.ts', methods: [{ name: 'run', narrative: [] }], status: 'draft', createdAt: STAMP, updatedAt: STAMP } as ImplementationSpec);
    saveSpec('implementation', { id: 'b_impl', name: 'b_impl', description: 'd', contract: 'ib', methods: [{ name: 'other', narrative: [] }], status: 'draft', createdAt: STAMP, updatedAt: STAMP, ...targetImpl } as ImplementationSpec);
    invalidateSpecCache();
  }
  const realizedNotices = (): string[] => moveMethods('a', 'b', ['run'], undefined, true).notices.filter((n) => n.includes('was realized in'));

  it('says nothing when the receiving implementation names the file through one of its methods', () => {
    seedMove({ methods: [{ name: 'other', narrative: [], sourcePath: 'src/a.ts' }] });
    expect(realizedNotices()).toEqual([]);
  });

  it('says nothing when it names the file as its own sourcePath', () => {
    seedMove({ sourcePath: 'src/a.ts' });
    expect(realizedNotices()).toEqual([]);
  });

  it('still says so when the receiving implementation names another file', () => {
    seedMove({ sourcePath: 'src/b.ts' });
    expect(realizedNotices()).toHaveLength(1);
  });
});

describe('tests to revisit', () => {
  const entry = (over: Partial<{ method: string; symbol: string; imported: string[]; mentioned: string[]; indiscriminate: boolean }>) =>
    ({ method: 'run', symbol: 'run', imported: [], mentioned: [], indiscriminate: false, ...over });

  it('eachMethodOnce lists a method and symbol once, with the files of both', () => {
    const merged = eachMethodOnce([
      entry({ imported: ['tests/a.test.ts'], mentioned: ['tests/m.test.ts'] }),
      entry({ imported: ['tests/b.test.ts'], mentioned: ['tests/m.test.ts', 'tests/a.test.ts'] }),
      entry({ method: 'other', symbol: 'other', mentioned: ['tests/o.test.ts'] }),
      entry({ symbol: 'runImpl', mentioned: ['tests/s.test.ts'] }),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ method: 'run', symbol: 'run', imported: ['tests/a.test.ts', 'tests/b.test.ts'], mentioned: ['tests/m.test.ts'] });
  });

  it('withoutSpecCode drops spec code from both lists and the entries it empties', () => {
    tree();
    const kept = withoutSpecCode([
      entry({ imported: ['tests/a.test.ts', 'src/a.ts'], mentioned: ['src/a.ts', 'tests/m.test.ts'] }),
      entry({ method: 'gone', mentioned: ['src/a.ts'] }),
    ], ['src/a.ts']);
    expect(kept).toEqual([entry({ imported: ['tests/a.test.ts'], mentioned: ['tests/m.test.ts'] })]);
  });

  it('findTestsReferencing never reports a file a spec names as code, though a test root overlaps it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-round-tests-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export function runThing() {}\nrunThing();\n');
    fs.writeFileSync(path.join(root, 'src', 'a.test.ts'), "import { runThing } from './a.js';\nrunThing();\n");
    // A mention list is withheld when the name matches over a tenth of the suite, so pad the suite.
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, 'src', `pad${i}.ts`), `export const pad${i} = ${i};
`);
    const methods = [{ name: 'runThing', symbol: undefined, sourcePath: undefined }];
    const before = findTestsReferencing(methods, root, ['src']);
    expect([...before[0].imported, ...before[0].mentioned]).toContain('src/a.ts');
    const after = findTestsReferencing(methods, root, ['src'], ['src/a.ts']);
    expect([...after[0].imported, ...after[0].mentioned]).not.toContain('src/a.ts');
    expect(after[0].imported).toEqual(['src/a.test.ts']);
  });
});

describe('the dev console upgrade command', () => {
  it('names npx wairon when the tree declares @wairon/cli, the handed invocation first', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-round-dev-'));
    roots.push(root);
    const cfg = {} as HostConfig;
    expect(upgradeCommandAt(cfg, root)).toBe('wairon upgrade');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { '@wairon/cli': '^7.0.0' } }));
    expect(upgradeCommandAt(cfg, root)).toBe('npx wairon upgrade');
    expect(upgradeCommandAt({ devCommands: { invocation: 'node dist/cli/index.js' } } as unknown as HostConfig, root)).toBe('node dist/cli/index.js upgrade');
  });
});
