import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { bind, follow, type SessionBinding } from '../../../src/mcp/shared/session-binding.js';

// ---------------------------------------------------------------------------
// session_binding_resolver: the binding a session starts with (the pinned
// project folder, the binding rule from the launch folder, the launch folder),
// and the binding its client's workspace roots give.
// ---------------------------------------------------------------------------

let base = '';
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-bind-'))); });
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const folder = (...parts: string[]): string => { const dir = path.join(base, ...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
/** A folder holding a project with an L0. */
const project = (name: string): string => {
  const dir = folder(name);
  folder(name, '.wai', 'specs');
  fs.writeFileSync(path.join(dir, '.wai', 'specs', '.index.yaml'), 'name: x\n');
  return dir;
};
const uri = (dir: string): string => pathToFileURL(dir).href;

describe('session_binding_resolver.bind', () => {
  it('binds the launch folder\'s own project, or the ancestor inside the repository', () => {
    const p = project('p');
    folder('p', '.git');
    const below = folder('p', 'src', 'deep');
    expect(bind(p)).toEqual({ root: p, folder: p, how: 'cwd' });
    expect(bind(below)).toMatchObject({ root: p, folder: below, how: expect.stringMatching(/^walked up to ancestor/) });
  });

  it('a pinned folder wins while it holds a .wai, and is the session folder when it holds either marker', () => {
    const p = project('p');
    const pinned = folder('pinned');
    expect(bind(p, pinned)).toMatchObject({ root: p, folder: p });
    folder('pinned', '.wairon');
    expect(bind(p, pinned)).toMatchObject({ root: p, folder: pinned });
    folder('pinned', '.wai');
    expect(bind(p, pinned)).toEqual({ root: pinned, folder: pinned, how: 'WAIRON_PROJECT_DIR (pinned at install)' });
  });

  it('a folder with a .wai of its own but no L0, or with no project at all, binds itself', () => {
    const early = folder('early');
    folder('early', '.git');
    folder('early', '.wai');
    expect(bind(early)).toMatchObject({ root: early, folder: early, how: 'cwd (its .wai holds no L0 yet)' });
    const none = folder('none');
    folder('none', '.git');
    expect(bind(none)).toMatchObject({ root: none, folder: none, how: 'cwd (no project binds this folder)' });
  });
});

describe('session_binding_resolver.follow', () => {
  const had = (): SessionBinding => ({ root: path.join(base, 'had'), folder: path.join(base, 'had'), how: 'cwd' });

  it('binds the first root that holds a tree, the first root the session folder either way', () => {
    const plain = folder('plain');
    const p = project('p');
    const q = project('q');
    expect(follow(had(), [uri(plain), uri(p), uri(q)])).toEqual({ root: p, folder: plain, how: 'client workspace root' });
    expect(follow(had(), [uri(plain)])).toEqual({ ...had(), folder: plain });
  });

  it('leaves the binding as it is for no roots, and for roots the protocol library refuses whole', () => {
    const p = project('p');
    expect(follow(had(), [])).toEqual(had());
    expect(follow(had(), [uri(p), 'https://example.com/p'])).toEqual(had());
    expect(follow(had(), [uri(p).replace('file:///', 'file:/')])).toEqual(had());
  });

  it.runIf(process.platform === 'win32')('leaves the binding as it is for a root that names no folder of this machine', () => {
    const p = project('p');
    expect(follow(had(), ['file:///home/me/workspace', uri(p)])).toEqual(had());
  });
});
