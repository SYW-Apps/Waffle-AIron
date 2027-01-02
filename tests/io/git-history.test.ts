import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as gh from '../../src/io/git-history.js';

describe('io/git-history (git_history_adapter): history and objects through git', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows */ }
    }
  });
  const tmp = (): string => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-githist-')));
    dirs.push(d);
    return d;
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=t@x.io', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (root: string, rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const commit = (root: string, msg: string): string => {
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', msg);
    return git(root, 'rev-parse', 'HEAD');
  };
  const init = (root: string): void => {
    git(root, 'init', '-q', '-b', 'main');
  };

  function repo() {
    const root = tmp();
    init(root);
    write(root, 'a.txt', 'one');
    write(root, 'sub/b.txt', 'bee');
    const c1 = commit(root, 'c1');
    write(root, 'a.txt', 'two');
    const c2 = commit(root, 'c2');
    return { root, c1, c2 };
  }

  it('resolves refs, walks first parents, parents and describe', () => {
    const { root, c1, c2 } = repo();
    expect(gh.resolveRef(root, 'main')).toBe(c2);
    expect(gh.resolveRef(root, 'nope')).toBeNull();
    expect(gh.firstParents(root, c2)).toEqual([c2, c1]);
    expect(gh.parents(root, c2)).toEqual([c1]);
    expect(gh.parents(root, c1)).toEqual([]);
    const d = gh.describe(root, c1);
    expect(d.commit).toBe(c1);
    expect(d.author).toBe('Tester <t@x.io>');
    expect(new Date(d.at).getTime()).toBeGreaterThan(0);
  });

  it('reports both parents of a merge, first being the branch merged into', () => {
    const { root, c2 } = repo();
    git(root, 'checkout', '-q', '-b', 'side');
    write(root, 'side.txt', 's');
    const s = commit(root, 's');
    git(root, 'checkout', '-q', 'main');
    git(root, 'merge', '-q', '--no-ff', '-m', 'm', 'side');
    const m = git(root, 'rev-parse', 'HEAD');
    expect(gh.parents(root, m)).toEqual([c2, s]);
    expect(gh.firstParents(root, m)).toEqual([m, c2, expect.any(String)]);
  });

  it('reads files, lists files and blobs, and finds the last change', () => {
    const { root, c1, c2 } = repo();
    expect(Buffer.from(gh.fileAt(root, c1, 'a.txt')!).toString()).toBe('one');
    expect(Buffer.from(gh.fileAt(root, c2, 'a.txt')!).toString()).toBe('two');
    expect(gh.fileAt(root, c2, 'missing.txt')).toBeNull();
    expect(gh.filesAt(root, c2, 'sub')).toEqual(['sub/b.txt']);
    expect(gh.filesAt(root, c2, 'nofolder')).toEqual([]);
    const blobs = gh.blobsAt(root, c2, '.');
    expect(Object.keys(blobs).sort()).toEqual(['a.txt', 'sub/b.txt']);
    expect(blobs['sub/b.txt']).toBe(git(root, 'rev-parse', 'HEAD:sub/b.txt'));
    expect(gh.blobsAt(root, c2, 'nofolder')).toEqual({});
    expect(gh.lastChange(root, c2, 'sub/b.txt')).toBe(c1);
    expect(gh.lastChange(root, c2, 'a.txt')).toBe(c2);
    expect(gh.lastChange(root, c2, 'never.txt')).toBeNull();
  });

  it('answers repository-root-relative paths from a subfolder', () => {
    const { root, c2 } = repo();
    const sub = path.join(root, 'sub');
    expect(gh.pathInRepository(root)).toBe('');
    expect(gh.pathInRepository(sub)).toBe('sub/');
    expect(gh.filesAt(sub, c2, 'sub')).toEqual(['sub/b.txt']);
    expect(gh.lastChange(sub, c2, 'a.txt')).toBe(c2);
  });

  it('reads many objects in one process; a missing name is absent', () => {
    const { root, c1 } = repo();
    const blob = git(root, 'rev-parse', `${c1}:a.txt`);
    const got = gh.readObjects(root, [blob, `${c1}:sub/b.txt`, `${c1}:ghost.txt`]);
    expect(Object.keys(got).sort()).toEqual([blob, `${c1}:sub/b.txt`].sort());
    expect(Buffer.from(got[blob]).toString()).toBe('one');
    expect(Buffer.from(got[`${c1}:sub/b.txt`]).toString()).toBe('bee');
    expect(gh.readObjects(root, [])).toEqual({});
  });

  it('reads a blob that is not UTF-8 losslessly, alone and in a batch', () => {
    const root = tmp();
    init(root);
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0xc3, 0x28, 0x0a, 0x80, 0x41]);
    fs.writeFileSync(path.join(root, 'bin.dat'), raw);
    write(root, 'after.txt', 'tail');
    const c = commit(root, 'bin');
    expect(Array.from(gh.fileAt(root, c, 'bin.dat')!)).toEqual(Array.from(raw));
    const got = gh.readObjects(root, [`${c}:bin.dat`, `${c}:after.txt`]);
    expect(Array.from(got[`${c}:bin.dat`])).toEqual(Array.from(raw));
    expect(Buffer.from(got[`${c}:after.txt`]).toString()).toBe('tail');
  });

  it('reads blobs past Node\'s 1 MiB output default, alone and in a batch', () => {
    const root = tmp();
    init(root);
    const big = Buffer.alloc(3 * 1024 * 1024, 0x61);
    fs.writeFileSync(path.join(root, 'big.txt'), big);
    fs.writeFileSync(path.join(root, 'big2.txt'), Buffer.alloc(2 * 1024 * 1024, 0x62));
    const c = commit(root, 'big');
    expect(gh.fileAt(root, c, 'big.txt')!.byteLength).toBe(big.length);
    const got = gh.readObjects(root, [`${c}:big.txt`, `${c}:big2.txt`]);
    expect(got[`${c}:big.txt`].byteLength).toBe(big.length);
    expect(got[`${c}:big2.txt`].byteLength).toBe(2 * 1024 * 1024);
  });

  it('raises a read that failed rather than answering it as an absent file', () => {
    const { c2 } = repo();
    // No such folder: git never ran, which is no answer about the file.
    expect(() => gh.fileAt(path.join(tmp(), 'gone'), c2, 'a.txt')).toThrow(/cannot read 'a.txt'/);
  });

  describe('fetchBranch', () => {
    function withOrigin() {
      const base = tmp();
      const origin = path.join(base, 'origin');
      fs.mkdirSync(origin);
      init(origin);
      write(origin, 'f.txt', '1');
      commit(origin, 'o1');
      write(origin, 'f.txt', '2');
      const tip = commit(origin, 'o2');
      git(origin, 'branch', 'stage');
      const clone = path.join(base, 'clone');
      git(base, 'clone', '-q', origin, clone);
      return { origin, clone, tip };
    }

    it('fetches an existing branch into origin/<branch>', () => {
      const { origin, clone } = withOrigin();
      git(origin, 'checkout', '-q', 'stage');
      write(origin, 'g.txt', 'g');
      const stageTip = commit(origin, 'on stage');
      expect(gh.fetchBranch(clone, 'stage')).toBe(true);
      expect(gh.resolveRef(clone, 'origin/stage')).toBe(stageTip);
    });

    it('answers false and fetches nothing when origin lacks the branch', () => {
      const { clone } = withOrigin();
      expect(gh.fetchBranch(clone, 'not-cut')).toBe(false);
      expect(gh.resolveRef(clone, 'origin/not-cut')).toBeNull();
    });

    it('answers false for a branch origin has only as the suffix of another (feature/<branch>)', () => {
      const { origin, clone } = withOrigin();
      git(origin, 'branch', 'feature/cut');
      expect(gh.fetchBranch(clone, 'cut')).toBe(false);
      expect(gh.resolveRef(clone, 'origin/cut')).toBeNull();
    });

    it('prunes a stale origin/<branch> once origin deleted the branch', () => {
      const { origin, clone, tip } = withOrigin();
      expect(gh.fetchBranch(clone, 'stage')).toBe(true);
      expect(gh.resolveRef(clone, 'origin/stage')).toBe(tip);
      git(origin, 'branch', '-D', 'stage');
      expect(gh.fetchBranch(clone, 'stage')).toBe(false);
      expect(gh.resolveRef(clone, 'origin/stage')).toBeNull();
    });

    it('deepens a shallow clone to the whole history', () => {
      const { origin, tip } = withOrigin();
      const shallow = path.join(tmp(), 'shallow');
      git(os.tmpdir(), 'clone', '-q', '--depth', '1', pathToUrl(origin), shallow);
      expect(git(shallow, 'rev-parse', '--is-shallow-repository')).toBe('true');
      expect(gh.fetchBranch(shallow, 'main')).toBe(true);
      expect(gh.firstParents(shallow, 'origin/main')).toHaveLength(2);
      expect(gh.resolveRef(shallow, 'origin/main')).toBe(tip);
    });

    it('fails naming the branch when there is no origin', () => {
      const root = tmp();
      init(root);
      write(root, 'x', 'x');
      commit(root, 'x');
      expect(() => gh.fetchBranch(root, 'stage')).toThrow(/'stage'/);
    });
  });
});

function pathToUrl(p: string): string {
  return 'file://' + (p.startsWith('/') ? '' : '/') + p.replace(/\\/g, '/');
}
