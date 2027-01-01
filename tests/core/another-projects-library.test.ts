import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { component, contract, implementation, isolateGlobals, projectYaml, subsystem, system, tempDir } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// 7.0.0 QA (stress seat): a consumer of a sibling project's library.
//  - A call into it that the narrative does not name passed `validate --ci`:
//    the converse direction read only this project's own components.
//  - `import * as ledger from 'ledger'`, the package itself, was accused of
//    reaching into the project's internals.
//  - A sim wiring the real modules through a file no spec names was called
//    unwired.
// ---------------------------------------------------------------------------

const cleanups: (() => void)[] = [];
let restoreGlobals: () => void = () => undefined;
beforeEach(() => { restoreGlobals = isolateGlobals(cleanups); });
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  restoreGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const put = (root: string, rel: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const verb = (name: string, effect: string) => ({
  name, description: `Handle the ${name}`, signature: `${name}(amount: number): void`, returns: 'void', effect,
  params: [{ name: 'amount', type: 'number', description: 'The amount' }],
});
const TSCONFIG = JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, types: [] }, include: ['src'] });

/** `ledger`, a library exporting post and check, built to dist, and `shop`, whose checkout links it as a package. */
function family(code: string, link: 'external' | 'member' = 'external', options: { declares?: boolean; twin?: boolean; dts?: Record<string, string>; ledgerSource?: string } = {}): string {
  const top = tempDir(cleanups, 'wairon-library-');
  const shop = path.join(top, 'shop');
  const ledger = link === 'member' ? path.join(shop, 'ledger') : path.join(top, 'ledger');
  projectYaml(ledger, { id: 'ledger', name: 'Ledger' });
  // With `twin`, a second exported component carries the verb `check` too, listed first.
  const exported = [...(options.twin ? ['audit-portal'] : []), 'ledger-portal'];
  system(ledger, 'Ledger', exported.map((id) => ({ from: 'books', component: id, audience: 'instance' })));
  subsystem(ledger, 'Ledger', 'books', { publicInterfaces: exported.map((id) => ({ details: `The ${id} surface`, component: id })) });
  if (options.twin) {
    component(ledger, 'books', 'audit-portal', 'Portal', [], { transport: 'InProcess' });
    contract(ledger, 'books', 'audit-portal', [verb('check', 'read'), verb('review', 'read')]);
    implementation(ledger, 'books', 'audit-portal', 'iaudit-portal', ['check', 'review'].map((name) => ({ name, sourcePath: 'src/audit.ts', narrative: [{ stepNumber: 1, description: 'Do it', type: 'local' }] })));
    put(ledger, 'src/audit.ts', 'export function check(amount: number): void { void amount; }\nexport function review(amount: number): void { void amount; }\n');
  }
  component(ledger, 'books', 'ledger-portal', 'Portal', [], { transport: 'InProcess' });
  contract(ledger, 'books', 'ledger-portal', [verb('post', 'write'), verb('check', 'read')]);
  implementation(ledger, 'books', 'ledger-portal', 'iledger-portal', ['post', 'check'].map((name) => ({ name, sourcePath: options.ledgerSource ?? 'src/ledger.ts', narrative: [{ stepNumber: 1, description: 'Do it', type: 'local' }] })));
  put(ledger, 'package.json', JSON.stringify({ name: 'ledger', version: '1.0.0', type: 'module', exports: { '.': { types: './dist/ledger.d.ts', default: './dist/ledger.js' } } }));
  put(ledger, 'src/ledger.ts', 'export function post(amount: number): void { void amount; }\nexport function check(amount: number): void { void amount; }\n');
  put(ledger, 'dist/ledger.d.ts', 'export interface Entry { post(amount: number): void }\nexport declare function post(amount: number): void;\nexport declare function check(amount: number): void;\nexport declare function wipe(): void;\nexport declare function open(): { post(amount: number): void };\n');
  // Another layout of its declarations, the entry first.
  if (options.dts) {
    fs.rmSync(path.join(ledger, 'dist', 'ledger.d.ts'));
    for (const [file, text] of Object.entries(options.dts)) put(ledger, `dist/${file}`, text);
    put(ledger, 'package.json', JSON.stringify({ name: 'ledger', version: '1.0.0', type: 'module', exports: { '.': { types: `./dist/${Object.keys(options.dts)[0]}`, default: './dist/ledger.js' } } }));
  }
  put(ledger, 'dist/ledger.js', 'export function post() {}\nexport function check() {}\n');

  projectYaml(shop, { id: 'shop', name: 'Shop', ...(link === 'member' ? { members: { ledger: 'ledger' } } : { externals: { ledger: { source: '../ledger' } } }) });
  system(shop, 'Shop');
  subsystem(shop, 'Shop', 'sales');
  component(shop, 'sales', 'checkout', 'Orchestrator', options.declares === false ? [] : ['ledger::ledger-portal']);
  contract(shop, 'sales', 'checkout', [verb('pay', 'write')]);
  implementation(shop, 'sales', 'checkout', 'icheckout', [{
    name: 'pay', sourcePath: 'src/checkout.ts',
    narrative: [{ stepNumber: 1, description: 'Check the amount', type: 'call', targetComponent: 'ledger::ledger-portal', targetMethod: 'check' }],
  }]);
  put(shop, 'package.json', JSON.stringify({ name: 'shop', version: '1.0.0', type: 'module' }));
  put(shop, 'tsconfig.json', TSCONFIG);
  put(shop, 'src/checkout.ts', code);
  fs.mkdirSync(path.join(shop, 'node_modules'));
  fs.symlinkSync(ledger, path.join(shop, 'node_modules', 'ledger'), 'junction');
  setProjectRoot(shop);
  invalidateSpecCache();
  return shop;
}
const issues = () => validateProject().issues.filter((i) => ['UNNARRATED_CALL', 'UNDECLARED_DEPENDENCY', 'CROSS_PROJECT_SOURCE_IMPORT', 'UNWIRED_INTEGRATION_SIM', 'CALL_STEP_UNREALIZED'].includes(i.code));
const checkout = (imports: string, port: string, body: string): string =>
  `${imports}\nexport class Checkout {\n  constructor(private readonly ledger: ${port}) {}\n  pay(amount: number): void {\n    ${body}\n  }\n}\n`;
const NAMED = "import type { check, post } from 'ledger';";
const NAMED_PORT = '{ check: typeof check; post: typeof post }';
const SPACE = "import type * as books from 'ledger';";

describe('a call into another project\'s library the narrative does not name', () => {
  /** What the notice says of calls no step names, apart from the one it gives of narrated steps. */
  const said = (): string[] => validateProject().issues.filter((i) => i.code === 'CALL_TARGET_UNJUDGED' && i.message.includes('that no narrative step')).map((i) => `${i.severity} ${i.message}`);

  it.each(['external', 'member'] as const)('is said as a notice (%s), naming where it lands and the verb of that name, and accuses nothing', (link) => {
    family(checkout(NAMED, NAMED_PORT, 'this.ledger.check(amount);\n    this.ledger.post(amount);'), link);
    expect(said()).toEqual([expect.stringMatching(/^notice .*`this\.ledger\.post\(…\)` lands in "dist\/ledger\.d\.ts" of project ".*ledger", under the name of ledger::ledger-portal\.post/)]);
    expect(issues()).toEqual([]);
  });

  it('is said through a namespace typing, a function imported directly and one under another local name', () => {
    family(checkout(SPACE, 'typeof books', 'this.ledger.check(amount);\n    this.ledger.post(amount);'));
    expect(said()).toHaveLength(1);
    family("import { check, post as book } from 'ledger';\nexport class Checkout {\n  pay(amount: number): void { check(amount); book(amount); }\n}\n");
    expect(said()).toHaveLength(1);
  });

  it('names each call as it is written, and one written twice once', () => {
    family("import { check, post, post as book } from 'ledger';\nexport class Checkout {\n  pay(amount: number): void { check(amount); post(amount); book(amount); book(amount); }\n}\n");
    expect(said()).toEqual([expect.stringMatching(/makes 2 call\(s\) .*`post\(…\)` lands in .*`book\(…\)` lands in /)]);
  });

  it('is said, and not judged, for a port that takes the library\'s methods over whole', () => {
    family(checkout(`${SPACE}\ninterface LedgerPort extends Pick<typeof books, 'check' | 'post'> {}`, 'LedgerPort', 'this.ledger.check(amount);\n    this.ledger.post(amount);'));
    expect(said()).toHaveLength(1);
    expect(issues()).toEqual([]);
  });

  it('is said where the design does not list that project at all', () => {
    family(checkout(NAMED, NAMED_PORT, 'this.ledger.check(amount);\n    this.ledger.post(amount);'), 'external', { declares: false });
    expect(said()).toEqual([expect.stringContaining('ledger::ledger-portal.post')]);
  });

  it('is only said for an interface a member\'s own source declares, though it lies inside the project root', () => {
    const shop = family("import type { check } from 'ledger';\nimport type { Book } from '../ledger/src/book.js';\nexport class Checkout {\n  constructor(private readonly ledger: { check: typeof check }, private readonly book: Book) {}\n  pay(amount: number): void {\n    this.ledger.check(amount);\n    this.book.check(amount);\n    this.book.post(amount);\n  }\n}\n", 'member');
    put(shop, 'ledger/src/book.ts', 'export interface Book { check(amount: number): void; post(amount: number): void }\n');
    invalidateSpecCache();
    expect(validateProject().issues.filter((i) => i.code === 'UNNARRATED_CALL')).toEqual([]);
    expect(said()).toHaveLength(1);
  });

  it('judges a call through a port this project declares, though the port takes its types from the library', () => {
    for (const link of ['external', 'member'] as const) {
      for (const [imports, post] of [['check, post', 'typeof post'], ['check, Entry', "Entry['post']"]]) {
        family(`import type { ${imports} } from 'ledger';\nexport interface LedgerPort { check: typeof check; post: ${post} }\nexport class Checkout {\n  constructor(private readonly ledger: LedgerPort) {}\n  pay(amount: number): void {\n    this.ledger.check(amount);\n    this.ledger.post(amount);\n  }\n}\n`, link);
        // The type Entry is not exported by that project's design: a finding of its own, about the import.
        expect(issues().filter((i) => i.code !== 'CROSS_PROJECT_SOURCE_IMPORT').map((i) => `${i.code} ${i.message}`), `${link} ${post}`).toEqual([expect.stringMatching(/^UNNARRATED_CALL .*ledger::ledger-portal\.post/)]);
        expect(said()).toEqual([]);
      }
    }
  });

  it('accuses no Store of a Portal that fits an interface a member declares, when the member is imported by its package', () => {
    const shop = family(checkout(NAMED, NAMED_PORT, 'this.ledger.check(amount);'), 'member', { dts: { 'ledger.d.ts': 'export interface Book { check(amount: number): void; post(amount: number): void }\nexport declare function post(amount: number): void;\nexport declare function check(amount: number): void;\n' } });
    component(shop, 'sales', 'book-store', 'Store');
    contract(shop, 'sales', 'book-store', [verb('check', 'read'), verb('post', 'write')]);
    implementation(shop, 'sales', 'book-store', 'ibook-store', ['check', 'post'].map((name) => ({ name, sourcePath: 'src/store.ts', narrative: [{ stepNumber: 1, description: 'Do it', type: 'local' }] })));
    put(shop, 'src/store.ts', 'export class BookStore {\n  check(amount: number): void { void amount; }\n  post(amount: number): void { void amount; }\n}\n');
    component(shop, 'sales', 'desk', 'Portal', ['ledger::ledger-portal'], { transport: 'InProcess' });
    contract(shop, 'sales', 'desk', [verb('sell', 'write')]);
    implementation(shop, 'sales', 'desk', 'idesk', [{ name: 'sell', sourcePath: 'src/desk.ts', narrative: [{ stepNumber: 1, description: 'Post it', type: 'call', targetComponent: 'ledger::ledger-portal', targetMethod: 'post' }] }]);
    put(shop, 'src/desk.ts', "import type { Book } from 'ledger';\nexport class Desk {\n  constructor(private readonly book: Book) {}\n  sell(amount: number): void {\n    this.book.post(amount);\n  }\n}\n");
    invalidateSpecCache();
    expect(validateProject().issues.filter((i) => ['PORTAL_WRITE_SHORTCUT_IN_CODE', 'PORTAL_CALL_UNRESOLVED', 'UNDECLARED_WRITE_CALL', 'UNNARRATED_CALL', 'UNDECLARED_DEPENDENCY'].includes(i.code)).map((i) => `${i.code} ${i.message}`)).toEqual([]);
  });

  it('still reports a write into this project\'s own component whose object takes only its types from the library', () => {
    for (const link of ['external', 'member'] as const) {
      const shop = family("import type { check } from 'ledger';\nimport { booksAdapter } from './books.js';\nexport class Checkout {\n  constructor(private readonly ledger: { check: typeof check }) {}\n  pay(amount: number): void {\n    this.ledger.check(amount);\n    booksAdapter.record(amount);\n  }\n}\n", link);
      component(shop, 'sales', 'books-adapter', 'Adapter');
      contract(shop, 'sales', 'books-adapter', [verb('record', 'write')]);
      implementation(shop, 'sales', 'books-adapter', 'ibooks-adapter', [{ name: 'record', sourcePath: 'src/books.ts', narrative: [{ stepNumber: 1, description: 'Do it', type: 'local' }] }]);
      put(shop, 'src/books.ts', "import type { post } from 'ledger';\nexport const booksAdapter: { record: typeof post } = { record(amount: number): void { void amount; } };\n");
      invalidateSpecCache();
      const reported = validateProject().issues.filter((i) => i.code === 'UNDECLARED_WRITE_CALL');
      expect(reported.map((i) => i.message)).toEqual([expect.stringContaining('books-adapter.record')]);
    }
  });

  it('still judges this project\'s own port as the target the claim goes through', () => {
    family("interface LedgerPort { check(amount: number): void; post(amount: number): void }\nexport class Checkout {\n  constructor(private readonly ledger: LedgerPort) {}\n  pay(amount: number): void {\n    this.ledger.check(amount);\n    this.ledger.post(amount);\n  }\n}\n");
    expect(validateProject().issues.filter((i) => i.code === 'UNNARRATED_CALL').map((i) => i.message)).toEqual([expect.stringContaining('ledger::ledger-portal.post')]);
  });

  it('is silent for this project\'s own Adapter forwarding the library\'s function, under its name or another', () => {
    for (const [verbName, exported] of [['check', 'export { check } from \'ledger\';'], ['record', "import { check } from 'ledger';\nexport const record: typeof check = (amount) => { check(amount); };"]]) {
      const shop = family(`import { ${verbName} } from './books.js';\nexport class Checkout {\n  pay(amount: number): void { ${verbName}(amount); }\n}\n`);
      component(shop, 'sales', 'books-adapter', 'Adapter', ['ledger::ledger-portal']);
      contract(shop, 'sales', 'books-adapter', [verb(verbName, 'read')]);
      implementation(shop, 'sales', 'books-adapter', 'ibooks-adapter', [{ name: verbName, sourcePath: 'src/books.ts', narrative: [{ stepNumber: 1, description: 'Check it', type: 'call', targetComponent: 'ledger::ledger-portal', targetMethod: 'check' }] }]);
      component(shop, 'sales', 'checkout', 'Orchestrator', ['books-adapter']);
      implementation(shop, 'sales', 'checkout', 'icheckout', [{ name: 'pay', sourcePath: 'src/checkout.ts', narrative: [{ stepNumber: 1, description: 'Check it', type: 'call', targetComponent: 'books-adapter', targetMethod: verbName }] }]);
      put(shop, 'src/books.ts', `${exported}\n`);
      invalidateSpecCache();
      expect(said()).toEqual([]);
      expect(issues()).toEqual([]);
    }
  });

  it('is silent for a verb the narrative names, whichever component carries it, and for a name no exported verb has', () => {
    family(checkout(NAMED, NAMED_PORT, 'this.ledger.check(amount);'), 'external', { twin: true });
    expect(said()).toEqual([]);
    family("import { check, open } from 'ledger';\nexport class Checkout {\n  pay(amount: number): void { check(amount); open(); }\n}\n");
    expect(said()).toEqual([]);
  });
});

describe('an import of another project\'s package', () => {
  it('is still reported for an object or a class that project does not export, taken off the namespace', () => {
    const dts = { 'ledger.d.ts': 'export declare function check(amount: number): void;\nexport declare class EntryStore { save(): void }\nexport declare const entries: EntryStore;\n' };
    for (const body of ['books.entries.save();', 'new books.EntryStore().save();', "books['entries'].save();"]) {
      family(`import * as books from 'ledger';\nexport class Checkout {\n  pay(amount: number): void { books.check(amount); ${body} }\n}\n`, 'external', { dts });
      expect(issues().map((i) => i.code)).toEqual(['CROSS_PROJECT_SOURCE_IMPORT']);
    }
  });

  it('is still reported for a function that project does not export, called through the namespace', () => {
    family("import * as books from 'ledger';\nexport class Checkout {\n  pay(amount: number): void { books.check(amount); books.wipe(); }\n}\n");
    const found = issues();
    expect(found.map((i) => i.code)).toEqual(['CROSS_PROJECT_SOURCE_IMPORT']);
    expect(found[0].message).toContain('"wipe"');
    expect(found[0].message).not.toContain('"check"');
  });

  it('may take the whole package, and is still reported for a module inside it', () => {
    family(checkout(SPACE, 'typeof books', 'this.ledger.check(amount);'));
    expect(issues()).toEqual([]);
    family(checkout("import type * as books from '../../ledger/src/ledger.js';", 'typeof books', 'this.ledger.check(amount);'));
    expect(issues().map((i) => i.code)).toEqual(['CROSS_PROJECT_SOURCE_IMPORT']);
  });
});

describe('a sim that wires through a file no spec names', () => {
  const project = (composition: string): void => {
    const root = tempDir(cleanups, 'wairon-sim-');
    projectYaml(root, { id: 'notes', name: 'Notes' });
    system(root, 'Notes');
    subsystem(root, 'Notes', 'core');
    component(root, 'core', 'note-store', 'Store');
    component(root, 'core', 'note-flow', 'Orchestrator', ['note-store']);
    contract(root, 'core', 'note-store', [verb('keep', 'write')]);
    contract(root, 'core', 'note-flow', [verb('add', 'write')]);
    implementation(root, 'core', 'note-store', 'inote-store', [{ name: 'keep', sourcePath: 'src/store.ts', narrative: [{ stepNumber: 1, description: 'Keep it', type: 'local' }] }]);
    implementation(root, 'core', 'note-flow', 'inote-flow', [{ name: 'add', sourcePath: 'src/flow.ts', narrative: [{ stepNumber: 1, description: 'Keep it', type: 'call', targetComponent: 'note-store', targetMethod: 'keep' }] }]);
    const impl = path.join(root, '.wai', 'specs', 'core', 'note-flow', '.implementation.yaml');
    fs.appendFileSync(impl, 'simPath: src/flow.test.ts\n');
    put(root, 'package.json', JSON.stringify({ name: 'notes', version: '1.0.0', type: 'module' }));
    put(root, 'tsconfig.json', TSCONFIG);
    put(root, 'src/store.ts', 'export class NoteStore {\n  keep(amount: number): void { void amount; }\n}\n');
    put(root, 'src/flow.ts', "import type { NoteStore } from './store.js';\nexport class NoteFlow {\n  constructor(private readonly store: NoteStore) {}\n  add(amount: number): void { this.store.keep(amount); }\n}\n");
    put(root, 'src/composition.ts', composition);
    put(root, 'src/flow.test.ts', "import { flow } from './composition.js';\nflow.add(1);\n");
    setProjectRoot(root);
    invalidateSpecCache();
  };

  it('is wired when that file imports the real modules, and is not when it fakes one', () => {
    project("import { NoteFlow } from './flow.js';\nimport { NoteStore } from './store.js';\nexport const flow = new NoteFlow(new NoteStore());\n");
    expect(issues()).toEqual([]);
    project("import { NoteFlow } from './flow.js';\nexport const flow = new NoteFlow({ keep: () => undefined } as never);\n");
    expect(issues().map((i) => i.code)).toEqual(['UNWIRED_INTEGRATION_SIM']);
    // Naming the real class as a type wires nothing: the import is erased at run time.
    for (const typed of ["import type { NoteStore } from './store.js';", "import { type NoteStore } from './store.js';"]) {
      project(`import { NoteFlow } from './flow.js';\n${typed}\nexport const flow = new NoteFlow({ keep: () => undefined } as NoteStore);\n`);
      expect(issues().map((i) => i.code)).toEqual(['UNWIRED_INTEGRATION_SIM']);
    }
  });
});
