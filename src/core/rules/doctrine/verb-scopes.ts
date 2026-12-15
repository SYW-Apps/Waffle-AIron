import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// verb-scopes — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const verbScopesRule: SddRule = {
  name: 'verb-scopes',
  judges: 'design',
  description:
    'A contract method\'s scopes are what a caller\'s credential must grant, so each must be offered by a scheme that runs for that verb: the schemes of the authenticating guards (guards carrying auth) of the Portal\'s pipeline that run for the verb, else, when none does, the Portal\'s own auth — for every scheme kind, not only oauth2 (OpenAPI 3.1 allows role lists). A dispatch table entry on a generic dispatch Portal may declare scopes too (dispatch_binding.scopes): they are the capability\'s scopes, judged exactly as a verb\'s against the schemes that run for the capability (a guard\'s verbs may list capabilities). A scope on a method of a non-Portal contract has no scheme at all and is reported the same way. An abstract Portal binds no auth, so its verbs\' scopes are never judged on the abstraction: implements-contracts holds every implementer Portal that restates the verb to the same scopes (IMPLEMENTS_MISMATCH), and this rule keeps judging those scopes, as each concrete Portal\'s own, against that Portal\'s schemes.',
  codes: [
    { code: 'SCOPE_UNDECLARED', defaultSeverity: 'error', summary: 'A verb\'s or dispatch capability\'s scope that no scheme running for it (an authenticating guard\'s auth, else the Portal\'s auth) lists, or a scope on a method of a non-Portal contract' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (doctrine_rules_impl.verbScopes).
  },
};
