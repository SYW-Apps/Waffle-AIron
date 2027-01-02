import { SddRule } from '../types.js';
import { maintainedRegistries } from './entrypoint-dependencies.js';

/** What a Repository may own: its Store, its read faces, and optionally the Adapter serving it. */
const REPOSITORY_MEMBERS: ReadonlySet<string> = new Set(['Store', 'Index', 'Query', 'Adapter']);

/** What a Supervisor may own: its supervision state — the Stores and Registries that are its own. */
const SUPERVISION_STATE: ReadonlySet<string> = new Set(['Store', 'Registry']);

/**
 * What each owner must contain. A Repository and a Supervisor are judged
 * member by member; a
 * FeatureComponent and a RouterComponent are judged by counting, because their
 * shape is about how many of each face they have. Who may own at all, and
 * whether a claim resolves, is pattern-membership's question.
 */
export const patternContainmentRule: SddRule = {
  name: 'pattern-containment',
  judges: 'design',
  description:
    'Holds each owner to the containment its definition prescribes. A Repository may own only Store, Index, Query and (optionally) Adapter, judged member by member, and never a Registry: a Registry member that is a write path (it depends on a Store, or no Supervisor keeps it) is registry-shape\'s REGISTRY_WRITE_PATH and never also this rule\'s finding, while one a Supervisor keeps and that depends on no Store is a directory inside a data facade and is reported here, since a directory belongs to its Supervisor. A Supervisor may own only its supervision state — Stores and Registries that are its own, one hop — judged member by member too. A FeatureComponent owns exactly one Orchestrator (the logic side) and one or more Views (its faces — list, detail, form — sharing the one logic component), and nothing else. A RouterComponent owns exactly one Portal as its facade and at least one other child to route to. A counting pattern that still owns a retired member is not judged until that member is migrated: its counts change with the migration, and STEREOTYPE_RETIRED is the one finding.',
  codes: [
    { code: 'REPOSITORY_CONTAINMENT', defaultSeverity: 'error', summary: 'Repository owning a member that is not a Store, Index, Query or Adapter — a Registry a Supervisor keeps included (a write-path Registry member is REGISTRY_WRITE_PATH\'s finding)' },
    { code: 'FEATURE_COMPONENT_CONTAINMENT', defaultSeverity: 'error', summary: 'FeatureComponent not owning exactly one Orchestrator + one or more Views' },
    { code: 'SUPERVISOR_CONTAINMENT', defaultSeverity: 'error', summary: 'Supervisor owning anything but a Store or Registry — a Supervisor owns only its supervision state' },
    { code: 'ROUTER_COMPONENT_CONTAINMENT', defaultSeverity: 'error', summary: 'RouterComponent not owning exactly one Portal facade, or owning no children to route to' },
  ],
  check(ctx) {
    // 1. Repository containment, member by member: a retired member is skipped
    //    (the upgrade moves it), a live member's mistake
    //    still reports. A retired Repository is skipped entirely, as
    //    everywhere in this family. A Registry member is never sanctioned: a
    //    write path (a Store dependency, or no Supervisor keeping it) is
    //    registry-shape's one finding, a kept directory is this rule's.
    const kept = new Set([...maintainedRegistries(ctx).values()].flat());
    const writesAStore = (id: string): boolean =>
      (ctx.componentMap.get(id)?.dependsOn ?? []).some((d) => ctx.componentMap.get(d)?.componentType === 'Store');
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Repository') continue;
      const isDraftCtx = ctx.isComponentDraft(comp.id);
      for (const memberId of comp.owns) {
        const member = ctx.componentMap.get(memberId);
        if (!member || REPOSITORY_MEMBERS.has(member.componentType)) continue;
        const registry = member.componentType === 'Registry';
        if (registry && (!kept.has(memberId) || writesAStore(memberId))) continue;
        ctx.addIssue('error', 'REPOSITORY_CONTAINMENT', registry
          ? `Repository "${comp.id}" owns the Registry "${memberId}", which a Supervisor keeps: a directory of live things belongs to its Supervisor, not inside a data facade — let the Supervisor own it (or keep it standalone), and leave the Repository its Store, Indexes, Queries and Adapter.`
          : `Repository "${comp.id}" owns "${memberId}" of type ${member.componentType}; a Repository may own only Store, Index, Query, and (optionally) Adapter.`, comp.id, isDraftCtx);
      }
    }

    // 2. The counting patterns.
    for (const comp of ctx.components) {
      if (comp.componentType !== 'FeatureComponent' && comp.componentType !== 'RouterComponent') continue;
      const isDraftCtx = ctx.isComponentDraft(comp.id);

      // FeatureComponent containment: exactly one Orchestrator and one or
      // more Views — a feature slice often has several faces (list, detail,
      // form) sharing the one logic component. A second Orchestrator is a
      // second feature; anything else does not belong inside the slice.
      if (comp.componentType === 'FeatureComponent') {
        let orchestrators = 0;
        let views = 0;
        let others = 0;
        for (const memberId of comp.owns) {
          const t = ctx.componentMap.get(memberId)?.componentType;
          if (t === 'Orchestrator') orchestrators++;
          else if (t === 'View') views++;
          else if (t) others++;
        }
        if (orchestrators !== 1 || views < 1 || others > 0) {
          ctx.addIssue('error', 'FEATURE_COMPONENT_CONTAINMENT', `FeatureComponent "${comp.id}" must own exactly one Orchestrator (logic side) and one or more Views (UI faces) — no other member types.`, comp.id, isDraftCtx);
        }
      }

      // RouterComponent containment: exactly one Portal facade (a pattern
      // exposes one facade; a second Portal is a second front door) and at
      // least one other child component/View to route to.
      if (comp.componentType === 'RouterComponent') {
        let portals = 0;
        let hasChildren = false;
        for (const memberId of comp.owns) {
          const t = ctx.componentMap.get(memberId)?.componentType;
          if (t === 'Portal') portals++;
          else if (t) hasChildren = true;
        }
        if (portals !== 1) {
          ctx.addIssue('error', 'ROUTER_COMPONENT_CONTAINMENT', `RouterComponent "${comp.id}" must own exactly one Portal component to act as its facade.`, comp.id, isDraftCtx);
        }
        if (!hasChildren) {
          ctx.addIssue('error', 'ROUTER_COMPONENT_CONTAINMENT', `RouterComponent "${comp.id}" must own at least one child component/View to route to.`, comp.id, isDraftCtx);
        }
      }
    }

    // 3. Supervisor containment, member by member like a Repository: a
    //    Supervisor owns only its supervision state, and works with anything
    //    else as a collaborator in dependsOn.
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Supervisor') continue;
      const isDraftCtx = ctx.isComponentDraft(comp.id);
      for (const memberId of comp.owns) {
        const member = ctx.componentMap.get(memberId);
        if (!member || SUPERVISION_STATE.has(member.componentType)) continue;
        ctx.addIssue('error', 'SUPERVISOR_CONTAINMENT', `Supervisor "${comp.id}" owns "${memberId}" of type ${member.componentType}; a Supervisor owns only its supervision state — Stores and Registries that are its own. Depend on "${memberId}" as a collaborator instead.`, comp.id, isDraftCtx);
      }
    }
  },
};
