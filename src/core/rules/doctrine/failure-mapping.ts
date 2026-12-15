import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// failure-mapping — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const failureMappingRule: SddRule = {
  name: 'failure-mapping',
  judges: 'design',
  description:
    'A Portal\'s errors map failure values to transport statuses. A failure value is a value of the failure type E of a verb\'s returns result<T, E> (async or not): an enum\'s values, or the values of a kinded value-object\'s discriminator enum. A failure type another project owns (`alias::name`, or a bare name a `use` imports) is read the same way where its producer is held: a producer composed live in the run\'s family scan (a contained member or a `../` path producer, which the pins never hold) live, as implements-contracts reads a member\'s extension point — the member\'s project export table (exportTables, through the family graph\'s aliases), the type entry by public name, and the type it names among the scan\'s types; a pinned producer (a hosted or git external or project member) from its pinned snapshot, its surface_type_def by public name. Only a producer neither pinned nor in the scan (or whose pin is missing or unreadable), or a type it does not hold as an enum or kinded value-object, leaves that type\'s values unknown, and the suspension is narrow, never the whole Portal\'s: a mapped code no readable type of the Portal holds is left unjudged (never ERROR_CODE_UNKNOWN) only because a verb, capability or guard carrying that unread type might hold it, and the unread type\'s own values raise no ERROR_UNMAPPED, being unknown; every code a readable type holds is judged as always, and every verb, capability and guard whose type was read keeps all its checks. On a generic dispatch Portal each capability is a verb, as guard-bindings and the surface projector treat it: its failure values are those of the method its dispatch binding targets. The values of a guard method\'s failure type count for every verb (or capability) the guard runs for. findings are a validator-style method\'s codes and are never failure values. Each mapped code must be such a value of a verb or capability the Portal serves or of a guard that runs for one; each status must be one the Portal\'s transport has — an HTTP status 400-599, a gRPC status name, a JSON-RPC error code (an integer), a CLI exit code 1-255 — and a Portal whose transport is any other takes no mapping. A code answers one status, so one code mapped twice on a Portal is ERROR_CODE_DUPLICATE (error), whatever the statuses, reported once with the first entry and judged no further. A failure value no entry maps answers the transport\'s default failure, which is said as a notice, an expectation held back while the subsystem is designed only to components (the depth gate, at interfaces): a verb\'s own value once per verb, at the verb; a guard\'s value once per guard on the Portal, at the guard entry, naming the verbs it runs for — never repeated for each verb the guard covers. Errors on a non-Portal are portal-fields\' UNEXPECTED_PORTAL_FIELD, and on an abstract Portal abstraction-shape\'s ABSTRACT_PORTAL_BINDS, so neither is judged here.',
  codes: [
    { code: 'ERROR_CODE_UNKNOWN', defaultSeverity: 'warning', summary: 'A Portal\'s errors entry maps a code that is no value of the failure type of a verb it serves, of the method a dispatch capability it serves targets, nor of a guard method that runs for a verb or capability' },
    { code: 'ERROR_MAPPING_TRANSPORT', defaultSeverity: 'error', summary: 'A Portal\'s errors entry on a transport that takes no mapping (only HTTP, gRPC, JSONRPC and CLI do), or a status that is not one of the transport\'s (HTTP 400-599, a gRPC status name, an integer JSON-RPC code, CLI exit 1-255)' },
    { code: 'ERROR_UNMAPPED', defaultSeverity: 'notice', summary: 'A failure value of a verb or capability the Portal serves (once per verb), or of a guard that runs for one (once per guard), that no errors entry maps: it answers the transport\'s default failure' },
    { code: 'ERROR_CODE_DUPLICATE', defaultSeverity: 'error', summary: 'A Portal\'s errors map one code twice: a code answers one status' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (doctrine_rules_impl.failureMapping).
  },
};
