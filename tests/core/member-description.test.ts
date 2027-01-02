import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { describeMember } from '../../src/core/index.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { tempDir, isolateGlobals, writeClinic } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// core_orchestrator.describeMember — a member's description set, cleared or
// refused, exactly as given, never re-opening an approval. Real temp project.
// ---------------------------------------------------------------------------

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

function clinic(): { root: string; yaml: () => string; stored: () => unknown } {
  const root = writeClinic(path.join(tempDir(cleanups, 'wairon-member-desc-'), 'clinic')).root;
  setProjectRoot(root);
  invalidateSpecCache();
  const file = path.join(root, '.wai', 'project.yaml');
  return { root, yaml: () => fs.readFileSync(file, 'utf8'), stored: () => projectConfigRepositoryAt(root).load()?.members?.scheduling };
}

describe('describeMember', () => {
  it('sets a description, keeping the entry\'s source', () => {
    const c = clinic();
    const change = describeMember('scheduling', 'Books the appointments.');
    expect(change).toEqual({ alias: 'scheduling', after: 'Books the appointments.', written: true });
    expect(c.stored()).toEqual({ source: 'services/scheduling', description: 'Books the appointments.' });
  });

  it('keeps line breaks and blank-line paragraphs exactly', () => {
    const c = clinic();
    const text = 'First paragraph, two\nlines: with a colon # and a hash.\n\nSecond paragraph.\n\n  indented tail  ';
    describeMember('scheduling', text);
    expect((c.stored() as { description: string }).description).toBe(text);
    // Replacing a multi-line description with another still reads back exactly.
    const next = 'One\n\nTwo\nthree\n';
    const change = describeMember('scheduling', next);
    expect(change.before).toBe(text);
    expect((c.stored() as { description: string }).description).toBe(next);
  });

  it('clears with an empty text, back to the shorthand', () => {
    const c = clinic();
    describeMember('scheduling', 'Books.');
    const change = describeMember('scheduling', '');
    expect(change).toEqual({ alias: 'scheduling', before: 'Books.', written: true });
    expect(c.stored()).toBe('services/scheduling');
  });

  it('refuses an alias members does not declare, naming the declared ones', () => {
    const c = clinic();
    const before = c.yaml();
    expect(() => describeMember('nowhere', 'x')).toThrow(/"nowhere".*scheduling/);
    expect(c.yaml()).toBe(before);
  });

  it('writes nothing for the same text, nor for a dry run', () => {
    const c = clinic();
    expect(describeMember('scheduling', 'Books.', true)).toEqual({ alias: 'scheduling', after: 'Books.', written: false });
    expect(c.stored()).toBe('services/scheduling');
    describeMember('scheduling', 'Books.');
    const text = c.yaml();
    const again = describeMember('scheduling', 'Books.');
    expect(again).toEqual({ alias: 'scheduling', before: 'Books.', after: 'Books.', written: false });
    expect(c.yaml()).toBe(text);
    expect(describeMember('scheduling', '', true).written).toBe(false);
    expect(c.yaml()).toBe(text);
  });
});
