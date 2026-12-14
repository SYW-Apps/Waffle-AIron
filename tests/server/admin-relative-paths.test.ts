import { describe, it, expect } from 'vitest';
import * as os from 'node:os';
import * as path from 'node:path';
import { OUTSIDE_PROJECT, pathRelativeTo, textRelativeTo } from '../../src/server/project-relative.js';

// ---------------------------------------------------------------------------
// A hosted import's answer restates every path relative to the project's root
// and never names an instance path: only whole path segments of the root are
// taken out (the root `.../projects/p1` never rewrites `.../projects/p10/x`),
// with either separator and case-folded where the volume folds case, and a
// path outside the root is named as outside the project, never absolutely.
// ---------------------------------------------------------------------------

const projects = path.resolve(os.tmpdir(), 'wairon-instance', 'projects');
const root = path.join(projects, 'p1');
const forward = (p: string): string => p.split(path.sep).join('/');
const pathToUrl = (p: string): string => `file://${forward(p).startsWith('/') ? '' : '/'}${forward(p)}`;

describe('textRelativeTo — the root on path-segment boundaries only', () => {
  it('reads a path beneath the root relative in forward slashes and the root itself as `.`', () => {
    expect(textRelativeTo(root, `could not write ${path.join(root, '.wai', 'specs', 'a.yaml')}`)).toBe('could not write .wai/specs/a.yaml');
    expect(textRelativeTo(root, `could not write ${forward(root)}/.wai/b.yaml`)).toBe('could not write .wai/b.yaml');
    expect(textRelativeTo(root, `"${root}"`)).toBe('"."');
    expect(textRelativeTo(root, `(${root}), ${root}: done`)).toBe('(.), .: done');
  });

  it('names the root at a sentence\'s end in words, never as `..`', () => {
    expect(textRelativeTo(root, `the tree at ${root}.`)).toBe('the tree at the project root.');
    expect(textRelativeTo(root, `rename failed: ${root}. Retry`)).toBe('rename failed: the project root. Retry');
  });

  it('reads a name running on past the root\'s with a character a folder name holds as a sibling, outside the project', () => {
    for (const tail of [' copy', '+old', '(2)', '\u00e9', '\u0434']) {
      const answered = textRelativeTo(root, `see ${root}${tail}${path.sep}x.yaml`);
      expect(answered, tail).toContain(OUTSIDE_PROJECT);
      expect(answered, tail).not.toContain(projects);
      expect(answered, tail).not.toMatch(/^see \./);
    }
  });

  it('finds the root after text whose case conversion changes its length', () => {
    // U+0130 lowers to two code units: a match found in a lowered copy of the
    // text and sliced out of the original lands on the wrong characters.
    const answered = textRelativeTo(root, `\u0130\u0130\u0130\u0130 spec ${path.join(root, '.wai', 'specs', 'a.yaml')} failed; sibling ${path.join(projects, 'p2', 'secret')}`);
    expect(answered).toBe(`\u0130\u0130\u0130\u0130 spec .wai/specs/a.yaml failed; sibling ${OUTSIDE_PROJECT}`);
  });

  it.runIf(process.platform === 'win32')('leaves no absolute Windows path after length-changing text', () => {
    const answered = textRelativeTo(String.raw`C:\srv\projects\p1`, '\u0130\u0130\u0130\u0130 spec ' + String.raw`C:\srv\projects\p1\.wai\specs\a.yaml failed; sibling C:\srv\projects\p2\secret`);
    expect(answered).toBe(`\u0130\u0130\u0130\u0130 spec .wai/specs/a.yaml failed; sibling ${OUTSIDE_PROJECT}`);
    expect(answered).not.toMatch(/[A-Za-z]:\\/);
  });

  it('never rewrites a sibling whose name begins with the root\'s, and names it as outside the project', () => {
    const sibling = path.join(projects, 'p10', 'x.yaml');
    const answered = textRelativeTo(root, `also locked: ${sibling}, and ${forward(path.join(projects, 'p1.bak'))}`);
    expect(answered).toBe(`also locked: ${OUTSIDE_PROJECT}, and ${OUTSIDE_PROJECT}`);
    expect(answered).not.toContain('p10');
    expect(answered).not.toContain(projects);
  });

  it('names a backup beside the root as outside the project, never by its instance path', () => {
    const backup = path.join(projects, '.wai-backup-1', '.wai');
    const answered = textRelativeTo(root, `the previous tree is kept at ${backup} (recoverable)`);
    expect(answered).toBe(`the previous tree is kept at ${OUTSIDE_PROJECT} (recoverable)`);
  });

  it('takes the root out of a path wrapped in a file URL', () => {
    const url = `file://${forward(root).startsWith('/') ? '' : '/'}${forward(root)}/.wai/x.yaml`;
    const answered = textRelativeTo(root, `see ${url} and ${pathToUrl(path.join(projects, 'p2', 'y'))}`);
    expect(answered).toBe(`see .wai/x.yaml and ${OUTSIDE_PROJECT}`);
    expect(answered).not.toContain(forward(projects));
  });

  it.runIf(process.platform === 'win32')('takes the root out of a path behind a Windows long-path or device prefix', () => {
    const answered = textRelativeTo(String.raw`C:\srv\projects\p1`, String.raw`open \\?\C:\srv\projects\p1\x.yaml; lock \\.\C:\srv\projects\p2\y`);
    expect(answered).toBe(`open x.yaml; lock ${OUTSIDE_PROJECT}`);
    expect(answered).not.toMatch(/[A-Za-z]:\\/);
  });

  it.runIf(process.platform === 'win32')('matches the root case-insensitively with either separator on Windows', () => {
    const shouted = root.toUpperCase();
    expect(textRelativeTo(root, `failed at ${forward(shouted)}/.wai/c.yaml`)).toBe('failed at .wai/c.yaml');
    expect(textRelativeTo(root, `failed at ${shouted}\\.wai\\c.yaml`)).toBe('failed at .wai/c.yaml');
    expect(textRelativeTo(root, `failed at ${path.join(projects, 'P10', 'x')}`)).toBe(`failed at ${OUTSIDE_PROJECT}`);
  });
});

describe('pathRelativeTo — never an absolute path outside the root', () => {
  it('answers a path beneath the root relative, the root as `.`, and anything else as outside the project', () => {
    expect(pathRelativeTo(root, path.join(root, '.wai-backup-1'))).toBe('.wai-backup-1');
    expect(pathRelativeTo(root, root)).toBe('.');
    expect(pathRelativeTo(root, path.join(projects, 'p10', 'x'))).toBe(OUTSIDE_PROJECT);
    expect(pathRelativeTo(root, projects)).toBe(OUTSIDE_PROJECT);
  });
});
