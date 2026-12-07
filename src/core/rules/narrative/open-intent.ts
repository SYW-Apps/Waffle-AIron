import { passesIntentFloor, statesCalls } from '../../../models/index.js';
import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// Open intent. How far a method's design goes is read from what is written:
// a method with narrative steps or declared calls is binding and its steps or
// calls are its design; a method with neither is OPEN, implemented against its
// intent, so that intent must say something. Nothing is owed below the
// contract — a method may stop at its intent, and the tree shows where.
// ---------------------------------------------------------------------------

/**
 * Enforces that every open method (no narrative steps, no declared calls)
 * states an intent that clears the floor — the method's L4 `intent`, or
 * failing that its L3 contract description.
 */
export const openIntentRule: SddRule = {
  name: 'open-intent',
  judges: 'design',
  description:
    "A method with no narrative steps and no declared calls is open: its implementation follows the intent above it, so that intent must exist. Its prose — the method's intent, else its L3 description — must be non-trivial (INTENT_FLOOR). How far a method's design goes is read from what is written and never declared, so nothing is owed below the contract: a method may stop at its intent, and the tree shows where the design stopped. A method with steps or declared calls is not judged here; its steps or calls are its design. An honest lint over declarations — it never claims the prose is CORRECT. An abstraction's implementation is never judged: it carries code linkage only, its methods are realized by declaration and its behaviour lives in the implementers (abstraction-shape reports behaviour written there), so it owes no intent.",
  codes: [
    { code: 'INTENT_FLOOR', defaultSeverity: 'warning', summary: 'Open method (no narrative steps, no declared calls) whose intent/description prose is missing or placeholder-thin; one severity, never an abstraction\'s method' },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract) continue;
      const component = ctx.componentMap.get(contract.component);
      // An abstraction's implementation carries code linkage only: it owes no intent.
      if (component?.abstract === true) continue;
      const isDraftCtx = ctx.isImplementationDraft(impl);

      for (const implMethod of impl.methods) {
        const contractMethod = contract.methods.find(m => m.name === implMethod.name);
        if (!contractMethod) continue; // contract-symmetry reports it
        if (statesCalls(implMethod)) continue; // binding: its steps or calls are its design

        const prose = implMethod.intent ?? contractMethod.description;
        if (!passesIntentFloor(prose, implMethod.name)) {
          ctx.addIssue(
            'warning',
            'INTENT_FLOOR',
            `Method "${implMethod.name}" in implementation "${impl.id}" is open (no narrative steps, no declared calls) and the intent it is implemented against is missing or placeholder-thin (under 40 characters, or only the method's name). State its intent on the L4 method (or give the L3 method a substantive description) saying what it does and how it fails — or write its steps.`,
            impl.id,
            isDraftCtx,
          );
        }
      }
    }
  },
};
