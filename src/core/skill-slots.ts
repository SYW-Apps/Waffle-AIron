import * as path from 'path';
import { ownEntry } from '../models/code-model.js';
import { files } from '../io/index.js';
import type { PracticeSelection } from '../models/project.js';
import type { LoadedPractice } from './extensions.js';

// ---------------------------------------------------------------------------
// Skill slots — the named places in a built-in skill where wairon stays open.
//
// A built-in skill's template marks each slot as
//   <!-- slot: <name> <appendable|replaceable> -->default text<!-- /slot -->
// Practices fill slots (`fills`); skill_template.compose writes the text an
// agent reads, and practice_selection.fillSlots resolves which texts are in
// force for one scope of work. The text outside every slot is the skill's
// invariant part: no practice changes it.
// ---------------------------------------------------------------------------

/** slot_mode — what a built-in skill lets practices do with one of its slots. */
export type SlotMode = 'appendable' | 'replaceable';

/** fill_mode — how a practice fills a slot. */
export type FillMode = 'append' | 'replace';

/** skill_slot — one named place in a built-in skill where wairon deliberately stays open. */
export interface SkillSlot {
  name: string;
  mode: SlotMode;
  defaultText: string;
}

/** attributed_fill — a slot text in force, with where it came from. */
export interface AttributedFill {
  practice: string;
  pack: string;
  /** project, subsystem:<id>, component:<id>, role:<id> or session. */
  scope: string;
  text: string;
}

/** resolved_slot — what the practices in force put into one slot of one skill. */
export interface ResolvedSlot {
  skill: string;
  slot: string;
  replacement?: AttributedFill;
  appended: AttributedFill[];
}

/** slot_conflict — practices replacing one slot from the same scope, none narrower than another. */
export interface SlotConflict {
  skill: string;
  slot: string;
  scope: string;
  /** The practice ids replacing the slot, in resolved order; the first is applied. */
  practices: string[];
}

/** slot_resolution — the slot texts in force for one scope of work. */
export interface SlotResolution {
  slots: ResolvedSlot[];
  conflicts: SlotConflict[];
}

// ── skill_template ──────────────────────────────────────────────────────────

const SLOT_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MARKER = /<!--\s*(\/slot|slot:[^]*?)\s*-->/g;

interface ParsedSlot extends SkillSlot {
  /** Offsets of the text between the markers. */
  innerStart: number;
  innerEnd: number;
}

/** Thrown when a template's slot markers are malformed; names the first bad marker. */
export class SkillTemplateError extends Error {
  constructor(skill: string, marker: string, line: number, why: string) {
    super(`Skill template "${skill}" is invalid at line ${line} (${marker}): ${why}.`);
    this.name = 'SkillTemplateError';
  }
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

/** A built-in skill's template text: its invariant part and its marked slots. */
export class SkillTemplate {
  constructor(readonly name: string, readonly text: string) {}

  /** skill_template.slots — the slots the text marks, in order of appearance. Pure. */
  slots(): SkillSlot[] {
    return this.parse().map(({ name, mode, defaultText }) => ({ name, mode, defaultText }));
  }

  /**
   * skill_template.compose — the text an agent reads: the template unchanged
   * outside its slots, its markers kept; inside each slot the replacement's text
   * (replaceable slots only) or the default, followed by each appended text in
   * order, each under an attribution line naming its practice and pack. A slot
   * no entry fills keeps its default, so an unfilled template composes to itself
   * byte for byte. Pure.
   */
  compose(filled: readonly ResolvedSlot[]): string {
    const eol = this.text.includes('\r\n') ? '\r\n' : '\n';
    let out = '';
    let at = 0;
    for (const slot of this.parse()) {
      const entry = filled.find((f) => f.skill === this.name && f.slot === slot.name);
      const replacement = entry?.replacement && slot.mode === 'replaceable' ? entry.replacement : undefined;
      const appended = entry?.appended ?? [];
      if (!replacement && appended.length === 0) continue;
      const inner = this.text.slice(slot.innerStart, slot.innerEnd);
      const lead = /^\s*/.exec(inner)?.[0] ?? '';
      const trail = /\s*$/.exec(inner.slice(lead.length))?.[0] ?? '';
      // Inserted lines take the marker's indentation, so a slot inside a list item stays inside it.
      const lineStart = this.text.lastIndexOf('\n', slot.innerStart - 1) + 1;
      const indent = /^[ \t]*/.exec(this.text.slice(lineStart))?.[0] ?? '';
      out += this.text.slice(at, slot.innerStart) + lead + slotText(slot, entry, eol, indent) + trail;
      at = slot.innerEnd;
    }
    return out + this.text.slice(at);
  }

  private parse(): ParsedSlot[] {
    const found: ParsedSlot[] = [];
    let open: { name: string; mode: SlotMode; start: number; innerStart: number; marker: string } | null = null;
    const names = new Set<string>();
    for (const m of this.text.matchAll(MARKER)) {
      const marker = m[0];
      const line = lineOf(this.text, m.index);
      if (m[1] === '/slot') {
        if (!open) throw new SkillTemplateError(this.name, marker, line, 'a closing marker with no opening one');
        found.push({ name: open.name, mode: open.mode, defaultText: this.text.slice(open.innerStart, m.index).trim(), innerStart: open.innerStart, innerEnd: m.index });
        open = null;
        continue;
      }
      if (open) throw new SkillTemplateError(this.name, marker, line, `a slot inside slot "${open.name}"`);
      const parts = m[1].slice('slot:'.length).trim().split(/\s+/).filter((p) => p !== '');
      const [name, mode, ...extra] = parts;
      if (!name || !SLOT_NAME.test(name)) throw new SkillTemplateError(this.name, marker, line, 'the slot has no valid lower-kebab-case name');
      if (!mode) throw new SkillTemplateError(this.name, marker, line, 'the marker names no mode (appendable or replaceable)');
      if ((mode !== 'appendable' && mode !== 'replaceable') || extra.length > 0) {
        throw new SkillTemplateError(this.name, marker, line, `the mode "${[mode, ...extra].join(' ')}" is not appendable or replaceable`);
      }
      if (names.has(name)) throw new SkillTemplateError(this.name, marker, line, `the slot name "${name}" is used twice`);
      names.add(name);
      open = { name, mode, start: m.index, innerStart: m.index + marker.length, marker };
    }
    if (open) throw new SkillTemplateError(this.name, open.marker, lineOf(this.text, open.start), `slot "${open.name}" is never closed`);
    return found;
  }
}

/**
 * The text a slot holds under a resolution, as an agent reads it between the
 * markers: the replacement's text when one is in force and the slot is
 * replaceable, else the default, then each appended text, each attributed.
 */
export function slotText(slot: SkillSlot, resolved: ResolvedSlot | undefined, eol = '\n', indent = ''): string {
  const replacement = resolved?.replacement && slot.mode === 'replaceable' ? resolved.replacement : undefined;
  // A slot whose default is a list keeps list form: each practice text becomes one more item.
  const list = /^(?:[-*]|\d+\.)\s/.test(slot.defaultText);
  const fills = [...(replacement ? [replacement] : []), ...(resolved?.appended ?? [])].map((f) => attributed(f, eol + indent, list));
  const blocks = [...(replacement ? [] : [slot.defaultText]), ...fills];
  return blocks.join(list ? eol + indent : eol + eol + indent);
}

/** A slot whose text under one resolution is not what another holds. */
export interface SlotInForce {
  skill: string;
  slot: string;
  /** The text in force: the replacement or the default, then the appended texts, each attributed. */
  text: string;
  /** Whether a replacement takes the place of the skill's default text. */
  replaces: boolean;
}

/** Every slot of the templates, with its text under a resolution. */
function slotsUnder(templates: readonly SkillTemplate[], resolution: SlotResolution): Map<string, SlotInForce> {
  const out = new Map<string, SlotInForce>();
  for (const template of templates) {
    for (const slot of template.slots()) {
      const resolved = resolution.slots.find((r) => r.skill === template.name && r.slot === slot.name);
      out.set(`${template.name}\u0000${slot.name}`, {
        skill: template.name,
        slot: slot.name,
        text: slotText(slot, resolved),
        replaces: !!resolved?.replacement && slot.mode === 'replaceable',
      });
    }
  }
  return out;
}

/**
 * The slots whose text under `scoped` differs from the one under `baseline`
 * (the project-level text the installed skills carry), each with the text in
 * force under `scoped`. A slot only a replacement on an appendable slot or an
 * unknown skill or slot touches does not differ: it is not applied.
 */
export function slotsDiffering(templates: readonly SkillTemplate[], scoped: SlotResolution, baseline: SlotResolution): SlotInForce[] {
  const have = slotsUnder(templates, baseline);
  return [...slotsUnder(templates, scoped)].filter(([key, now]) => have.get(key)!.text !== now.text).map(([, now]) => now);
}

/** Every slot some fill of `resolution` applies to, with the text in force. */
export function slotsFilled(templates: readonly SkillTemplate[], resolution: SlotResolution): SlotInForce[] {
  const none: SlotResolution = { slots: [], conflicts: [] };
  return slotsDiffering(templates, resolution, none);
}

/** The built-in skills, in the order they are listed and installed. */
export const BUILTIN_SKILL_NAMES: readonly string[] = ['sdd-architect', 'sdd-narrative', 'sdd-auditor', 'sdd-implement', 'sdd-delegate', 'sdd-review'];

/**
 * The built-in skills' source: `plugins/wairon/skills/<name>/SKILL.md`, the same
 * folder the agent-tool plugins ship. The build copies it to
 * `dist/templates/skills/`; running from source (tests, tsx) reads the plugin
 * folder itself.
 */
export function builtinSkillsDir(): string {
  const packaged = path.resolve(__dirname, '..', 'templates', 'skills');
  if (files.exists(packaged)) return packaged;
  return path.resolve(__dirname, '..', '..', 'plugins', 'wairon', 'skills');
}

/** The built-in skill templates wairon ships, read from their source. A skill whose file is absent is left out. */
export function shippedSkillTemplates(): SkillTemplate[] {
  const out: SkillTemplate[] = [];
  for (const name of BUILTIN_SKILL_NAMES) {
    const file = path.join(builtinSkillsDir(), name, 'SKILL.md');
    if (files.exists(file)) out.push(new SkillTemplate(name, files.readText(file)));
  }
  return out;
}

/** One text under the attribution line naming the practice and pack that put it there. */
function attributed(fill: AttributedFill, newline: string, list: boolean): string {
  const head = `*From practice "${fill.practice}" (pack "${fill.pack}"):*`;
  const body = fill.text.trim().replace(/\r?\n/g, newline);
  // newline is the line break plus the slot's indentation; the blank line between head and body carries none.
  return list ? `- ${head} ${body}` : `${head}${newline.replace(/[ \t]+$/, '')}${newline}${body}`;
}

// ── practice_selection.fillSlots ────────────────────────────────────────────

/** Where a piece of work sits, as resolvePractices reads it. */
export interface FillScope {
  subsystem?: string | null;
  component?: string | null;
  role?: string | null;
  session?: readonly string[];
}

/** Scopes from narrowest to widest: the order replacements compete in. */
const NARROW_TO_WIDE = ['session', 'role', 'component', 'subsystem', 'project', 'family'];

function scopeKind(scope: string): string {
  const colon = scope.indexOf(':');
  return colon < 0 ? scope : scope.slice(0, colon);
}

/**
 * practice_selection.fillSlots — the slot texts in force for this scope of
 * work. The practice ids in force are resolved as resolvePractices does,
 * remembering for each the scope whose entry put it in force. Then, for each
 * slot some fill of a practice in force names: every append fill is appended,
 * in resolved order; of the replace fills, those from the narrowest scope that
 * has any compete, the first in resolved order is the replacement, and more
 * than one is reported as a slot_conflict naming that scope. An id no loaded
 * practice declares contributes nothing. Pure.
 */
export function fillSlots(
  selection: PracticeSelection | undefined,
  scope: FillScope,
  practices: readonly LoadedPractice[],
): SlotResolution {
  const layers: [string, readonly string[] | undefined][] = [
    ['family', selection?.family],
    ['project', selection?.use],
    [`subsystem:${scope.subsystem}`, scope.subsystem ? ownEntry(selection?.subsystems, scope.subsystem) : undefined],
    [`component:${scope.component}`, scope.component ? ownEntry(selection?.components, scope.component) : undefined],
    [`role:${scope.role}`, scope.role ? ownEntry(selection?.roles, scope.role) : undefined],
    ['session', scope.session],
  ];
  const inForce: { id: string; scope: string }[] = [];
  for (const [label, entries] of layers) {
    for (const entry of entries ?? []) {
      if (entry.startsWith('!')) {
        const at = inForce.findIndex((p) => p.id === entry.slice(1));
        if (at >= 0) inForce.splice(at, 1);
      } else if (!inForce.some((p) => p.id === entry)) {
        inForce.push({ id: entry, scope: label });
      }
    }
  }

  // Every fill of a practice in force, in resolved order, grouped by skill and slot.
  const order: string[] = [];
  const byKey = new Map<string, { skill: string; slot: string; fills: { mode: FillMode; fill: AttributedFill }[] }>();
  for (const { id, scope: putBy } of inForce) {
    const practice = practices.find((p) => p.id === id);
    for (const f of practice?.fills ?? []) {
      const key = `${f.skill}\u0000${f.slot}`;
      let group = byKey.get(key);
      if (!group) {
        group = { skill: f.skill, slot: f.slot, fills: [] };
        byKey.set(key, group);
        order.push(key);
      }
      group.fills.push({ mode: f.mode, fill: { practice: id, pack: practice!.pack, scope: putBy, text: f.text } });
    }
  }

  // One entry per filled slot, grouped by skill in order of first mention.
  const skills = [...new Set(order.map((k) => byKey.get(k)!.skill))];
  const slots: ResolvedSlot[] = [];
  const conflicts: SlotConflict[] = [];
  for (const skill of skills) {
    for (const key of order) {
      const group = byKey.get(key)!;
      if (group.skill !== skill) continue;
      const resolved: ResolvedSlot = { skill, slot: group.slot, appended: group.fills.filter((f) => f.mode === 'append').map((f) => f.fill) };
      const replaces = group.fills.filter((f) => f.mode === 'replace').map((f) => f.fill);
      const narrowest = NARROW_TO_WIDE.find((kind) => replaces.some((r) => scopeKind(r.scope) === kind));
      if (narrowest) {
        const competing = replaces.filter((r) => scopeKind(r.scope) === narrowest);
        resolved.replacement = competing[0];
        const ids = [...new Set(competing.map((r) => r.practice))];
        if (competing.length > 1 && ids.length > 1) conflicts.push({ skill, slot: group.slot, scope: competing[0].scope, practices: ids });
      }
      slots.push(resolved);
    }
  }
  return { slots, conflicts };
}
