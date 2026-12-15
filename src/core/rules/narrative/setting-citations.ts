import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-citations — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const settingCitationsRule: SddRule = {
  name: 'setting-citations',
  judges: 'design',
  description:
    'Judges where the design says a setting is used against what the component declares. Every name a narrative step cites in its settings, a step-less method cites in its own settings, or a step\'s auth.from cites as `setting:<name>`, must be a setting the implementation\'s own component declares — only the declaring component receives a setting, so another component\'s setting is undeclared here too (SETTING_UNDECLARED, naming the method, the step or the method\'s own list, and the component\'s settings). A declared setting that no step, step-less method or auth.from of any of the component\'s implementations cites is SETTING_UNUSED (a notice), judged only on a component that has an implementation; a binding (implementation_spec.settingBindings) is not a citation. SETTING_UNUSED is an expectation finding, held back by the depth gate below implementations depth (a tree designed only to components or interfaces writes no citations); SETTING_UNDECLARED is soundness and always applies.',
  codes: [
    { code: 'SETTING_UNDECLARED', defaultSeverity: 'error', summary: 'A step, a step-less method or an auth.from setting: source cites a setting its component does not declare' },
    { code: 'SETTING_UNUSED', defaultSeverity: 'notice', summary: 'A declared setting is cited by no step, step-less method or auth.from of its component' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (narrative_rules_impl.settingCitations).
  },
};
