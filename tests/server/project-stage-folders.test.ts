import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createProjectRecord, listProjectRecords, registerMemberRecord, removeProjectRecord } from '../../src/server/projects.js';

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
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows */ }
  });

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
});
