import { nameKey, parseTypePosition, type TypePosition } from '../../../models/index.js';
import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// runtime-mechanics — a contract is neutral: a parameter NAMED as a runtime
// mechanic (RUNTIME_MECHANIC_IN_CONTRACT), and a deadline or timeout parameter
// restating the method's own deadline (DEADLINE_RESTATED). A parameter TYPED
// as a mechanic is TYPE_NOT_NEUTRAL's and is not reported here again.
// ---------------------------------------------------------------------------

/** Step 1: the parameter names that mean a runtime mechanic and nothing else, by nameKey. */
export const MECHANIC_NAMES: ReadonlySet<string> = new Set(['ct', 'cancellationToken', 'serviceProvider', 'cancel'].map(nameKey));

/** Step 1: the parameter names that restate a method's deadline, by nameKey. */
const RESTATING_NAMES: ReadonlySet<string> = new Set(['deadline', 'timeout'].map(nameKey));

/**
 * Whether a written type reads as a runtime mechanic of the type vocabulary's
 * not-neutral list — a cancellation or context handle, a DI container, a
 * runtime HTTP handle — which TYPE_NOT_NEUTRAL reports at that position.
 */
export function typeIsMechanic(type: string | undefined, position: TypePosition): boolean {
  if (!type) return false;
  const problem = parseTypePosition(type, position).problem;
  return problem?.code === 'TYPE_NOT_NEUTRAL' && /deadline|dependsOn|injectedParams/.test(problem.replacement ?? '');
}

/** The fix a mechanic-named parameter asks for. */
export function mechanicFix(paramName: string, onSignature: boolean): string {
  const where = onSignature ? 'on the methods that take this signature' : 'on the method';
  return nameKey(paramName) === nameKey('serviceProvider')
    ? 'depend on the services it reaches as dependsOn collaborators (or a setting), and remove the parameter'
    : `state a deadline ${where} (deadline: required or optional) and remove the parameter: how a language carries cancellation is the code's business`;
}

export const runtimeMechanicsRule: SddRule = {
  name: 'runtime-mechanics',
  judges: 'design',
  description:
    'A contract is neutral: how a language cancels work, carries a request scope or wires its services is the code\'s business, and a deadline is a property of the method (its `deadline`), never a parameter. Judged the same for every target language: the lists are the union of every language\'s mechanics, so a neutral contract gets the same verdict wherever it is built. RUNTIME_MECHANIC_IN_CONTRACT (warning) flags a contract parameter NAMED as a runtime mechanic, by names that mean nothing else, compared by reference_resolution.nameKey so every casing counts: ct, cancellationToken, serviceProvider, cancel; it names the fix (a deadline on the method, a dependsOn collaborator for a service provider). A parameter whose TYPE is a runtime mechanic (a cancellation token, a context handle, a DI container, a runtime HTTP handle) is TYPE_NOT_NEUTRAL\'s, which the type vocabulary\'s not-neutral list reports with its replacement: such a parameter is not reported here again, so each is reported once. A `request: SubmitScanRequest` or a `context: ShipmentContext` is a domain type and is never reported. DEADLINE_RESTATED (warning) flags a parameter named deadline or timeout (by nameKey) on a method whose deadline policy is required or optional: the method already says how a deadline reaches it, so the parameter restates it. Under policy none the method takes no deadline, so such a parameter is real data (a delivery deadline) and is not reported, exactly as on a method that declares no deadline. This rule judges contract methods only: RUNTIME_MECHANIC_IN_CONTRACT on a contract method\'s own params, and a signature type\'s params (kind signature) are judged by signature-mechanics, so a method taking its signature with signatureFrom is judged at its source — another contract method here, or a signature type there — and each parameter is reported once, where it is stated. DEADLINE_RESTATED also judges a method with a signatureFrom that declares its own deadline under policy required or optional, against the params it takes from its source: the deadline is the method\'s and never inherited, so its source, declaring none, is not reported, and the finding sits on the method that declares the deadline, naming the source the parameter comes from. Pure.',
  codes: [
    { code: 'RUNTIME_MECHANIC_IN_CONTRACT', defaultSeverity: 'warning', summary: 'A contract parameter is named as a runtime mechanic (ct, cancellationToken, serviceProvider, cancel) that a neutral contract never names: state a deadline on the method, or depend on the collaborator' },
    { code: 'DEADLINE_RESTATED', defaultSeverity: 'warning', summary: 'A deadline or timeout parameter on a method whose deadline policy is required or optional restates it: the method\'s deadline already says how one reaches it (under policy none the parameter is data and is not reported)' },
  ],
  check(ctx) {
    // Step 2: each contract in scope.
    for (const intf of ctx.interfaces) {
      if (!ctx.isSpecInScope(intf.id)) continue;
      const draft = intf.status === 'draft' || intf.status === 'design' || ctx.isComponentDraft(intf.component);
      // Step 3: each method stating its own params, and each sourced method with a deadline of its own.
      for (const method of intf.methods) {
        const sourced = method.signatureFrom !== undefined;
        const policy = method.deadline?.policy;
        const takesDeadline = policy === 'required' || policy === 'optional';
        if (sourced && !takesDeadline) continue;
        // Step 4: its params (a sourced method's are its source's, resolved by the loader).
        for (const param of method.params ?? []) {
          const key = nameKey(param.name);
          // Steps 5-6: named as a runtime mechanic, its type not already TYPE_NOT_NEUTRAL's.
          if (!sourced && MECHANIC_NAMES.has(key) && !typeIsMechanic(param.type, 'param')) {
            ctx.addIssue(
              'warning',
              'RUNTIME_MECHANIC_IN_CONTRACT',
              `Contract "${intf.id}" method "${method.name}" takes parameter "${param.name}", which names a runtime mechanic a neutral contract never names: ${mechanicFix(param.name, false)}.`,
              intf.id,
              draft,
              undefined,
              { at: method.name, covers: [param.name] },
            );
          }
          // Steps 7-8: a deadline or timeout parameter restating the method's deadline.
          if (takesDeadline && RESTATING_NAMES.has(key)) {
            const fix = sourced
              ? `It comes from "${method.signatureFrom}", whose own contract states it: remove the parameter there, or drop the deadline here.`
              : 'Remove the parameter: the method\'s deadline already says how one reaches it.';
            ctx.addIssue(
              'warning',
              'DEADLINE_RESTATED',
              `Contract "${intf.id}" method "${method.name}" declares deadline policy ${policy} and takes parameter "${param.name}", which restates it. ${fix}`,
              intf.id,
              draft,
              undefined,
              { at: method.name, covers: [param.name] },
            );
          }
        }
      }
    }
  },
};
