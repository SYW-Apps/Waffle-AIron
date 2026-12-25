import type { ComponentSpec, PortalAuth, PortalGuard } from '../../models/index.js';
import { ownEntry } from '../../models/code-model.js';
import type { RuleContext } from './types.js';

// ---------------------------------------------------------------------------
// rule_context.verbSecurityOf — the readings of a Portal's request pipeline the
// rules share (guard-bindings, verb-scopes, failure-mapping, portal-call-auth,
// auth-source-wiring, call-conformance, the reachability walk): which guards
// run for a verb or capability, and which schemes secure it. One reading, so
// every rule and the OpenAPI export agree on a verb's security.
// ---------------------------------------------------------------------------

/** Whether a guard runs for a verb (or a capability): it states no verbs, or lists the name. */
export function guardRunsFor(guard: PortalGuard, name: string): boolean {
  return guard.verbs === undefined || guard.verbs.length === 0 || guard.verbs.includes(name);
}

/**
 * The schemes that secure a verb (or capability) of a Portal in this tree: the
 * auth of each authenticating guard that runs for it, in pipeline order, else,
 * when none does, the Portal's own auth (none when it declares none).
 */
function localVerbSecurity(portal: ComponentSpec, name: string): PortalAuth[] {
  const guarded = (portal.guards ?? []).filter((g) => guardRunsFor(g, name)).flatMap((g) => (g.auth ? [g.auth] : []));
  if (guarded.length > 0) return guarded;
  return portal.auth ? [portal.auth] : [];
}

/**
 * rule_context.verbSecurityOf — the schemes that secure a verb or capability,
 * read as the OpenAPI export reads it: a Portal this tree holds by its
 * pipeline (localVerbSecurity); another project's Portal by the producer's
 * surface contract entry the reference resolves to — its verbSecurity for the
 * verb, else the entry's auth. Null for a target that resolves to no Portal.
 */
export function verbSecurityOf(
  ctx: RuleContext,
  component: string,
  method: string,
  fromSubsystem?: string,
): PortalAuth[] | null {
  const local = ctx.componentMap.get(component);
  if (local) return local.componentType === 'Portal' ? localVerbSecurity(local, method) : null;
  if (!component.includes('::')) return null;
  const resolved = ctx.resolveSurfaceRef(component, fromSubsystem);
  if (resolved.kind !== 'resolved') return null;
  const entry = resolved.entry;
  const perVerb = ownEntry(entry.verbSecurity, method);
  return perVerb !== undefined ? perVerb : entry.auth ? [entry.auth] : [];
}
