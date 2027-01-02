import { SddRule, type RuleContext } from '../types.js';
import { callClaims, claimSite, type ComponentSpec, type MethodSignature } from '../../../models/index.js';

/**
 * The Portal data-facade guard. A Portal reaching a Repository facade or an
 * Index directly is a shortcut past the workflow layer. For a WRITE (a call or
 * a dispatch route that lands on a write- or lifecycle-effect method) it is
 * the persistence shortcut in disguise, an error: writes go through an
 * Orchestrator. For a READ it is allowed for a small system, never silent: a
 * warning per Portal that a lint.allow with its reason accepts, the
 * recommended shape being an Orchestrator (dependencyClass: read) in between.
 */
export const portalWriteShortcutRule: SddRule = {
  name: 'portal-write-shortcut',
  judges: 'design',
  description:
    'A Portal narrative call step, declared call or dispatch-table binding that reaches a write- or lifecycle-effect method on a Repository or Index directly is the write shortcut: the Portal→data-facade edge is licensed for reads only, and a mutation — a write, or a lifecycle change to what exists — routes through an Orchestrator that owns the workflow. A dispatch step reaches its server only through a table binding, so judging every binding judges each dispatch step that takes it, once, where the route is declared. Methods that carry no effect tag are not judged as writes. A Portal narrative call step, declared call or dispatch-table binding that reaches any other method of a Repository or Index directly — anything but a write or a lifecycle change: a read, an io or none method, or one that carries no effect tag — is the read shortcut: allowed for a small system, never silent. Each Portal\'s read shortcuts are said once, as PORTAL_READ_SHORTCUT (a warning), naming each method or capability that takes one; a lint.allow with its reason (why this Portal reads its data directly) accepts it, covering the units it names. The recommended shape is a core layer: the Portal hands the read to an Orchestrator (dependencyClass: read), which reads the data.',
  codes: [
    { code: 'PORTAL_WRITE_SHORTCUT', defaultSeverity: 'error', summary: 'Portal narrative call step, declared call or dispatch-table binding reaches a write- or lifecycle-effect method on a Repository/Index directly — reads may shortcut, mutations route through an Orchestrator (judged on effect-tagged facade methods; an untagged method is not judged as a write)' },
    { code: 'PORTAL_READ_SHORTCUT', defaultSeverity: 'warning', summary: 'A Portal reads a Repository or an Index directly (a call step, a declared call or a dispatch binding): allowed for a small system with its reason as a lint.allow; otherwise route the read through an Orchestrator' },
  ],
  check(ctx) {
    /** Per Portal, each method or capability that reads a Repository or Index directly, with what it reads. */
    const reads = new Map<string, Map<string, string[]>>();
    const recordRead = (portal: string, unit: string, target: string): void => {
      let units = reads.get(portal);
      if (!units) reads.set(portal, (units = new Map()));
      const list = units.get(unit) ?? [];
      if (!list.includes(target)) list.push(target);
      units.set(unit, list);
    };

    // Steps 1-7: the Portal's narrative calls and declared calls.
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      const component = contract ? ctx.componentMap.get(contract.component) : undefined;
      if (!component || component.componentType !== 'Portal') continue;
      const isDraftCtx = ctx.isImplementationDraft(impl);

      for (const implMethod of impl.methods) {
        for (const claim of callClaims(implMethod)) {
          const target = ctx.componentMap.get(claim.component);
          if (!target) continue;
          const targetMethod = portalShortcutMethod(ctx, target, claim.method);
          if (targetMethod) {
            ctx.addIssue(
              'error',
              'PORTAL_WRITE_SHORTCUT',
              `Portal "${component.id}": ${claimSite(claim)} of "${implMethod.name}" calls ${targetMethod.effect}-effect method ${target.id}.${claim.method} directly. The Portal→${target.componentType} shortcut is licensed for READS only — route the ${targetMethod.effect === 'write' ? 'write' : 'lifecycle change'} through an Orchestrator that owns the workflow.`,
              impl.id,
              isDraftCtx || ctx.isComponentDraft(target.id),
            );
          } else if (isDataFacade(target)) {
            recordRead(component.id, implMethod.name, `${target.id}.${claim.method}`);
          }
        }
      }
    }

    // Steps 8-14: the same guard on a Portal's dispatch table: a binding that routes a
    // capability straight to a data-facade method is the shortcut declared as a route. A
    // dispatch step reaches its server only through such a binding, so judging every
    // binding judges each dispatch step that takes it — once, where the route is declared.
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Portal' || !comp.dispatch || comp.dispatch.length === 0) continue;
      const isDraftCtx = ctx.isComponentDraft(comp.id);

      for (const binding of comp.dispatch) {
        const target = ctx.componentMap.get(binding.component);
        if (!target) continue;
        const targetMethod = portalShortcutMethod(ctx, target, binding.method);
        if (targetMethod) {
          ctx.addIssue(
            'error',
            'PORTAL_WRITE_SHORTCUT',
            `Portal "${comp.id}": dispatch binding "${binding.capability}" routes to ${targetMethod.effect}-effect method ${target.id}.${binding.method} directly. The Portal→${target.componentType} shortcut is licensed for READS only — route the ${targetMethod.effect === 'write' ? 'write' : 'lifecycle change'} through an Orchestrator that owns the workflow.`,
            comp.id,
            isDraftCtx || ctx.isComponentDraft(target.id),
          );
        } else if (isDataFacade(target)) {
          recordRead(comp.id, binding.capability, `${target.id}.${binding.method}`);
        }
      }
    }

    // Steps 15-16: each Portal's read shortcuts, said once.
    for (const [portal, units] of reads) {
      const listed = [...units].map(([unit, targets]) => `${unit} (${targets.join(', ')})`).join('; ');
      ctx.addIssue(
        'warning',
        'PORTAL_READ_SHORTCUT',
        `Portal "${portal}" reads a Repository or Index directly in ${units.size} place(s): ${listed}. A small system may read its data straight from a Portal, but say why with a lint.allow (its reason) covering these units; otherwise hand the read to an Orchestrator (dependencyClass: read) between the Portal and the data.`,
        portal,
        ctx.isComponentDraft(portal),
        undefined,
        { at: portal, covers: [...units.keys()] },
      );
    }
  },
};

/** A Repository facade or an Index: the data components a Portal may only shortcut to with a reason. */
function isDataFacade(target: ComponentSpec): boolean {
  return target.componentType === 'Repository' || target.componentType === 'Index';
}

/**
 * The method a Portal's direct call would mutate through, when it is one: a
 * write- or lifecycle-effect method of a Repository or an Index. Anything else
 * — another stereotype, a read, or a method that carries no effect tag — is
 * not this rule's to judge as a write, and answers undefined. The rule asks it
 * of every call step and binding; directEdgeRefusals asks it of the call a
 * forwarder's Portal caller would make instead, so a forwarder in front of a
 * write is required exactly when this rule would refuse the shortcut.
 */
export function portalShortcutMethod(ctx: RuleContext, target: ComponentSpec, methodName: string): MethodSignature | undefined {
  if (!isDataFacade(target)) return undefined;
  const targetMethod = ctx.interfaceMethodsOf(target.id).find(m => m.name === methodName);
  return targetMethod?.effect === 'write' || targetMethod?.effect === 'lifecycle' ? targetMethod : undefined;
}

/**
 * Whether a Portal's direct call would be the read shortcut: any method of a
 * Repository or an Index that is not a write or a lifecycle change.
 * directEdgeRefusals asks it so a forwarder between a Portal and its data read
 * is required, not removable.
 */
export function portalReadShortcut(ctx: RuleContext, target: ComponentSpec, methodName: string): boolean {
  return isDataFacade(target) && portalShortcutMethod(ctx, target, methodName) === undefined;
}
