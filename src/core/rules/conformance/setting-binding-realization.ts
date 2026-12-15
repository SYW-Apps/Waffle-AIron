import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-binding-realization — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const settingBindingRealizationRule: SddRule = {
  name: 'setting-binding-realization',
  judges: 'code',
  description:
    'Code↔spec: each name an implementation binds a setting to (implementation_spec.settingBindings) must appear in the code — looked for across EVERY source file the run analyzes, not the implementation\'s own, because the composition root usually reads it. The code\'s names are the string literals and property-access names of every analyzed file (source_file_facts.anchoredNames: "DATABASE_URL", process.env.DATABASE_URL), and the bound name and each of them are normalised alike into a key-segment sequence: split on __, :, . and /, empty segments dropped, segments compared exactly (a name with no separator is a sequence of one). A binding is realized when (a) its segment sequence appears as a contiguous run of some code name\'s segment sequence — so ConnectionStrings__SafeShipping matches "ConnectionStrings:SafeShipping" and "ConnectionStrings:SafeShipping:Timeout", and DATABASE_URL matches "DATABASE_URL" and process.env.DATABASE_URL — or (b) its last segment alone is a whole code name (a sequence of one), so ConnectionStrings__SafeShipping matches GetConnectionString("SafeShipping"), where the platform supplies the section. Rule (b) is deliberately lenient: a key that ends in a common word may be matched by an unrelated literal, which the rule accepts rather than report a binding the platform reads by its last key. Judged per binding: a name found anywhere is never reported. A name not found anywhere is SETTING_BINDING_UNREALIZED: a warning when every analyzed file was read at exact grade and the project declares source roots (rules.conformance.sourceRoots); a notice, naming why, otherwise — with no source roots declared only the files the specs name are read, rarely the composition root, so the notice says to declare source roots; a file read below exact grade can miss a literal in a pattern or generic scan. Unjudged — no finding — only when the run analyzed no source. A key the component does not declare is setting-bindings\' finding and is not looked for. An expectation code: the depth gate holds it below implementations depth, as the other code findings.',
  codes: [
    { code: 'SETTING_BINDING_UNREALIZED', defaultSeverity: 'warning', summary: 'A setting\'s bound name appears in no analyzed source file as a literal, a key segment or a property name (a warning when every file was read at exact grade and source roots are declared; else a notice, saying why)' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (conformance_rules_impl.settingBindingRealization).
  },
};
