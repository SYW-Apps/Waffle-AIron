import { describe, it, expect } from 'vitest';
import { SkillTemplate, SkillTemplateError, fillSlots, shippedSkillTemplates, slotsDiffering, type ResolvedSlot } from '../../src/core/skill-slots.js';
import type { LoadedPractice } from '../../src/core/extensions.js';

// skill_template.slots / compose and practice_selection.fillSlots: the slots a built-in
// skill marks, the text an agent reads once practices fill them, and which text is in force.

const TEXT = [
  '---',
  'name: sdd-demo',
  '---',
  '# Demo',
  'Invariant before.',
  '<!-- slot: economy replaceable -->',
  'Write clear code.',
  '<!-- /slot -->',
  'Invariant between.',
  '<!-- slot: discussion appendable -->',
  'Talk it through.',
  '<!-- /slot -->',
  'Invariant after.',
  '',
].join('\n');

const demo = (text = TEXT): SkillTemplate => new SkillTemplate('sdd-demo', text);

function fill(over: Partial<ResolvedSlot> & { slot: string }): ResolvedSlot {
  return { skill: 'sdd-demo', appended: [], ...over };
}

const attributedFill = (practice: string, text: string, scope = 'project') => ({ practice, pack: 'acme', scope, text });

describe('skill_template.slots', () => {
  it('lists the slots in order with their modes and default text', () => {
    expect(demo().slots()).toEqual([
      { name: 'economy', mode: 'replaceable', defaultText: 'Write clear code.' },
      { name: 'discussion', mode: 'appendable', defaultText: 'Talk it through.' },
    ]);
  });

  it.each([
    ['a marker naming no mode', '<!-- slot: a -->x<!-- /slot -->'],
    ['an unknown mode', '<!-- slot: a firm -->x<!-- /slot -->'],
    ['a slot name used twice', '<!-- slot: a appendable -->x<!-- /slot --><!-- slot: a appendable -->y<!-- /slot -->'],
    ['an opening marker with no closing one', '<!-- slot: a appendable -->x'],
    ['a slot inside a slot', '<!-- slot: a appendable --><!-- slot: b appendable -->x<!-- /slot --><!-- /slot -->'],
    ['a closing marker with no opening one', 'x<!-- /slot -->'],
  ])('refuses %s, naming the marker', (_why, text) => {
    expect(() => demo(text).slots()).toThrow(SkillTemplateError);
  });

  it('names the first bad marker with its line', () => {
    expect(() => demo('ok\n<!-- slot: a appendable -->x<!-- /slot -->\n<!-- slot: b -->y<!-- /slot -->').slots()).toThrow(/line 3/);
  });

  it('reads every shipped skill template as valid', () => {
    const templates = shippedSkillTemplates();
    expect(templates.map((t) => t.name).sort()).toEqual(['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-implement', 'sdd-narrative', 'sdd-review']);
    const slots = Object.fromEntries(templates.map((t) => [t.name, t.slots().map((s) => `${s.name}:${s.mode}`)]));
    expect(slots['sdd-architect']).toEqual(['generality:replaceable', 'scope:replaceable', 'discussion:appendable']);
    expect(slots['sdd-narrative']).toEqual(['detail:replaceable']);
    expect(slots['sdd-implement']).toEqual(['tests:replaceable', 'code-economy:replaceable']);
    expect(slots['sdd-review']).toEqual(['depth:appendable', 'finding-bar:replaceable']);
  });
});

describe('skill_template.compose', () => {
  it('is the template itself, byte for byte, when nothing fills', () => {
    expect(demo().compose([])).toBe(TEXT);
  });

  it('is the template itself for a fill naming another skill or another slot', () => {
    expect(demo().compose([{ skill: 'other', slot: 'economy', appended: [], replacement: attributedFill('p', 'x') }, fill({ slot: 'nothing', appended: [attributedFill('p', 'y')] })])).toBe(TEXT);
  });

  it('replaces a replaceable default, keeps the markers and attributes the practice and pack', () => {
    const out = demo().compose([fill({ slot: 'economy', replacement: attributedFill('lean', 'Build only the design.') })]);
    expect(out).toContain('<!-- slot: economy replaceable -->');
    expect(out).toContain('*From practice "lean" (pack "acme"):*\n\nBuild only the design.');
    expect(out).not.toContain('Write clear code.');
    expect(out).toContain('Invariant between.\n<!-- slot: discussion appendable -->\nTalk it through.\n<!-- /slot -->');
  });

  it('appends after the default in order, each attributed', () => {
    const out = demo().compose([fill({ slot: 'discussion', appended: [attributedFill('a', 'First.'), attributedFill('b', 'Second.')] })]);
    const at = (needle: string): number => out.indexOf(needle);
    expect(at('Talk it through.')).toBeLessThan(at('*From practice "a" (pack "acme"):*'));
    expect(at('First.')).toBeLessThan(at('*From practice "b" (pack "acme"):*'));
    expect(out.indexOf('<!-- /slot -->', out.indexOf('Second.'))).toBeGreaterThan(out.indexOf('Second.'));
  });

  it('appends after a replacement too', () => {
    const out = demo().compose([fill({ slot: 'economy', replacement: attributedFill('lean', 'Lean.'), appended: [attributedFill('extra', 'More.')] })]);
    expect(out.indexOf('Lean.')).toBeLessThan(out.indexOf('More.'));
    expect(out).not.toContain('Write clear code.');
  });

  it('does not apply a replacement on an appendable slot', () => {
    const out = demo().compose([fill({ slot: 'discussion', replacement: attributedFill('lean', 'Replaced.') })]);
    expect(out).toBe(TEXT);
  });

  it('keeps CRLF line endings of a CRLF template', () => {
    const out = demo(TEXT.replace(/\n/g, '\r\n')).compose([fill({ slot: 'economy', replacement: attributedFill('lean', 'A.\nB.') })]);
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    expect(out).toContain('A.\r\nB.');
  });
});

const practice = (id: string, fills: LoadedPractice['fills'], pack = 'acme'): LoadedPractice => ({ id, description: id, pack, fills });
const replace = (text: string, skill = 'sdd-demo', slot = 'economy') => ({ skill, slot, mode: 'replace' as const, text });
const append = (text: string, skill = 'sdd-demo', slot = 'economy') => ({ skill, slot, mode: 'append' as const, text });

describe('practice_selection.fillSlots', () => {
  const lean = practice('lean', [replace('Lean.')]);
  const loose = practice('loose', [replace('Loose.')]);
  const notes = practice('notes', [append('Note A.')]);
  const more = practice('more', [append('Note B.')]);

  it('puts no slot in force when nothing is selected or the id is unknown', () => {
    expect(fillSlots(undefined, {}, [lean])).toEqual({ slots: [], conflicts: [] });
    expect(fillSlots({ use: ['ghost'] }, {}, [lean])).toEqual({ slots: [], conflicts: [] });
  });

  it('attributes a fill to the practice, its pack and the scope that put it in force', () => {
    const res = fillSlots({ use: ['lean'] }, {}, [lean]);
    expect(res.slots).toEqual([{ skill: 'sdd-demo', slot: 'economy', appended: [], replacement: { practice: 'lean', pack: 'acme', scope: 'project', text: 'Lean.' } }]);
  });

  it('appends every append fill in resolved order', () => {
    const res = fillSlots({ use: ['more', 'notes'] }, {}, [notes, more]);
    expect(res.slots[0].appended.map((a) => a.practice)).toEqual(['more', 'notes']);
  });

  it('lets a narrower scope replace a wider one', () => {
    const selection = { use: ['loose'], components: { 'order-store': ['lean'] } };
    expect(fillSlots(selection, {}, [lean, loose]).slots[0].replacement?.practice).toBe('loose');
    const own = fillSlots(selection, { component: 'order-store' }, [lean, loose]);
    expect(own.slots[0].replacement).toMatchObject({ practice: 'lean', scope: 'component:order-store' });
    expect(own.conflicts).toEqual([]);
  });

  it('puts a family entry in force first, attributed to the family, and ranks it widest', () => {
    const fam = practice('fam', [replace('Family.')]);
    const own = practice('own', [replace('Own.')]);
    const selection = { family: ['fam'], use: ['own'] };
    const res = fillSlots(selection, {}, [fam, own]);
    // The project's replacement is narrower than the family's.
    expect(res.slots[0].replacement).toMatchObject({ practice: 'own', scope: 'project' });
    expect(res.conflicts).toEqual([]);
    // Alone, the family entry fills the slot and is attributed to the family scope.
    expect(fillSlots({ family: ['fam'] }, {}, [fam, own]).slots[0].replacement).toMatchObject({ practice: 'fam', scope: 'family' });
    // A project drop removes the inherited practice.
    expect(fillSlots({ family: ['fam'], use: ['!fam'] }, {}, [fam]).slots).toEqual([]);
    // Two practices replacing the slot from the family scope conflict there.
    const conflict = fillSlots({ family: ['fam', 'own'] }, {}, [fam, own]);
    expect(conflict.conflicts).toEqual([{ skill: 'sdd-demo', slot: 'economy', scope: 'family', practices: ['fam', 'own'] }]);
  });

  it('ranks session over role over component over subsystem over project', () => {
    const a = practice('a', [replace('A')]);
    const b = practice('b', [replace('B')]);
    const c = practice('c', [replace('C')]);
    const d = practice('d', [replace('D')]);
    const e = practice('e', [replace('E')]);
    const selection = { use: ['a'], subsystems: { s: ['b'] }, components: { k: ['c'] }, roles: { implementer: ['d'] } };
    const scope = { subsystem: 's', component: 'k', role: 'implementer' };
    const all = [a, b, c, d, e];
    expect(fillSlots(selection, scope, all).slots[0].replacement?.practice).toBe('d');
    expect(fillSlots(selection, { ...scope, session: ['e'] }, all).slots[0].replacement?.practice).toBe('e');
    expect(fillSlots(selection, { subsystem: 's', component: 'k' }, all).slots[0].replacement?.practice).toBe('c');
    expect(fillSlots(selection, { subsystem: 's' }, all).slots[0].replacement?.practice).toBe('b');
  });

  it('reports two replacements from one scope as a conflict and applies the first in resolved order', () => {
    const res = fillSlots({ use: ['loose', 'lean'] }, {}, [lean, loose]);
    expect(res.slots[0].replacement?.practice).toBe('loose');
    expect(res.conflicts).toEqual([{ skill: 'sdd-demo', slot: 'economy', scope: 'project', practices: ['loose', 'lean'] }]);
  });

  it('settles a conflict by dropping one in the selection', () => {
    const res = fillSlots({ use: ['loose', 'lean', '!loose'] }, {}, [lean, loose]);
    expect(res.slots[0].replacement?.practice).toBe('lean');
    expect(res.conflicts).toEqual([]);
  });

  it('drops a practice a narrower scope drops (!id) and fills nothing there', () => {
    const selection = { use: ['lean'], roles: { reviewer: ['!lean'] } };
    expect(fillSlots(selection, { role: 'reviewer' }, [lean]).slots).toEqual([]);
    expect(fillSlots(selection, {}, [lean]).slots).toHaveLength(1);
  });

  it('groups the slots by skill in order of first mention', () => {
    const wide = practice('wide', [replace('A', 'sdd-b', 'x'), replace('B', 'sdd-a', 'y'), append('C', 'sdd-b', 'z')]);
    const res = fillSlots({ use: ['wide'] }, {}, [wide]);
    expect(res.slots.map((s) => `${s.skill}/${s.slot}`)).toEqual(['sdd-b/x', 'sdd-b/z', 'sdd-a/y']);
  });
});

describe('slotsDiffering', () => {
  const template = demo();
  const lean = practice('lean', [replace('Lean.')]);

  it('names the slots a scope resolves differently from the project level, with the text in force', () => {
    const selection = { use: ['lean'], components: { k: ['!lean'] } };
    const project = fillSlots(selection, {}, [lean]);
    const own = fillSlots(selection, { component: 'k' }, [lean]);
    expect(slotsDiffering([template], own, project)).toEqual([{ skill: 'sdd-demo', slot: 'economy', text: 'Write clear code.', replaces: false }]);
    expect(slotsDiffering([template], project, project)).toEqual([]);
  });

  it('does not count a replacement of an appendable slot, which is not applied', () => {
    const bad = practice('bad', [replace('Nope.', 'sdd-demo', 'discussion')]);
    const res = fillSlots({ use: ['bad'] }, {}, [bad]);
    expect(slotsDiffering([template], res, { slots: [], conflicts: [] })).toEqual([]);
  });
});

describe('skill_template.compose inside a list item', () => {
  const NESTED = [
    '1. **Step**:',
    '   <!-- slot: bar replaceable -->',
    '   - Name the spec.',
    '   <!-- /slot -->',
    '   <!-- slot: prose appendable -->',
    '   Say why.',
    '   <!-- /slot -->',
    '2. Next.',
    '',
  ].join('\n');

  it('adds a practice text to a list-default slot as one more item at the marker indentation', () => {
    const out = demo(NESTED).compose([fill({ slot: 'bar', appended: [attributedFill('lean', 'Give a concrete case.')] })]);
    expect(out).toContain('   - Name the spec.\n   - *From practice "lean" (pack "acme"):* Give a concrete case.\n   <!-- /slot -->');
  });

  it('indents a paragraph-default slot text to the marker, with an unindented blank line', () => {
    const out = demo(NESTED).compose([fill({ slot: 'prose', appended: [attributedFill('lean', 'Line one.\nLine two.')] })]);
    expect(out).toContain('   Say why.\n\n   *From practice "lean" (pack "acme"):*\n\n   Line one.\n   Line two.\n   <!-- /slot -->');
  });
});
