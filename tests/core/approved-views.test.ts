import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { ApprovedViewStore } from '../../src/core/approved-views.js';

describe('approved_view_store', () => {
  let root: string;
  afterEach(() => {
    setProjectRoot(null);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  });
  const dir = (): string => path.join(root, '.wai', '.local', 'approved-views');

  it('keeps views by digest, never rewrites one held, reads them back and prunes the rest', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-av-'));
    fs.mkdirSync(path.join(root, '.wai'), { recursive: true });
    setProjectRoot(root);
    const store = new ApprovedViewStore();
    expect(store.view('aa')).toBeNull();
    store.keep({ aa: { id: 'a' }, bb: { id: 'b' } });
    expect(fs.readdirSync(dir()).sort()).toEqual(['aa.json', 'bb.json']);
    expect(fs.readFileSync(path.join(root, '.wai', '.gitignore'), 'utf8')).toContain('.local/');
    // A digest names its content: a second keep leaves the file as it is.
    store.keep({ aa: { id: 'changed' } });
    expect(store.view('aa')).toEqual({ id: 'a' });
    // A digest in `<algorithm>:<digest>` form names the same file.
    expect(store.view('sha256:bb')).toEqual({ id: 'b' });
    fs.writeFileSync(path.join(dir(), 'cc.json'), '{ not json');
    expect(store.view('cc')).toBeNull();
    store.prune(new Set(['bb']));
    expect(fs.readdirSync(dir())).toEqual(['bb.json']);
  });
});
