import { describe, it, expect } from 'vitest';
import { compare, type OriginRecord, type OriginSpec, type SpecDigest } from '../../src/models/clone-origin.js';

// ---------------------------------------------------------------------------
// origin_record.compare — every recorded and current spec lands in exactly one
// of the origin diff's lists, each list sorted by key. Pure: no files.
// ---------------------------------------------------------------------------

const kept = (id: string, source: string, start: string): OriginSpec => ({ kind: 'component', id, source, start });
const dropped = (id: string, source: string): OriginSpec => ({ kind: 'implementation', id, source });
const at = (id: string, digest: string, kind: SpecDigest['kind'] = 'component'): SpecDigest => ({ kind, id, digest });
const record = (specs: Record<string, OriginSpec>): OriginRecord => ({ source: '../src', specs, toReview: {} });
const keys = (entries: { key: string }[]): string[] => entries.map((e) => e.key);

describe('origin_record.compare — kept specs', () => {
  const rec = record({
    'a.yaml': kept('a', 's-a', 'c-a'), // neither moved
    'b.yaml': kept('b', 's-b', 'c-b'), // clone changed
    'c.yaml': kept('c', 's-c', 'c-c'), // source changed
    'd.yaml': kept('d', 's-d', 'c-d'), // source removed
    'e.yaml': kept('e', 's-e', 'c-e'), // clone removed
    'f.yaml': kept('f', 's-f', 'c-f'), // both changed
    'g.yaml': kept('g', 's-g', 'c-g'), // clone removed, source changed
    'h.yaml': kept('h', 's-h', 'c-h'), // clone changed, source removed
  });
  const cloneNow = {
    'a.yaml': at('a', 'c-a'), 'b.yaml': at('b', 'c-b2'), 'c.yaml': at('c', 'c-c'), 'd.yaml': at('d', 'c-d'),
    'f.yaml': at('f', 'c-f2'), 'h.yaml': at('h', 'c-h2'),
  };
  const sourceNow = {
    'a.yaml': at('a', 's-a'), 'b.yaml': at('b', 's-b'), 'c.yaml': at('c', 's-c2'), 'e.yaml': at('e', 's-e'),
    'f.yaml': at('f', 's-f2'), 'g.yaml': at('g', 's-g2'),
  };

  it('sorts each kept spec into one list by which side moved it', () => {
    const diff = compare(rec, cloneNow, sourceNow);
    expect(keys(diff.divergedHere)).toEqual(['b.yaml']);
    expect(keys(diff.movedAtSource)).toEqual(['c.yaml']);
    expect(keys(diff.removedAtSource)).toEqual(['d.yaml']);
    expect(keys(diff.removedHere)).toEqual(['e.yaml']);
    expect(keys(diff.both)).toEqual(['f.yaml', 'g.yaml', 'h.yaml']);
    expect(diff.unchanged).toBe(1);
    expect(diff.addedHere).toEqual([]);
    expect(diff.addedAtSource).toEqual([]);
    expect(diff.droppedByDepth).toEqual([]);
  });

  it('with the source out of reach, nothing is there-moved: only the clone side lists fill', () => {
    const diff = compare(rec, cloneNow, null);
    expect(keys(diff.divergedHere)).toEqual(['b.yaml', 'f.yaml', 'h.yaml']);
    expect(keys(diff.removedHere)).toEqual(['e.yaml', 'g.yaml']);
    expect(diff.movedAtSource).toEqual([]);
    expect(diff.removedAtSource).toEqual([]);
    expect(diff.both).toEqual([]);
    expect(diff.addedAtSource).toEqual([]);
    // a, c, d: the clone did not move them.
    expect(diff.unchanged).toBe(3);
  });

  it('names each entry by kind and id', () => {
    const diff = compare(rec, cloneNow, sourceNow);
    expect(diff.divergedHere).toEqual([{ key: 'b.yaml', kind: 'component', id: 'b' }]);
    // Gone from both sides: named as the record has it.
    expect(diff.both.find((e) => e.key === 'g.yaml')).toEqual({ key: 'g.yaml', kind: 'component', id: 'g' });
  });
});

describe('origin_record.compare — keys the record lacks', () => {
  it('added here, added at the source, added alike (unchanged) and added differently (both)', () => {
    const rec = record({});
    const diff = compare(
      rec,
      { 'here.yaml': at('here', 'x'), 'alike.yaml': at('alike', 'same'), 'apart.yaml': at('apart', 'one') },
      { 'there.yaml': at('there', 'y'), 'alike.yaml': at('alike', 'same'), 'apart.yaml': at('apart', 'two') },
    );
    expect(keys(diff.addedHere)).toEqual(['here.yaml']);
    expect(keys(diff.addedAtSource)).toEqual(['there.yaml']);
    expect(keys(diff.both)).toEqual(['apart.yaml']);
    expect(diff.unchanged).toBe(1);
  });

  it('a regroup reads as removed under the old key and added under the new one', () => {
    const rec = record({ 'old/x.yaml': kept('x', 's', 'c') });
    const diff = compare(rec, { 'new/x.yaml': at('x', 'c') }, { 'old/x.yaml': at('x', 's') });
    expect(keys(diff.removedHere)).toEqual(['old/x.yaml']);
    expect(keys(diff.addedHere)).toEqual(['new/x.yaml']);
  });
});

describe('origin_record.compare — specs the depth dropped', () => {
  const rec = record({
    'impl/a.yaml': dropped('a_impl', 's-a'), // still dropped
    'impl/b.yaml': dropped('b_impl', 's-b'), // written back equal to the source now
    'impl/c.yaml': dropped('c_impl', 's-c'), // written back, source moved it
    'impl/d.yaml': dropped('d_impl', 's-d'), // written back, source removed it
    'impl/e.yaml': dropped('e_impl', 's-e'), // written back differently, source left it
    'impl/f.yaml': dropped('f_impl', 's-f'), // written back equal to the source's moved version
  });
  const cloneNow = {
    'impl/b.yaml': at('b_impl', 's-b', 'implementation'),
    'impl/c.yaml': at('c_impl', 'mine', 'implementation'),
    'impl/d.yaml': at('d_impl', 'mine', 'implementation'),
    'impl/e.yaml': at('e_impl', 'mine', 'implementation'),
    'impl/f.yaml': at('f_impl', 's-f2', 'implementation'),
  };
  const sourceNow = {
    'impl/a.yaml': at('a_impl', 's-a2', 'implementation'),
    'impl/b.yaml': at('b_impl', 's-b', 'implementation'),
    'impl/c.yaml': at('c_impl', 's-c2', 'implementation'),
    'impl/e.yaml': at('e_impl', 's-e', 'implementation'),
    'impl/f.yaml': at('f_impl', 's-f2', 'implementation'),
  };

  it('stays droppedByDepth until written back, then unchanged, both or addedHere', () => {
    const diff = compare(rec, cloneNow, sourceNow);
    // Still dropped, even though the source moved it.
    expect(diff.droppedByDepth).toEqual([{ key: 'impl/a.yaml', kind: 'implementation', id: 'a_impl' }]);
    // Equal to the source's now (b: as it was; f: the source's moved version) — unchanged.
    expect(diff.unchanged).toBe(2);
    // The source moved it (changed or removed) and the copy differs — both.
    expect(keys(diff.both)).toEqual(['impl/c.yaml', 'impl/d.yaml']);
    // The source left it as it was — addedHere.
    expect(keys(diff.addedHere)).toEqual(['impl/e.yaml']);
    expect(diff.movedAtSource).toEqual([]);
    expect(diff.divergedHere).toEqual([]);
  });

  it('a written-back spec is addedHere while the source is out of reach', () => {
    const diff = compare(rec, cloneNow, null);
    expect(keys(diff.droppedByDepth)).toEqual(['impl/a.yaml']);
    expect(keys(diff.addedHere)).toEqual(['impl/b.yaml', 'impl/c.yaml', 'impl/d.yaml', 'impl/e.yaml', 'impl/f.yaml']);
    expect(diff.unchanged).toBe(0);
    expect(diff.both).toEqual([]);
  });
});

describe('origin_record.compare — each spec in exactly one list, each list sorted', () => {
  it('counts every recorded and current key once, and sorts by key', () => {
    const rec = record({ 'z.yaml': kept('z', 's', 'c'), 'm.yaml': kept('m', 's', 'c'), 'a.yaml': kept('a', 's', 'c'), 'q.yaml': dropped('q', 's') });
    const cloneNow = { 'z.yaml': at('z', 'c2'), 'm.yaml': at('m', 'c2'), 'a.yaml': at('a', 'c2'), 'k.yaml': at('k', 'n'), 'b.yaml': at('b', 'n') };
    const sourceNow = { 'z.yaml': at('z', 's'), 'm.yaml': at('m', 's'), 'a.yaml': at('a', 's'), 'y.yaml': at('y', 'n'), 'c.yaml': at('c', 'n') };
    const diff = compare(rec, cloneNow, sourceNow);
    expect(keys(diff.divergedHere)).toEqual(['a.yaml', 'm.yaml', 'z.yaml']);
    expect(keys(diff.addedHere)).toEqual(['b.yaml', 'k.yaml']);
    expect(keys(diff.addedAtSource)).toEqual(['c.yaml', 'y.yaml']);
    const lists = [diff.divergedHere, diff.movedAtSource, diff.removedAtSource, diff.both, diff.addedHere, diff.removedHere, diff.addedAtSource, diff.droppedByDepth];
    const listed = lists.flatMap(keys);
    expect(new Set(listed).size).toBe(listed.length);
    const all = new Set([...Object.keys(rec.specs), ...Object.keys(cloneNow), ...Object.keys(sourceNow)]);
    expect(listed.length + diff.unchanged).toBe(all.size);
  });
});
