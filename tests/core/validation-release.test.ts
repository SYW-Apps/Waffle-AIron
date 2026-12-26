import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { workspaceFor } from '../../src/core/specs.js';
import * as codeModelCache from '../../src/core/lookup/code-model-cache.js';
import * as codeModelLoader from '../../src/core/lookup/code-model-loader.js';
import * as fingerprint from '../../src/core/content-fingerprint.js';
import * as memo from '../../src/core/validation-memo.js';
import { releaseRoot as portalReleaseRoot } from '../../src/core/validation.js';
import { releaseOnThread } from '../../src/core/validation-runner.js';
import type { CachedCodeModel } from '../../src/models/lookup.js';
import type { RootRelease } from '../../src/utils/root-release.js';

// The release chain of the validator: validator_portal.releaseRoot drops this
// process's remembered runs (validation_memo → validation_memo_cache), code
// models and file digests (code_model_loader → code_model_cache,
// content_fingerprint → file_digest_cache), never under a kept root; the
// thread side (releaseOnThread) first releases its own workspaces for the
// session, then drops what it and the release name.
process.env.WAIRON_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-release-cache-'));
const tmp = (): string => path.resolve(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-vrel-')));
const model = (tag: string): CachedCodeModel => ({ fingerprint: tag } as unknown as CachedCodeModel);
const digest = { size: 1, modifiedAt: 1, changedAt: 1, inode: 1, digest: 'd' };
const entry = (optionsKey: string): memo.ValidationMemoEntry => ({
  optionsKey, treeFingerprint: 't', codeFingerprint: 'c', inputs: { paths: [], listed: [] }, inputsFingerprint: 'i',
  result: { valid: true, issues: [], validatorVersion: 'x' } as unknown as memo.ValidationMemoEntry['result'],
});

function fill(root: string, member: string): void {
  codeModelCache.put(root, model(`m-${root}`));
  codeModelCache.put(member, model(`m-${member}`));
  fingerprint.put(path.join(root, 'src', 'a.ts'), digest);
  fingerprint.put(path.join(member, 'src', 'b.ts'), digest);
  memo.put(root, entry('owner'));
  memo.put(root, entry('as_complete'));
  memo.put(member, entry('owner'));
}

describe('validator release by root', () => {
  it('each cache drops what lies under a released root and keeps what lies under a kept root', () => {
    const root = tmp();
    const member = path.join(root, 'member');
    const other = tmp();
    fill(root, member);
    codeModelCache.put(other, model('other'));
    const release: RootRelease = { roots: [root], keep: [member, other], session: 's' };
    codeModelLoader.releaseRoot(release);
    memo.releaseRemembered(release);
    // The released root's code model, digests and remembered runs (every options key) are gone.
    expect(codeModelCache.get(root)).toBeNull();
    expect(fingerprint.get(path.join(root, 'src', 'a.ts'))).toBeUndefined();
    expect(memo.get(root, 'owner', 't', 'c')).toBeUndefined();
    expect(memo.get(root, 'as_complete', 't', 'c')).toBeUndefined();
    // A kept member folder inside it, and another root, keep theirs.
    expect(fingerprint.get(path.join(member, 'src', 'b.ts'))).toEqual(digest);
    expect(codeModelCache.get(member)?.fingerprint).toBe(`m-${member}`);
    expect(memo.get(member, 'owner', 't', 'c')).toBeDefined();
    expect(codeModelCache.get(other)?.fingerprint).toBe('other');
    // Idempotent.
    expect(() => { codeModelLoader.releaseRoot(release); memo.releaseRemembered(release); }).not.toThrow();
  });

  it('a released root never takes a sibling folder that shares its name as a prefix', () => {
    const root = tmp();
    const sibling = `${root}-two`;
    fingerprint.put(path.join(sibling, 'x.ts'), digest);
    fingerprint.releaseRoot({ roots: [root], keep: [], session: 's' });
    expect(fingerprint.get(path.join(sibling, 'x.ts'))).toEqual(digest);
  });

  it('validator_portal.releaseRoot gives back this process\'s runs, code models and digests', () => {
    const root = tmp();
    const member = path.join(root, 'member');
    fill(root, member);
    portalReleaseRoot({ roots: [root], keep: [member], session: 's' });
    expect(codeModelCache.get(root)).toBeNull();
    expect(fingerprint.get(path.join(root, 'src', 'a.ts'))).toBeUndefined();
    expect(memo.get(root, 'owner', 't', 'c')).toBeUndefined();
    expect(memo.get(member, 'owner', 't', 'c')).toBeDefined();
  });

  it('on the thread: releases the session\'s own workspaces and drops their roots and the release\'s, never a root either side holds', () => {
    const own = tmp(); // looked up on "the thread" by the closed session alone
    const named = tmp(); // released by the main side, never looked up here
    const held = tmp(); // looked up here by another session: kept on this side
    runWithProjectRoot(own, () => workspaceFor(own), { id: 't1' });
    runWithProjectRoot(held, () => workspaceFor(held), { id: 't2' });
    for (const r of [own, named, held]) {
      codeModelCache.put(r, model(r));
      memo.put(r, entry('owner'));
    }
    releaseOnThread({ roots: [named, held], keep: [], session: 't1' });
    expect(codeModelCache.get(own)).toBeNull();
    expect(memo.get(own, 'owner', 't', 'c')).toBeUndefined();
    expect(codeModelCache.get(named)).toBeNull();
    // Named by the main side but still held on this side: kept.
    expect(codeModelCache.get(held)?.fingerprint).toBe(held);
    expect(memo.get(held, 'owner', 't', 'c')).toBeDefined();
  });
});
