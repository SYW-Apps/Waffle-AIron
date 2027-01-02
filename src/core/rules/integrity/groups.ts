import { SddRule } from '../types.js';
import { misplacedGroupFiles, type GroupSpec } from '../../../models/specs.js';
import { holdsOf, misplacedGroupMembers } from '../../../models/specs.js';

// ---------------------------------------------------------------------------
// groups — groups are a tree of reasoned namespaces over a project's types,
// subsystems or components; a group holds one kind and has zero functional
// effect, so no rule here concerns an id or a reference. Questions with errors
// for what cannot be followed (a member naming a group no spec declares or one
// that holds another kind, a group naming a parent that does not exist, a
// parent in another home or holding another kind, a parent chain that leads
// back to its group), one about the reasoning every group states (a warning)
// and one softer question about the disk (a file outside the folder its group
// chain names), which `wairon doctor --fix` repairs by moving the file.
// ---------------------------------------------------------------------------

/** The shortest intent or responsibility a group may state. */
const MIN_REASON = 40;

export const typeGroupsRule: SddRule = {
  name: 'groups',
  judges: 'design',
  description:
    'Groups are a tree of reasoned namespaces (group_spec.parent) over a project\'s types, subsystems or components; a group holds one kind (group_spec.holds, types when absent) and has zero functional effect, so no rule here concerns an id or a reference. A type, component or subsystem naming a group that no group spec declares is reported (TYPE_GROUP_UNKNOWN for a type, GROUP_UNKNOWN for a component or subsystem); a member in a group that holds another kind, or a component whose group is homed in another subsystem, is GROUP_HOLDS_MISMATCH. A group naming a parent that does not exist is GROUP_PARENT_UNKNOWN, and a parent chain that leads back to its own group is GROUP_CYCLE (once per cycle, naming the groups in it). A group and its parent share one home (the shared types folder or one subsystem\'s, or the system) and hold the same kind: a parent that exists but lives in another home or holds another kind is its own error, GROUP_PARENT_CROSS_HOME, separate from GROUP_PARENT_UNKNOWN because the fix differs (move one of the two, not create a group) and the message can name both. Every group of every kind, existing type groups included, states why it exists: an intent or a responsibility that is missing or under 40 characters is GROUP_UNREASONED (a warning), and its message says why the reasoning is required: a group exists only when it can be reasoned, and where no honest reason can be written the decomposition is reconsidered instead of the members being forced under a name. Layout is judged last and softer: a type group, or a type whose file does not sit in its group\'s folder, is TYPE_GROUP_MISPLACED; a component\'s, contract\'s, implementation\'s or subsystem\'s file, or the file of a group holding components or subsystems, that does not sit inside the folder its group chain names — a pattern\'s owned member\'s, the place its owner\'s files sit — is GROUP_MISPLACED (both warnings that `wairon doctor --fix` repairs by moving the file; nothing resolves through the folder, so the design is unaffected). Ids stay global and bare, so no rule here concerns an id.',
  codes: [
    { code: 'TYPE_GROUP_UNKNOWN', defaultSeverity: 'error', summary: 'A type names a group that no group spec declares' },
    { code: 'GROUP_PARENT_UNKNOWN', defaultSeverity: 'error', summary: 'A group names a parent group that does not exist' },
    { code: 'GROUP_CYCLE', defaultSeverity: 'error', summary: 'A group\'s parent chain leads back to the group itself' },
    { code: 'TYPE_GROUP_MISPLACED', defaultSeverity: 'warning', summary: 'A type group or type file does not sit in the folder its parent chain or group names; doctor --fix moves it' },
    { code: 'GROUP_PARENT_CROSS_HOME', defaultSeverity: 'error', summary: 'A group\'s parent exists but lives in another home (shared folder vs a subsystem\'s, or two subsystems\'), or holds another kind; a group and its parent share one home and one kind' },
    { code: 'GROUP_UNKNOWN', defaultSeverity: 'error', summary: 'A component or subsystem names a group that no group spec declares' },
    { code: 'GROUP_HOLDS_MISMATCH', defaultSeverity: 'error', summary: 'A member sits in a group that holds another kind, or a component\'s group is homed in another subsystem' },
    { code: 'GROUP_MISPLACED', defaultSeverity: 'warning', summary: 'A component, contract, implementation or subsystem file, or the file of a group holding components or subsystems, does not sit in the folder its group chain names (an owned member: beside its owner); doctor --fix moves it' },
    { code: 'GROUP_UNREASONED', defaultSeverity: 'warning', summary: 'A group of any kind lacks an intent or a responsibility, or states one under 40 characters; a group exists only when it can be reasoned' },
  ],
  check(ctx) {
    // Step 1: the groups by id (an absent list is no groups).
    const groups = ctx.groups ?? [];
    const byId = new Map(groups.map((g) => [g.id, g] as const));
    // Steps 2-3: each grouped type in scope whose group no spec declares.
    for (const t of ctx.types) {
      if (t.group === undefined || t.group === '' || !ctx.isSpecInScope(t.id)) continue;
      if (byId.has(t.group)) continue;
      ctx.addIssue(
        'error',
        'TYPE_GROUP_UNKNOWN',
        `Type "${t.id}" names the group "${t.group}", which no group spec declares. Define it (sdd_add_group) or correct the group on the type — a typo reads as exactly this.`,
        t.id,
      );
    }
    // Step 4: each grouped component and subsystem in scope (a candidate run carries no groups and judges none).
    if (ctx.groups !== undefined) checkMembers(ctx, byId);
    // Steps 5-7: each group's parent, then its loop.
    const home = (id: string | undefined): string => (id === undefined ? '' : byId.get(id)?.subsystem ?? '');
    const homeText = (g: Pick<GroupSpec, 'holds'>, h: string): string =>
      h !== '' ? `subsystem "${h}"` : holdsOf(g) !== 'types' ? 'the system' : 'the shared types folder';
    const reported = new Set<string>();
    for (const g of groups) {
      if (g.parent === undefined) continue;
      const parent = byId.get(g.parent);
      if (!parent) {
        ctx.addIssue(
          'error',
          'GROUP_PARENT_UNKNOWN',
          `Group "${g.id}" names the parent "${g.parent}", which no group spec declares. Define the parent (sdd_add_group) or omit parent to make "${g.id}" a top-level group.`,
          g.id,
        );
        continue;
      }
      if (home(g.id) !== home(parent.id)) {
        ctx.addIssue(
          'error',
          'GROUP_PARENT_CROSS_HOME',
          `Group "${g.id}" lives in ${homeText(g, home(g.id))} but its parent "${parent.id}" lives in ${homeText(parent, home(parent.id))}. A group and its parent share one home: move one of the two (sdd_move_spec kind group).`,
          g.id,
        );
      } else if (holdsOf(g) !== holdsOf(parent)) {
        ctx.addIssue(
          'error',
          'GROUP_PARENT_CROSS_HOME',
          `Group "${g.id}" holds ${holdsOf(g)} but its parent "${parent.id}" holds ${holdsOf(parent)}. A group and its parent hold the same kind: move one of the two (sdd_move_spec kind group) or give them the same \`holds\`.`,
          g.id,
        );
      }
      // Step 7: a parent chain that leads back, once per cycle on the smallest id in it.
      const walk: string[] = [g.id];
      let at: string | undefined = g.parent;
      while (at !== undefined && !walk.includes(at)) {
        walk.push(at);
        at = byId.get(at)?.parent;
      }
      if (at === g.id) {
        const key = [...walk].sort().join('\u0000');
        const first = [...walk].sort()[0];
        if (!reported.has(key) && g.id === first) {
          reported.add(key);
          ctx.addIssue(
            'error',
            'GROUP_CYCLE',
            `The parent chain of group "${g.id}" leads back to it: ${[...walk, g.id].join(' > ')}. Re-parent one of the groups (sdd_move_spec kind group) so the chain ends at a top-level group.`,
            g.id,
          );
        }
      }
    }
    // Step 8: the reasoning every group of every kind states.
    for (const g of groups) {
      const lacking = [
        ...((g.intent ?? '').trim().length < MIN_REASON ? ['intent'] : []),
        ...((g.responsibility ?? '').trim().length < MIN_REASON ? ['responsibility'] : []),
      ];
      if (lacking.length === 0) continue;
      ctx.addIssue(
        'warning',
        'GROUP_UNREASONED',
        `Group "${g.id}" has no sufficient ${lacking.join(' and ')} (missing, or under ${MIN_REASON} characters). A group exists only when it can be reasoned: state why these members belong apart (intent) and what the group holds together (responsibility). Where no honest reason can be written, reconsider the decomposition instead of forcing the members under a name.`,
        g.id,
      );
    }
    // Step 9: layout, judged last. A broken or cyclic chain is not compared (its errors are reported above).
    checkLayout(ctx, groups);
  },
};

type Ctx = Parameters<SddRule['check']>[0];

/** Step 4: a component's or subsystem's group exists, holds its kind and (for a component) is homed in its subsystem. */
function checkMembers(ctx: Ctx, byId: Map<string, NonNullable<Ctx['groups']>[number]>): void {
  for (const c of ctx.components) {
    if (c.group === undefined || c.group === '' || !ctx.isSpecInScope(c.id)) continue;
    const g = byId.get(c.group);
    if (!g) {
      ctx.addIssue('error', 'GROUP_UNKNOWN', `Component "${c.id}" names the group "${c.group}", which no group spec declares. Define it (sdd_add_group) or correct the group on the component — a typo reads as exactly this.`, c.id);
    } else if (holdsOf(g) !== 'components') {
      ctx.addIssue('error', 'GROUP_HOLDS_MISMATCH', `Component "${c.id}" sits in the group "${g.id}", which holds ${holdsOf(g)}, not components. Name a group that holds components, or change what the group holds.`, c.id);
    } else if ((g.subsystem ?? '') !== c.subsystem) {
      ctx.addIssue('error', 'GROUP_HOLDS_MISMATCH', `Component "${c.id}" belongs to subsystem "${c.subsystem}" but its group "${g.id}" is homed in ${g.subsystem ? `subsystem "${g.subsystem}"` : 'the system'}. A components group is homed in its members' subsystem.`, c.id);
    }
  }
  for (const s of ctx.subsystems) {
    if (s.group === undefined || s.group === '' || !ctx.isSpecInScope(s.id)) continue;
    const g = byId.get(s.group);
    if (!g) {
      ctx.addIssue('error', 'GROUP_UNKNOWN', `Subsystem "${s.id}" names the group "${s.group}", which no group spec declares. Define it (sdd_add_group) or correct the group on the subsystem — a typo reads as exactly this.`, s.id);
    } else if (holdsOf(g) !== 'subsystems') {
      ctx.addIssue('error', 'GROUP_HOLDS_MISMATCH', `Subsystem "${s.id}" sits in the group "${g.id}", which holds ${holdsOf(g)}, not subsystems. Name a group that holds subsystems, or change what the group holds.`, s.id);
    }
  }
}

const norm = (p: string): string => p.split('\\').join('/').toLowerCase();
const shown = (p: string): string => { const q = p.split('\\').join('/'); const i = q.indexOf('.wai/'); return i >= 0 ? q.slice(i) : q; };

/** Step 9: the files that sit outside the folder their group chain names. */
function checkLayout(ctx: Ctx, groups: NonNullable<Ctx['groups']>): void {
  const groupFiles = ctx.groupFiles ?? {};
  const typeFiles = ctx.typeFiles ?? {};
  const typeGroups = groups.filter((g) => holdsOf(g) === 'types');
  const allFiles = [groupFiles, typeFiles, ctx.componentFiles ?? {}, ctx.interfaceFiles ?? {}, ctx.implementationFiles ?? {}, ctx.subsystemFiles ?? {}]
    .flatMap((m) => Object.entries(m));
  // A destination is taken when another spec's file already sits in it.
  const folderTaken = (dest: string, movingFrom: string): boolean =>
    allFiles.some(([, f]) => norm(f).startsWith(norm(dest) + '/') && !norm(f).startsWith(norm(movingFrom) + '/'));

  for (const m of misplacedGroupFiles(typeGroups, groupFiles, typeFiles, ctx.types)) {
    if (m.kind === 'type' && !ctx.isSpecInScope(m.id)) continue;
    let fix: string;
    if (m.expectedDir === undefined) {
      fix = 'No folder can be named for it (no `types` folder above it, or a broken parent chain): move it by hand';
    } else {
      const dest = norm(m.expectedDir);
      const taken = m.kind === 'group'
        ? [...Object.entries(groupFiles), ...Object.entries(typeFiles)].some(([id, f]) => id !== m.id && norm(f).startsWith(dest + '/'))
        : false;
      fix = taken
        ? `Its destination ${shown(m.expectedDir)} is already taken, so \`wairon doctor --fix\` leaves it: move it by hand`
        : `\`wairon doctor --fix\` moves it to ${shown(m.expectedDir)}`;
    }
    ctx.addIssue('warning', 'TYPE_GROUP_MISPLACED', `${m.reason}. ${fix}; nothing resolves through the folder, so the design is unaffected.`, m.id);
  }

  const members = misplacedGroupMembers({
    groups,
    groupFiles,
    subsystems: ctx.subsystems,
    components: ctx.components,
    interfaces: ctx.interfaces,
    implementations: ctx.implementations,
    subsystemFiles: ctx.subsystemFiles ?? {},
    componentFiles: ctx.componentFiles ?? {},
    interfaceFiles: ctx.interfaceFiles ?? {},
    implementationFiles: ctx.implementationFiles ?? {},
  });
  for (const m of members) {
    if (m.kind !== 'group' && !ctx.isSpecInScope(m.id)) continue;
    let fix: string;
    if (m.expectedDir === undefined) {
      fix = 'No folder can be named for it: move it by hand';
    } else if (m.folder && folderTaken(m.expectedDir, m.file.split('\\').join('/').replace(/\/[^/]*$/, ''))) {
      fix = `Its destination ${shown(m.expectedDir)} is already taken, so \`wairon doctor --fix\` leaves it: move it by hand`;
    } else {
      fix = `\`wairon doctor --fix\` moves it to ${shown(m.expectedDir)}`;
    }
    ctx.addIssue('warning', 'GROUP_MISPLACED', `${m.reason}. ${fix}; nothing resolves through the folder, so the design is unaffected.`, m.id);
  }
}
