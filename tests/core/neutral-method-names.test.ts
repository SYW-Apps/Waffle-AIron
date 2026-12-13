import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject, findReferences } from '../../src/core/validation.js';
import { renameMethod } from '../../src/core/provision.js';
import { find } from '../../src/core/lookup/spec-search.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { writeYamlFile, readYamlFile } from '../../src/utils/yaml.js';
import {
  methodCasingFor,
  methodCodeName,
  methodCodeNames,
  ownContractMethodNames,
  reservedWordEscape,
  reservedWordProblem,
} from '../../src/models/index.js';
import { methodCasingOf } from '../../src/core/rules/method-casing.js';
import type { RuleContext } from '../../src/core/rules/types.js';

// ---------------------------------------------------------------------------
// Neutral contract method names: a contract stores one name per method in the
// project's own casing (rules.naming.methods, else what its contracts use —
// never the target language), and code spells it in its language's
// convention (naming_rule_config.methodCodeName); every lookup in code accepts
// both the rendered and the stored spelling (methodCodeNames).
// ---------------------------------------------------------------------------

const now = new Date().toISOString();
const dirs: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows locks */ }
});

interface Tree {
  language?: string;
  methods: string[];
  /** The file realizing the parcel store, and its content. */
  storeFile?: [string, string];
  /** The dispatcher's file and content (it calls the store's first method). */
  dispatcherFile?: [string, string];
  naming?: Record<string, string>;
  /** Per-method symbols on the store's implementation. */
  symbols?: Record<string, string>;
}

/** A small parcels project: a Store holding parcels and a dispatcher that calls its first method. */
function parcels(tree: Tree): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-neutral-names-')));
  dirs.push(root);
  const specs = path.join(root, '.wai', 'specs');
  const write = (rel: string, content: object): void => writeYamlFile(path.join(specs, ...rel.split('/')), content);
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', name: 'parcels', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: tree.naming ? { naming: tree.naming } : {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  });
  write('.index.yaml', {
    schemaVersion: '1.0.0', name: 'parcel-sys', vision: 'v', boundaries: [], globalRequirements: [],
    ...(tree.language ? { targetLanguage: tree.language } : {}), createdAt: now, updatedAt: now,
  });
  write('subsystems/parcels.yaml', { id: 'parcels', name: 'parcels', description: 'Parcel intake', parentSystem: 'parcel-sys', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now });
  write('components/parcel_store.yaml', { id: 'parcel_store', name: 'ParcelStore', description: 'Holds the parcels.', subsystem: 'parcels', componentType: 'Store', owns: [], dependsOn: [], createdAt: now, updatedAt: now });
  write('components/parcel_dispatcher.yaml', { id: 'parcel_dispatcher', name: 'ParcelDispatcher', description: 'Routes parcels.', subsystem: 'parcels', componentType: 'Orchestrator', owns: [], dependsOn: ['parcel_store'], createdAt: now, updatedAt: now });
  write('interfaces/iparcel_store.yaml', {
    id: 'iparcel_store', name: 'IParcelStore', description: 'd', component: 'parcel_store', createdAt: now, updatedAt: now,
    methods: tree.methods.map((name) => ({ name, description: 'd', params: [{ name: 'parcel', type: 'string' }], returns: 'void', effect: 'write' })),
  });
  write('interfaces/iparcel_dispatcher.yaml', {
    id: 'iparcel_dispatcher', name: 'IParcelDispatcher', description: 'd', component: 'parcel_dispatcher', createdAt: now, updatedAt: now,
    methods: [{ name: 'route', description: 'd', params: [{ name: 'parcel', type: 'string' }], returns: 'void' }],
  });
  if (tree.storeFile) {
    write('implementations/parcel_store_impl.yaml', {
      id: 'parcel_store_impl', name: 'impl', description: 'd', contract: 'iparcel_store', sourcePath: tree.storeFile[0], createdAt: now, updatedAt: now,
      methods: tree.methods.map((name) => ({ name, narrative: [{ stepNumber: 1, type: 'local', description: 'Keep it.' }], ...(tree.symbols?.[name] ? { symbol: tree.symbols[name] } : {}) })),
    });
    fs.mkdirSync(path.dirname(path.join(root, tree.storeFile[0])), { recursive: true });
    fs.writeFileSync(path.join(root, tree.storeFile[0]), tree.storeFile[1]);
  }
  if (tree.dispatcherFile) {
    write('implementations/parcel_dispatcher_impl.yaml', {
      id: 'parcel_dispatcher_impl', name: 'impl', description: 'd', contract: 'iparcel_dispatcher', sourcePath: tree.dispatcherFile[0], createdAt: now, updatedAt: now,
      methods: [{ name: 'route', narrative: [{ stepNumber: 1, type: 'call', description: 'Store it.', targetComponent: 'parcel_store', targetMethod: tree.methods[0] }] }],
    });
    fs.mkdirSync(path.dirname(path.join(root, tree.dispatcherFile[0])), { recursive: true });
    fs.writeFileSync(path.join(root, tree.dispatcherFile[0]), tree.dispatcherFile[1]);
  }
  setProjectRoot(root);
  invalidateSpecCache();
  return root;
}

/** The findings of one code a validation of the bound project reports. */
function findings(code: string, rules: Record<string, unknown> = {}): { specId?: string; message: string }[] {
  invalidateSpecCache();
  return validateProject(rules).issues.filter((i) => i.code === code);
}

const SNAKE = ['add_parcel', 'remove_parcel', 'find_parcel'];
const CAMEL = ['addParcel', 'removeParcel', 'findParcel'];

describe('the method casing is the project\'s own, never its target language\'s', () => {
  it('a Rust project storing snake_case names is clean', () => {
    parcels({ language: 'rust', methods: SNAKE });
    expect(findings('NAMING_CONVENTION_VIOLATION')).toEqual([]);
  });

  it('a camelCase project whose targetLanguage is rust is clean', () => {
    parcels({ language: 'rust', methods: CAMEL });
    expect(findings('NAMING_CONVENTION_VIOLATION')).toEqual([]);
  });

  it('a mixed project follows its majority: the camelCase stray in a snake_case project is reported', () => {
    parcels({ language: 'typescript', methods: [...SNAKE, 'listParcels'] });
    const found = findings('NAMING_CONVENTION_VIOLATION');
    expect(found.map((f) => f.message.match(/"([^"]+)"/)?.[1])).toEqual(['listParcels']);
    expect(found[0].message).toContain('snake_case');
  });

  it('rules.naming.methods overrides the vote', () => {
    parcels({ language: 'rust', methods: SNAKE, naming: { methods: 'camelCase' } });
    expect(findings('NAMING_CONVENTION_VIOLATION', { naming: { methods: 'camelCase' } }).length).toBe(3);
  });

  it('methodCasingFor counts multi-word names only, and a tie or nothing is camelCase', () => {
    expect(methodCasingFor(undefined, ['add_parcel', 'find_parcel', 'addParcel'])).toBe('snake_case');
    expect(methodCasingFor(undefined, ['add_parcel', 'addParcel'])).toBe('camelCase');
    expect(methodCasingFor(undefined, ['add', 'remove'])).toBe('camelCase');
    expect(methodCasingFor(undefined, ['AddParcel', 'FindParcel', 'get'])).toBe('PascalCase');
    expect(methodCasingFor({ methods: 'snake_case' }, ['addParcel'])).toBe('snake_case');
  });

  it('methods taken from another project\'s extension point do not vote', () => {
    // Outside a run: a contract implementing an alias::name entry votes nothing.
    expect(ownContractMethodNames([
      { id: 'icarrier', methods: [{ name: 'book_parcel' }, { name: 'quote_parcel' }], implements: ['shipping::carrier'] },
      { id: 'iledger', methods: [{ name: 'postEntry' }] },
    ])).toEqual(['postEntry']);
    // In a run: only the methods the extension point declares are skipped.
    const interfaces = [
      { id: 'icarrier', component: 'carrier', methods: [{ name: 'book_parcel' }, { name: 'quote_parcel' }, { name: 'trackParcel' }], implements: ['shipping::carrier'] },
      { id: 'iledger', component: 'ledger', methods: [{ name: 'postEntry' }] },
    ];
    const ctx = {
      interfaces,
      implementations: [],
      types: [],
      subsystemIds: new Set(['books']),
      componentMap: new Map([['carrier', { id: 'carrier', subsystem: 'books' }], ['ledger', { id: 'ledger', subsystem: 'books' }]]),
      interfaceMap: new Map(interfaces.map((i) => [i.id, i])),
      projectOf: () => '',
      namingConfigFor: () => undefined,
      resolveSurfaceRef: () => ({ kind: 'resolved', entry: { role: 'implement', methods: [{ name: 'book_parcel' }, { name: 'quote_parcel' }] } }),
    } as unknown as RuleContext;
    expect(methodCasingOf(ctx, 'iledger')).toBe('camelCase');
  });
});

describe('every lookup in code accepts the rendered and the stored spelling', () => {
  it('methodCodeName renders per language; a non-identifier symbol is kept as written', () => {
    expect(methodCodeName('addParcel', undefined, 'rust')).toBe('add_parcel');
    expect(methodCodeName('addParcel', undefined, 'csharp')).toBe('AddParcel');
    expect(methodCodeName('add_parcel', undefined, 'typescript')).toBe('addParcel');
    expect(methodCodeName('getURL', undefined, 'typescript')).toBe('getURL');
    expect(methodCodeName('addParcel', 'set-tier <tier>', 'rust')).toBe('set-tier <tier>');
    expect(methodCodeNames('addParcel', undefined, 'go')).toEqual(['AddParcel', 'addParcel']);
    expect(methodCodeNames('addShipment', 'addParcel', 'rust')).toEqual(['add_parcel', 'addParcel']);
    expect(methodCodeNames('addParcel', undefined, 'typescript')).toEqual(['addParcel']);
  });

  it('addParcel realized as fn add_parcel in a Rust file is realized', () => {
    parcels({ language: 'rust', methods: CAMEL, storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\npub fn remove_parcel(parcel: String) {}\npub fn find_parcel(parcel: String) {}\n'] });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });

  it('addParcel realized as AddParcel in a C# file is realized', () => {
    parcels({ language: 'csharp', methods: CAMEL, storeFile: ['src/Parcels.cs', 'public class ParcelStore {\n  public void AddParcel(string parcel) {}\n  public void RemoveParcel(string parcel) {}\n  public void FindParcel(string parcel) {}\n}\n'] });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });

  it('a Go file keeping the stored spelling addParcel is realized', () => {
    parcels({ language: 'go', methods: CAMEL, storeFile: ['src/parcels.go', 'package parcels\n\nfunc addParcel(parcel string) {}\nfunc removeParcel(parcel string) {}\nfunc findParcel(parcel string) {}\n'] });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });

  it('a call step to addParcel is found as store::add_parcel in Rust code', () => {
    parcels({
      language: 'rust', methods: CAMEL,
      storeFile: ['src/store.rs', 'pub fn add_parcel(parcel: String) {}\npub fn remove_parcel(parcel: String) {}\npub fn find_parcel(parcel: String) {}\n'],
      dispatcherFile: ['src/dispatcher.rs', 'use crate::store::add_parcel;\n\npub fn route(parcel: String) {\n    add_parcel(parcel);\n}\n'],
    });
    expect(findings('CALL_STEP_UNREALIZED')).toEqual([]);
  });

  it('find references finds a code call of a snake_case-stored method under its TypeScript spelling', () => {
    parcels({
      language: 'typescript', methods: SNAKE,
      storeFile: ['src/store.ts', 'export function addParcel(parcel: string): void {}\nexport function removeParcel(parcel: string): void {}\nexport function findParcel(parcel: string): void {}\n'],
      dispatcherFile: ['src/dispatcher.ts', "import { addParcel } from './store.js';\nexport function route(parcel: string): void {\n  addParcel(parcel);\n}\n"],
    });
    const found = findReferences('parcel_store.add_parcel', false);
    expect(found.references.some((r) => r.kind === 'code-call' && r.file === 'src/dispatcher.ts')).toBe(true);
  });

  it('a search for add_parcel or AddParcel finds the method stored as addParcel', () => {
    parcels({ language: 'rust', methods: CAMEL, storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\n'] });
    expect(find('add_parcel').matches[0]).toMatchObject({ id: 'parcel_store.addParcel', kind: 'method', evidence: 'declared' });
  });
});

describe('a rename pins the old stored name, which keeps binding in every language', () => {
  it('addParcel -> addShipment over fn add_parcel stays realized, and the brief says add_parcel', () => {
    const root = parcels({ language: 'rust', methods: CAMEL, storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\npub fn remove_parcel(parcel: String) {}\npub fn find_parcel(parcel: String) {}\n'] });
    const report = renameMethod('parcel_store', 'addParcel', 'addShipment');
    expect(report.pinnedSymbol).toBe('addParcel');
    const stored = readYamlFile(path.join(root, '.wai', 'specs', 'implementations', 'parcel_store_impl.yaml')) as { methods: { name: string; symbol?: string }[] };
    expect(stored.methods.find((m) => m.name === 'addShipment')?.symbol).toBe('addParcel');
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
    invalidateSpecCache();
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    expect(composeAgentBrief('parcel_store').instructions).toContain('contract method `addShipment` is `add_parcel` in this rust code');
  });

  it('the rename judges the new name in the project\'s casing, and the renamed method does not vote under its old name', () => {
    // Two snake_case names against two camelCase ones is a tie (camelCase) — but addParcel is the
    // method being renamed, so it does not vote: the project is snake_case for this rename.
    parcels({ language: 'typescript', methods: ['addParcel', 'find_parcel', 'remove_parcel', 'listParcels'] });
    expect(() => renameMethod('parcel_store', 'addParcel', 'addShipment')).toThrow(/method casing \(snake_case\)/);
    expect(renameMethod('parcel_store', 'addParcel', 'add_shipment').to).toBe('add_shipment');
  });
});

describe('reserved words are judged by the name the language\'s code writes', () => {
  it('Match is Rust\'s match (an escapable keyword: a notice), Self is Rust\'s self (refused)', () => {
    expect(reservedWordEscape('Match', 'method', 'rust')).toContain('r#match');
    expect(reservedWordProblem('Self', 'method', 'rust')).toContain('"self"');
  });

  it('lock is C#\'s Lock, no keyword at all', () => {
    expect(reservedWordProblem('lock', 'method', 'csharp')).toBeNull();
    expect(reservedWordEscape('lock', 'method', 'csharp')).toBeNull();
  });
});

describe('the brief\'s Types section names the rendered method names', () => {
  it('a Rust store\'s brief lists each contract method whose code name differs', () => {
    const root = parcels({ language: 'rust', methods: CAMEL, storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\n'] });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const brief = composeAgentBrief('parcel_store').instructions;
    expect(brief).toContain('## Types in rust');
    expect(brief).toContain('contract method `addParcel` is `add_parcel` in this rust code');
    expect(brief).toContain('contract method `findParcel` is `find_parcel` in this rust code');
  });
});
