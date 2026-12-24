import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// Contract ↔ implementation symmetry: an L4 implementation realizes its L3
// contract method-for-method — it adds no method the contract does not define,
// and leaves none of the contract's methods unrealized. Nothing here reads a
// narrative: what a narrative step TARGETS is narrative-target-references'
// subject, and a target outside this tree is cross-tree-references'.
// ---------------------------------------------------------------------------

export const contractSymmetryRule: SddRule = {
  name: 'contract-symmetry',
  judges: 'design',
  description:
    "Implementations mirror their contract method-for-method: every method an implementation declares is defined on the contract it realizes, and every contract method has an implementation. An abstraction's implementation is the exception to the second half: it carries code linkage only and its methods are realized by declaration, so it owes no method entries; any it lists must still be on the contract. A component this project holds that no contract is declared for is said as a notice (MISSING_CONTRACT), so a design that validates clean cannot mean that nothing was designed: an expectation the depth gate holds back while the component's subsystem is designed only to components.",
  codes: [
    { code: 'UNEXPECTED_IMPLEMENTATION_METHOD', defaultSeverity: 'error', summary: 'Implementation method not present on the contract' },
    { code: 'MISSING_IMPLEMENTATION_METHOD', defaultSeverity: 'error', summary: 'Contract method missing from the implementation' },
    { code: 'MISSING_CONTRACT', defaultSeverity: 'notice', summary: 'A component no contract is declared for: what it offers is not designed yet' },
  ],
  check(ctx) {
    for (const impl of ctx.implementations) {
      const contract = ctx.interfaceMap.get(impl.contract);
      if (!contract) continue;

      const isDraftCtx = ctx.isImplementationDraft(impl);

      const contractMethodNames = new Set(contract.methods.map(m => m.name));
      const implMethodNames = new Set(impl.methods.map(m => m.name));

      // Check implementation has extra methods not defined in interface
      for (const implMethod of impl.methods) {
        if (!contractMethodNames.has(implMethod.name)) {
          ctx.addIssue(
            'error',
            'UNEXPECTED_IMPLEMENTATION_METHOD',
            `Implementation "${impl.id}" implements method "${implMethod.name}" which is not defined on contract "${contract.id}".`,
            impl.id,
            isDraftCtx,
          );
        }
      }

      // Check implementation is missing methods defined in interface. An abstraction's
      // implementation owes none: its methods are realized by declaration, in code.
      const owesEntries = ctx.componentMap.get(contract.component)?.abstract !== true;
      for (const contractMethod of contract.methods) {
        if (owesEntries && !implMethodNames.has(contractMethod.name)) {
          ctx.addIssue(
            'error',
            'MISSING_IMPLEMENTATION_METHOD',
            `Implementation "${impl.id}" is missing implementation for contract method "${contractMethod.name}" from interface "${contract.id}".`,
            impl.id,
            isDraftCtx,
          );
        }
      }
    }
    // Steps 10-12: a component of this project no contract is declared for.
    for (const comp of ctx.components) {
      if (comp.id.includes('::') || !ctx.isSpecInScope(comp.id)) continue;
      if ((ctx.interfacesByComponent.get(comp.id) ?? []).length > 0) continue;
      ctx.addIssue(
        'notice',
        'MISSING_CONTRACT',
        `Component "${comp.id}" has no contract: what it offers is not designed yet. Define its interface (sdd_define_interface), or remove the component if nothing needs it.`,
        comp.id,
        ctx.isComponentDraft(comp.id),
      );
    }
  },
};
