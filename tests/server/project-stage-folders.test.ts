import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
// Failures injected into the files adapter: a failed rename (the set-aside) and a failed delete (best effort).
const injected = vi.hoisted(() => ({
  failRename: null as null | ((from: string, to: string) => boolean),
  failRemove: null as null | ((target: string) => boolean),
  failUpdate: false,
  renames: [] as string[],
}));
vi.mock('../../src/io/files.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/io/files.js')>();
  return {
    ...real,
    rename: (from: string, to: string): void => {
      injected.renames.push(from);
      if (injected.failRename?.(from, to)) throw new Error('injected rename failure');
      real.rename(from, to);
    },
    remove: (target: string): void => {
      if (injected.failRemove?.(target)) throw new Error('injected remove failure');
      real.remove(target);
    },
  };
});

vi.mock('../../src/server/project-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/project-store.js')>();
  return {
    ...real,
    update: (...args: Parameters<typeof real.update>): void => {
      if (injected.failUpdate) throw new Error('injected update failure');
      real.update(...args);
    },
  };
});

import { createProjectRecord, listProjectRecords, recordCheckpointFolder, registerMemberRecord, removeProjectRecord } from '../../src/server/projects.js';

// ---------------------------------------------------------------------------
// project_write_registry create / remove and a hosted record's stage folder
// (<data directory>/stages/<id>/, outside every tree): removed with the
// record, moved with a re-key (stagesTo) — refused when the target already
// holds one, renamed back when the deletion fails — and a leftover folder is
// cleared by the next create of its id, only once the id is known free.
// ---------------------------------------------------------------------------

describe('a hosted record\'s stage folder', () => {
  let dataDir: string;
  const stages = (id: string): string => path.join(dataDir, 'stages', id);
  const seedStages = (id: string, text: string): void => {
    fs.mkdirSync(stages(id), { recursive: true });
    fs.writeFileSync(path.join(stages(id), 'numbers.yaml'), text);
  };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stagefolders-'));
  });

  afterEach(() => {
    injected.failRename = null;
    injected.failRemove = null;
    injected.failUpdate = false;
    injected.renames = [];
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows */ }
  });

  const removed = (): string => path.join(dataDir, 'stages', '.removed');
  const asideNames = (): string[] => (fs.existsSync(removed()) ? fs.readdirSync(removed()) : []);

  it('is removed with its record, a member record\'s too (whose directory is never touched)', () => {
    const root = createProjectRecord(dataDir, 'shop').rootPath;
    fs.mkdirSync(path.join(root, 'web'), { recursive: true });
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    seedStages('web', 'last: 2\n');
    removeProjectRecord(dataDir, 'web');
    expect(fs.existsSync(stages('web'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'web'))).toBe(true);
    seedStages('shop', 'last: 1\n');
    removeProjectRecord(dataDir, 'shop');
    expect(fs.existsSync(stages('shop'))).toBe(false);
  });

  it('moves to stagesTo with a re-key, refused (deleting nothing) when that id already holds one', () => {
    createProjectRecord(dataDir, 'billing');
    seedStages('billing', 'last: 1\n');
    seedStages('ledger', 'last: 9\n');
    expect(() => removeProjectRecord(dataDir, 'billing', 'ledger')).toThrow(/already held under that id/);
    expect(listProjectRecords(dataDir).map((r) => r.id)).toEqual(['billing']);
    expect(fs.readFileSync(path.join(stages('billing'), 'numbers.yaml'), 'utf8')).toBe('last: 1\n');
    fs.rmSync(stages('ledger'), { recursive: true });
    removeProjectRecord(dataDir, 'billing', 'ledger');
    expect(listProjectRecords(dataDir)).toEqual([]);
    expect(fs.existsSync(stages('billing'))).toBe(false);
    expect(fs.readFileSync(path.join(stages('ledger'), 'numbers.yaml'), 'utf8')).toBe('last: 1\n');
  });

  it('is renamed back when the record\'s deletion is refused', () => {
    createProjectRecord(dataDir, 'shop');
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    seedStages('shop', 'last: 3\n');
    // A family root with a member is refused: the moved folder goes back.
    expect(() => removeProjectRecord(dataDir, 'shop', 'store')).toThrow(/still has member record/);
    expect(fs.readFileSync(path.join(stages('shop'), 'numbers.yaml'), 'utf8')).toBe('last: 3\n');
    expect(fs.existsSync(stages('store'))).toBe(false);
  });

  it('left behind is cleared by the next create of its id, never by a create refused for an existing id', () => {
    seedStages('shop', 'last: 4\n');
    createProjectRecord(dataDir, 'shop');
    expect(fs.existsSync(stages('shop'))).toBe(false);
    seedStages('shop', 'last: 5\n');
    expect(() => createProjectRecord(dataDir, 'shop')).toThrow(/already exists/);
    expect(fs.readFileSync(path.join(stages('shop'), 'numbers.yaml'), 'utf8')).toBe('last: 5\n');
  });

  it('is set aside out of every id\'s reach before the record goes, then deleted, leaving nothing under .removed/', () => {
    createProjectRecord(dataDir, 'shop');
    seedStages('shop', 'last: 1\n');
    let aside: string | undefined;
    injected.failRemove = (target) => {
      // The record is already gone and the folder is no longer under its id when the delete runs.
      if (target.includes('.removed')) {
        aside = target;
        expect(listProjectRecords(dataDir)).toEqual([]);
        expect(fs.existsSync(stages('shop'))).toBe(false);
        expect(fs.readFileSync(path.join(target, 'numbers.yaml'), 'utf8')).toBe('last: 1\n');
      }
      return false;
    };
    removeProjectRecord(dataDir, 'shop');
    expect(aside).toMatch(/[\\/]\.removed[\\/]shop-\d+$/);
    expect(asideNames()).toEqual([]);
  });

  it('refuses the removal, deleting nothing, when the set-aside rename fails', () => {
    createProjectRecord(dataDir, 'shop');
    seedStages('shop', 'last: 2\n');
    injected.failRename = (from) => from === stages('shop');
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/cannot set its stage folder aside.*Nothing was removed/);
    expect(listProjectRecords(dataDir).map((r) => r.id)).toEqual(['shop']);
    expect(fs.readFileSync(path.join(stages('shop'), 'numbers.yaml'), 'utf8')).toBe('last: 2\n');
  });

  it('is renamed back from aside when the record\'s deletion is refused', () => {
    createProjectRecord(dataDir, 'shop');
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    seedStages('shop', 'last: 3\n');
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/still has member record/);
    expect(fs.readFileSync(path.join(stages('shop'), 'numbers.yaml'), 'utf8')).toBe('last: 3\n');
    expect(asideNames()).toEqual([]);
  });

  it('a refusal for member records never moves the stage folder', () => {
    createProjectRecord(dataDir, 'shop');
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    seedStages('shop', 'last: 3\n');
    injected.renames = [];
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/still has member record/);
    expect(injected.renames).toEqual([]);
    expect(fs.readFileSync(path.join(stages('shop'), 'numbers.yaml'), 'utf8')).toBe('last: 3\n');
  });

  it('a failed rename-back parks the folder where no cleanup deletes it, and rethrows the original error', () => {
    createProjectRecord(dataDir, 'shop');
    seedStages('shop', 'last: 6\n');
    injected.failUpdate = true;
    injected.failRename = (_from, to) => to === stages('shop');
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/injected update failure.*kept at .*restore-failed/);
    injected.failRename = null;
    injected.failUpdate = false;
    expect(listProjectRecords(dataDir).map((r) => r.id)).toEqual(['shop']);
    const [parked] = asideNames();
    expect(parked).toMatch(/^shop-[0-9]+\.restore-failed$/);
    // A later removal's cleanup leaves it, even long past any grace period.
    fs.renameSync(path.join(removed(), parked!), path.join(removed(), 'shop-1000.restore-failed'));
    createProjectRecord(dataDir, 'other');
    removeProjectRecord(dataDir, 'other');
    expect(asideNames()).toEqual(['shop-1000.restore-failed']);
    expect(fs.readFileSync(path.join(removed(), 'shop-1000.restore-failed', 'numbers.yaml'), 'utf8')).toBe('last: 6\n');
  });

  it('a set-aside folder whose delete failed is never found by a reused id, and the next removal retries it', () => {
    const root = createProjectRecord(dataDir, 'shop').rootPath;
    fs.mkdirSync(path.join(root, 'web'), { recursive: true });
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    seedStages('web', 'last: 7\n');
    injected.failRemove = (target) => target.includes('.removed');
    removeProjectRecord(dataDir, 'web');
    injected.failRemove = null;
    // Left aside, out of the id's reach: a member registered again under "web" inherits nothing.
    expect(asideNames()).toHaveLength(1);
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    expect(fs.existsSync(stages('web'))).toBe(false);
    // A young leftover may be an in-progress removal's: the next removal leaves it alone.
    createProjectRecord(dataDir, 'other');
    removeProjectRecord(dataDir, 'other');
    expect(asideNames()).toHaveLength(1);
    // Past the grace period the next removal deletes it.
    const [left] = asideNames();
    fs.renameSync(path.join(removed(), left!), path.join(removed(), 'web-1000'));
    createProjectRecord(dataDir, 'third');
    removeProjectRecord(dataDir, 'third');
    expect(asideNames()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A hosted record's checkpoint folder (<data directory>/checkpoints/<id>/,
// outside every tree) goes with its record as the stage folder does: set
// aside then deleted on removal, moved with a re-key (after the stage folder),
// refused when the re-key's target holds either folder, and renamed back when
// a removal fails; a leftover is cleared by the next create of its id.
// ---------------------------------------------------------------------------

describe('a hosted record\'s checkpoint folder', () => {
  let dataDir: string;
  const folder = (kind: 'stages' | 'checkpoints', id: string): string => path.join(dataDir, kind, id);
  const seed = (kind: 'stages' | 'checkpoints', id: string, text: string): void => {
    fs.mkdirSync(folder(kind, id), { recursive: true });
    fs.writeFileSync(path.join(folder(kind, id), 'marker.txt'), text);
  };
  const marker = (kind: 'stages' | 'checkpoints', id: string): string => fs.readFileSync(path.join(folder(kind, id), 'marker.txt'), 'utf8');
  const asideNames = (kind: 'stages' | 'checkpoints'): string[] => {
    const removed = path.join(dataDir, kind, '.removed');
    return fs.existsSync(removed) ? fs.readdirSync(removed) : [];
  };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-checkpointfolders-'));
  });

  afterEach(() => {
    injected.failRename = null;
    injected.failRemove = null;
    injected.failUpdate = false;
    injected.renames = [];
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows */ }
  });

  it('is placed at <data directory>/checkpoints/<record id>/ for the root of an active record, a member\'s derived root included', () => {
    const root = createProjectRecord(dataDir, 'shop').rootPath;
    registerMemberRecord(dataDir, { id: 'web', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'shop', memberPath: 'web' });
    expect(recordCheckpointFolder(dataDir, root)).toBe(folder('checkpoints', 'shop'));
    expect(recordCheckpointFolder(dataDir, path.join(root, 'web'))).toBe(folder('checkpoints', 'web'));
    expect(recordCheckpointFolder(dataDir, path.join(dataDir, 'nowhere'))).toBeNull();
  });

  it('is set aside then deleted with its record, the stage folder first, leaving nothing under either .removed/', () => {
    createProjectRecord(dataDir, 'shop');
    seed('stages', 'shop', 'versions');
    seed('checkpoints', 'shop', 'checkpoints');
    injected.renames = [];
    removeProjectRecord(dataDir, 'shop');
    expect(injected.renames.filter((from) => !from.endsWith('.tmp'))).toEqual([folder('stages', 'shop'), folder('checkpoints', 'shop')]);
    expect(fs.existsSync(folder('checkpoints', 'shop'))).toBe(false);
    expect(asideNames('checkpoints')).toEqual([]);
    expect(asideNames('stages')).toEqual([]);
  });

  it('moves with a re-key after the stage folder, refused (moving nothing) when the target holds a checkpoint folder', () => {
    createProjectRecord(dataDir, 'billing');
    seed('stages', 'billing', 'versions');
    seed('checkpoints', 'billing', 'checkpoints');
    seed('checkpoints', 'ledger', 'someone else\'s');
    injected.renames = [];
    expect(() => removeProjectRecord(dataDir, 'billing', 'ledger')).toThrow(/cannot move its checkpoint folder to "ledger": a checkpoint folder is already held under that id\. Nothing was removed/);
    expect(injected.renames).toEqual([]);
    expect(listProjectRecords(dataDir).map((r) => r.id)).toEqual(['billing']);
    expect(marker('stages', 'billing')).toBe('versions');
    expect(fs.existsSync(folder('stages', 'ledger'))).toBe(false);
    fs.rmSync(folder('checkpoints', 'ledger'), { recursive: true });
    removeProjectRecord(dataDir, 'billing', 'ledger');
    expect(listProjectRecords(dataDir)).toEqual([]);
    expect(marker('stages', 'ledger')).toBe('versions');
    expect(marker('checkpoints', 'ledger')).toBe('checkpoints');
    expect(fs.existsSync(folder('checkpoints', 'billing'))).toBe(false);
  });

  it('a failed checkpoint set-aside refuses the removal, the stage folder already moved renamed back', () => {
    createProjectRecord(dataDir, 'shop');
    seed('stages', 'shop', 'versions');
    seed('checkpoints', 'shop', 'checkpoints');
    injected.failRename = (from) => from === folder('checkpoints', 'shop');
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/cannot set its checkpoint folder aside.*Nothing was removed/);
    expect(listProjectRecords(dataDir).map((r) => r.id)).toEqual(['shop']);
    expect(marker('stages', 'shop')).toBe('versions');
    expect(marker('checkpoints', 'shop')).toBe('checkpoints');
    expect(asideNames('stages')).toEqual([]);
  });

  it('both are renamed back when the record\'s deletion fails', () => {
    createProjectRecord(dataDir, 'shop');
    seed('stages', 'shop', 'versions');
    seed('checkpoints', 'shop', 'checkpoints');
    injected.failUpdate = true;
    expect(() => removeProjectRecord(dataDir, 'shop')).toThrow(/injected update failure/);
    injected.failUpdate = false;
    expect(marker('stages', 'shop')).toBe('versions');
    expect(marker('checkpoints', 'shop')).toBe('checkpoints');
    expect(asideNames('checkpoints')).toEqual([]);
  });

  it('left behind is cleared by the next create of its id', () => {
    seed('checkpoints', 'shop', 'orphaned');
    createProjectRecord(dataDir, 'shop');
    expect(fs.existsSync(folder('checkpoints', 'shop'))).toBe(false);
  });
});
