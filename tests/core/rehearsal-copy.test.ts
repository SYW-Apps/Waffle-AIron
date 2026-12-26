import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import * as ioFiles from '../../src/io/files.js';
import { invalidateSpecCache, listProjectRoots } from '../../src/core/specs.js';
import { deleteSpec, moveMethods, moveSpec, updateSpecGated, writeSpec } from '../../src/core/authoring.js';
import { rehearsalCopy, discardRehearsal } from '../../src/core/provision.js';
import { validateProject } from '../../src/core/validation.js';
import { component, isolateGlobals, projectYaml, specs, subsystem, system, tempDir, writeClinic } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// The rehearsal copy: it carries every project the scan reads live, judges
// them as the real trees are judged, never leads a write to a real file and
// never outlives the write it rehearses. Real temp directories throughout.
// ---------------------------------------------------------------------------

// The copy can be made to fail part way.
vi.mock('../../src/io/files.js', async (original) => {
  const real = await original<typeof import('../../src/io/files.js')>();
  return { ...real, copy: vi.fn(real.copy), makeTempDir: vi.fn(real.makeTempDir) };
});

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const cleanups: (() => void)[] = [];
let restoreGlobals: () => void = () => undefined;
beforeEach(() => { restoreGlobals = isolateGlobals(cleanups); });
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  restoreGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const bind = (dir: string): void => { setProjectRoot(dir); invalidateSpecCache(); };
const base = (): string => fs.realpathSync.native(tempDir(cleanups, 'wairon-copy-'));

/** Every file under a folder with its content's digest. */
function hashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const child = path.join(at, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out[path.relative(dir, child)] = crypto.createHash('sha256').update(fs.readFileSync(child)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

/** The findings of the bound tree, the copy's folders read as the real ones. */
function judgedAt(dir: string, from: string): string[] {
  return runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    return validateProject({ rehearsal: dir !== from }).issues.map((i) => `${i.severity} ${i.code} ${i.specId ?? ''}`).sort();
  });
}

/** A system of one subsystem holding one orchestrator. */
function project(dir: string, id: string, fields: Record<string, unknown> = {}): void {
  projectYaml(dir, { id, name: id, ...fields });
  system(dir, id);
  subsystem(dir, id, `${id}-core`);
  component(dir, `${id}-core`, `${id}-flow`, 'Orchestrator');
}

const newComponent = (id: string) => ({
  kind: 'component' as const,
  dryRun: true,
  spec: { id, name: id, description: id, subsystem: 'frontdesk', componentType: 'Orchestrator', owns: [], dependsOn: [] } as never,
  fields: ['id', 'name', 'description', 'subsystem', 'componentType', 'owns', 'dependsOn'],
});

describe('a rehearsal copy carries what the scan reads', () => {
  it('judges a tree with a member, a sibling and a parent as the real one is judged, and a dry run answers as the write does', () => {
    const top = base();
    const bound = path.join(top, 'work', 'shop');
    project(path.join(top, 'work'), 'parent', { members: { shop: 'shop' } });
    project(path.join(top, 'ledger'), 'ledger');
    project(path.join(bound, 'member'), 'inner');
    project(bound, 'shop', { members: { inner: 'member' }, externals: { ledger: { source: '../../ledger' }, parent: { source: '..' } } });

    bind(bound);
    const roots = listProjectRoots().map((r) => path.basename(r.directory)).sort();
    expect(roots).toEqual(['ledger', 'member', 'shop', 'work']);
    const copy = rehearsalCopy();
    try {
      expect(judgedAt(copy, bound)).toEqual(judgedAt(bound, bound));
    } finally {
      discardRehearsal(copy);
    }

    bind(bound);
    const before = hashes(top);
    const dry = deleteSpec('component', 'shop-flow', true);
    expect(hashes(top)).toEqual(before);
    invalidateSpecCache();
    const real = deleteSpec('component', 'shop-flow');
    expect(real.findingsChecked).toBe(true);
    expect(dry.findings).toEqual(real.findings);
  });

  it('changes no real file through a specs folder or a source with more `..` than there are folders', () => {
    const top = base();
    const bound = path.join(top, 'app');
    const outside = path.join(top, 'elsewhere', 'specs');
    const climb = (to: string): string => '../'.repeat(30) + path.relative(path.parse(to).root, to).split(path.sep).join('/');
    project(path.join(top, 'ledger'), 'ledger');
    project(bound, 'app');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.renameSync(specs(bound), outside);
    projectYaml(bound, { id: 'app', name: 'app', paths: { specsDir: climb(outside) }, externals: { ledger: { source: climb(path.join(top, 'ledger')) } } });

    bind(bound);
    const before = hashes(top);
    const answer = deleteSpec('component', 'app-flow', true);
    expect(answer.findingsChecked).toBe(true);
    expect(hashes(top)).toEqual(before);

    const copy = rehearsalCopy();
    try {
      bind(copy);
      for (const root of listProjectRoots()) expect(path.relative(os.tmpdir(), root.directory).startsWith('wairon-rehearsal-')).toBe(true);
      expect(listProjectRoots()).toHaveLength(2);
    } finally {
      discardRehearsal(copy);
    }
  });

  it('carries a catalogue folder that lies in a skipped part of .wai, and names one the copy would not reach', () => {
    const top = base();
    const bound = path.join(top, 'app');
    project(bound, 'app', { catalogue: '.wai/.local/catalogue' });
    fs.mkdirSync(path.join(bound, '.wai', '.local', 'catalogue'), { recursive: true });
    fs.writeFileSync(path.join(bound, '.wai', '.local', 'catalogue', 'entry.yaml'), 'id: entry\n');
    bind(bound);
    let copy = rehearsalCopy();
    try {
      expect(fs.existsSync(path.join(copy, '.wai', '.local', 'catalogue', 'entry.yaml'))).toBe(true);
    } finally {
      discardRehearsal(copy);
    }

    // A path with more `..` than there are folders, to a folder that does not exist yet.
    const away = path.join(top, 'shared-catalogue');
    projectYaml(bound, { id: 'app', name: 'app', catalogue: '../'.repeat(30) + path.relative(path.parse(away).root, away).split(path.sep).join('/') });
    bind(bound);
    copy = rehearsalCopy();
    try {
      const written = (yaml.load(fs.readFileSync(path.join(copy, '.wai', 'project.yaml'), 'utf8')) as { catalogue: string }).catalogue;
      expect(path.relative(os.tmpdir(), path.resolve(copy, written)).startsWith('wairon-rehearsal-')).toBe(true);
    } finally {
      discardRehearsal(copy);
    }
  });

  it('leaves out a link that leads back and one whose target is gone, and follows the others', () => {
    const top = base();
    const bound = path.join(top, 'app');
    project(bound, 'app');
    const rules = path.join(bound, '.wai', 'rules');
    const shared = path.join(top, 'shared');
    const gone = path.join(top, 'gone');
    fs.mkdirSync(rules, { recursive: true });
    fs.mkdirSync(shared);
    fs.mkdirSync(gone);
    fs.writeFileSync(path.join(shared, 'house.md'), 'house rules');
    fs.symlinkSync(shared, path.join(rules, 'shared'), 'junction');
    fs.symlinkSync(top, path.join(rules, 'above'), 'junction');
    fs.symlinkSync(gone, path.join(rules, 'dangling'), 'junction');
    fs.rmSync(gone, { recursive: true });

    bind(bound);
    const copy = rehearsalCopy();
    try {
      const copied = path.join(copy, '.wai', 'rules');
      expect(fs.readdirSync(copied)).toEqual(['shared']);
      expect(fs.lstatSync(path.join(copied, 'shared')).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(copied, 'shared', 'house.md'), 'utf8')).toBe('house rules');
    } finally {
      discardRehearsal(copy);
    }
    expect(fs.readFileSync(path.join(shared, 'house.md'), 'utf8')).toBe('house rules');
  });

  it('carries a tree whose paths are longer than 260 characters', () => {
    const bound = path.join(base(), 'a'.repeat(90), 'b'.repeat(90));
    project(bound, 'deep');
    bind(bound);
    const answer = deleteSpec('component', 'deep-flow', true);
    expect(answer.findingsChecked).toBe(true);
  });

  it('removes a copy that fails part way, and no write is lost or refused but a move', async () => {
    const real = await vi.importActual<typeof import('../../src/io/files.js')>('../../src/io/files.js');
    const top = base();
    const { root } = writeClinic(path.join(top, 'clinic'));
    bind(root);
    const before = hashes(top);
    const made: string[] = [];
    vi.mocked(ioFiles.makeTempDir).mockImplementation((prefix: string) => { const dir = real.makeTempDir(prefix); made.push(dir); return dir; });
    vi.mocked(ioFiles.copy).mockImplementation((from, to, options) => {
      real.copy(from, to, options);
      throw new Error('disk full');
    });
    try {
      expect(() => rehearsalCopy()).toThrow(/disk full/);
      expect(writeSpec(newComponent('walk-in')).findingsChecked).toBe(false);
      expect(updateSpecGated('component', 'patient-portal', { description: 'Patients, again' }, true).findingsChecked).toBe(false);
      const deletion = deleteSpec('component', 'checkin-client', true);
      expect(deletion.findingsChecked).toBe(false);
      expect(deletion.findings).toBeUndefined();
      expect(() => moveSpec('type', 'patient', 'scheduling', true)).toThrow(/disk full/);
      expect(() => moveMethods('booking-client', 'checkin-client', ['book'], true)).toThrow(/disk full/);
    } finally {
      vi.mocked(ioFiles.copy).mockImplementation(real.copy);
      vi.mocked(ioFiles.makeTempDir).mockImplementation(real.makeTempDir);
    }
    expect(made.length).toBeGreaterThan(0);
    expect(made.filter((dir) => fs.existsSync(dir))).toEqual([]);
    expect(hashes(top)).toEqual(before);
  });
});

describe('a rehearsal judges with the real project\'s packs and rules', () => {
  const PACK = `const { code } = require('house-codes');
module.exports = {
  name: 'house',
  rules: [{
    name: 'house-rule', description: 'every component is noted',
    codes: [{ code, defaultSeverity: 'warning', summary: 'test' }],
    check(ctx) { for (const c of ctx.components) ctx.addIssue('warning', code, 'noted', c.id); },
  }],
};
`;

  /** A clinic whose pack lies inside .wai and requires a dependency the project installed. */
  function packed(rules: Record<string, unknown>): string {
    const { root } = writeClinic(path.join(base(), 'clinic'));
    fs.mkdirSync(path.join(root, 'node_modules', 'house-codes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'house-codes', 'index.js'), 'module.exports = { code: \'HOUSE_NOTE\' };\n');
    fs.mkdirSync(path.join(root, '.wai', 'packs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'packs', 'house.cjs'), PACK);
    projectYaml(root, { id: 'clinic', name: 'Clinic', members: { scheduling: 'services/scheduling' }, extensions: { packs: ['./.wai/packs/house.cjs'] }, rules });
    return root;
  }

  it('runs a pack that requires a project dependency', () => {
    bind(packed({}));
    const receipt = writeSpec(newComponent('walk-in'));
    expect(receipt.findings).toEqual(expect.arrayContaining([expect.stringContaining('HOUSE_NOTE [walk-in]')]));
  });

  it('leaves out a code the project turned off', () => {
    bind(packed({ sddRuleSeverity: { HOUSE_NOTE: 'off' } }));
    const receipt = writeSpec(newComponent('walk-in'));
    expect(receipt.findingsChecked).toBe(true);
    expect(receipt.findings!.join('\n')).not.toContain('HOUSE_NOTE');
  });
});
