import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// runtime-mechanics — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const runtimeMechanicsRule: SddRule = {
  name: 'runtime-mechanics',
  judges: 'design',
  description:
    'A contract is neutral: how a language cancels work, carries a request scope or wires its services is the code\'s business, and a deadline is a property of the method (its `deadline`), never a parameter. Judged the same for every target language: the lists are the union of every language\'s mechanics, so a neutral contract gets the same verdict wherever it is built. RUNTIME_MECHANIC_IN_CONTRACT (warning) flags a contract parameter NAMED as a runtime mechanic, by names that mean nothing else, compared by reference_resolution.nameKey so every casing counts: ct, cancellationToken, serviceProvider, cancel; it names the fix (a deadline on the method, a dependsOn collaborator for a service provider). A parameter whose TYPE is a runtime mechanic (a cancellation token, a context handle, a DI container, a runtime HTTP handle) is TYPE_NOT_NEUTRAL\'s, which the type vocabulary\'s not-neutral list reports with its replacement: such a parameter is not reported here again, so each is reported once. A `request: SubmitScanRequest` or a `context: ShipmentContext` is a domain type and is never reported. DEADLINE_RESTATED (warning) flags a parameter named deadline or timeout (by nameKey) on a method whose deadline policy is required or optional: the method already says how a deadline reaches it, so the parameter restates it. Under policy none the method takes no deadline, so such a parameter is real data (a delivery deadline) and is not reported, exactly as on a method that declares no deadline. This rule judges contract methods only: RUNTIME_MECHANIC_IN_CONTRACT on a contract method\'s own params, and a signature type\'s params (kind signature) are judged by signature-mechanics, so a method taking its signature with signatureFrom is judged at its source — another contract method here, or a signature type there — and each parameter is reported once, where it is stated. DEADLINE_RESTATED also judges a method with a signatureFrom that declares its own deadline under policy required or optional, against the params it takes from its source: the deadline is the method\'s and never inherited, so its source, declaring none, is not reported, and the finding sits on the method that declares the deadline, naming the source the parameter comes from. Pure.',
  codes: [
    { code: 'RUNTIME_MECHANIC_IN_CONTRACT', defaultSeverity: 'warning', summary: 'A contract parameter is named as a runtime mechanic (ct, cancellationToken, serviceProvider, cancel) that a neutral contract never names: state a deadline on the method, or depend on the collaborator' },
    { code: 'DEADLINE_RESTATED', defaultSeverity: 'warning', summary: 'A deadline or timeout parameter on a method whose deadline policy is required or optional restates it: the method\'s deadline already says how one reaches it (under policy none the parameter is data and is not reported)' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (heuristic_rules_impl.runtimeMechanics).
  },
};
