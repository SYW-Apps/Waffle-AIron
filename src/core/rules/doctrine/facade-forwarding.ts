import type { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// The facade rule (docs/standards/architecture.md §7): a Repository's facade
// does PURE 1:1 forwarding — every facade method's authored narrative is
// exactly one `call` step targeting an owned member block. More than one step,
// a non-call step, or a call that leaves the pattern means the facade contains
// logic, and logic belongs inside a member (Registry/Index/Query/Store). Scoped
// to the Repository, the backend pattern whose facade semantics §7 defines;
// methods without an authored narrative are not judged: where a design stops
// above its steps is its author's choice.
// ---------------------------------------------------------------------------

export const facadeForwardingRule: SddRule = {
  name: 'facade-forwarding',
  judges: 'design',
  description:
    'A Repository facade method with an authored narrative must be pure 1:1 forwarding: exactly one call step, targeting one of the pattern\'s owned members. Anything else is logic living on the facade — move it into a member block, or acknowledge a deliberate exception via lint.allow.',
  codes: [
    { code: 'FACADE_FORWARDING', defaultSeverity: 'warning', judgedFromNarratives: true, summary: 'Pattern facade narrative is not a single call to an owned member' },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract) continue;
      const comp = ctx.componentMap.get(contract.component);
      if (!comp || comp.componentType !== 'Repository') continue;
      const owned = new Set(comp.owns);
      const isDraftCtx = ctx.isImplementationDraft(impl);

      for (const method of impl.methods) {
        const steps = method.narrative ?? [];
        if (steps.length === 0) continue;

        let problem: string | undefined;
        let trailingReturn = false;
        if (steps.length === 2 && steps[0].type === 'call' && (!steps[0].targetComponent || owned.has(steps[0].targetComponent)) && steps[1].type === 'return') {
          problem = 'has 2 steps (call, return): a trailing return';
          trailingReturn = true;
        } else if (steps.length !== 1) {
          problem = `has ${steps.length} steps (${steps.map(s => s.type).join(', ')})`;
        } else if (steps[0].type !== 'call') {
          problem = `is a single "${steps[0].type}" step, not a call`;
        } else if (steps[0].targetComponent && !owned.has(steps[0].targetComponent)) {
          problem = `forwards outside the pattern — its call targets "${steps[0].targetComponent}", which "${comp.id}" does not own`;
        }
        if (problem) {
          const advice = trailingReturn
            ? 'Drop the return step: a facade\'s single call already answers.'
            : 'Move the logic into a member block, or lint.allow a deliberate exception.';
          ctx.addIssue(
            'warning',
            'FACADE_FORWARDING',
            `Facade method "${method.name}" of ${comp.componentType} "${comp.id}" (implementation "${impl.id}") must be pure 1:1 forwarding — exactly one call step to an owned member (${comp.owns.join(', ') || 'none declared'}) — but its narrative ${problem}. ${advice}`,
            impl.id,
            isDraftCtx,
            undefined,
            { at: method.name },
          );
        }
      }
    }
  },
};
