import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { workspaceFor, releaseSession as specsReleaseSession } from '../../src/core/specs.js';
import { releaseSession } from '../../src/core/index.js';
import { readSpecFile, isSpecDocumentKept, releaseRoot } from '../../src/core/spec-files.js';

// spec_index.releaseSession: every workspace lookup in a session's scope notes
// the session's id; a closed session's release evicts the workspaces it alone
// opened and forgets their kept parses, never under a root still held.
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-release-'));
const inSession = <T>(id: string, root: string, fn: () => T): T => runWithProjectRoot(root, fn, { folder: root, id });

function specFile(dir: string, name: string): string {
  const file = path.join(dir, '.wai', 'specs', 'types', `${name}.yaml`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `kind: value-object\nid: ${name}\nname: ${name}\nfields: []\nmethods: []\n`);
  // Back-date it past the racy window so the parse is kept as an ordinary one.
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  return file;
}

describe('releaseSession (spec_tree_portal → core_orchestrator → spec_loader → spec_index → spec_file_store)', () => {
  it('evicts the workspaces only the closed session looked up, and answers the roots released and kept', () => {
    const a = tmp();
    const b = tmp();
    const wsA = inSession('s1', a, () => workspaceFor(a));
    inSession('s1', a, () => workspaceFor(b));
    inSession('s2', b, () => workspaceFor(b));
    const release = releaseSession('s1');
    expect(release.session).toBe('s1');
    expect(release.roots).toEqual([path.resolve(a)]);
    expect(release.keep).toContain(path.resolve(b));
    expect(release.keep).not.toContain(path.resolve(a));
    // The next read under a released root builds a fresh workspace.
    expect(inSession('s3', a, () => workspaceFor(a))).not.toBe(wsA);
    // B goes with its last session.
    const wsB = inSession('s2', b, () => workspaceFor(b));
    expect(releaseSession('s2').roots).toContain(path.resolve(b));
    expect(inSession('s4', b, () => workspaceFor(b))).not.toBe(wsB);
    releaseSession('s3');
    releaseSession('s4');
  });

  it('never releases a workspace looked up outside every session\'s scope', () => {
    const c = tmp();
    const wsC = workspaceFor(c);
    inSession('s5', c, () => workspaceFor(c));
    const release = specsReleaseSession('s5');
    expect(release.roots).not.toContain(path.resolve(c));
    expect(release.keep).toContain(path.resolve(c));
    expect(workspaceFor(c)).toBe(wsC);
  });

  it('is idempotent: a second release of the same session releases nothing', () => {
    const d = tmp();
    inSession('s6', d, () => workspaceFor(d));
    expect(releaseSession('s6').roots).toEqual([path.resolve(d)]);
    expect(releaseSession('s6').roots).toEqual([]);
    expect(releaseSession('never-seen').roots).toEqual([]);
  });

  it('forgets the kept parses under a released root, except under a kept root', () => {
    const a = tmp();
    const member = path.join(a, 'member');
    const outside = specFile(a, 'outside_t');
    const inMember = specFile(member, 'inside_t');
    readSpecFile(outside);
    readSpecFile(inMember);
    expect(isSpecDocumentKept(outside)).toBe(true);
    expect(isSpecDocumentKept(inMember)).toBe(true);
    // The member folder is held by another session; the parent root by the closed one alone.
    inSession('s7', a, () => workspaceFor(a));
    inSession('s8', member, () => workspaceFor(member));
    const release = releaseSession('s7');
    expect(release.roots).toEqual([path.resolve(a)]);
    expect(release.keep).toContain(path.resolve(member));
    expect(isSpecDocumentKept(outside)).toBe(false);
    expect(isSpecDocumentKept(inMember)).toBe(true);
    releaseSession('s8');
    expect(isSpecDocumentKept(inMember)).toBe(false);
  });

  it('releaseRoot never matches a sibling folder that shares a released root\'s name as a prefix', () => {
    const base = tmp();
    const sibling = specFile(`${base}-sibling`, 'sib_t');
    readSpecFile(sibling);
    releaseRoot({ roots: [base], keep: [], session: 'x' });
    expect(isSpecDocumentKept(sibling)).toBe(true);
  });
});
