import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// guard-bindings — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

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
  check(_ctx) {
    // Implemented in wave 2 (wiring_rules_impl.guardBindings).
  },
};
