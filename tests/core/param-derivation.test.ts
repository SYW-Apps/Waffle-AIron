import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, loadInterfaceSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { deriveParams, paramListOf, splitTopLevel, withoutBorrows } from '../../src/core/param-derivation.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import type { ComponentSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// core_orchestrator.deriveParams: plan and write structured params from the
// prose signatures of contract methods.
// ---------------------------------------------------------------------------

const now = new Date().toISOString();
const UUID_MAP = { Uuid: 'uuid-value' };

function tree(language: string, methods: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-derive-params-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'dp', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  });
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'dp-sys', vision: 'v', boundaries: [], globalRequirements: [], targetLanguage: language, createdAt: now, updatedAt: now } as never);
  for (const sub of ['alpha', 'beta']) {
    saveSpec('subsystem', {
      id: sub, name: sub, description: 'd', parentSystem: 'dp-sys', publicInterfaces: [], trustedLinks: [],
      status: 'draft', createdAt: now, updatedAt: now,
    } as SubsystemSpec);
    saveComponentSpec({
      id: `${sub}_orch`, name: `${sub}_orch`, description: 'd', subsystem: sub, componentType: 'Orchestrator', owns: [], dependsOn: [],
      createdAt: now, updatedAt: now,
    } as ComponentSpec);
    saveInterfaceSpec({
      id: `i${sub}_orch`, name: `I${sub}`, description: 'd', component: `${sub}_orch`, createdAt: now, updatedAt: now,
      methods: Object.entries(methods).map(([name, signature]) => ({ name, description: 'd', signature, returns: 'void' })),
    } as InterfaceSpec);
  }
  invalidateSpecCache();
  return root;
}

const methodOf = (contract: string, name: string) => loadInterfaceSpec(contract)!.methods.find((m) => m.name === name)!;
const found = (report: ReturnType<typeof deriveParams>, method: string, contract = 'ialpha_orch') =>
  report.methods.find((m) => m.contract === contract && m.method === method)!;

describe('deriveParams', () => {
  let root: string | undefined;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch { /* win locks */ }
    root = undefined;
  });

  it('cuts and splits the param list at top-level commas', () => {
    expect(paramListOf('f(a: Map<string, int>, b: (int, int)) -> R')).toBe('a: Map<string, int>, b: (int, int)');
    expect(splitTopLevel('a: Map<string, int>, b?: list<string>')).toEqual(['a: Map<string, int>', 'b?: list<string>']);
    expect(paramListOf('no parens')).toBeNull();
  });

  it('derives a TypeScript-style prose signature', () => {
    root = tree('typescript', { save: 'save(id: string, count: int, tags?: list<string>): void' });
    const report = deriveParams(false);
    const m = found(report, 'save');
    expect(m.blocked).toEqual([]);
    expect(m.params).toEqual([
      { name: 'id', type: 'string', optional: false },
      { name: 'count', type: 'int', optional: false },
      { name: 'tags', type: 'list<string>', optional: true },
    ]);
    expect(report.proseOnly).toBe(2);
    expect(report.derivable).toBe(2);
    expect(report.adopted).toBe(0);
  });

  it('derives a Rust-style prose signature, skipping the receiver, with the map applied inside a generic', () => {
    root = tree('rust', { find_user: 'fn find_user(&self, id: Uuid, parent: Option<Uuid>, name: string) -> Result<User>' });
    const report = deriveParams(false, UUID_MAP);
    const m = found(report, 'find_user');
    expect(m.blocked).toEqual([]);
    expect(m.params.map((p) => `${p.name}:${p.type}`)).toEqual(['id:uuid-value', 'parent:uuid-value?', 'name:string']);
    expect(report.unusedReplacements).toEqual([]);
  });

  it('drops borrow markers and a binding mut: &str, &mut, a lifetime, mut name', () => {
    root = tree('rust', {
      rename_user: "fn rename_user(&self, name: &str, mut tags: &mut Vec<String>, view: &'a Option<&str>) -> void",
    });
    const m = found(deriveParams(false), 'rename_user');
    expect(m.blocked).toEqual([]);
    expect(m.params.map((p) => `${p.name}:${p.type}`)).toEqual(['name:string', 'tags:list<string>', 'view:string?']);
  });

  it('withoutBorrows leaves a type with no borrow untouched', () => {
    expect(withoutBorrows('map<string, list<Invoice>>')).toBe('map<string, list<Invoice>>');
    expect(withoutBorrows("Cow<'a, str>")).toBe('Cow<str>');
  });

  it('blocks an unmapped legacy builtin, naming the position', () => {
    root = tree('typescript', { get: 'get(id: Uuid): void' });
    const m = found(deriveParams(false), 'get');
    expect(m.blocked).toHaveLength(1);
    expect(m.blocked[0]).toContain('parameter "id"');
    expect(m.blocked[0]).toContain('TYPE_NOT_NEUTRAL');
  });

  it('matches the map ignoring case', () => {
    root = tree('typescript', { get: 'get(id: Uuid): void' });
    expect(found(deriveParams(false, { uuid: 'uuid-value' }), 'get').blocked).toEqual([]);
  });

  it('blocks an untyped param, a duplicate name, a name outside the casing and a type that does not read', () => {
    root = tree('typescript', {
      untyped: 'untyped(id): void',
      twice: 'twice(a: string, a: int): void',
      snake: 'snake(user_id: string): void',
      broken: 'broken(a: Map<string>): void',
      noparens: 'noparens',
    });
    const report = deriveParams(false);
    expect(found(report, 'untyped').blocked[0]).toContain('no type');
    expect(found(report, 'twice').blocked).toEqual(['parameter "a": declared twice']);
    expect(found(report, 'snake').blocked[0]).toContain('method casing');
    expect(found(report, 'broken').blocked[0]).toContain('TYPE_');
    expect(found(report, 'noparens').blocked[0]).toContain('no parameter list');
    expect(report.derivable).toBe(0);
  });

  it('refuses the whole call when a replacement value does not read', () => {
    root = tree('typescript', { get: 'get(id: Uuid): void' });
    expect(() => deriveParams(false, { Uuid: 'Map<string' })).toThrow(/invalid-replacement/);
  });

  it('writes nothing on a dry run', () => {
    root = tree('typescript', { save: 'save(id: string): void' });
    deriveParams(false);
    invalidateSpecCache();
    expect(methodOf('ialpha_orch', 'save').params).toBeUndefined();
    expect(methodOf('ialpha_orch', 'save').signature).toBe('save(id: string): void');
  });

  it('writes params and the derived signature, keeps returns, and is idempotent', () => {
    root = tree('typescript', { save: 'save(id: Uuid, label?: string): Result<int, string>', bad: 'bad(x): void', zero: 'zero(): void' });
    const first = deriveParams(true, UUID_MAP);
    expect(first.derivable).toBe(4);
    expect(first.adopted).toBe(4);
    invalidateSpecCache();
    const save = methodOf('ialpha_orch', 'save');
    expect(save.params).toEqual([
      expect.objectContaining({ name: 'id', type: 'uuid-value' }),
      expect.objectContaining({ name: 'label', type: 'string', optional: true }),
    ]);
    expect(save.signature).toBe('save(id: uuid-value, label?: string): void');
    expect(save.returns).toBe('void');
    expect(methodOf('ialpha_orch', 'bad').params).toBeUndefined();
    expect(methodOf('ialpha_orch', 'zero').params).toEqual([]);
    const second = deriveParams(true, UUID_MAP);
    expect(second.proseOnly).toBe(2);
    expect(second.adopted).toBe(0);
  });

  it('reports replacement keys no position used', () => {
    root = tree('typescript', { save: 'save(id: string): void' });
    expect(deriveParams(false, { Uuid: 'uuid-value', Nope: 'string' }).unusedReplacements).toEqual(['Uuid', 'Nope']);
  });

  it('filters by subsystem or component id', () => {
    root = tree('typescript', { save: 'save(id: string): void' });
    expect(deriveParams(false, undefined, ['beta']).methods.map((m) => m.contract)).toEqual(['ibeta_orch']);
    expect(deriveParams(false, undefined, ['alpha_orch']).methods.map((m) => m.contract)).toEqual(['ialpha_orch']);
    expect(deriveParams(false, undefined, ['nothing']).proseOnly).toBe(0);
  });
});
