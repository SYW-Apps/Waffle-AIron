import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// The import split into stage and commit (tree_transfer_orchestrator) over the
// all-or-nothing commit (tree_archive_adapter): contained parts carried by
// export and import, machine-local state never packed, the per-root refusal,
// and a failed commit undone with what it could not undo named as data.
//
// A move failure is injected through the files adapter: `failMove` decides,
// per rename, whether it throws. Everything else is the real filesystem.
// ---------------------------------------------------------------------------

const injected = vi.hoisted(() => ({
  failMove: null as null | ((from: string, to: string) => boolean),
  failRemove: null as null | ((target: string) => boolean),
}));

vi.mock('../../src/io/files.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/io/files.js')>();
  return {
    ...real,
    rename: (from: string, to: string): void => {
      if (injected.failMove?.(from, to)) throw new Error(`injected move failure: ${to}`);
      real.rename(from, to);
    },
    remove: (target: string): void => {
      if (injected.failRemove?.(target)) throw new Error(`injected remove failure: ${target}`);
      real.remove(target);
    },
  };
});

import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache, inspectChainedRoots } from '../../src/core/specs.js';
import { exportSpecTree, importSpecTree } from '../../src/core/tree-transfer-orchestrator.js';
import {
  addStagedPart,
  commitStagedSpecTree,
  discardStagedSpecTree,
  stageSpecTree,
} from '../../src/core/staged-tree.js';
import { CommitFailure } from '../../src/core/commit-failure.js';
import { commitStagedTree, removeCreatedFolders, undoMoves, dropStagedPartInputs, inspectTreeArchive } from '../../src/core/treetransfer.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import type { SubsystemSpec } from '../../src/models/index.js';

const now = new Date().toISOString();
const cleanups: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function initProject(dir: string, systemName: string): void {
  write(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nname: ${systemName}\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  setProjectRoot(dir);
  invalidateSpecCache();
  saveSystemSpec({ schemaVersion: '1.0.0', name: systemName, vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
}

function authorSubsystem(root: string, id: string, parentSystem: string): void {
  setProjectRoot(root);
  invalidateSpecCache();
  const spec: SubsystemSpec = {
    id, name: id, description: `subsystem ${id}`, parentSystem, publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  };
  saveSpec('subsystem', spec);
}

/** A project at a fresh folder with one contained part at services/billing (a .wai holding a subsystem, no L0). */
function projectWithPart(name: string): string {
  const src = mkTmp('wai-part-src-');
  initProject(src, name);
  write(path.join(src, 'services', 'billing', '.wai', 'specs', 'subsystems', 'billing.yaml'), 'id: billing\nname: billing\n');
  projectConfigRepositoryAt(src).declareMember('billing', { source: 'services/billing' });
  setProjectRoot(src);
  invalidateSpecCache();
  return src;
}

/** Every entry under a folder, as sorted relative POSIX paths. */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      out.push(rel);
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

afterEach(() => {
  injected.failMove = null;
  injected.failRemove = null;
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  }
});

describe('contained parts travel with the export', () => {
  it('inspectChainedRoots lists a contained part apart from the roots', () => {
    projectWithPart('With Part');
    const inspection = inspectChainedRoots();
    expect(inspection.roots).toEqual([]);
    expect(inspection.parts).toEqual(['services/billing']);
  });

  it('packs the part marked as one, and an import restores it at its relative path', () => {
    projectWithPart('With Part');
    const exported = exportSpecTree();
    expect(exported.roots).toEqual(['.', 'services/billing']);
    expect(exported.parts).toEqual(['services/billing']);

    const dest = mkTmp('wai-part-dest-');
    const imported = importSpecTree(exported.archive, { destDir: dest });
    expect(imported.parts).toEqual(['services/billing']);
    expect(fs.existsSync(path.join(dest, 'services', 'billing', '.wai', 'specs', 'subsystems', 'billing.yaml'))).toBe(true);
  });

  it('never packs machine-local state', () => {
    const src = mkTmp('wai-local-');
    initProject(src, 'Local State');
    write(path.join(src, '.wai', '.local', 'reviews', 'r.json'), '{}');
    write(path.join(src, '.wai', '.spec-write.lock', 'owner'), 'pid');
    write(path.join(src, '.wai', 'transactions', 't.json'), '{}');
    setProjectRoot(src);
    const dest = mkTmp('wai-local-dest-');
    importSpecTree(exportSpecTree(undefined).archive, { destDir: dest });
    const landed = listing(path.join(dest, '.wai'));
    expect(landed.some((p) => p.startsWith('.local'))).toBe(false);
    expect(landed.some((p) => p.startsWith('.spec-write.lock'))).toBe(false);
    expect(landed.some((p) => p.startsWith('transactions'))).toBe(false);
  });
});

describe('a root whose .wai holds only machine-local state', () => {
  /** A project whose contained part at services/billing holds only .wai/.local/x.json. */
  function projectWithLocalOnlyPart(): string {
    const src = mkTmp('wai-localonly-src-');
    initProject(src, 'Local Only');
    write(path.join(src, 'services', 'billing', '.wai', '.local', 'x.json'), '{}');
    projectConfigRepositoryAt(src).declareMember('billing', { source: 'services/billing' });
    setProjectRoot(src);
    invalidateSpecCache();
    return src;
  }

  it('the archive lists the root but carries no files for it, and inspection says so', () => {
    projectWithLocalOnlyPart();
    const exported = exportSpecTree();
    expect(exported.roots).toContain('services/billing');
    const info = inspectTreeArchive(exported.archive);
    expect(info.manifest.roots).toContain('services/billing');
    expect(info.rootsWithFiles).toEqual(['.']);
  });

  it('imports fine: the root takes no part, and the result lists only the roots moved in', () => {
    projectWithLocalOnlyPart();
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-localonly-dest-');
    const result = importSpecTree(archive, { destDir: dest });
    expect(result.roots).toEqual(['.']);
    expect(result.stagingLeftBehind).toBeUndefined();
    expect(fs.existsSync(path.join(dest, 'services'))).toBe(false);
    expect(fs.readdirSync(dest).filter((e) => e.startsWith('.wai-staging-'))).toEqual([]);
  });

  it('never judges, refuses or replaces what the destination holds at that root', () => {
    projectWithLocalOnlyPart();
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-localonly-occupied-');
    write(path.join(dest, 'services', 'billing', '.wai', 'specs', 'subsystems', 'old.yaml'), 'id: old\n');
    const staged = stageSpecTree(archive, { destDir: dest });
    expect(staged.replacing).toBe(false);
    const result = commitStagedSpecTree(staged);
    expect(result.roots).toEqual(['.']);
    expect(result.backupPath).toBeUndefined();
    expect(fs.readFileSync(path.join(dest, 'services', 'billing', '.wai', 'specs', 'subsystems', 'old.yaml'), 'utf8')).toContain('old');
  });
});

describe('the staging directory a successful commit could not remove', () => {
  it('is named in the import result', () => {
    const src = mkTmp('wai-src-');
    initProject(src, 'Src');
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-left-');
    injected.failRemove = (target) => path.basename(target).startsWith('.wai-staging-');
    const result = importSpecTree(archive, { destDir: dest });
    expect(result.stagingLeftBehind).toBeDefined();
    expect(path.basename(result.stagingLeftBehind!).startsWith('.wai-staging-')).toBe(true);
    expect(fs.existsSync(result.stagingLeftBehind!)).toBe(true);
  });
});

describe('the stage', () => {
  it('refuses per root: authored design at a part root is refused, naming it, before anything is staged', () => {
    projectWithPart('With Part');
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-perroot-');
    write(path.join(dest, 'services', 'billing', '.wai', 'specs', 'subsystems', 'old.yaml'), 'id: old\n');

    expect(() => stageSpecTree(archive, { destDir: dest })).toThrow(/services\/billing/);
    expect(fs.readdirSync(dest).filter((e) => e.startsWith('.wai-staging-'))).toEqual([]);
    expect(fs.readFileSync(path.join(dest, 'services', 'billing', '.wai', 'specs', 'subsystems', 'old.yaml'), 'utf8')).toContain('old');

    // replaceExisting sets it aside into the backup instead.
    const result = importSpecTree(archive, { destDir: dest, replaceExisting: true });
    expect(result.backupPath).toBeTruthy();
    expect(fs.existsSync(path.join(result.backupPath!, 'services', 'billing', '.wai', 'specs', 'subsystems', 'old.yaml'))).toBe(true);
    expect(result.backupPath!.startsWith(path.join(path.resolve(dest), '.wai-backups'))).toBe(true);
  });

  it('a failed extraction removes the staging directory and re-raises the original failure', () => {
    const dest = mkTmp('wai-stage-fail-');
    const src = mkTmp('wai-src-');
    initProject(src, 'Src');
    // An executable entry: refused during extraction, after the staging directory exists.
    write(path.join(src, '.wai', 'packs', 'rule.js'), 'module.exports = {};');
    setProjectRoot(src);
    const archive = exportSpecTree().archive;
    expect(() => stageSpecTree(archive, { destDir: dest, refuseExecutableEntries: true })).toThrow(/executable/);
    expect(fs.readdirSync(dest).filter((e) => e.startsWith('.wai-staging-'))).toEqual([]);
  });

  it('can be discarded, leaving the destination as it was', () => {
    const src = mkTmp('wai-src-');
    initProject(src, 'Src');
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-discard-');
    initProject(dest, 'Existing');
    const before = listing(dest);
    const staged = stageSpecTree(archive, { destDir: dest });
    expect(fs.existsSync(staged.stagingDir)).toBe(true);
    expect(staged.replacing).toBe(true);
    expect(discardStagedSpecTree(staged)).toBe(true);
    expect(listing(dest)).toEqual(before);
  });

  it('adds a part the archive did not carry, without its lock or its parent inputs, and commits it', () => {
    const src = mkTmp('wai-src-');
    initProject(src, 'Src');
    const archive = exportSpecTree().archive;
    const outside = mkTmp('wai-outside-part-');
    write(path.join(outside, '.wai', 'specs', 'subsystems', 'pay.yaml'), 'id: pay\n');
    write(path.join(outside, '.wai', 'lock.json'), '{}');
    write(path.join(outside, '.wai', 'inputs.lock.yaml'), 'parent: {}\n');
    write(path.join(outside, '.wai', 'externals', 'parent', 'x.yaml'), 'x: 1\n');
    write(path.join(outside, '.wai', '.local', 'r.json'), '{}');

    const dest = mkTmp('wai-addpart-');
    const staged = addStagedPart(stageSpecTree(archive, { destDir: dest }), outside, 'pay');
    expect(staged.roots).toEqual(['.', 'pay']);
    expect(staged.parts).toEqual(['pay']);
    expect(() => addStagedPart(staged, outside, '../escape')).toThrow(/escapes/);

    const result = commitStagedSpecTree(staged);
    expect(result.parts).toEqual(['pay']);
    const landed = listing(path.join(dest, 'pay', '.wai'));
    expect(landed).toContain('specs/subsystems/pay.yaml');
    expect(landed).not.toContain('lock.json');
    expect(landed).not.toContain('inputs.lock.yaml');
    expect(landed.some((p) => p.startsWith('externals') || p.startsWith('.local'))).toBe(false);
    // The source folder is only read.
    expect(fs.existsSync(path.join(outside, '.wai', 'lock.json'))).toBe(true);
  });
});

describe('the commit is all or nothing within the process', () => {
  it('undoes every move on an injected failure: the destination is unchanged and nothing is left', () => {
    projectWithPart('Incoming');
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-rollback-');
    initProject(dest, 'Existing');
    const before = listing(dest);
    const config = fs.readFileSync(path.join(dest, '.wai', 'project.yaml'), 'utf8');

    // The top root moves in; the part's move fails.
    injected.failMove = (_from, to) => to.endsWith(path.join('services', 'billing', '.wai'));
    let failure: unknown;
    try {
      importSpecTree(archive, { destDir: dest });
    } catch (err) {
      failure = err;
    }
    expect(failure).toBeInstanceOf(CommitFailure);
    const commitFailure = failure as CommitFailure;
    expect(String((commitFailure.cause as Error).message)).toMatch(/injected move failure/);
    expect(commitFailure.leftovers).toEqual([]);
    // Unchanged: the same entries, the same tree, no backup, no staging, no services/ folder.
    expect(listing(dest)).toEqual(before);
    expect(fs.readFileSync(path.join(dest, '.wai', 'project.yaml'), 'utf8')).toBe(config);
  });

  it('names, as data, what the undo could not restore', () => {
    projectWithPart('Incoming');
    const archive = exportSpecTree().archive;
    const dest = mkTmp('wai-leftover-');
    initProject(dest, 'Existing');

    // The part's move fails, and so does moving the set-aside tree back.
    injected.failMove = (from, to) =>
      to.endsWith(path.join('services', 'billing', '.wai')) || from.includes('.wai-backups');
    let failure: CommitFailure | undefined;
    try {
      importSpecTree(archive, { destDir: dest });
    } catch (err) {
      failure = err as CommitFailure;
    }
    expect(failure).toBeInstanceOf(CommitFailure);
    const left = failure!.leftovers;
    const kept = left.find((p) => p.endsWith(path.sep + '.wai') && p.includes('.wai-backups'));
    expect(kept).toBeTruthy();
    expect(fs.existsSync(path.join(kept!, 'project.yaml'))).toBe(true);
    expect(failure!.message).toContain(kept!);
  });

  it('commitStagedTree raises a CommitFailure whose cause is the original move failure', () => {
    const staging = mkTmp('wai-raw-staging-');
    const dest = mkTmp('wai-raw-dest-');
    write(path.join(staging, '.wai', 'project.yaml'), 'name: x\n');
    injected.failMove = () => true;
    expect(() => commitStagedTree(staging, dest, ['.'])).toThrow(CommitFailure);
    injected.failMove = null;
    expect(commitStagedTree(staging, dest, ['.'])).toBe('');
    expect(fs.existsSync(path.join(dest, '.wai', 'project.yaml'))).toBe(true);
  });
});

describe('the undo helpers never raise', () => {
  it('removeCreatedFolders removes empty folders deepest first and answers the rest', () => {
    const base = mkTmp('wai-folders-');
    const a = path.join(base, 'a');
    const b = path.join(a, 'b');
    const c = path.join(base, 'c');
    fs.mkdirSync(b, { recursive: true });
    write(path.join(c, 'keep.txt'), 'x');
    expect(removeCreatedFolders([a, b, c, path.join(base, 'gone')])).toEqual([c, path.join(base, 'gone')]);
    expect(fs.existsSync(a)).toBe(false);
  });

  it('undoMoves answers each set-aside root it could not move back', () => {
    const dest = mkTmp('wai-undo-');
    const backup = path.join(dest, '.wai-backups', 'ts');
    write(path.join(backup, '.wai', 'project.yaml'), 'name: old\n');
    injected.failMove = () => true;
    expect(undoMoves(dest, backup, [], ['.'], [])).toEqual([path.join(backup, '.wai')]);
    injected.failMove = null;
    expect(undoMoves(dest, backup, [], ['.'], [backup, path.join(dest, '.wai-backups')])).toEqual([]);
    expect(fs.readFileSync(path.join(dest, '.wai', 'project.yaml'), 'utf8')).toContain('old');
    expect(fs.existsSync(path.join(dest, '.wai-backups'))).toBe(false);
  });

  it('dropStagedPartInputs refuses a path that escapes staging', () => {
    const staging = mkTmp('wai-drop-');
    expect(() => dropStagedPartInputs(staging, '../x')).toThrow(/escapes/);
    expect(dropStagedPartInputs(staging, 'nothing-here')).toBe(false);
  });
});
