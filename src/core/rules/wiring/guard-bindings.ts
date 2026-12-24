import { parseDeclaredCall } from '../../../models/index.js';
import type { ComponentSpec, PortalGuard } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';
import { guardRunsFor } from '../request-pipeline.js';

// ---------------------------------------------------------------------------
// guard-bindings — a Portal's request pipeline names real guards: a guard
// component the Portal depends on, a method on its contract, verbs the Portal
// serves, each guard once; and a verb that calls a guard its pipeline already
// runs for it restates the guard.
// ---------------------------------------------------------------------------

/** A guard's identity in a pipeline: its component and method. */
function guardKey(g: PortalGuard): string {
  return `${g.component}.${g.method}`;
}

/** The concrete Portals that declare a non-empty pipeline. */
function guardedPortals(ctx: RuleContext): ComponentSpec[] {
  return ctx.components.filter((c) => c.componentType === 'Portal' && c.abstract !== true && (c.guards ?? []).length > 0);
}

/** Why a guard entry is not a guard of this Portal, or null when it is one. */
function notAGuard(ctx: RuleContext, comp: ComponentSpec, g: PortalGuard): string | null {
  const target = ctx.componentMap.get(g.component);
  if (!target) return `component "${g.component}" does not exist`;
  if (!comp.dependsOn.includes(g.component)) return `"${comp.id}" does not name "${g.component}" in dependsOn`;
  if (target.variant !== 'guard') return `"${g.component}" is ${target.variant ? `of variant "${target.variant}"` : 'of no variant'}, not of variant guard`;
  return null;
}

/** Steps 1-9: every guard at its first listing, judged once. */
function checkPipeline(ctx: RuleContext, comp: ComponentSpec): void {
  const guards = comp.guards ?? [];
  const verbs = new Set([
    ...ctx.interfaceMethodsOf(comp.id).map((m) => m.name),
    ...(comp.dispatch ?? []).map((d) => d.capability),
  ]);
  const draft = ctx.isComponentDraft(comp.id);
  const seen = new Set<string>();
  guards.forEach((g, index) => {
    const key = guardKey(g);
    if (seen.has(key)) return;
    seen.add(key);
    // Step 2: a repeat is reported with its first listing.
    const positions = guards.flatMap((other, i) => (guardKey(other) === key ? [i + 1] : []));
    if (positions.length > 1) {
      ctx.addIssue('error', 'GUARD_DUPLICATE', `Portal "${comp.id}" lists the guard "${key}" ${positions.length} times in its pipeline (positions ${positions.join(', ')}). A pipeline runs each guard once, in its place: list it once where it runs (restate the whole guards list to reorder it).`, comp.id, draft, undefined, { at: `guards[${index}]` });
    }
    // Steps 3-5: a real guard component the Portal depends on.
    const why = notAGuard(ctx, comp, g);
    if (why) {
      ctx.addIssue('error', 'GUARD_NOT_A_GUARD', `Portal "${comp.id}" lists "${key}" as a guard, but ${why}. A guard is an Orchestrator of the guard variant that the Portal names in dependsOn.`, comp.id, draft, undefined, { at: `guards[${index}]` });
      return;
    }
    // Steps 6-7: the method is on the guard's contract.
    const declared = ctx.interfaceMethodsOf(g.component).map((m) => m.name);
    if (!declared.includes(g.method)) {
      ctx.addIssue('error', 'GUARD_METHOD_UNKNOWN', `Portal "${comp.id}" runs the guard method "${key}", but the contract of "${g.component}" declares no method "${g.method}" (it declares: ${declared.length > 0 ? declared.join(', ') : 'none'}).`, comp.id, draft || ctx.isComponentDraft(g.component), undefined, { at: `guards[${index}]` });
    }
    // Steps 8-9: the verbs it is limited to are the Portal's.
    const unknownVerbs = (g.verbs ?? []).filter((v) => !verbs.has(v));
    if (unknownVerbs.length > 0) {
      ctx.addIssue('error', 'GUARD_VERB_UNKNOWN', `The guard "${key}" of Portal "${comp.id}" runs for ${unknownVerbs.map((v) => `"${v}"`).join(', ')}, which the Portal does not serve (its verbs${comp.dispatch?.length ? ' and capabilities' : ''}: ${[...verbs].join(', ') || 'none'}).`, comp.id, draft, undefined, { at: `guards[${index}]`, covers: unknownVerbs });
    }
  });
}

/** Steps 10-12: a verb's call to a guard its pipeline runs for it restates the guard. */
function checkRestated(ctx: RuleContext, comp: ComponentSpec): void {
  const draft = ctx.isComponentDraft(comp.id);
  for (const intf of ctx.interfacesByComponent.get(comp.id) ?? []) {
    for (const impl of ctx.implementationsByContract.get(intf.id) ?? []) {
      for (const m of impl.methods) {
        const running = new Set((comp.guards ?? []).filter((g) => guardRunsFor(g, m.name)).map(guardKey));
        if (running.size === 0) continue;
        const said = new Set<string>();
        const restate = (key: string, where: string): void => {
          if (!running.has(key) || said.has(key)) return;
          said.add(key);
          ctx.addIssue('notice', 'GUARD_RESTATED', `${where} of "${m.name}" in "${impl.id}" calls the guard "${key}", which the pipeline of Portal "${comp.id}" already runs for "${m.name}": the step can go.`, impl.id, draft, undefined, { at: m.name });
        };
        for (const step of m.narrative ?? []) {
          if (step.type === 'call' && step.targetComponent && step.targetMethod) restate(`${step.targetComponent}.${step.targetMethod}`, `Step ${step.stepNumber}`);
        }
        for (const entry of m.calls ?? []) {
          const call = parseDeclaredCall(entry);
          if (call) restate(`${call.compId}.${call.methodName}`, `The declared call "${entry}"`);
        }
      }
    }
  }
}

export const guardBindingsRule: SddRule = {
  name: 'guard-bindings',
  judges: 'design',
  description:
    'A Portal\'s guards are its request pipeline, so each must name a real guard of that Portal: a component the Portal names in dependsOn whose variant is guard (whether guard is an Orchestrator variant, and whether the component\'s stereotype is that variant\'s base, is component-variants\' business, so a project may redefine the variant), a method on that component\'s contract, and, when it limits itself with verbs, only verbs the Portal serves — its contract methods, or on a generic dispatch Portal the capabilities of its dispatch table. A pipeline runs each guard once, in its place, so the same component and method listed twice is GUARD_DUPLICATE (error), reported once with the first listing and every position, the repeat judged no further. And a guard runs for its verbs already: a verb\'s narrative call step, or a declared call, naming a guard method that runs for that verb restates the guard, said once here as a notice and never also judged as a call the code is missing (call-conformance leaves such a claim to this rule). Guards on a component that is not a Portal are portal-fields\' UNEXPECTED_PORTAL_FIELD, and on an abstract Portal abstraction-shape\'s ABSTRACT_PORTAL_BINDS, so neither is judged here.',
  codes: [
    { code: 'GUARD_NOT_A_GUARD', defaultSeverity: 'error', summary: 'A Portal\'s guard names a component that does not resolve, that the Portal does not name in dependsOn, or whose variant is not guard' },
    { code: 'GUARD_METHOD_UNKNOWN', defaultSeverity: 'error', summary: 'A Portal\'s guard names a method the guard component\'s contract does not declare' },
    { code: 'GUARD_VERB_UNKNOWN', defaultSeverity: 'error', summary: 'A guard\'s verbs name a verb (or dispatch capability) the Portal does not serve' },
    { code: 'GUARD_RESTATED', defaultSeverity: 'notice', summary: 'A verb\'s narrative calls (or declares a call to) a guard method that already runs for that verb in the Portal\'s pipeline' },
    { code: 'GUARD_DUPLICATE', defaultSeverity: 'error', summary: 'A Portal\'s guards list the same component and method twice: a pipeline runs each guard once, in its place' },
  ],
  check(ctx) {
    for (const comp of guardedPortals(ctx)) checkPipeline(ctx, comp);
    for (const comp of guardedPortals(ctx)) checkRestated(ctx, comp);
  },
};
