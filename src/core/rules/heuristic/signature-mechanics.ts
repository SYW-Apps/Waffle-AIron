import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// signature-mechanics — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const signatureMechanicsRule: SddRule = {
  name: 'signature-mechanics',
  judges: 'design',
  description:
    'Registered right after runtime-mechanics and reporting its RUNTIME_MECHANIC_IN_CONTRACT: the same judgement, made where a signature type (kind signature) states its params. A contract method taking its signature from a signature type (signatureFrom: <signature type>) is judged at the type, so each parameter is reported once, there, and runtime-mechanics never reports it again on the methods that take it. A parameter of a signature type NAMED as a runtime mechanic — ct, cancellationToken, serviceProvider, cancel, compared by reference_resolution.nameKey — whose type the type vocabulary\'s not-neutral list does not already report (TYPE_NOT_NEUTRAL) is RUNTIME_MECHANIC_IN_CONTRACT (warning), located on the signature type at the parameter, naming the fix as runtime-mechanics does and that every method taking its signature from the type inherits it. A signature type declares no deadline, so DEADLINE_RESTATED is never judged here: a method that takes the signature and declares a deadline is runtime-mechanics\' to judge. Pure.',
  codes: [
    { code: 'RUNTIME_MECHANIC_IN_CONTRACT', defaultSeverity: 'warning', summary: 'A signature type\'s parameter is named as a runtime mechanic (ct, cancellationToken, serviceProvider, cancel) that a neutral contract never names: state a deadline on the methods that take it, or depend on the collaborator' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (heuristic_rules_impl.signatureMechanics).
  },
};
