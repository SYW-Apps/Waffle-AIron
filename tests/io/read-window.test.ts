import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { files } from '../../src/io/index.js';
import { countingFs } from '../helpers/counting-fs.js';

// ---------------------------------------------------------------------------
// files_adapter.withReadWindow: one look per path, and never a stale one after
// a write made here. The tests change the disk behind the adapter's back (with
// node's own fs) to tell a look that was kept from one that was made anew.
// ---------------------------------------------------------------------------

const temps: string[] = [];
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-window-')));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

describe('a read window', () => {
  it('answers each question about a path from its first look, and the disk again once it ends', () => {
    const dir = tmp();
    const there = path.join(dir, 'there.txt');
    const late = path.join(dir, 'late.txt');
    fs.writeFileSync(there, 'one');
    files.withReadWindow(() => {
      expect(files.stat(there).size).toBe(3);
      expect(files.exists(late)).toBe(false);
      expect(files.list(dir)).toEqual(['there.txt']);
      expect(() => files.stat(late)).toThrow(/ENOENT/);
      expect(() => files.lstat(late)).toThrow(/ENOENT/);
      fs.writeFileSync(there, 'longer');
      fs.writeFileSync(late, '');
      expect(files.stat(there).size).toBe(3);
      expect(files.exists(late)).toBe(false);
      expect(files.statOrNull(late)).toBeUndefined();
      expect(files.listEntries(dir).map((e) => e.name)).toEqual(['there.txt']);
      expect(() => files.lstat(late)).toThrow(/ENOENT/);
      // The content is never kept.
      expect(files.readText(there)).toBe('longer');
    });
    expect(files.stat(there).size).toBe(6);
    expect(files.exists(late)).toBe(true);
    expect(files.readWindowMark()).toBeNull();
  });

  it('hands out a list a caller may change', () => {
    const dir = tmp();
    for (const n of ['b', 'a']) fs.writeFileSync(path.join(dir, n), '');
    files.withReadWindow(() => {
      files.listEntries(dir).length = 0;
      expect(files.list(dir).sort()).toEqual(['a', 'b']);
    });
  });

  it('forgets every look at a write made through the adapter, also one that failed', () => {
    const dir = tmp();
    const other = path.join(dir, 'other.txt');
    files.withReadWindow(() => {
      const changes: Array<() => void> = [
        () => files.writeText(path.join(dir, 'w.txt'), 'x'),
        () => files.writeBytes(path.join(dir, 'b.bin'), new Uint8Array([1])),
        () => files.ensureDir(path.join(dir, 'd', 'e')),
        () => files.makeDir(path.join(dir, 'm')),
        () => files.rename(path.join(dir, 'w.txt'), path.join(dir, 'r.txt')),
        () => files.copyFile(path.join(dir, 'r.txt'), path.join(dir, 'c.txt')),
        () => files.copy(path.join(dir, 'd'), path.join(dir, 'd2'), { recursive: true }),
        () => files.closeDescriptor(files.openNew(path.join(dir, 'n.txt'))),
        () => files.closeDescriptor(files.openForWrite(path.join(dir, 'n.txt'))),
        () => files.removeFile(path.join(dir, 'n.txt')),
        () => files.removeFileIfPresent(path.join(dir, 'c.txt')),
        () => files.removeEmptyDir(path.join(dir, 'm')),
        () => files.remove(path.join(dir, 'd2')),
        () => { expect(() => files.removeFile(path.join(dir, 'never'))).toThrow(/ENOENT/); },
      ];
      for (const change of changes) {
        fs.rmSync(other, { force: true });
        files.refreshReadWindow();
        expect(files.exists(other)).toBe(false);
        fs.writeFileSync(other, '');
        const before = files.readWindowMark();
        change();
        expect(files.readWindowMark()).not.toBe(before);
        expect(files.exists(other)).toBe(true);
      }
    });
  });

  it('shares its looks with the windows inside it, and ends with the outermost also when the work throws', () => {
    const dir = tmp();
    const file = path.join(dir, 'f.txt');
    expect(() => files.withReadWindow(() => {
      expect(files.exists(file)).toBe(false);
      const mark = files.readWindowMark();
      files.withReadWindow(() => {
        fs.writeFileSync(file, '');
        expect(files.exists(file)).toBe(false);
      });
      expect(files.readWindowMark()).toBe(mark);
      expect(files.exists(file)).toBe(false);
      throw new Error('the work failed');
    })).toThrow('the work failed');
    expect(files.readWindowMark()).toBeNull();
    expect(files.exists(file)).toBe(true);
  });

  it('refuses work that answers a promise', () => {
    expect(() => files.withReadWindow((async () => undefined) as unknown as () => void)).toThrow(/promise/);
    expect(files.readWindowMark()).toBeNull();
  });

  it('looks at the disk once however often it is asked', () => {
    const dir = tmp();
    const asked = countingFs('statSync', () => {
      files.withReadWindow(() => { for (let i = 0; i < 50; i++) { files.exists(dir); files.statOrNull(dir); files.stat(dir); } });
    });
    expect(asked.get(dir)).toBe(1);
  });
});

describe('a read trace inside a window', () => {
  it('notes a path as the window looked at it, and movedSince asks the disk', () => {
    const dir = tmp();
    const file = path.join(dir, 'f.txt');
    fs.writeFileSync(file, 'one');
    files.withReadWindow(() => {
      files.stat(file);
      const trace = files.openReadTrace();
      files.exists(file);
      files.list(dir);
      files.closeReadTrace(trace);
      expect(files.movedSince(trace)).toBeUndefined();
      fs.writeFileSync(file, 'another');
      expect(files.movedSince(trace)).toBe(file);
    });
  });
});
