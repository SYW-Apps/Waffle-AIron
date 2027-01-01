import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, heldWorkspaceRoots, loadComponentSpec, loadComponentSpecs } from '../../src/core/specs.js';
import { isSpecDocumentKept } from '../../src/core/spec-files.js';
import { validateProject, validateAsComplete, validateFamily } from '../../src/core/validation.js';
import { validateProject as gate } from '../../src/core/validation-memo.js';
import { updateSpecGated } from '../../src/core/authoring.js';
import * as modelCache from '../../src/core/lookup/code-model-cache.js';
import { resolveTypeRef } from '../../src/models/type-references.js';
import { countingFs } from '../helpers/counting-fs.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// The gate reads each document once and throws nothing away: a second run reads
// no unchanged spec, a change made outside wairon is judged at once, a loader
// diagnostic is said once, and a rehearsal leaves nothing in memory.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function tree(name: string): FixtureTree {
  return {
    system: { name, vision: 'Keeps the orders of a small shop.' },
    subsystems: [{ id: 'orders', description: 'Order keeping.' }],
    components: [
      { id: 'order-store', subsystem: 'orders', componentType: 'Store', durability: 'cache', description: 'Holds the orders.' },
      { id: 'order-book', subsystem: 'orders', componentType: 'Orchestrator', description: 'Takes an order.', dependsOn: ['order-store'] },
    ],
    interfaces: [
      { id: 'iorder_store', component: 'order-store', methods: [{ name: 'put', description: 'Hold an order.', effect: 'write' }] },
      { id: 'iorder_book', component: 'order-book', methods: [{ name: 'take', description: 'Take an order.' }] },
    ],
    implementations: [
      { id: 'order_store_impl', contract: 'iorder_store', methods: [{ name: 'put', narrative: [{ stepNumber: 1, type: 'local', description: 'Hold it.' }] }] },
      { id: 'order_book_impl', contract: 'iorder_book', methods: [{ name: 'take', narrative: [{ stepNumber: 1, type: 'call', description: 'Hold the order.', targetComponent: 'order-store', targetMethod: 'put' }] }] },
    ],
  };
}

function project(name = 'Shop'): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-once-')));
  roots.push(root);
  materializeFixtureProject(root, tree(name));
  invalidateSpecCache();
  return root;
}

/** Every spec file of the project; a tree without one would prove nothing. */
function specFiles(root: string): string[] {
  const dir = path.join(root, '.wai', 'specs');
  const found = (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.yaml')).map((f) => path.join(dir, f));
  if (found.length === 0) throw new Error(`${dir} holds no spec`);
  return found;
}

/** The file that stores one spec: the one with a line naming its id. */
function fileOf(root: string, id: string): string {
  const found = specFiles(root).find((f) => fs.readFileSync(f, 'utf8').split(/\r?\n/).includes(`id: ${id}`));
  if (!found) throw new Error(`no file stores ${id}`);
  return found;
}

/** Change one spec's text behind wairon's back; the text has to be there. */
function rewrite(file: string, from: string, to: string): void {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${file} does not hold ${from}`);
  fs.writeFileSync(file, text.split(from).join(to));
}

const told = (issues: { code: string; specId?: string; message: string }[]): string[] => issues.map((i) => `${i.code} ${i.specId ?? ''} ${i.message}`);

describe('a second run of the gate', () => {
  it('keeps every parsed document, and answers as the first', () => {
    const root = project();
    runWithProjectRoot(root, () => {
      const first = validateProject();
      for (const f of specFiles(root)) expect(isSpecDocumentKept(f), f).toBe(true);
      expect(told(validateProject().issues)).toEqual(told(first.issues));
    });
  });

  it('parses no other spec document again when one was changed', () => {
    const root = project();
    // Older than any timestamp a reader would distrust.
    const past = new Date(Date.now() - 60_000);
    for (const f of specFiles(root)) fs.utimesSync(f, past, past);
    runWithProjectRoot(root, () => validateProject());
    const store = fileOf(root, 'order-store');
    rewrite(store, 'Holds the orders.', 'Holds the orders of today.');
    const read = countingFs('readFileSync', () => { runWithProjectRoot(root, () => validateProject()); }, (option) => option === 'utf8');
    expect([...read.keys()].filter((f) => specFiles(root).includes(f))).toEqual([store]);
  });

  it('judges a change another program made a moment ago, under one root binding', () => {
    const root = project();
    runWithProjectRoot(root, () => {
      expect(told(validateProject().issues).join('\n')).not.toContain('no-such-store');
      rewrite(fileOf(root, 'order-book'), 'order-store', 'no-such-store');
      expect(told(validateProject().issues).join('\n')).toContain('no-such-store');
    });
  });
});

describe('the loader\'s diagnostics', () => {
  it('say once that a spec does not parse, however often it was read before', () => {
    const root = project();
    rewrite(fileOf(root, 'order-store'), 'componentType: Store', 'componentType: NoSuchBlock');
    runWithProjectRoot(root, () => {
      for (let i = 0; i < 3; i++) loadComponentSpec('order-store');
      const said = validateProject().issues.filter((i) => i.code === 'SCHEMA_VALIDATION_ERROR' && i.message.includes('order-store'));
      expect(told(said)).toHaveLength(1);
    });
  });
});

describe('the as-complete gate', () => {
  it('leaves the statuses of the held specs as they were', () => {
    const root = project();
    runWithProjectRoot(root, () => {
      const before = loadComponentSpecs().map((c) => `${c.id} ${c.status}`);
      const own = told(validateProject().issues);
      validateAsComplete();
      expect(loadComponentSpecs().map((c) => `${c.id} ${c.status}`)).toEqual(before);
      expect(told(validateProject().issues)).toEqual(own);
    });
  });
});

describe('a family run', () => {
  it('asks the disk about a file a few times at most, and says what the members\' own gates say', () => {
    const members = ['alpha', 'beta', 'gamma'];
    const parent = project('Family');
    for (const m of members) materializeFixtureProject(path.join(parent, m), tree(m));
    fs.appendFileSync(path.join(parent, '.wai', 'project.yaml'), `\nmembers:\n${members.map((m) => `  ${m}: ./${m}\n`).join('')}`);
    invalidateSpecCache();
    const alone = new Map(members.map((m) => [m, runWithProjectRoot(path.join(parent, m), () => told(gate().issues))]));
    invalidateSpecCache();
    let issues: { code: string; specId?: string; message: string; project?: string }[] = [];
    const asked = countingFs('statSync', () => { issues = runWithProjectRoot(parent, () => validateFamily({})).issues; });
    for (const [m, own] of alone) expect(told(issues.filter((i) => i.project === m)), m).toEqual(expect.arrayContaining(own));
    // Four projects, each letting go of the looks a few times to prove itself and to save its result:
    // at most six looks per project judged, never one per binding.
    const most = Math.max(...[...asked].filter(([f]) => f.endsWith('.yaml')).map(([, n]) => n));
    expect(most).toBeLessThanOrEqual(6 * 4);
  });
});

describe('a rehearsed write', () => {
  it('leaves no workspace of its copy behind', () => {
    const root = project();
    runWithProjectRoot(root, () => {
      for (let i = 0; i < 3; i++) updateSpecGated('component', 'order-store', { description: `Holds the orders, try ${i}.` }, undefined, true);
    });
    expect(heldWorkspaceRoots().filter((r) => r.includes('wairon-rehearsal-'))).toEqual([]);
    expect(heldWorkspaceRoots()).toContain(root);
  });
});

describe('the code model cache', () => {
  it('holds the roots read last, up to its bound', () => {
    const entry = (n: number): Parameters<typeof modelCache.put>[1] => ({ fingerprint: String(n), builtAt: '', model: { files: [], projectRoot: '', rootFiles: [] } });
    for (let i = 0; i < modelCache.HELD_ROOTS; i++) modelCache.put(`/r${i}`, entry(i));
    expect(modelCache.get('/r0')?.fingerprint).toBe('0');
    modelCache.put('/more', entry(99));
    expect(modelCache.get('/r0')?.fingerprint).toBe('0');
    expect(modelCache.get('/r1')).toBeNull();
    expect(modelCache.get('/more')?.fingerprint).toBe('99');
  });
});

describe('a type reference', () => {
  it('resolves over a list as it stands, also after one was added to it', () => {
    const types = [{ id: 'order', name: 'Order', subsystem: 'orders' }, { id: 'order-line', name: 'OrderLine', subsystem: 'orders' }];
    expect(resolveTypeRef('orders::Order', undefined, types).type).toBe('order');
    expect(resolveTypeRef('Invoice', undefined, types).outcome).toBe('none');
    types.push({ id: 'invoice', name: 'Invoice', subsystem: 'billing' });
    expect(resolveTypeRef('invoice', undefined, types).type).toBe('invoice');
    expect(resolveTypeRef('', undefined, types).outcome).toBe('none');
  });
});
