import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-declarations — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const settingDeclarationsRule: SddRule = {
  name: 'setting-declarations',
  judges: 'design',
  description:
    'Judges each component\'s settings (component_spec.settings) by name and secrecy: a name that is not an identifier in the project\'s method casing (rule_context.methodCasingOf: the configured `methods` casing, else the casing the project\'s contracts already use), such as DATABASE_URL or ConnectionStrings__X, whose platform spelling belongs in an implementation\'s settingBindings (SETTING_NAME_INVALID, naming the casing); two settings of one component sharing a name, compared by reference_resolution.nameKey so databaseUrl and database_url are one setting (SETTING_NAME_DUPLICATE); and a secret that carries a default, which puts a secret\'s fallback in the tree (SETTING_SECRET_DEFAULT, a notice). A setting\'s type and its default are setting-types\', run right after it. Judged at validate time on the component\'s own fields, so it holds at every design depth.',
  codes: [
    { code: 'SETTING_NAME_DUPLICATE', defaultSeverity: 'error', summary: 'Two settings of one component share a name, compared by name key' },
    { code: 'SETTING_SECRET_DEFAULT', defaultSeverity: 'notice', summary: 'A secret setting carries a default' },
    { code: 'SETTING_NAME_INVALID', defaultSeverity: 'warning', summary: 'A setting\'s name is not an identifier in the project\'s method casing' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (integrity_rules_impl.settingDeclarations).
  },
};
