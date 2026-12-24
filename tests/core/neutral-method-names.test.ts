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
  codeNameIn,
  methodCasingFor,
  methodCodeName,
  methodCodeNames,
  nameWords,
  siblingNamesOf,
  ownContractMethodNames,
  ownTypeMethodNames,
  reservedWordEscape,
  reservedWordProblem,
} from '../../src/models/index.js';
import { methodCasingOf } from '../../src/core/rules/method-casing.js';
import { contractMethodsByCodeName } from '../../src/core/rules/read-model.js';
import { writeSpec, deleteSpec, updateSpecGated } from '../../src/core/authoring.js';
import * as sourceAnalysis from '../../src/core/source-analysis.js';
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
  /** The dispatcher's one method (default route). */
  dispatcherMethod?: string;
  /** Conformance test roots. */
  testRoots?: string[];
}

/** A small parcels project: a Store holding parcels and a dispatcher that calls its first method. */
function parcels(tree: Tree): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-neutral-names-')));
  dirs.push(root);
  const specs = path.join(root, '.wai', 'specs');
  const write = (rel: string, content: object): void => writeYamlFile(path.join(specs, ...rel.split('/')), content);
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', name: 'parcels', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: { ...(tree.naming ? { naming: tree.naming } : {}), ...(tree.testRoots ? { conformance: { testRoots: tree.testRoots } } : {}) }, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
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
    methods: [{ name: tree.dispatcherMethod ?? 'route', description: 'd', params: [{ name: 'parcel', type: 'string' }], returns: 'void' }],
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
      methods: [{ name: tree.dispatcherMethod ?? 'route', narrative: [{ stepNumber: 1, type: 'call', description: 'Store it.', targetComponent: 'parcel_store', targetMethod: tree.methods[0] }] }],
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
    // Outside a run: exactly the methods the caller's skip names (what the extension point declares) do not vote.
    expect(ownContractMethodNames([
      { id: 'icarrier', methods: [{ name: 'book_parcel' }, { name: 'quote_parcel' }, { name: 'trackParcel' }], implements: ['shipping::carrier'] },
      { id: 'iledger', methods: [{ name: 'postEntry' }] },
    ], (contract, method) => contract.id === 'icarrier' && method !== 'trackParcel')).toEqual(['trackParcel', 'postEntry']);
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

  it('type methods vote: a project whose multi-word methods live on its types keeps their casing', () => {
    const root = parcels({ language: 'typescript', methods: ['add', 'find'] });
    writeYamlFile(path.join(root, '.wai', 'specs', 'types', 'parcel_label.yaml'), {
      kind: 'value-object', id: 'parcel_label', name: 'ParcelLabel', description: 'A printed parcel label.', subsystem: 'parcels',
      fields: [{ name: 'text', type: 'string', description: 'd' }],
      methods: ['to_text', 'parse_label', 'with_barcode'].map((name) => ({ name, description: 'd', params: [], returns: 'string' })),
      createdAt: now, updatedAt: now,
    });
    // Only the types hold multi-word names, so their snake_case decides; nothing is reported.
    expect(findings('NAMING_CONVENTION_VIOLATION')).toEqual([]);
    // Another project's type does not vote.
    expect(ownTypeMethodNames([{ id: 'parcel_label', methods: [{ name: 'to_text' }] }, { id: 'ext::label', methods: [{ name: 'fromText' }] }])).toEqual(['to_text']);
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

// ---------------------------------------------------------------------------
// Fix round: siblings decide clashes, Go accepts camelCase, renderings
// round-trip, one voter set, briefs in every language.
// ---------------------------------------------------------------------------

describe('siblings decide clashes (naming_rule_config.methodCodeNames)', () => {
  it('(a, b) Rust addParcel beside add_parcel: each keeps its own stored name, add_parcel binds the sibling stored under it', () => {
    expect(methodCodeNames('addParcel', undefined, 'rust')).toEqual(['add_parcel', 'addParcel']);
    expect(methodCodeNames('addParcel', undefined, 'rust', ['add_parcel'])).toEqual(['addParcel']);
    expect(methodCodeNames('add_parcel', undefined, 'rust', ['addParcel'])).toEqual(['add_parcel']);
  });

  it('(b, d) Go addParcel beside add_parcel: AddParcel binds neither, add_parcel loses its camelCase rendering', () => {
    expect(methodCodeNames('addParcel', undefined, 'go', ['add_parcel'])).toEqual(['addParcel']);
    expect(methodCodeNames('add_parcel', undefined, 'go', ['addParcel'])).toEqual(['add_parcel']);
  });

  it('(c, d) Rust addParcel beside AddParcel: the shared add_parcel is dropped by both', () => {
    expect(methodCodeNames('addParcel', undefined, 'rust', ['AddParcel'])).toEqual(['addParcel']);
    expect(methodCodeNames('AddParcel', undefined, 'rust', ['addParcel'])).toEqual(['AddParcel']);
  });

  it('(c) an entry that is no rendering of the own name goes when a sibling renders it', () => {
    // A pinned symbol load_all is no rendering of the stored name fetchAll; a sibling loadAll renders load_all in Rust.
    expect(methodCodeNames('fetchAll', 'load_all', 'rust', ['loadAll'])).toEqual(['fetch_all', 'fetchAll']);
  });

  it('a pin dropped by a new sibling goes whole, and the method falls back to its stored name\'s entries', () => {
    expect(methodCodeNames('addShipment', 'addParcel', 'rust')).toEqual(['add_parcel', 'addParcel']);
    expect(methodCodeNames('addShipment', 'addParcel', 'rust', ['addParcel'])).toEqual(['add_shipment', 'addShipment']);
    expect(methodCodeNames('addShipment', 'addParcel', 'go', ['addParcel'])).toEqual(['AddShipment', 'addShipment']);
  });

  it('the list is never empty: the own stored name as written always stays', () => {
    expect(methodCodeNames('ab', 'cd', 'go', ['cd', 'Ab', 'ab'])).toEqual(['ab']);
    expect(methodCodeNames('add_parcel', undefined, 'go', ['AddParcel', 'addParcel', 'add_parcel'])).toEqual(['add_parcel']);
  });

  it('a Rust store holding addParcel and add_parcel: fn add_parcel realizes add_parcel only', () => {
    parcels({ language: 'rust', methods: ['addParcel', 'add_parcel'], storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\n'] });
    const unrealized = findings('UNREALIZED_METHOD').map((f) => f.message);
    expect(unrealized.some((m) => m.includes('"addParcel"'))).toBe(true);
    expect(unrealized.some((m) => m.includes('"add_parcel"'))).toBe(false);
  });

  it('a pin dropped by a sibling no longer binds: the renamed method answers to its own stored name again', () => {
    parcels({
      language: 'rust', methods: ['addShipment', 'addParcel'], symbols: { addShipment: 'addParcel' },
      storeFile: ['src/parcels.rs', 'pub fn add_parcel(parcel: String) {}\n'],
    });
    const unrealized = findings('UNREALIZED_METHOD').map((f) => f.message);
    expect(unrealized.some((m) => m.includes('"addShipment"'))).toBe(true);
    // Its stored name's entries bind it: fn add_shipment realizes it, and addParcel keeps its own spelling.
    parcels({
      language: 'rust', methods: ['addShipment', 'addParcel'], symbols: { addShipment: 'addParcel' },
      storeFile: ['src/parcels.rs', 'pub fn add_shipment(parcel: String) {}\npub fn addParcel(parcel: String) {}\n'],
    });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });
});

describe('Go accepts the camelCase rendering, and the rendered name binds first', () => {
  it('Go entries: rendered, as written, camelCase', () => {
    expect(methodCodeNames('AddParcel', undefined, 'go')).toEqual(['AddParcel', 'addParcel']);
    expect(methodCodeNames('add_parcel', undefined, 'go')).toEqual(['AddParcel', 'add_parcel', 'addParcel']);
    expect(methodCodeNames('add_parcel', undefined, 'rust')).toEqual(['add_parcel']);
  });

  it('a file declaring Close and close binds Close', () => {
    expect(codeNameIn(methodCodeNames('close', undefined, 'go'), new Set(['close', 'Close']))).toBe('Close');
    expect(codeNameIn(methodCodeNames('Close', undefined, 'go'), new Set(['close', 'Close']))).toBe('Close');
  });

  it('a Go file writing a PascalCase-stored contract unexported (func addParcel) is realized', () => {
    parcels({ language: 'go', methods: ['AddParcel', 'RemoveParcel', 'FindParcel'], storeFile: ['src/parcels.go', 'package parcels\n\nfunc addParcel(parcel string) {}\nfunc removeParcel(parcel string) {}\nfunc findParcel(parcel string) {}\n'] });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });
});

describe('renderings split digits after a capital and keep edge underscores', () => {
  it('splits a digit after a capital with its capital, and round-trips', () => {
    expect(methodCodeName('toV7', undefined, 'rust')).toBe('to_v7');
    expect(methodCodeName('to_v7', undefined, 'typescript')).toBe('toV7');
    expect(methodCodeName('toU8', undefined, 'rust')).toBe('to_u8');
    expect(methodCodeName('to_u8', undefined, 'typescript')).toBe('toU8');
    expect(methodCodeName('getV2Config', undefined, 'rust')).toBe('get_v2_config');
    expect(methodCodeName('get_v2_config', undefined, 'typescript')).toBe('getV2Config');
    expect(methodCodeName('toUTF8', undefined, 'rust')).toBe('to_utf8');
    expect(methodCodeName('SHA256Hex', undefined, 'rust')).toBe('sha256_hex');
    expect(methodCodeName('sha256_hex', undefined, 'csharp')).toBe('Sha256Hex');
    expect(methodCodeName('parse2D', undefined, 'rust')).toBe('parse2_d');
    expect(methodCodeName('parse2_d', undefined, 'typescript')).toBe('parse2D');
    expect(nameWords('toV7')).toEqual(['to', 'V7']);
  });

  it('keeps leading and trailing underscores, and a run inside in snake_case', () => {
    expect(methodCodeName('class_', undefined, 'rust')).toBe('class_');
    expect(methodCodeName('self_', undefined, 'rust')).toBe('self_');
    expect(methodCodeName('__call__', undefined, 'python')).toBe('__call__');
    expect(methodCodeName('__call__', undefined, 'csharp')).toBe('__Call__');
    expect(methodCodeName('_privateThing', undefined, 'rust')).toBe('_private_thing');
    expect(methodCodeName('_private', undefined, 'go')).toBe('_Private');
    expect(methodCodeName('a__b', undefined, 'rust')).toBe('a__b');
  });

  it('judges reserved words on the rendering with its underscores kept', () => {
    expect(reservedWordProblem('class_', 'method', 'python')).toBeNull();
    expect(reservedWordProblem('class', 'method', 'python')).not.toBeNull();
    expect(reservedWordProblem('self_', 'method', 'rust')).toBeNull();
    expect(reservedWordProblem('self', 'method', 'rust')).not.toBeNull();
  });
});

describe('one voter set, and a name never votes for itself', () => {
  const contract = (id: string, names: string[]): Record<string, unknown> => ({
    id, name: id, description: 'd', component: 'parcel_store',
    methods: names.map((name) => ({ name, description: 'd', params: [{ name: 'parcel', type: 'string' }], returns: 'void' })),
  });
  /** A second contract on the dispatcher, written straight to its file. */
  const queue = (root: string, names: string[]): void => {
    writeYamlFile(path.join(root, '.wai', 'specs', 'interfaces', 'iparcel_queue.yaml'), { ...contract('iparcel_queue', names), component: 'parcel_dispatcher', createdAt: now, updatedAt: now });
    invalidateSpecCache();
  };
  const define = (spec: Record<string, unknown>) => writeSpec({ kind: 'interface', spec: spec as never, fields: ['id', 'name', 'description', 'component', 'methods'] });

  it('a new Rust project\'s first snake_case contract is accepted at define (its names decide)', () => {
    parcels({ language: 'rust', methods: ['add'] });
    expect(() => define(contract('iparcel_store', ['add', 'remove_parcel', 'find_parcel']))).not.toThrow();
  });

  it('one write never flips the casing: new snake_case names are judged by the camelCase the project holds', () => {
    const root = parcels({ language: 'typescript', methods: ['postParcel', 'closeParcel', 'openParcel'] });
    queue(root, ['send_receipt']);
    // Three camelCase and one snake_case: restating the queue with three more snake_case names would win the vote if they voted.
    expect(() => writeSpec({
      kind: 'interface',
      spec: { id: 'iparcel_queue', name: 'q', description: 'd', component: 'parcel_dispatcher', methods: ['send_receipt', 'queue_receipt', 'drop_receipt', 'list_receipt'].map((name) => ({ name, description: 'd', params: [], returns: 'void' })) } as never,
      fields: ['id', 'name', 'description', 'component', 'methods'],
    })).toThrow(/method casing \(camelCase\)/);
  });

  it('restating a contract keeps its stored names voting', () => {
    const root = parcels({ language: 'typescript', methods: ['postParcel', 'closeParcel'] });
    queue(root, ['send_receipt']);
    // The store's own stored names keep voting camelCase when it is restated with one more camelCase name.
    expect(() => define(contract('iparcel_store', ['postParcel', 'closeParcel', 'openParcel']))).not.toThrow();
  });

  it('the casing is counted once per project and naming config in a run', () => {
    let splits = 0;
    const counted = (text: string): string => ({ split: (sep: RegExp) => { splits += 1; return text.split(sep); }, toString: () => text }) as unknown as string;
    const interfaces = [
      { id: 'ia', component: 'a', methods: [{ name: counted('postEntry') }, { name: counted('closeBook') }] },
      { id: 'ib', component: 'b', methods: [{ name: 'get' }] },
    ];
    const ctx = {
      interfaces, implementations: [], types: [], subsystemIds: new Set(['books']),
      componentMap: new Map([['a', { id: 'a', subsystem: 'books' }], ['b', { id: 'b', subsystem: 'books' }]]),
      interfaceMap: new Map(interfaces.map((i) => [i.id, i])),
      projectOf: () => '', namingConfigFor: () => ({}), resolveSurfaceRef: () => ({ kind: 'unresolved' }),
    } as unknown as RuleContext;
    expect(methodCasingOf(ctx, 'ia')).toBe('camelCase');
    expect(methodCasingOf(ctx, 'ib')).toBe('camelCase');
    expect(methodCasingOf(ctx, 'a')).toBe('camelCase');
    expect(splits).toBe(2);
  });
});

describe('the code-name map puts stored names first (contractMethodsByCodeName)', () => {
  it('a stored add_parcel on one contract is never taken by a sibling contract\'s rendering', () => {
    const interfaces = [
      { id: 'ione', component: 'store', methods: [{ name: 'addParcel' }] },
      { id: 'itwo', component: 'store', methods: [{ name: 'add_parcel' }] },
    ];
    const implementations = [
      { id: 'one_impl', contract: 'ione', sourcePath: 'src/one.rs', methods: [{ name: 'addParcel' }] },
      { id: 'two_impl', contract: 'itwo', sourcePath: 'src/two.rs', methods: [{ name: 'add_parcel' }] },
    ];
    const ctx = {
      codeIndex: () => undefined,
      targetLanguageFor: () => 'rust',
      componentMap: new Map([['store', { id: 'store', subsystem: 's' }]]),
      interfacesByComponent: new Map([['store', interfaces]]),
      interfaceMap: new Map(interfaces.map((i) => [i.id, i])),
      implementationsByContract: new Map(implementations.map((i) => [i.contract, [i]])),
      interfaceMethodsOf: () => interfaces.flatMap((i) => i.methods),
    } as unknown as RuleContext;
    const map = contractMethodsByCodeName(ctx, 'store');
    expect(map.get('add_parcel')).toBe('add_parcel');
    expect(map.get('addParcel')).toBe('addParcel');
  });
});

describe('find references and the test search pass siblings', () => {
  it('a declared caller realized under its stored spelling that forwards to the target is confirmed (every caller name is tried)', () => {
    parcels({
      language: 'typescript', methods: SNAKE, dispatcherMethod: 'route_parcel',
      storeFile: ['src/store.ts', 'export function addParcel(parcel: string): void {}\nexport function removeParcel(parcel: string): void {}\nexport function findParcel(parcel: string): void {}\n'],
      dispatcherFile: ['src/dispatcher.ts', "export { addParcel as route_parcel } from './store.js';\n"],
    });
    const found = findReferences('parcel_store.add_parcel', false);
    const step = found.references.find((r) => r.kind === 'call-step' && r.fromSpec === 'parcel_dispatcher_impl');
    expect(step?.agreement).toBe('confirmed');
  });

  it('a stored name several removed contracts share keys the intersection of their siblings', () => {
    const root = parcels({ language: 'rust', methods: ['load', 'save'], testRoots: ['tests'] });
    // A second contract also holds load, beside get; its realization and the store's write a load function in Rust.
    writeYamlFile(path.join(root, '.wai', 'specs', 'interfaces', 'iparcel_dispatcher.yaml'), {
      id: 'iparcel_dispatcher', name: 'd', description: 'd', component: 'parcel_dispatcher', createdAt: now, updatedAt: now,
      methods: ['load', 'get'].map((name) => ({ name, description: 'd', params: [], returns: 'void' })),
    });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'load.test.ts'), 'it("x", () => { load(); save(); get(); });\n');
    invalidateSpecCache();
    const searched: Map<string, Set<string>>[] = [];
    const spy = vi.spyOn(sourceAnalysis, 'findTestsReferencing').mockImplementation((_m, _r, _t, _c, siblings) => { searched.push(new Map(siblings as Map<string, Set<string>>)); return []; });
    deleteSpec('subsystem', 'parcels', true, true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect([...(searched[0].get('load') ?? [])]).toEqual([]);
    expect([...(searched[0].get('save') ?? [])]).toEqual(['load']);
  });
});

describe('a rename pins the old stored name whenever code exists, even when the renderings agree', () => {
  it('addParcel -> AddParcel over a camelCase C# addParcel() is pinned and stays realized', () => {
    const root = parcels({
      language: 'csharp', methods: CAMEL, naming: { methods: '^[A-Za-z][a-zA-Z0-9]*$' },
      storeFile: ['src/Parcels.cs', 'public class ParcelStore {\n  public void addParcel(string parcel) {}\n  public void removeParcel(string parcel) {}\n  public void findParcel(string parcel) {}\n}\n'],
    });
    const report = renameMethod('parcel_store', 'addParcel', 'AddParcel');
    expect(report.pinnedSymbol).toBe('addParcel');
    const stored = readYamlFile(path.join(root, '.wai', 'specs', 'implementations', 'parcel_store_impl.yaml')) as { methods: { name: string; symbol?: string }[] };
    expect(stored.methods.find((m) => m.name === 'AddParcel')?.symbol).toBe('addParcel');
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });
});

describe('every language gets the method spellings in its brief', () => {
  it('a C# brief carries a Method names section', () => {
    const root = parcels({ language: 'csharp', methods: CAMEL, storeFile: ['src/Parcels.cs', 'public class ParcelStore {\n  public void AddParcel(string parcel) {}\n}\n'] });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const brief = composeAgentBrief('parcel_store').instructions;
    expect(brief).toContain('## Method names in csharp');
    expect(brief).toContain('contract method `addParcel` is `AddParcel` in this csharp code');
  });

  it('a Go brief carries it too, with the sibling-aware spelling', () => {
    const root = parcels({ language: 'go', methods: ['addParcel', 'add_parcel', 'findParcel'], storeFile: ['src/parcels.go', 'package parcels\n\nfunc FindParcel(parcel string) {}\n'] });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const brief = composeAgentBrief('parcel_store').instructions;
    expect(brief).toContain('## Method names in go');
    expect(brief).toContain('contract method `findParcel` is `FindParcel` in this go code');
    // AddParcel is a rendering both addParcel and add_parcel produce: neither is told to write it.
    expect(brief).not.toContain('is `AddParcel`');
  });

  it('no language known at all: no method-names section', () => {
    const root = parcels({ methods: CAMEL });
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const brief = composeAgentBrief('parcel_store').instructions;
    expect(brief).not.toContain('## Method names in');
    expect(brief).not.toContain('Contract method names are neutral');
  });
});

describe('the source analyzer\'s test search applies siblings', () => {
  it('a test naming add_parcel is add_parcel\'s, not its sibling addParcel\'s', () => {
    const root = parcels({ language: 'rust', methods: ['addParcel', 'add_parcel'] });
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'parcels.test.ts'), 'it("adds", () => { add_parcel(); });\n');
    const methods = [{ name: 'addParcel', sourcePath: 'src/parcels.rs' }, { name: 'add_parcel', sourcePath: 'src/parcels.rs' }];
    const without = sourceAnalysis.findTestsReferencing(methods, root, ['tests']).map((t) => t.method);
    expect(without).toEqual(['addParcel', 'add_parcel']);
    const siblings = new Map([['addParcel', new Set(['add_parcel'])], ['add_parcel', new Set(['addParcel'])]]);
    expect(sourceAnalysis.findTestsReferencing(methods, root, ['tests'], [], siblings).map((t) => t.method)).toEqual(['add_parcel']);
  });
});

describe('a symbol two methods share as written is a share, not a clash', () => {
  it('siblingNamesOf leaves out a sibling symbol equal to the own symbol as written, and only that', () => {
    const contract = [{ name: 'configure' }, { name: 'produce' }, { name: 'runProduce' }];
    expect([...siblingNamesOf('configure', contract, [{ name: 'configure', symbol: 'runProduce' }, { name: 'produce', symbol: 'runProduce' }])].sort())
      .toEqual(['produce', 'runProduce']); // the sibling's stored name runProduce stays
    expect([...siblingNamesOf('configure', contract.slice(0, 2), [{ name: 'configure', symbol: 'runProduce' }, { name: 'produce', symbol: 'run_produce' }])].sort())
      .toEqual(['produce', 'run_produce']); // only rendering-equal: stays and clashes
    expect(methodCodeNames('configure', 'runProduce', 'typescript', siblingNamesOf('configure', contract.slice(0, 2), [{ name: 'configure', symbol: 'runProduce' }, { name: 'produce', symbol: 'runProduce' }]))).toEqual(['runProduce']);
  });

  it('two methods realized by one function under one symbol are both realized', () => {
    parcels({
      language: 'typescript', methods: ['addParcel', 'removeParcel'], symbols: { addParcel: 'storeParcel', removeParcel: 'storeParcel' },
      storeFile: ['src/store.ts', 'export function storeParcel(parcel: string): void {}\n'],
    });
    expect(findings('UNREALIZED_METHOD')).toEqual([]);
  });
});

describe('siblings clash only within one file, and a stored name stays unless its symbol is safe', () => {
  const names = (method: string, symbol: string | undefined, contract: string[], rows: { name: string; symbol?: string; sourcePath?: string }[], defaultFile?: string) =>
    methodCodeNames(method, symbol, 'typescript', siblingNamesOf(method, contract.map((name) => ({ name })), rows, { defaultFile }));

  it('A stored bar pinned foo, B stored foo pinned x, C stored x: B\'s symbol is not safe, so A yields to bar', () => {
    const rows = [{ name: 'bar', symbol: 'foo' }, { name: 'foo', symbol: 'x' }, { name: 'x' }];
    expect([...siblingNamesOf('bar', [{ name: 'bar' }, { name: 'foo' }, { name: 'x' }], rows)].sort()).toEqual(['foo', 'x']);
    expect(names('bar', 'foo', ['bar', 'foo', 'x'], rows)).toEqual(['bar']);
  });

  it('executionShow pinned to show keeps it beside a sibling stored as show whose symbol show <id> no method holds', () => {
    const rows = [{ name: 'executionShow', symbol: 'show' }, { name: 'show', symbol: 'show <id>' }];
    expect([...siblingNamesOf('executionShow', [{ name: 'executionShow' }, { name: 'show' }], rows)]).toEqual(['show <id>']);
    expect(names('executionShow', 'show', ['executionShow', 'show'], rows)).toEqual(['show']);
  });

  it('localStatus pinned to runStatus in another file does not clash with the method stored as runStatus', () => {
    const rows = [{ name: 'localStatus', symbol: 'runStatus', sourcePath: 'src/commands/status.ts' }, { name: 'runStatus' }];
    expect(names('localStatus', 'runStatus', ['localStatus', 'runStatus'], rows, 'src/cli/runner.ts')).toEqual(['runStatus']);
    // In the same file it yields.
    expect(names('localStatus', 'runStatus', ['localStatus', 'runStatus'], [{ name: 'localStatus', symbol: 'runStatus' }, { name: 'runStatus' }], 'src/cli/runner.ts')).toEqual(['localStatus']);
  });

  it('a rename pin yields to a new method stored under it in the same file, and keeps binding beside one in another file', () => {
    expect(names('addShipment', 'addParcel', ['addShipment', 'addParcel'], [{ name: 'addShipment', symbol: 'addParcel' }, { name: 'addParcel' }], 'src/store.ts')).toEqual(['addShipment']);
    expect(names('addShipment', 'addParcel', ['addShipment', 'addParcel'], [{ name: 'addShipment', symbol: 'addParcel' }, { name: 'addParcel', sourcePath: 'src/other.ts' }], 'src/store.ts')).toEqual(['addParcel']);
  });

  it('a top-level command and a group subcommand pinned to one word share it', () => {
    const rows = [{ name: 'lock', symbol: 'lock' }, { name: 'hostLock', symbol: 'lock' }];
    expect(names('hostLock', 'lock', ['lock', 'hostLock'], rows)).toEqual(['lock']);
    expect(names('lock', 'lock', ['lock', 'hostLock'], rows)).toEqual(['lock']);
  });
});

describe('an update\'s test search reads a removed row\'s siblings from the file the stored spec named', () => {
  it('deleting the addParcel row of src/legacy.rs, beside add_parcel there, does not report the tests calling add_parcel', () => {
    const root = parcels({ language: 'rust', methods: ['addParcel', 'add_parcel'], testRoots: ['tests'] });
    writeYamlFile(path.join(root, '.wai', 'specs', 'implementations', 'parcel_store_impl.yaml'), {
      id: 'parcel_store_impl', name: 'impl', description: 'd', contract: 'iparcel_store', sourcePath: 'src/lib.rs', createdAt: now, updatedAt: now,
      methods: ['addParcel', 'add_parcel'].map((name) => ({ name, sourcePath: 'src/legacy.rs', narrative: [{ stepNumber: 1, type: 'local', description: 'Keep it.' }] })),
    });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'lib.rs'), 'pub mod legacy;\n');
    fs.writeFileSync(path.join(root, 'src', 'legacy.rs'), 'pub fn add_parcel(parcel: String) {}\n');
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'parcels.test.ts'), 'it("adds", () => { add_parcel(); });\n');
    // Enough other tests that one mention is no indiscriminate match.
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(root, 'tests', `other${i}.test.ts`), 'it("other", () => { route(); });\n');
    invalidateSpecCache();
    const report = updateSpecGated('implementation', 'parcel_store_impl', { methods: [{ name: 'addParcel', action: 'delete' }] });
    expect(report.changes.some((c) => c.path.includes('addParcel'))).toBe(true);
    // addParcel answers to addParcel alone in src/legacy.rs (add_parcel there is its sibling's): no test names it.
    expect((report.testsToRevisit ?? []).filter((t) => t.method === 'addParcel')).toEqual([]);
  });
});
