import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { write as writeOrigin } from '../../src/core/origin-store.js';
import { at, migrate } from '../helpers/family-verbs.js';
import { demoteMember, internalizeMember } from '../../src/core/provision.js';
import { tempDir, isolateGlobals, writeClinic } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// A clone's origin record (.wai/origin.json) records the project's own
// clonedFrom, so it ends with the project's boundary: internalize and demote
// recognise it and delete it with the rest of the member's .wai, listing it
// under "origin record" — never refusing it as a file wairon does not write.
// ---------------------------------------------------------------------------

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const cleanups: (() => void)[] = [];
beforeEach(() => {
  cleanups.push(isolateGlobals(cleanups));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const c of cleanups.splice(0).reverse()) {
    try { c(); } catch { /* windows file locks */ }
  }
});

/** The clinic with its scheduling part promoted to a project member that carries an origin record. */
function clonedMember(prefix: string): { root: string; part: string } {
  const { root, part } = writeClinic(path.join(tempDir(cleanups, prefix), 'clinic'), { oneWay: true });
  expect(migrate(root, { verb: 'promote', alias: 'scheduling' }).applied).toBe(true);
  writeOrigin({ source: '../elsewhere', specs: {}, toReview: {} }, part);
  return { root, part };
}

describe('the origin record ends with its project\'s boundary', () => {
  it('internalize deletes it, listed under "origin record"', () => {
    const { root, part } = clonedMember('wairon-origin-int-');
    const result = at(root, () => internalizeMember('scheduling', { home: '' }));
    expect(result.deleted).toContain('origin record: .wai/origin.json');
    expect(fs.existsSync(path.join(part, '.wai', 'origin.json'))).toBe(false);
  });

  it('demote deletes it, listed under "origin record"', () => {
    const { root, part } = clonedMember('wairon-origin-dem-');
    const result = at(root, () => demoteMember('scheduling', { home: '' }));
    expect(result.deleted).toContain('origin record: .wai/origin.json');
    expect(fs.existsSync(path.join(part, '.wai', 'origin.json'))).toBe(false);
  });
});
