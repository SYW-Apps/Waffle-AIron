import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  getImplementationPath,
  invalidateSpecCache,
  loadImplementationSpec,
  saveSpec,
} from '../../src/core/specs.js';
import { provisionProject } from '../../src/core/provision.js';
import * as store from '../../src/core/external-catalogue-store.js';
import {
  ExternalSystemRefused,
  read,
  removeExternalSystem,
  retireTechnologies,
  setExternalSystem,
} from '../../src/core/external-catalogue.js';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';
import type { ExternalSystem } from '../../src/models/index.js';

const now = '2026-12-02T00:00:00.000Z';
const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-catalogue-')));
  roots.push(dir);
  return dir;
};

const pg: ExternalSystem = { id: 'postgres', name: 'PostgreSQL', kind: 'library', matches: ['pg-promise'] };

describe('external_catalogue_store', () => {
  it('reads an absent folder as an empty catalogue, and as one problem when the configuration names it', () => {
    const dir = path.join(tmp(), 'missing');
    expect(store.read(dir)).toEqual({ folder: dir, entries: [], problems: [] });
    const required = store.read(dir, true);
    expect(required.entries).toEqual([]);
    expect(required.problems).toHaveLength(1);
    expect(required.problems[0].message).toMatch(/does not exist/);
  });

  it('writes an entry that reads back, orders entries by id and reports each unreadable file', () => {
    const folder = path.join(tmp(), 'cat');
    store.write(folder, { id: 'zeta', name: 'Zeta', kind: 'tool' });
    store.write(folder, { id: 'alpha', name: 'Alpha', kind: 'api', docs: 'https://a', versions: [{ id: 'v1', status: 'current' }] });
    fs.writeFileSync(path.join(folder, 'broken.yaml'), 'id: [unclosed\n');
    fs.writeFileSync(path.join(folder, 'misspelt.yaml'), 'id: misspelt\nname: M\nkind: api\nmatch: [x]\n');
    fs.writeFileSync(path.join(folder, 'wrong-name.yaml'), 'id: other\nname: O\nkind: api\n');
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'ignored');
    const found = store.read(folder);
    expect(found.entries.map((e) => e.id)).toEqual(['alpha', 'zeta']);
    expect(found.entries[0].versions).toEqual([{ id: 'v1', status: 'current' }]);
    expect(found.problems.map((p) => path.basename(p.file))).toEqual(['broken.yaml', 'misspelt.yaml', 'wrong-name.yaml']);
    expect(found.problems.find((p) => p.file.endsWith('wrong-name.yaml'))!.message).toMatch(/differs from the file's name/);
    expect(found.problems.find((p) => p.file.endsWith('misspelt.yaml'))!.message).toMatch(/match/);
  });

  it('writes the folder it needs, replaces a file wholesale and removes one', () => {
    const folder = path.join(tmp(), 'a', 'b');
    store.write(folder, { id: 'x1', name: 'X', kind: 'api', docs: 'd' });
    store.write(folder, { id: 'x1', name: 'X2', kind: 'tool' });
    expect(store.read(folder).entries).toEqual([{ id: 'x1', name: 'X2', kind: 'tool' }]);
    expect(store.remove(folder, 'x1')).toBe(true);
    expect(store.remove(folder, 'x1')).toBe(false);
    expect(store.read(folder).entries).toEqual([]);
  });

  it('refuses an id that is not a file name, writing nothing', () => {
    const folder = tmp();
    expect(() => store.write(folder, { id: '../escape', name: 'E', kind: 'api' })).toThrow(/not a file name/);
    expect(fs.readdirSync(folder)).toEqual([]);
  });
});

/** A project "Shop" with subsystems and a component per implementation. */
function project(impls: Record<string, Record<string, unknown>>, config: Record<string, unknown> = {}): string {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  setProjectRoot(root);
  provisionProject('Shop');
  if (Object.keys(config).length > 0) {
    const file = path.join(root, '.wai', 'project.yaml');
    const doc = parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, serializeYaml({ ...doc, ...config }));
  }
  for (const id of ['orders', 'fleet']) {
    saveSpec('subsystem', { id, name: id, description: `${id} subsystem`, parentSystem: 'Shop', publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  }
  for (const [id, extra] of Object.entries(impls)) {
    saveSpec('component', { id: `${id}_c`, name: id, description: id, subsystem: 'orders', componentType: 'Adapter', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as never);
    saveSpec('interface', { id: `i${id}`, name: id, description: id, component: `${id}_c`, methods: [{ name: 'run', description: 'runs', params: [], returns: 'void' }], status: 'complete', createdAt: now, updatedAt: now } as never);
    saveSpec('implementation', { id, name: id, description: id, contract: `i${id}`, methods: [{ name: 'run', narrative: [] }], status: 'complete', createdAt: now, updatedAt: now, ...extra } as never);
  }
  invalidateSpecCache();
  return root;
}

/** Add wairon 6's `technologies` to a stored implementation file, as an old tree holds them. */
function declareTechnologies(id: string, technologies: unknown[]): void {
  const file = getImplementationPath(id, `i${id}`);
  const doc = parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, serializeYaml({ ...doc, technologies }));
  invalidateSpecCache();
}

const storedImplementation = (id: string): Record<string, unknown> =>
  parseYaml(fs.readFileSync(getImplementationPath(id, `i${id}`), 'utf8')) as Record<string, unknown>;

describe('external_catalogue workflows', () => {
  it('reads the default folder relative to the root, reporting problems by relative file', () => {
    const root = project({});
    expect(read()).toEqual({ folder: '.wai/catalogue', entries: [], problems: [] });
    fs.mkdirSync(path.join(root, '.wai', 'catalogue'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'catalogue', 'bad.yaml'), 'name: nothing\n');
    expect(read().problems.map((p) => p.file)).toEqual(['.wai/catalogue/bad.yaml']);
  });

  it('reads the folder project.yaml names, and a named folder that is absent is one problem', () => {
    project({}, { catalogue: '../shared-catalogue' });
    const found = read();
    expect(found.folder).toBe('../shared-catalogue');
    expect(found.problems).toHaveLength(1);
  });

  it('sets an entry (added, then unchanged, then updated) and a dry run writes nothing', () => {
    const root = project({});
    const dry = setExternalSystem(pg, true);
    expect(dry).toMatchObject({ id: 'postgres', action: 'added', dryRun: true, file: '.wai/catalogue/postgres.yaml' });
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue'))).toBe(false);

    expect(setExternalSystem(pg)).toMatchObject({ action: 'added', dryRun: false, entry: pg, before: null });
    expect(read().entries).toEqual([pg]);
    expect(setExternalSystem(pg)).toMatchObject({ action: 'unchanged', dryRun: true });
    const changed = setExternalSystem({ ...pg, docs: 'https://postgresql.org' });
    expect(changed).toMatchObject({ action: 'updated', before: pg });
    expect(read().entries[0].docs).toBe('https://postgresql.org');
  });

  it('refuses a bad id, a short token, a duplicate version label and own code, naming the fix', () => {
    project({});
    expect(() => setExternalSystem({ ...pg, id: 'Post Gres' })).toThrow(ExternalSystemRefused);
    expect(() => setExternalSystem({ ...pg, matches: ['pg'] })).toThrow(/under 3 significant/);
    expect(() => setExternalSystem({ ...pg, versions: [{ id: 'v1' }, { id: 'v1' }] })).toThrow(/listed twice/);
    expect(() => setExternalSystem({ id: 'orders', name: 'Orders', kind: 'api' })).toThrow(/own code is never an external system/);
    expect(() => setExternalSystem({ id: 'Fleet', name: 'Fleet', kind: 'api' })).toThrow(ExternalSystemRefused);
    expect(read().entries).toEqual([]);
  });

  it('names the implementations that reach an entry in the receipt', () => {
    project({ pg_adapter: { reaches: ['postgres'] } });
    expect(setExternalSystem(pg).reachedBy).toEqual(['pg_adapter: postgres']);
  });

  it('removes an entry, refuses one that is still reached and one that is not held', () => {
    project({ pg_adapter: { reaches: ['postgres@v16'] } });
    setExternalSystem({ ...pg, versions: [{ id: 'v16' }] });
    expect(() => removeExternalSystem('postgres')).toThrow(/pg_adapter: postgres@v16/);
    expect(() => removeExternalSystem('nope')).toThrow(/holds: postgres/);
    expect(read().entries).toHaveLength(1);

    const impl = loadImplementationSpec('pg_adapter')!;
    saveSpec('implementation', { ...impl, reaches: [] } as never);
    invalidateSpecCache();
    expect(removeExternalSystem('postgres', true)).toMatchObject({ action: 'removed', dryRun: true, entry: null });
    expect(read().entries).toHaveLength(1);
    expect(removeExternalSystem('postgres')).toMatchObject({ action: 'removed', dryRun: false, before: expect.objectContaining({ id: 'postgres' }) });
    expect(read().entries).toEqual([]);
  });
});

describe('external_catalogue.retireTechnologies', () => {
  const tree = (config: Record<string, unknown> = {}): string => {
    const root = project({ pg_adapter: {}, report_job: {}, wire: {} }, config);
    declareTechnologies('pg_adapter', ['PostgreSQL', { name: 'yaml', matches: ['js-yaml'] }, 'TypeScript', 'orders']);
    declareTechnologies('report_job', ['postgresql', 'filesystem', 'Stripe API']);
    declareTechnologies('wire', ['stripe-api', 'fleet']);
    return root;
  };

  it('plans every outcome without writing anything', () => {
    const root = tree();
    const plan = retireTechnologies(false);
    expect(plan).toMatchObject({ applied: false, catalogueFolder: '.wai/catalogue', sharedCatalogue: false });
    const byName = Object.fromEntries(plan.technologies.map((t) => [t.name, t]));
    expect(byName['orders'].outcome).toBe('own_code');
    expect(byName['fleet'].outcome).toBe('own_code');
    expect(byName['TypeScript'].outcome).toBe('language');
    expect(byName['filesystem'].outcome).toBe('platform');
    expect(byName['PostgreSQL']).toMatchObject({ outcome: 'moved', entryId: 'postgresql', entryWritten: false, implementations: ['pg_adapter', 'report_job'] });
    expect(byName['yaml'].proposal).toEqual({ id: 'yaml', name: 'yaml', kind: 'library', matches: ['js-yaml'] });
    // the two spellings of one name are one technology
    expect(plan.technologies.filter((t) => t.entryId === 'stripe-api')).toHaveLength(1);
    expect(plan.rewritten).toEqual(['pg_adapter', 'report_job', 'wire']);
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue'))).toBe(false);
    expect(storedImplementation('pg_adapter').technologies).toBeDefined();
  });

  it('applies: writes entries, re-saves implementations with reaches and without technologies, then is idempotent', () => {
    const root = tree();
    const done = retireTechnologies(true);
    expect(done.applied).toBe(true);
    expect(done.technologies.filter((t) => t.outcome === 'moved').every((t) => t.entryWritten)).toBe(true);
    expect(read().entries.map((e) => e.id)).toEqual(['postgresql', 'stripe-api', 'yaml']);
    expect(read().entries.find((e) => e.id === 'yaml')!.matches).toEqual(['js-yaml']);
    expect(read().problems).toEqual([]);

    const pgStored = storedImplementation('pg_adapter');
    expect(pgStored.technologies).toBeUndefined();
    expect(pgStored.reaches).toEqual(['postgresql', 'yaml']);
    expect(storedImplementation('report_job').reaches).toEqual(['postgresql', 'stripe-api']);
    // wire declared stripe and one own-code name: it gains the one reach
    expect(storedImplementation('wire').reaches).toEqual(['stripe-api']);
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue', 'postgresql.yaml'))).toBe(true);

    const again = retireTechnologies(true);
    expect(again.technologies).toEqual([]);
    expect(again.rewritten).toEqual([]);
    expect(read().entries).toHaveLength(3);
  });

  it('keeps an entry that already holds the id, writing none', () => {
    tree();
    setExternalSystem({ id: 'postgresql', name: 'PostgreSQL', kind: 'api', docs: 'https://pg' });
    const done = retireTechnologies(true);
    const moved = done.technologies.find((t) => t.name === 'PostgreSQL')!;
    expect(moved).toMatchObject({ outcome: 'moved', entryId: 'postgresql', entryWritten: false });
    expect(moved.proposal).toBeNull();
    expect(read().entries.find((e) => e.id === 'postgresql')).toMatchObject({ kind: 'api', docs: 'https://pg' });
    expect(storedImplementation('pg_adapter').reaches).toContain('postgresql');
  });

  it('with a shared catalogue folder only proposes entries, and still rewrites the implementations', () => {
    const root = tree({ catalogue: 'shared-catalogue' });
    const done = retireTechnologies(true);
    expect(done).toMatchObject({ applied: true, sharedCatalogue: true, catalogueFolder: 'shared-catalogue' });
    const moved = done.technologies.filter((t) => t.outcome === 'moved');
    expect(moved.length).toBeGreaterThan(0);
    for (const t of moved) {
      expect(t.entryWritten).toBe(false);
      expect(t.proposal).toBeDefined();
      expect(t.message).toMatch(/shared catalogue/);
    }
    expect(fs.existsSync(path.join(root, 'shared-catalogue'))).toBe(false);
    expect(storedImplementation('pg_adapter').technologies).toBeUndefined();
    expect(storedImplementation('pg_adapter').reaches).toEqual(['postgresql', 'yaml']);
  });

  it('rewrites an implementation whose technologies key is an empty list, without the key', () => {
    project({ empty_list: {} });
    declareTechnologies('empty_list', []);
    expect(storedImplementation('empty_list').technologies).toEqual([]);
    expect(retireTechnologies(false).rewritten).toEqual(['empty_list']);
    const done = retireTechnologies(true);
    expect(done).toMatchObject({ technologies: [], rewritten: ['empty_list'] });
    expect(storedImplementation('empty_list').technologies).toBeUndefined();
    expect(retireTechnologies(true).rewritten).toEqual([]);
  });

  it('answers an empty retirement for a project that declares no technologies', () => {
    project({ plain: {} });
    expect(retireTechnologies(true)).toMatchObject({ technologies: [], rewritten: [] });
  });
});
