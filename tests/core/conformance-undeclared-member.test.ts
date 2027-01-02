import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCodeModel } from '../../src/core/source-analysis.js';
import type { ValidationIssue } from '../../src/core/validation.js';
import type { ImplementationSpec } from '../../src/models/index.js';
import { runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// A claimed call reached only through a member of ANOTHER component's class,
// one its contract does not declare, does not realize the claim: the function
// calls that component instead. The catalogue below is the shape an upgrade
// left behind: catalog_registry's addDownloads was folded into catalog_store in
// the design, the class kept its forwarding member, and the caller still calls
// it. The rule must accuse only when it is certain, so most of this file is
// layouts that make the claimed call and must stay silent.
// ---------------------------------------------------------------------------

type Step = [component: string, method: string];

interface Shop {
  /** The source files, by path. */
  files: Record<string, string>;
  /** The files of the store, the registry and the caller (default: one each). */
  at?: [store: string, registry: string, caller: string];
  /** The stereotype of catalog_registry (default Registry). */
  registryType?: 'Registry' | 'Orchestrator';
  /** What the caller's narrative claims (default: the store's addDownloads). */
  steps?: Step[];
  /** The caller's stereotype (default Orchestrator). */
  callerType?: 'Orchestrator' | 'Portal';
  /** A third component whose code is planned in the store's file. */
  plannedInStoreFile?: boolean;
  /** The class or object `record` is named to sit in (its exportedVia). */
  via?: string;
}

const RUNTIME = { invokedBy: { kind: 'runtime', caller: 'The composition root of the shop calls it at start and on every tick.' } };
const ENTRY = { transport: 'InProcess', invokedBy: { kind: 'entry', caller: 'The applications that link the shop as a library.' } };
const method = (name: string, effect: string) => ({ name, description: `${name} does its one thing.`, params: [{ name: 'id', type: 'string' }], returns: 'void', effect });

function shop(s: Shop): FixtureTree {
  const [store, registry, caller] = s.at ?? ['src/store.ts', 'src/registry.ts', 'src/counter.ts'];
  return {
    system: { name: 'Shop', vision: 'Sells things to people, one order at a time.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'catalog', description: 'The catalogue.' }],
    components: [
      { id: 'catalog_store', componentType: 'Store', description: 'Holds the entries.', durability: 'read-through' },
      { id: 'catalog_registry', componentType: s.registryType ?? 'Registry', description: 'Live entries.', dependsOn: ['catalog_store'], ...(s.registryType === 'Orchestrator' ? RUNTIME : {}) },
      ...(s.plannedInStoreFile ? [{ id: 'catalog_index', componentType: 'Index', description: 'Finds the entries by name.' }] : []),
      { id: 'download_counter', componentType: s.callerType ?? 'Orchestrator', description: 'Counts downloads.', dependsOn: ['catalog_store', 'catalog_registry'], ...(s.callerType === 'Portal' ? ENTRY : RUNTIME) },
    ],
    interfaces: [
      { id: 'icatalog_store', component: 'catalog_store', methods: [method('addDownloads', 'write')] },
      { id: 'icatalog_registry', component: 'catalog_registry', methods: [method('register', 'read')] },
      ...(s.plannedInStoreFile ? [{ id: 'icatalog_index', component: 'catalog_index', methods: [method('find', 'read')] }] : []),
      { id: 'idownload_counter', component: 'download_counter', methods: [method('record', 'write')] },
    ],
    implementations: [
      { id: 'catalog_store_impl', contract: 'icatalog_store', sourcePath: store, methods: [{ name: 'addDownloads' }] },
      { id: 'catalog_registry_impl', contract: 'icatalog_registry', sourcePath: registry, methods: [{ name: 'register' }] },
      ...(s.plannedInStoreFile ? [{ id: 'catalog_index_impl', contract: 'icatalog_index', sourcePath: store, methods: [{ name: 'find' }] }] : []),
      {
        id: 'download_counter_impl', contract: 'idownload_counter', sourcePath: caller,
        methods: [{
          name: 'record',
          ...(s.via ? { exportedVia: s.via } : {}),
          narrative: [
            ...(s.steps ?? [['catalog_store', 'addDownloads']]).map(([targetComponent, targetMethod], i) => (
              { stepNumber: i + 1, type: 'call', description: 'Call it.', targetComponent, targetMethod })),
            { stepNumber: 9, type: 'return', description: 'Done.', outcome: 'success' },
          ],
        }],
      },
    ],
    files: s.files,
  } as unknown as FixtureTree;
}

/** What the rule says about the caller, its own findings alone. */
function judge(s: Shop): ValidationIssue[] {
  return runRuleFixture({ code: 'CALL_STEP_UNREALIZED', expectFire: false, scenario: 'A shop whose download counter claims a call on its catalogue store.', reason: 'read by the test', tree: shop(s) } as never)
    .issues.filter((i) => i.specId === 'download_counter_impl' && /^(CALL_|UNDECLARED_)/.test(i.code));
}
const said = (issues: ValidationIssue[]): string => issues.map((i) => `${i.code}: ${i.message}`).join('\n');

// ---- the code ---------------------------------------------------------------

const lines = (...text: string[]): string => `${text.join('\n')}\n`;
const IMPORT_STORE = "import type { CatalogStore } from './store.js';";
const IMPORT_REGISTRY = "import type { CatalogRegistry } from './registry.js';";
const STORE = lines('export class CatalogStore {', '  addDownloads(id: string): void { void id; }', '}');
/** The registry with one undeclared member that forwards to the store. */
const registryWith = (member: string): string => lines(
  IMPORT_STORE,
  'export class CatalogRegistry {',
  '  constructor(private readonly store: CatalogStore) {}',
  '  register(id: string): void { void id; }',
  `  ${member}(id: string): void { this.store.addDownloads(id); }`,
  '}',
);
const SAME_NAME = registryWith('addDownloads');
const OTHER_NAME = registryWith('warm');
/** The caller: its helpers above it, its collaborators and the body of `record`. */
const counter = (o: { head?: string[]; takes: string; body: string[]; members?: string[] }): string => lines(
  IMPORT_STORE, IMPORT_REGISTRY, ...(o.head ?? []),
  'export class DownloadCounter {',
  `  constructor(${o.takes}) {}`,
  '  record(id: string): void {',
  ...o.body.map((l) => `    ${l}`),
  '  }',
  ...(o.members ?? []),
  '}',
);
const files = (registry: string, caller: string, more: Record<string, string> = {}): Record<string, string> =>
  ({ 'src/store.ts': STORE, 'src/registry.ts': registry, 'src/counter.ts': caller, ...more });

const REGISTRY = 'private readonly catalog: CatalogRegistry';
const BOTH = 'private readonly store: CatalogStore, private readonly catalog: CatalogRegistry';
const BATCH = ['class Batch {', '  constructor(private readonly store: CatalogStore) {}', '  flush(id: string): void { this.store.addDownloads(id); }', '}'];

describe('a claimed call made on another component\'s undeclared member is reported, naming the member', () => {
  const NAMED = '`CatalogRegistry.addDownloads` of catalog_registry, whose contract does not declare it';
  const reported: Record<string, { shop: Shop; names: string }> = {
    'one class per file, the member under the claimed name': {
      shop: { files: files(SAME_NAME, counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);'] })) }, names: NAMED,
    },
    'the registry held in a local alias': {
      shop: { files: files(SAME_NAME, counter({ takes: REGISTRY, body: ['const catalog = this.catalog;', 'catalog.addDownloads(id);'] })) }, names: NAMED,
    },
    'an optional call written over two lines': {
      shop: { files: files(SAME_NAME, counter({ takes: 'private readonly deps: { catalog?: CatalogRegistry }', body: ['this.deps.catalog', '  ?.addDownloads(id);'] })) }, names: NAMED,
    },
    'a chain written over several lines': {
      shop: { files: files(SAME_NAME, counter({ takes: 'private readonly deps: { live: { catalog: CatalogRegistry } }', body: ['this.deps', '  .live', '  .catalog', '  .addDownloads(id);'] })) }, names: NAMED,
    },
    'the member picked by a string key': {
      shop: { files: files(SAME_NAME, counter({ takes: REGISTRY, body: ["this.catalog['addDownloads'](id);"] })) }, names: NAMED,
    },
    'the call written twice, both on the member': {
      shop: { files: files(SAME_NAME, counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);', 'this.catalog.addDownloads(id);'] })) }, names: NAMED,
    },
    'the member overriding the store\'s own, on a registry that extends the store': {
      shop: {
        files: files(lines(
          "import { CatalogStore } from './store.js';",
          'export class CatalogRegistry extends CatalogStore {',
          '  register(id: string): void { void id; }',
          '  override addDownloads(id: string): void { super.addDownloads(id); }',
          '}',
        ), counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);'] })),
      },
      names: NAMED,
    },
    'an Orchestrator\'s member under the claimed name': {
      shop: { registryType: 'Orchestrator', files: files(SAME_NAME, counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);'] })) }, names: NAMED,
    },
    'the member under a name of its own, behind the port the class implements': {
      shop: {
        steps: [['catalog_registry', 'register'], ['catalog_store', 'addDownloads']],
        files: files(
          OTHER_NAME.replace('export class CatalogRegistry {', "import type { CatalogPort } from './ports.js';\nexport class CatalogRegistry implements CatalogPort {"),
          lines("import type { CatalogPort } from './ports.js';", 'export class DownloadCounter {', '  constructor(private readonly catalog: CatalogPort) {}', '  record(id: string): void {', '    this.catalog.register(id);', '    this.catalog.warm(id);', '  }', '}'),
          { 'src/ports.ts': 'export interface CatalogPort { register(id: string): void; warm(id: string): void }\n' },
        ),
      },
      names: '`CatalogRegistry.warm` of catalog_registry, whose contract does not declare it',
    },
    'the store\'s own undeclared wrapper around the claimed method': {
      shop: {
        files: {
          ...files(OTHER_NAME, counter({ takes: 'private readonly store: CatalogStore', body: ['this.store.addDownloadsSafely(id);'] })),
          'src/store.ts': lines('export class CatalogStore {', '  addDownloads(id: string): void { void id; }', '  addDownloadsSafely(id: string): void { this.addDownloads(id); }', '}'),
        },
      },
      names: '`CatalogStore.addDownloadsSafely` of catalog_store, whose contract does not declare it',
    },
    'object literals in the place of the classes': {
      shop: {
        files: {
          'src/store.ts': lines('export const catalogStore = {', '  addDownloads(id: string): void { void id; },', '};'),
          'src/registry.ts': lines("import { catalogStore } from './store.js';", 'export const catalogRegistry = {', '  register(id: string): void { void id; },', '  addDownloads(id: string): void { catalogStore.addDownloads(id); },', '};'),
          'src/counter.ts': lines("import { catalogRegistry } from './registry.js';", 'export class DownloadCounter {', '  record(id: string): void { catalogRegistry.addDownloads(id); }', '}'),
        },
      },
      names: '`catalogRegistry.addDownloads` of catalog_registry, whose contract does not declare it',
    },
    'the same three files in plain JavaScript': {
      shop: {
        at: ['src/store.js', 'src/registry.js', 'src/counter.js'],
        files: {
          'src/store.js': lines('export class CatalogStore {', '  addDownloads(id) { void id; }', '}'),
          'src/registry.js': lines('export class CatalogRegistry {', "  /** @param {import('./store.js').CatalogStore} store */", '  constructor(store) { this.store = store; }', '  register(id) { void id; }', '  addDownloads(id) { this.store.addDownloads(id); }', '}'),
          'src/counter.js': lines("import { CatalogRegistry } from './registry.js';", "import { CatalogStore } from './store.js';", 'export class DownloadCounter {', '  constructor() { this.catalog = new CatalogRegistry(new CatalogStore()); }', '  record(id) { this.catalog.addDownloads(id); }', '}'),
        },
      },
      names: NAMED,
    },
  };
  for (const [layout, { shop: s, names }] of Object.entries(reported)) {
    it(layout, () => {
      const issues = judge(s);
      expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_STEP_UNREALIZED']);
      expect(issues[0].message).toContain('catalog_store.addDownloads (looked for "addDownloads"');
      expect(issues[0].message).toContain(names);
      expect(issues[0].message).not.toContain('sdd_rename_method');
    });
  }
});

describe('a claim nothing realizes, where no member can be named', () => {
  const unnamed: Record<string, Shop> = {
    'an Orchestrator\'s member under another name: the walk stops there and nothing past it is read': {
      registryType: 'Orchestrator', files: files(OTHER_NAME, counter({ takes: REGISTRY, body: ['this.catalog.warm(id);'] })),
    },
    'the same, the Orchestrator and the store in one file': {
      registryType: 'Orchestrator', at: ['src/catalog.ts', 'src/catalog.ts', 'src/counter.ts'],
      files: {
        'src/catalog.ts': STORE + OTHER_NAME.replace(`${IMPORT_STORE}\n`, ''),
        'src/counter.ts': lines("import type { CatalogRegistry } from './catalog.js';", 'export class DownloadCounter {', `  constructor(${REGISTRY}) {}`, '  record(id: string): void { this.catalog.warm(id); }', '}'),
      },
    },
    'a data component\'s method renamed in the code alone': {
      files: {
        ...files(OTHER_NAME, counter({ takes: 'private readonly store: CatalogStore', body: ['this.store.countDownload(id);'] })),
        'src/store.ts': lines('export class CatalogStore {', '  addDownloads(id: string): void { void id; }', '  countDownload(id: string): void { void id; }', '}'),
      },
    },
  };
  for (const [layout, s] of Object.entries(unnamed)) {
    it(layout, () => {
      const issues = judge(s);
      expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_STEP_UNREALIZED']);
      expect(issues[0].message).not.toContain('does not declare it');
    });
  }

  it('an Orchestrator\'s own method renamed in the code alone keeps its answer: the rename to follow', () => {
    const issues = judge({ registryType: 'Orchestrator', steps: [['catalog_registry', 'register']], files: files(OTHER_NAME, counter({ takes: REGISTRY, body: ['this.catalog.warm(id);'] })) });
    expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_STEP_UNREALIZED']);
    expect(issues[0].message).toContain('the function calls "warm" on catalog_registry\'s code instead');
    expect(issues[0].message).toContain('sdd_rename_method');
  });
});

describe('code that makes the claimed call is never reported, whatever undeclared members it calls beside it', () => {
  const silent: Record<string, Shop> = {
    'the call in the method\'s own body': {
      files: files(OTHER_NAME, counter({ takes: BOTH, body: ['this.catalog.warm(id);', 'this.store.addDownloads(id);'] })),
    },
    'both collaborators taken out of one bag, both calls on one line': {
      files: files(SAME_NAME, counter({ takes: 'private readonly deps: { catalog: CatalogRegistry; store: CatalogStore }', body: ['const { catalog, store } = this.deps; catalog.addDownloads(id); store.addDownloads(id);'] })),
    },
    'the call in a helper class of the same file': {
      files: files(OTHER_NAME, counter({ head: BATCH, takes: BOTH, body: ['this.catalog.warm(id);', 'const batch = new Batch(this.store);', 'batch.flush(id);'] })),
    },
    'a helper class whose field has the name of the caller\'s, on one line': {
      files: files(SAME_NAME, counter({
        head: ['class Batch {', '  constructor(private readonly catalog: CatalogStore) {}', '  flush(id: string): void { this.catalog.addDownloads(id); }', '}'],
        takes: BOTH, body: ['this.catalog.addDownloads(id); const batch = new Batch(this.store); batch.flush(id);'],
      })),
    },
    'one helper method calling both, on one line': {
      files: files(SAME_NAME, counter({
        head: ['class Pair {', '  constructor(private readonly live: CatalogRegistry, private readonly catalog: CatalogStore) {}', '  flush(id: string): void { this.live.addDownloads(id); this.catalog.addDownloads(id); }', '}'],
        takes: 'private readonly pair: Pair', body: ['this.pair.flush(id);'],
      })),
    },
    'a private method of a helper class': {
      files: files(SAME_NAME, counter({
        head: ['class Batch {', '  constructor(private readonly store: CatalogStore) {}', '  flush(id: string): void { this.write(id); }', '  private write(id: string): void { this.store.addDownloads(id); }', '}'],
        takes: BOTH, body: ['this.catalog.addDownloads(id);', 'const batch = new Batch(this.store);', 'batch.flush(id);'],
      })),
    },
    'a static helper': {
      files: files(SAME_NAME, counter({ head: ['class Flush { static all(store: CatalogStore, id: string): void { store.addDownloads(id); } }'], takes: BOTH, body: ['this.catalog.addDownloads(id);', 'Flush.all(this.store, id);'] })),
    },
    'an object of helper functions': {
      files: files(OTHER_NAME, counter({ head: ['const steps = {', '  count(store: CatalogStore, id: string): void { store.addDownloads(id); },', '};'], takes: BOTH, body: ['this.catalog.warm(id);', 'steps.count(this.store, id);'] })),
    },
    'a local arrow function': {
      files: files(SAME_NAME, counter({ takes: BOTH, body: ['const flush = (x: string): void => { this.store.addDownloads(x); };', 'this.catalog.addDownloads(id);', 'flush(id);'] })),
    },
    'a helper that returns the function it is handed over as': {
      files: files(OTHER_NAME, counter({ head: ['const count = (store: CatalogStore) => (id: string): void => { store.addDownloads(id); };'], takes: BOTH, body: ['this.catalog.warm(id);', '[id].forEach(count(this.store));'] })),
    },
    'a module no component realizes, which also calls the member': {
      files: files(OTHER_NAME, counter({ head: ["import { flush } from './flush.js';"], takes: BOTH, body: ['this.catalog.warm(id);', 'flush(this.store, this.catalog, id);'] }), {
        'src/flush.ts': lines(IMPORT_STORE, IMPORT_REGISTRY, 'export function flush(store: CatalogStore, catalog: CatalogRegistry, id: string): void {', '  catalog.warm(id);', '  store.addDownloads(id);', '}'),
      }),
    },
    'a module function reached first through the member, then by the function itself': {
      files: {
        'src/store.ts': STORE,
        'src/flush.ts': lines(IMPORT_STORE, 'export function flushRows(store: CatalogStore, id: string): void { store.addDownloads(id); }'),
        'src/registry.ts': lines(IMPORT_STORE, "import { flushRows } from './flush.js';", 'export class CatalogRegistry {', '  constructor(private readonly store: CatalogStore) {}', '  register(id: string): void { void id; }', '  warm(id: string): void { flushRows(this.store, id); }', '}'),
        'src/later.ts': lines(IMPORT_STORE, "import { flushRows } from './flush.js';", 'export function flushLater(store: CatalogStore, id: string): void { flushAtLast(store, id); }', 'function flushAtLast(store: CatalogStore, id: string): void { flushRows(store, id); }'),
        'src/counter.ts': counter({ head: ["import { flushLater } from './later.js';"], takes: BOTH, body: ['this.catalog.warm(id);', 'flushLater(this.store, id);'] }),
      },
    },
    'the call in a callback handed to an undeclared member': {
      files: files(
        lines('export class CatalogRegistry {', '  register(id: string): void { void id; }', '  locked(run: () => void): void { run(); }', '}'),
        counter({ takes: BOTH, body: ['this.catalog.locked(() => this.store.addDownloads(id));'] }),
      ),
    },
    'the claimed method itself handed to an undeclared member': {
      files: files(
        lines('export class CatalogRegistry {', '  register(id: string): void { void id; }', "  each(use: (id: string) => void): void { use('a'); }", '}'),
        counter({ takes: BOTH, body: ['this.catalog.each(this.store.addDownloads.bind(this.store));'] }),
      ),
    },
    'the store handed out by an undeclared member': {
      files: files(
        lines(IMPORT_STORE, 'export class CatalogRegistry {', '  constructor(private readonly inner: CatalogStore) {}', '  register(id: string): void { void id; }', '  store(): CatalogStore { return this.inner; }', '}'),
        counter({ takes: REGISTRY, body: ['this.catalog.store().addDownloads(id);'] }),
      ),
    },
    'a chain of two calls of one name, the second on the store the member answers': {
      files: files(
        lines(IMPORT_STORE, 'export class CatalogRegistry {', '  constructor(private readonly store: CatalogStore) {}', '  register(id: string): void { void id; }', '  addDownloads(id: string): CatalogStore { void id; return this.store; }', '}'),
        counter({ takes: REGISTRY, body: ['this.catalog', '  .addDownloads(id)', '  .addDownloads(id);'] }),
      ),
    },
    'the store opened by its own undeclared static method': {
      files: {
        ...files(OTHER_NAME, lines("import { CatalogStore } from './store.js';", 'export class DownloadCounter {', '  record(id: string): void { CatalogStore.open().addDownloads(id); }', '}')),
        'src/store.ts': lines('export class CatalogStore {', '  static open(): CatalogStore { return new CatalogStore(); }', '  addDownloads(id: string): void { void id; }', '}'),
      },
    },
    'a port both classes satisfy': {
      files: files(SAME_NAME, lines('export interface Downloads { addDownloads(id: string): void }', 'export class DownloadCounter {', '  constructor(private readonly catalog: Downloads) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}')),
    },
    'one class that realizes both components, beside a cache with the same member': {
      at: ['src/catalog.ts', 'src/catalog.ts', 'src/counter.ts'],
      files: {
        'src/catalog.ts': lines(
          'export class Catalog {', '  addDownloads(id: string): void { void id; }', '  register(id: string): void { void id; }', '}',
          'export class CachedDownloads {', '  constructor(private readonly inner: Catalog) {}', '  addDownloads(id: string): void { this.inner.addDownloads(id); }', '}',
        ),
        'src/counter.ts': lines("import type { Catalog } from './catalog.js';", 'export class DownloadCounter {', '  constructor(private readonly catalog: Catalog) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}'),
      },
    },
    'two classes in one file, the claimed method delegating to a module function of its name': {
      at: ['src/stores.ts', 'src/stores.ts', 'src/counter.ts'],
      files: {
        'src/stores.ts': lines(
          'function addDownloads(id: string): void { void id; }',
          'export class CatalogRegistry {', '  register(id: string): void { void id; }', '}',
          'export class CatalogStore {', '  register(id: string): void { void id; }', '  addDownloads(id: string): void { addDownloads(id); }', '}',
        ),
        'src/counter.ts': lines("import type { CatalogStore } from './stores.js';", 'export class DownloadCounter {', '  constructor(private readonly catalog: CatalogStore) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}'),
      },
    },
    'a store whose file also holds the planned code of a third component': {
      plannedInStoreFile: true,
      files: files(OTHER_NAME, counter({ takes: 'private readonly store: CatalogStore', body: ['this.store.addDownloads(id);'] })),
    },
  };
  for (const [layout, s] of Object.entries(silent)) {
    it(layout, () => {
      const issues = judge(s);
      expect(issues, said(issues)).toEqual([]);
    });
  }
});

describe('the accepted limits: read as unowned code, never accused', () => {
  const accepted: Record<string, Shop> = {
    'the member written in the calling method\'s own file': {
      at: ['src/store.ts', 'src/counter.ts', 'src/counter.ts'],
      files: {
        'src/store.ts': STORE,
        'src/counter.ts': SAME_NAME + lines('export class DownloadCounter {', `  constructor(${REGISTRY}) {}`, '  record(id: string): void { this.catalog.addDownloads(id); }', '}'),
      },
    },
    'the member of a data component in a file two components share': {
      at: ['src/catalog.ts', 'src/catalog.ts', 'src/counter.ts'],
      files: {
        'src/catalog.ts': STORE + OTHER_NAME.replace(`${IMPORT_STORE}\n`, ''),
        'src/counter.ts': lines("import type { CatalogRegistry } from './catalog.js';", 'export class DownloadCounter {', `  constructor(${REGISTRY}) {}`, '  record(id: string): void { this.catalog.warm(id); }', '}'),
      },
    },
    'the member inherited from a base class in a file no component realizes': {
      files: {
        'src/store.ts': STORE,
        'src/base.ts': lines(IMPORT_STORE, 'export class Base {', '  constructor(protected readonly store: CatalogStore) {}', '  addDownloads(id: string): void { this.store.addDownloads(id); }', '}'),
        'src/registry.ts': lines("import { Base } from './base.js';", 'export class CatalogRegistry extends Base {', '  register(id: string): void { void id; }', '}'),
        'src/counter.ts': counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);'] }),
      },
    },
    'the member inherited from a base class in the registry\'s own file': {
      files: files(
        lines(IMPORT_STORE, 'class Base {', '  constructor(protected readonly store: CatalogStore) {}', '  addDownloads(id: string): void { this.store.addDownloads(id); }', '}', 'export class CatalogRegistry extends Base {', '  register(id: string): void { void id; }', '}'),
        counter({ takes: REGISTRY, body: ['this.catalog.addDownloads(id);'] }),
      ),
    },
    'a helper class of the registry\'s file that holds none of its modelled methods': {
      files: files(
        lines(IMPORT_STORE, 'export class CatalogRegistry {', '  register(id: string): void { void id; }', '}', 'export class RegistryWriter {', '  constructor(private readonly store: CatalogStore) {}', '  addDownloads(id: string): void { this.store.addDownloads(id); }', '}'),
        lines("import type { RegistryWriter } from './registry.js';", 'export class DownloadCounter {', '  constructor(private readonly catalog: RegistryWriter) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}'),
      ),
    },
  };
  for (const [layout, s] of Object.entries(accepted)) {
    it(layout, () => {
      const issues = judge(s);
      expect(issues, said(issues)).toEqual([]);
    });
  }
});

describe('same-named functions of one file: a call any of them makes counts, except beside a method\'s own settled body', () => {
  /** A class whose `fn` calls addDownloads on a field of the given type: one shape, whatever the class. */
  const holder = (name: string, fn: string, type: string): string[] =>
    [`class ${name} {`, `  constructor(private readonly catalog: ${type}) {}`, `  ${fn}(id: string): void {`, '    this.catalog.addDownloads(id);', '  }', '}'];
  const ON_STORE = 'CatalogStore';
  const ON_REGISTRY = 'CatalogRegistry';
  const WITH_BATCH = `${REGISTRY}, private readonly batch: Batch`;
  const VIA = 'DownloadCounter';
  const caller = (o: Parameters<typeof counter>[0], below: string[] = []): Record<string, string> =>
    files(SAME_NAME, counter(o) + (below.length ? lines(...below) : ''));
  /** `record` as a module function, beside whatever else the file holds. */
  const asFunction = (call: string, beside: string[]): Record<string, string> => files(SAME_NAME, lines(
    IMPORT_STORE, IMPORT_REGISTRY, 'declare const store: CatalogStore;', 'declare const registry: CatalogRegistry;', ...beside,
    `export function record(id: string): void { ${call} }`,
  ));

  const LIVE = holder('Live', 'flush', ON_REGISTRY);
  const FLUSH = holder('Batch', 'flush', ON_STORE);
  const NAMESAKE = holder('Batch', 'record', ON_STORE);
  const OWN = ['this.catalog.addDownloads(id);'];
  const PUSH = ['  push(id: string): void { this.batch.record(id); }'];

  const made: Record<string, Shop> = {
    'helpers of two classes, the one on the store written first': {
      files: caller({ head: [...FLUSH, ...LIVE], takes: 'private readonly live: Live, private readonly batch: Batch', body: ['this.live.flush(id);', 'this.batch.flush(id);'] }),
    },
    'the same two, the one on the store written last': {
      files: caller({ head: [...LIVE, ...FLUSH], takes: 'private readonly live: Live, private readonly batch: Batch', body: ['this.live.flush(id);', 'this.batch.flush(id);'] }),
    },
    'the one on the store alone called, the other written after it': {
      files: caller({ head: [...FLUSH, ...LIVE], takes: 'private readonly batch: Batch', body: ['this.batch.flush(id);'] }),
    },
    'a helper of another name in the shape of the own body': {
      via: VIA, files: caller({ head: FLUSH, takes: WITH_BATCH, body: [...OWN, 'this.batch.flush(id);'] }),
    },
    'a helper class\'s method of the own body\'s name, called by it': {
      via: VIA, files: caller({ head: NAMESAKE, takes: WITH_BATCH, body: [...OWN, 'this.batch.record(id);'] }),
    },
    'the same, where nothing says which body the method is': {
      files: caller({ head: NAMESAKE, takes: WITH_BATCH, body: [...OWN, 'this.batch.record(id);'] }),
    },
    'the same, reached through another method of the class': {
      via: VIA, files: caller({ head: NAMESAKE, takes: WITH_BATCH, body: [...OWN, 'this.push(id);'], members: PUSH }),
    },
    'the same, reached through a module function': {
      via: VIA, files: caller({ head: [...NAMESAKE, 'declare const batch: Batch;', 'function flush(id: string): void { batch.record(id); }'], takes: REGISTRY, body: [...OWN, 'flush(id);'] }),
    },
    'a module function of the own body\'s name, called bare': {
      via: VIA, files: caller({ head: ['declare const catalog: CatalogStore;', 'function record(id: string): void { catalog.addDownloads(id); }'], takes: REGISTRY, body: [...OWN, 'record(id);'] }),
    },
    'the method of the base class it overrides': {
      via: VIA, files: files(SAME_NAME, lines(
        IMPORT_STORE, IMPORT_REGISTRY,
        'class Base {', '  constructor(protected readonly catalog: CatalogStore) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}',
        'export class DownloadCounter extends Base {', '  constructor(store: CatalogStore, private readonly live: CatalogRegistry) { super(store); }',
        '  override record(id: string): void {', '    this.live.addDownloads(id);', '    super.record(id);', '  }', '}',
      )),
    },
    'the own body itself, another class\'s method of its name on the registry': {
      via: VIA, files: caller({ head: holder('Preview', 'record', ON_REGISTRY), takes: 'private readonly catalog: CatalogStore', body: OWN }),
    },
    'a module function itself, a class\'s method of its name on the registry': {
      files: asFunction('store.addDownloads(id);', holder('Preview', 'record', ON_REGISTRY)),
    },
  };
  for (const [layout, s] of Object.entries(made)) {
    it(`silent: ${layout}`, () => {
      const issues = judge(s);
      expect(issues, said(issues)).toEqual([]);
    });
  }

  it('unjudged, never accused: one of two same-named helpers calls through a receiver typed any', () => {
    const issues = judge({ files: caller({ head: [...holder('Batch', 'flush', 'any'), ...LIVE], takes: 'private readonly live: Live, private readonly batch: Batch', body: ['this.live.flush(id);', 'this.batch.flush(id);'] }) });
    expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_ORIGIN_UNRESOLVED']);
  });

  const missed: Record<string, Shop> = {
    'the own body, a class above whose method of its name makes the call and is never called': {
      via: VIA, files: caller({ head: NAMESAKE, takes: REGISTRY, body: OWN }),
    },
    'the own body, such a class below': {
      via: VIA, files: caller({ takes: REGISTRY, body: OWN }, NAMESAKE),
    },
    'the own body and the namesake it calls, both on the registry': {
      via: VIA, files: caller({ head: holder('Batch', 'record', ON_REGISTRY), takes: WITH_BATCH, body: [...OWN, 'this.batch.record(id);'] }),
    },
    'a module function, a class whose method of its name makes the call and is never called': {
      files: asFunction('registry.addDownloads(id);', holder('Preview', 'record', ON_STORE)),
    },
    'two same-named helpers, both on the registry': {
      files: caller({ head: [...holder('Batch', 'flush', ON_REGISTRY), ...LIVE], takes: 'private readonly live: Live, private readonly batch: Batch', body: ['this.live.flush(id);', 'this.batch.flush(id);'] }),
    },
  };
  for (const [layout, s] of Object.entries(missed)) {
    it(`reported: ${layout}`, () => {
      const issues = judge(s);
      expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_STEP_UNREALIZED']);
      expect(issues[0].message).toContain('`CatalogRegistry.addDownloads` of catalog_registry');
    });
  }

  // What reading by name hides, in either order of the two classes.
  const RECURSE = [...OWN, "if (id !== '') this.record('');"];
  const hidden: Record<string, Shop> = {
    'the called helper is on the registry, its namesake on the store never called (written first)': {
      files: caller({ head: [...FLUSH, ...LIVE], takes: 'private readonly live: Live', body: ['this.live.flush(id);'] }),
    },
    'the same (written last)': {
      files: caller({ head: [...LIVE, ...FLUSH], takes: 'private readonly live: Live', body: ['this.live.flush(id);'] }),
    },
    'the own body is on the registry, and nothing says which of two bodies the method is': {
      files: caller({ head: NAMESAKE, takes: REGISTRY, body: OWN }),
    },
    'the own body calls itself, which is read by name as its namesake above is': {
      via: VIA, files: caller({ head: NAMESAKE, takes: REGISTRY, body: RECURSE }),
    },
    'the own body calls itself, the namesake below': {
      via: VIA, files: caller({ takes: REGISTRY, body: RECURSE }, NAMESAKE),
    },
  };
  for (const [layout, s] of Object.entries(hidden)) {
    it(`an accepted limit: ${layout}`, () => {
      const issues = judge(s);
      expect(issues, said(issues)).toEqual([]);
    });
  }
});

describe('a call the analysis cannot follow leaves the claim unjudged, never accused', () => {
  const unresolved: Record<string, Shop> = {
    'a receiver typed any beside the undeclared member, on one line': {
      files: files(SAME_NAME, counter({ takes: `${REGISTRY}, private readonly bag: any`, body: ['this.catalog.addDownloads(id); this.bag.addDownloads(id);'] })),
    },
    'a receiver typed any beside the undeclared member, on its own line': {
      files: files(SAME_NAME, counter({ takes: `${REGISTRY}, private readonly bag: any`, body: ['this.catalog.addDownloads(id);', 'this.bag.addDownloads(id);'] })),
    },
    'the member called under the claimed name through the port its class implements': {
      steps: [['catalog_registry', 'register'], ['catalog_store', 'addDownloads']],
      files: files(
        SAME_NAME.replace('export class CatalogRegistry {', "import type { CatalogPort } from './ports.js';\nexport class CatalogRegistry implements CatalogPort {"),
        lines("import type { CatalogPort } from './ports.js';", 'export class DownloadCounter {', '  constructor(private readonly catalog: CatalogPort) {}', '  record(id: string): void {', '    this.catalog.register(id);', '    this.catalog.addDownloads(id);', '  }', '}'),
        { 'src/ports.ts': 'export interface CatalogPort { register(id: string): void; addDownloads(id: string): void }\n' },
      ),
    },
    'one shape written twice in a helper, once on the registry and once on what is left of the union': {
      files: files(SAME_NAME, lines(
        "import { CatalogStore } from './store.js';", "import { CatalogRegistry } from './registry.js';",
        'class Batch {', '  constructor(private readonly target: CatalogRegistry | CatalogStore) {}', '  flush(id: string): void {', '    const t = this.target;', '    if (t instanceof CatalogRegistry) {', '      t.addDownloads(id);', '    } else {', '      t.addDownloads(id);', '    }', '  }', '}',
        'export class DownloadCounter {', '  constructor(private readonly store: CatalogStore) {}', '  record(id: string): void {', '    const batch = new Batch(this.store);', '    batch.flush(id);', '  }', '}',
      )),
    },
  };
  for (const [layout, s] of Object.entries(unresolved)) {
    it(layout, () => {
      const issues = judge(s);
      expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_ORIGIN_UNRESOLVED']);
    });
  }

  it('a port whose store is planned stays planned, though the old registry class satisfies it', () => {
    const issues = judge({
      files: {
        'src/registry.ts': lines('export class CatalogRegistry {', '  register(id: string): void { void id; }', '  addDownloads(id: string): void { void id; }', '}'),
        'src/counter.ts': lines('export interface Downloads { addDownloads(id: string): void }', 'export class DownloadCounter {', '  constructor(private readonly catalog: Downloads) {}', '  record(id: string): void { this.catalog.addDownloads(id); }', '}'),
      },
    });
    expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_TARGET_PLANNED']);
  });
});

describe('what a Portal calls on an Orchestrator\'s code is said once', () => {
  const portal = (o: Partial<Shop> & { files: Record<string, string> }): ValidationIssue[] =>
    judge({ callerType: 'Portal', registryType: 'Orchestrator', steps: [['catalog_registry', 'register'], ['catalog_store', 'addDownloads']], ...o });

  it('a member the missed claim names is not said again as an unnarrated write', () => {
    const issues = portal({ files: files(SAME_NAME, counter({ takes: REGISTRY, body: ['this.catalog.register(id);', 'this.catalog.addDownloads(id);'] })) });
    expect(issues.map((i) => i.code), said(issues)).toEqual(['CALL_STEP_UNREALIZED']);
    expect(issues[0].message).toContain('`CatalogRegistry.addDownloads` of catalog_registry');
  });

  it('a member no missed claim names is still said as one', () => {
    const issues = portal({ files: files(OTHER_NAME, counter({ takes: REGISTRY, body: ['this.catalog.register(id);', 'this.catalog.warm(id);'] })) });
    expect(issues.map((i) => i.code).sort(), said(issues)).toEqual(['CALL_STEP_UNREALIZED', 'UNDECLARED_WRITE_CALL']);
    expect(said(issues)).toContain('catalog_registry.warm');
  });
});

describe('the converse direction still reads what an undeclared member writes', () => {
  it('a data component\'s undeclared member that writes the store is the caller\'s unnarrated write', () => {
    const issues = judge({ steps: [['catalog_registry', 'register']], files: files(OTHER_NAME, counter({ takes: REGISTRY, body: ['this.catalog.register(id);', 'this.catalog.warm(id);'] })) });
    expect(issues.map((i) => i.code), said(issues)).toEqual(['UNDECLARED_WRITE_CALL']);
    expect(issues[0].message).toContain('catalog_store.addDownloads');
  });
});

describe('the two facts of one call name one line: where the invoked name starts', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows locks */ }
    }
  });

  /** The facts of one module, read at exact grade. */
  function factsOf(source: string) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-call-line-')));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'counter.ts'), source);
    const impl = { schemaVersion: '1.0.0', id: 'counter_impl', name: 'counter_impl', description: 'd', contract: 'icounter', status: 'complete', sourcePath: 'src/counter.ts', technologies: [], methods: [], createdAt: '', updatedAt: '' } as unknown as ImplementationSpec;
    return buildCodeModel([impl], [], root).files[0];
  }

  it('each call of a chain written over several lines, a bare call and a parenthesized receiver', () => {
    const facts = factsOf(lines(
      'class Rows { add(id: string): Rows { void id; return this; } }', // 1
      'function log(id: string): void { void id; }', // 2
      'export function record(rows: Rows, id: string): void {', // 3
      '  rows', // 4
      '    .add(id)', // 5
      '    // the second one', // 6
      '    .add(id);', // 7
      '  log(', // 8
      '    id,', // 9
      '  );', // 10
      '  (rows as Rows)', // 11
      '    .add(id);', // 12
      '}',
    ));
    const calls = (facts.resolvedCalls ?? []).filter((c) => c.enclosing === 'record' && !c.reference);
    expect(calls.map((c) => [c.name, c.line]).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([['add', 5], ['add', 7], ['log', 8], ['add', 12]]);
    // Every site's line is the line of one of its resolved calls.
    const sites = facts.functionCallSites?.record ?? [];
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      expect(calls.some((c) => c.name === site.name && c.line === site.line), JSON.stringify(site)).toBe(true);
    }
  });

  it('a call through a key takes the start of its expression, and a reference takes no line', () => {
    const facts = factsOf(lines(
      'const rows = { add(id: string): void { void id; } };',
      'export function record(ids: string[]): void {',
      '  rows[',
      "    'add'",
      "  ]('a');",
      '  ids.forEach(rows.add);',
      '}',
    ));
    const own = (facts.resolvedCalls ?? []).filter((c) => c.enclosing === 'record' && c.name === 'add');
    expect(own.map((c) => [c.reference === true, c.line])).toEqual([[false, 3], [true, undefined]]);
  });
});
