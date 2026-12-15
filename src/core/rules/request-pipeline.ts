import type { ComponentSpec, PortalAuth, PortalGuard } from '../../models/index.js';
import type { RuleContext } from './types.js';

// ---------------------------------------------------------------------------
// request-pipeline — the readings of a Portal's request pipeline the rules share
// (guard-bindings, verb-scopes, failure-mapping, portal-call-auth,
// auth-source-wiring, call-conformance, the reachability walk): which guards
// run for a verb or capability, and which schemes secure it. One reading, so
// every rule and the OpenAPI export agree on a verb's security.
// ---------------------------------------------------------------------------

/** Whether a guard runs for a verb (or a capability): it states no verbs, or lists the name. */
export function guardRunsFor(guard: PortalGuard, name: string): boolean {
  return guard.verbs === undefined || guard.verbs.length === 0 || guard.verbs.includes(name);
}

/** The guards of a Portal's pipeline that run for a verb or capability, in pipeline order. */
export function guardsFor(portal: ComponentSpec, name: string): PortalGuard[] {
  return (portal.guards ?? []).filter((g) => guardRunsFor(g, name));
}

/**
 * The schemes that secure a verb (or capability) of a Portal in this tree: the
 * auth of each authenticating guard that runs for it, in pipeline order, else,
 * when none does, the Portal's own auth (none when it declares none).
 */
export function localVerbSecurity(portal: ComponentSpec, name: string): PortalAuth[] {
  const guarded = guardsFor(portal, name).flatMap((g) => (g.auth ? [g.auth] : []));
  if (guarded.length > 0) return guarded;
  return portal.auth ? [portal.auth] : [];
}

/** What a call step's target verb is secured by, and how a finding names the target. */
export interface CalledVerbSecurity {
  /** The target Portal as a finding names it (its id, or the reference as written). */
  portal: string;
  /** The schemes that secure the verb. */
  schemes: PortalAuth[];
}

/**
 * The security of the verb a call step names, read as the OpenAPI export reads
 * it: a Portal this tree holds by its pipeline (localVerbSecurity); another
 * project's Portal by the producer's surface contract entry the reference
 * resolves to — its verbSecurity for the verb, else the entry's auth. Null for
 * a target that resolves to no Portal.
 */
export function calledVerbSecurity(
  ctx: RuleContext,
  targetComponent: string,
  targetMethod: string,
  fromSubsystem?: string,
): CalledVerbSecurity | null {
  const local = ctx.componentMap.get(targetComponent);
  if (local) {
    if (local.componentType !== 'Portal') return null;
    return { portal: local.id, schemes: localVerbSecurity(local, targetMethod) };
  }
  if (!targetComponent.includes('::')) return null;
  const resolved = ctx.resolveSurfaceRef(targetComponent, fromSubsystem);
  if (resolved.kind !== 'resolved') return null;
  const entry = resolved.entry;
  const perVerb = entry.verbSecurity?.[targetMethod];
  const schemes = perVerb !== undefined ? perVerb : entry.auth ? [entry.auth] : [];
  return { portal: targetComponent, schemes };
}

/** Whether a list of schemes secures anything: one scheme other than none. */
export function isSecured(schemes: PortalAuth[]): boolean {
  return schemes.some((s) => s.scheme !== 'none');
}

/** The schemes a finding names, as `apiKey, openIdConnect`. */
export function schemeNames(schemes: PortalAuth[]): string {
  return schemes.map((s) => s.scheme).join(', ');
}
