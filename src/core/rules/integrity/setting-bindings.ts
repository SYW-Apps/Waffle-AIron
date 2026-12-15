import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-bindings — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const settingBindingsRule: SddRule = {
  name: 'setting-bindings',
  judges: 'design',
  description:
    'Judges each implementation\'s settingBindings (code linkage) against its component\'s declarations: a key that names no setting the component declares (SETTING_BINDING_UNKNOWN). A binding belongs to its own implementation: several implementations of one contract are sanctioned (one engine per deployment, a Postgres and a MySQL realization), and each binds a setting for its own realization, so different names across them are legitimate and never compared. Whether the code holds the bound name is conformance\'s question (SETTING_BINDING_UNREALIZED), never a second voice here.',
  codes: [
    { code: 'SETTING_BINDING_UNKNOWN', defaultSeverity: 'warning', summary: 'A setting binding names a setting the implementation\'s component does not declare' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (integrity_rules_impl.settingBindings).
  },
};
