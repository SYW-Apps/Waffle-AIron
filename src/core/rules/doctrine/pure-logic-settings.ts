import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// pure-logic-settings — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const pureLogicSettingsRule: SddRule = {
  name: 'pure-logic-settings',
  judges: 'design',
  description:
    'Pure logic takes no settings: a value it needs comes in as a parameter from its caller, so it stays a function of its arguments and is the same in every deployment. A pure Orchestrator (dependencyClass pure) that declares settings is reported, naming each setting and the parameter it should become (SETTING_ON_PURE_LOGIC). Read logic, workflows and every other block may declare settings; which ones a shared value belongs on is the author\'s (a shared Adapter for a value many components need).',
  codes: [
    { code: 'SETTING_ON_PURE_LOGIC', defaultSeverity: 'error', summary: 'A pure Orchestrator declares settings: pure logic takes the value as a parameter' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (doctrine_rules_impl.pureLogicSettings).
  },
};
