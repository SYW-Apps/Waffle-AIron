import { SddRule } from '../types.js';
import { practiceIdOf } from '../../../models/practices.js';
import { fillSlots } from '../../skill-slots.js';

/**
 * Resolves the project's practice selection (project.yaml `practices`). Every
 * practice it names, with or without a leading `!`, must be declared by a
 * loaded pack (UNKNOWN_PRACTICE), and every scope key must name something that
 * exists: a subsystem or component of this tree, or a built-in agent role
 * (UNKNOWN_PRACTICE_SCOPE). Every fill of a selected practice names a built-in
 * skill and a slot it marks, and replaces only a replaceable slot
 * (PRACTICE_FILL_INVALID). A family entry no loaded pack declares is a notice (INHERITED_PRACTICE_UNAVAILABLE). At each scope the selection writes, no two practices
 * replace one slot from that same scope (PRACTICE_SLOT_CONFLICT). A selection or
 * a fill naming nothing real would otherwise do nothing, silently, and a tie
 * would be settled by load order without anyone deciding it.
 */
export const practiceReferencesRule: SddRule = {
  name: 'practice-references',
  judges: 'design',
  description:
    "Every practice the project's selection names (with or without a leading `!`) is declared by a loaded pack (UNKNOWN_PRACTICE), and every scope key names something that exists — a subsystem or component of this tree, or a known agent role (UNKNOWN_PRACTICE_SCOPE). Every fill of a selected practice names a built-in skill and a slot it marks, and replaces only a replaceable slot (PRACTICE_FILL_INVALID). At each scope the selection writes, no two practices replace one slot from that same scope (PRACTICE_SLOT_CONFLICT). A selection or a fill that names nothing real would otherwise do nothing, silently, and a tie would be settled by load order without anyone deciding it.",
  codes: [
    { code: 'UNKNOWN_PRACTICE', defaultSeverity: 'warning', summary: 'The practice selection names a practice no loaded pack declares' },
    { code: 'UNKNOWN_PRACTICE_SCOPE', defaultSeverity: 'warning', summary: 'The practice selection names a subsystem, component or role that does not exist' },
    { code: 'PRACTICE_FILL_INVALID', defaultSeverity: 'warning', summary: 'A selected practice fills a slot no built-in skill marks, or replaces a slot that is only appendable' },
    { code: 'PRACTICE_SLOT_CONFLICT', defaultSeverity: 'warning', summary: 'Two selected practices replace the same slot from the same scope' },
    { code: 'INHERITED_PRACTICE_UNAVAILABLE', defaultSeverity: 'notice', summary: 'A practice the family passes down is declared by no pack this project loads, so it contributes nothing here' },
  ],
  check(ctx) {
    // Steps 1-2: nothing selected, nothing to check.
    const selection = ctx.practiceSelection;
    if (!selection) return;

    // Step 3: what may be named.
    const declared = ctx.ext.practices.map((p) => p.id);
    const subsystems = new Set(ctx.subsystems.map((s) => s.id));
    const components = new Set(ctx.components.map((c) => c.id));
    const roles = new Set(ctx.knownRoles);
    const offered = declared.length > 0
      ? `The loaded packs declare: ${declared.join(', ')}.`
      : 'No loaded pack declares any practice.';

    const checkEntries = (where: string, entries: readonly string[] | undefined): void => {
      for (const entry of entries ?? []) {
        // Steps 6-7: the entry names a declared practice.
        if (declared.includes(practiceIdOf(entry))) continue;
        ctx.addIssue(
          'warning',
          'UNKNOWN_PRACTICE',
          `The practice selection in .wai/project.yaml (${where}) names practice "${practiceIdOf(entry)}", which no loaded extension pack declares. ${offered}`,
        );
      }
    };

    // Steps 4-8: every scope, every key, every entry.
    checkEntries('practices.use', selection.use);
    const scopes: [string, Record<string, string[]> | undefined, Set<string>, string][] = [
      ['subsystems', selection.subsystems, subsystems, 'subsystem'],
      ['components', selection.components, components, 'component'],
      ['roles', selection.roles, roles, 'agent role'],
    ];
    for (const [scope, keyed, known, kind] of scopes) {
      for (const [key, entries] of Object.entries(keyed ?? {})) {
        if (!known.has(key)) {
          const may = kind === 'agent role' ? ` A role is one of: ${[...roles].join(', ')}.` : '';
          ctx.addIssue(
            'warning',
            'UNKNOWN_PRACTICE_SCOPE',
            `The practice selection in .wai/project.yaml names ${kind} "${key}" under practices.${scope}, which does not exist, so its practices apply nowhere.${may}`,
          );
        }
        checkEntries(`practices.${scope}.${key}`, entries);
      }
    }

    // Step 9: each family entry no loaded pack declares is reported once per id, as a notice: the family's
    // choice never fails a member's gate, and an inherited entry is otherwise checked where it is written.
    const unavailable = new Set<string>();
    for (const entry of selection.family ?? []) {
      const id = practiceIdOf(entry);
      if (declared.includes(id) || unavailable.has(id)) continue;
      unavailable.add(id);
      ctx.addIssue(
        'notice',
        'INHERITED_PRACTICE_UNAVAILABLE',
        `The practice "${id}" comes from the family (a project above this one selects it), but no extension pack this project loads declares it, so it contributes nothing here. ${offered}`,
      );
    }

    // Step 10: each fill of a selected practice names a built-in skill, a slot it marks, and
    // replaces only a replaceable one.
    const selected = new Set<string>();
    for (const entries of [selection.use, ...Object.values(selection.subsystems ?? {}), ...Object.values(selection.components ?? {}), ...Object.values(selection.roles ?? {})]) {
      for (const entry of entries ?? []) if (!entry.startsWith('!')) selected.add(entry);
    }
    for (const practice of ctx.ext.practices) {
      if (!selected.has(practice.id)) continue;
      for (const fill of practice.fills ?? []) {
        const template = ctx.skillTemplates.find((t) => t.name === fill.skill);
        const slots = template?.slots() ?? [];
        const marked = slots.find((s) => s.name === fill.slot);
        const has = template
          ? `Skill "${fill.skill}" marks the slots: ${slots.map((s) => `${s.name} (${s.mode})`).join(', ') || 'none'}.`
          : `The built-in skills are: ${ctx.skillTemplates.map((t) => t.name).join(', ')}.`;
        const named = `Practice "${practice.id}" (pack "${practice.pack}"), fill ${fill.mode} of slot "${fill.slot}" in skill "${fill.skill}"`;
        if (!template) {
          ctx.addIssue('warning', 'PRACTICE_FILL_INVALID', `${named}: "${fill.skill}" is not a built-in skill, so the fill applies nowhere. ${has}`);
        } else if (!marked) {
          ctx.addIssue('warning', 'PRACTICE_FILL_INVALID', `${named}: the skill marks no such slot, so the fill applies nowhere. ${has}`);
        } else if (fill.mode === 'replace' && marked.mode !== 'replaceable') {
          ctx.addIssue('warning', 'PRACTICE_FILL_INVALID', `${named}: the slot is only appendable, so the replacement is not applied. ${has}`);
        }
      }
    }

    // Step 11: at each scope the selection writes, no two practices replace one slot from that scope.
    const conflictScopes: { label: string; scope: Parameters<typeof fillSlots>[1] }[] = [
      { label: 'project', scope: {} },
      ...Object.keys(selection.subsystems ?? {}).map((key) => ({ label: `subsystem:${key}`, scope: { subsystem: key } })),
      ...Object.keys(selection.components ?? {}).map((key) => ({
        label: `component:${key}`,
        scope: { component: key, subsystem: ctx.components.find((c) => c.id === key)?.subsystem },
      })),
      ...Object.keys(selection.roles ?? {}).map((key) => ({ label: `role:${key}`, scope: { role: key } })),
    ];
    for (const { label, scope } of conflictScopes) {
      for (const conflict of fillSlots(selection, scope, ctx.ext.practices).conflicts) {
        if (conflict.scope !== label) continue;
        const [applied, ...others] = conflict.practices;
        ctx.addIssue(
          'warning',
          'PRACTICE_SLOT_CONFLICT',
          `Practices ${conflict.practices.map((p) => `"${p}"`).join(', ')} all replace slot "${conflict.slot}" of skill "${conflict.skill}" from the same scope (${label}); "${applied}", first in resolved order, is applied. Settle it in the selection by dropping ${others.map((p) => `"!${p}"`).join(', ')} there.`,
        );
      }
    }
  },
};
