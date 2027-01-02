import { describe, it, expect } from 'vitest';
import { digestsOf, designDigestMemoHolds } from '../../src/core/approval.js';

// approval_comparison_impl HIDDEN_STATE allow: the design digest memo is keyed
// by kind and the sha256 of the content, bounded at 8192 entries, the oldest
// dropped first, and a hit becomes the newest.
const BOUND = 8192;
const text = (i: number): string => `kind: value-object\nid: memo_t${i}\nname: T${i}\nfields: []\nmethods: []\n`;
const key = (i: number): string => `.wai/specs/types/memo_t${i}.yaml`;

describe('design digest memo', () => {
  it('holds at most 8192 entries and drops the oldest first, keeping one hit as the newest', () => {
    // A first text, then enough to reach the bound.
    digestsOf({ [key(0)]: text(0) });
    expect(designDigestMemoHolds('type', text(0)).held).toBe(true);
    const many: Record<string, string> = {};
    for (let i = 1; i < BOUND; i++) many[key(i)] = text(i);
    digestsOf(many);
    expect(designDigestMemoHolds('type', text(0)).size).toBeLessThanOrEqual(BOUND);
    // A hit on the first makes it the newest: text 1 is now the oldest.
    const before = digestsOf({ [key(0)]: text(0) })[key(0)];
    // Past the bound: the oldest (text 1, not the hit text 0) goes.
    const extra: Record<string, string> = {};
    for (let i = BOUND; i < BOUND + 10; i++) extra[key(i)] = text(i);
    digestsOf(extra);
    const probe = designDigestMemoHolds('type', text(0));
    expect(probe.size).toBe(BOUND);
    expect(probe.held).toBe(true);
    expect(designDigestMemoHolds('type', text(1)).held).toBe(false);
    expect(designDigestMemoHolds('type', text(BOUND + 9)).held).toBe(true);
    // The digest a hit answers is the one first taken.
    expect(digestsOf({ [key(0)]: text(0) })[key(0)]).toBe(before);
  }, 120_000);

  it('keys by kind: the same content under another kind is its own entry', () => {
    digestsOf({ [key(900001)]: text(900001) });
    expect(designDigestMemoHolds('type', text(900001)).held).toBe(true);
    expect(designDigestMemoHolds('component', text(900001)).held).toBe(false);
  });
});
