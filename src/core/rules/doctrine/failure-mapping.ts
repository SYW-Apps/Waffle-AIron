import { parseTypeExpression } from '../../../models/index.js';
import type { ComponentSpec, ErrorMapping, PortalGuard, SurfaceTypeDef, TypeSpec } from '../../../models/index.js';
import type { TypeExpression } from '../../../models/type-grammar.js';
import { RuleContext, SddRule } from '../types.js';
import { guardRunsFor } from '../request-pipeline.js';

// ---------------------------------------------------------------------------
// failure-mapping — a Portal's errors map the failure values of its verbs',
// capabilities' and guards' result failure types to its transport's statuses.
// ---------------------------------------------------------------------------

/** The transports that take a failure mapping. */
const MAPPED_TRANSPORTS = new Set(['HTTP', 'gRPC', 'JSONRPC', 'CLI']);

/** The gRPC status names a failure may answer with (every canonical code but OK). */
const GRPC_STATUSES = new Set([
  'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS',
  'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE',
  'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED',
]);

/** The statuses a transport takes, as a finding names them. */
const STATUS_TEXT: Record<string, string> = {
  HTTP: 'an HTTP status 400-599',
  gRPC: 'a gRPC status name (NOT_FOUND, PERMISSION_DENIED, ...)',
  JSONRPC: 'an integer JSON-RPC error code',
  CLI: 'an exit code 1-255',
};

/** Whether a status is one the transport has. */
function isTransportStatus(transport: string, status: string): boolean {
  const n = /^-?\d+$/.test(status) ? Number(status) : Number.NaN;
  if (transport === 'HTTP') return n >= 400 && n <= 599;
  if (transport === 'gRPC') return GRPC_STATUSES.has(status);
  if (transport === 'JSONRPC') return Number.isInteger(n);
  if (transport === 'CLI') return n >= 1 && n <= 255;
  return false;
}

/** How one method's failure type reads: its values, none, or unread (a foreign type not held). */
type FailureRead = { kind: 'values'; type: string; values: string[] } | { kind: 'none' } | { kind: 'unread'; type: string };

/** The failure type E of a returns text (`result<T, E>`, async or not), as written. */
function failureTypeOf(returns: string | undefined): string | undefined {
  if (!returns) return undefined;
  let expr: TypeExpression | null = parseTypeExpression(returns, 'returns').expression;
  if (expr?.form === 'async') expr = expr.args[0] ?? null;
  if (expr?.form !== 'result') return undefined;
  const err = expr.args[1];
  return err?.form === 'named' && err.name ? err.name : undefined;
}

/** The last segment of a qualified reference. */
const lastSegment = (ref: string): string => ref.split(/::|\./).filter(Boolean).pop() ?? ref;

/** A local (or scanned) type's failure values: an enum's values, or a kinded value-object's discriminator enum's. */
function localValues(ctx: RuleContext, type: TypeSpec): string[] | undefined {
  if (type.kind === 'enum') return (type.values ?? []).map((v) => v.name);
  if (type.kind !== 'value-object' || !type.discriminator) return undefined;
  const field = type.fields.find((f) => f.name === type.discriminator);
  const ref = field ? parseTypeExpression(field.type, 'field').expression : null;
  if (ref?.form !== 'named' || !ref.name) return undefined;
  const res = ctx.resolveTypeRef(ref.name, type.subsystem);
  const enumType = res.type !== undefined ? ctx.types.find((t) => t.id === res.type) : undefined;
  return enumType?.kind === 'enum' ? (enumType.values ?? []).map((v) => v.name) : undefined;
}

/** A pinned snapshot type's failure values, read the local way from the snapshot's closure. */
function snapshotValues(types: SurfaceTypeDef[], type: SurfaceTypeDef): string[] | undefined {
  if (type.kind === 'enum') return (type.values ?? []).map((v) => v.name);
  if (type.kind !== 'value-object' || !type.discriminator) return undefined;
  const field = type.fields.find((f) => f.name === type.discriminator);
  const ref = field ? parseTypeExpression(field.type, 'field').expression : null;
  if (ref?.form !== 'named' || !ref.name) return undefined;
  const enumType = types.find((t) => t.id === ref.name || t.name === lastSegment(ref.name!));
  return enumType?.kind === 'enum' ? (enumType.values ?? []).map((v) => v.name) : undefined;
}

/** A foreign failure type's values, read where its producer is held: the family scan live, or the pin. */
function foreignValues(ctx: RuleContext, alias: string, name: string): string[] | undefined {
  const key = ctx.projectFamily?.nodes.find((n) => n.namespace === '')?.aliases.get(alias);
  if (key !== undefined) {
    const table = (ctx.exportTables ?? []).find((t) => t.level === 'project' && t.owner === key);
    const entry = table?.entries.find((e) => e.kind === 'type' && e.publicName === name);
    const type = entry?.typeDef ? ctx.types.find((t) => t.id === entry.typeDef) ?? ctx.types.find((t) => t.id.endsWith(`::${lastSegment(entry.typeDef!)}`)) : undefined;
    if (type) return localValues(ctx, type);
  }
  const snapshot = ctx.pinnedExternals.find((p) => p.alias === alias)?.snapshot;
  if (!snapshot) return undefined;
  const exported = (snapshot.exportedTypes ?? []).find((t) => t.id === name);
  const type = exported ? snapshot.types.find((t) => t.id === exported.type) : undefined;
  return type ? snapshotValues(snapshot.types, type) : undefined;
}

/** Read the failure type E of a component's contract method. */
function readFailure(ctx: RuleContext, compId: string, methodName: string): FailureRead {
  const intf = (ctx.interfacesByComponent.get(compId) ?? []).find((i) => i.methods.some((m) => m.name === methodName));
  const method = intf?.methods.find((m) => m.name === methodName);
  const written = failureTypeOf(method?.returns);
  if (!intf || !written) return { kind: 'none' };
  const resolved = ctx.resolveTypeRef(written, ctx.componentMap.get(compId)?.subsystem);
  const local = resolved.type !== undefined ? ctx.types.find((t) => t.id === resolved.type) : undefined;
  if (local) {
    const values = localValues(ctx, local);
    return values ? { kind: 'values', type: written, values } : { kind: 'none' };
  }
  // Another project's type: alias::name, or a bare name an import supplies.
  let alias: string | undefined;
  let name: string | undefined;
  if (written.includes('::')) {
    [alias, name] = [written.slice(0, written.indexOf('::')), written.slice(written.indexOf('::') + 2)];
  } else {
    const via = ctx.resolveCrossProject(intf.id, 'type', written);
    alias = via?.importedVia;
    name = via?.canonicalTarget?.includes('::') ? via.canonicalTarget.slice(via.canonicalTarget.lastIndexOf('::') + 2) : written;
  }
  if (!alias || !name) return { kind: 'none' };
  const values = foreignValues(ctx, alias, name);
  return values ? { kind: 'values', type: written, values } : { kind: 'unread', type: written };
}

/** One carrier of failure values: a verb, a capability, or a guard. */
interface Carrier {
  kind: 'verb' | 'capability' | 'guard';
  name: string;
  read: FailureRead;
  guard?: PortalGuard;
  index?: number;
  runsFor?: string[];
}

/** Step 6: every verb's, capability's and guard's failure reading. */
function carriersOf(ctx: RuleContext, comp: ComponentSpec): Carrier[] {
  const verbs = ctx.interfaceMethodsOf(comp.id).map((m) => m.name);
  const capabilities = (comp.dispatch ?? []).map((d) => d.capability);
  const carriers: Carrier[] = verbs.map((v) => ({ kind: 'verb' as const, name: v, read: readFailure(ctx, comp.id, v) }));
  for (const d of comp.dispatch ?? []) {
    carriers.push({ kind: 'capability', name: d.capability, read: readFailure(ctx, d.component, d.method) });
  }
  const seen = new Set<string>();
  (comp.guards ?? []).forEach((g, index) => {
    const key = `${g.component}.${g.method}`;
    if (seen.has(key)) return;
    seen.add(key);
    const runsFor = [...verbs, ...capabilities].filter((n) => guardRunsFor(g, n));
    carriers.push({ kind: 'guard', name: key, read: readFailure(ctx, g.component, g.method), guard: g, index, runsFor });
  });
  return carriers;
}

/** Steps 7-12: each mapping entry, each code at its first entry. */
function judgeEntries(ctx: RuleContext, comp: ComponentSpec, mapped: ErrorMapping[], carriers: Carrier[], draft: boolean): void {
  const known = new Set(carriers.flatMap((c) => (c.read.kind === 'values' ? c.read.values : [])));
  const unread = carriers.filter((c) => c.read.kind === 'unread');
  const transport = comp.transport ?? '';
  const seen = new Set<string>();
  mapped.forEach((e) => {
    if (seen.has(e.code)) return;
    seen.add(e.code);
    const all = mapped.filter((o) => o.code === e.code);
    if (all.length > 1) {
      ctx.addIssue('error', 'ERROR_CODE_DUPLICATE', `Portal "${comp.id}" maps the code "${e.code}" ${all.length} times (to ${all.map((o) => o.status).join(', ')}). A code answers one status: map it once.`, comp.id, draft, undefined, { at: `errors[${e.code}]` });
    }
    if (!isTransportStatus(transport, e.status)) {
      ctx.addIssue('error', 'ERROR_MAPPING_TRANSPORT', `Portal "${comp.id}" maps "${e.code}" to "${e.status}", which is no status of its ${transport} transport: it takes ${STATUS_TEXT[transport]}.`, comp.id, draft, undefined, { at: `errors[${e.code}]` });
    }
    if (known.has(e.code) || unread.length > 0) return;
    const types = [...new Set(carriers.flatMap((c) => (c.read.kind === 'none' ? [] : [c.read.type])))];
    ctx.addIssue('warning', 'ERROR_CODE_UNKNOWN', `Portal "${comp.id}" maps the code "${e.code}", which is no value of the failure type of a verb, capability or guard it serves (${types.length > 0 ? `its failure types: ${types.join(', ')}` : 'none of them declares a result<T, E> failure type'}). A failure value is a value of a result<T, E>'s E; findings are never failure values.`, comp.id, draft, undefined, { at: `errors[${e.code}]` });
  });
}

/** Steps 13-15: each failure value no entry maps, per verb and once per guard. */
function judgeUnmapped(ctx: RuleContext, comp: ComponentSpec, mapped: ErrorMapping[], carriers: Carrier[], draft: boolean): void {
  if (!MAPPED_TRANSPORTS.has(comp.transport ?? '')) return;
  const codes = new Set(mapped.map((e) => e.code));
  const fallback = comp.transport === 'HTTP' ? 'HTTP 500' : comp.transport === 'gRPC' ? 'gRPC UNKNOWN' : comp.transport === 'CLI' ? 'exit code 1' : 'the JSON-RPC internal error';
  for (const c of carriers) {
    if (c.read.kind !== 'values') continue;
    const missing = [...new Set(c.read.values)].filter((v) => !codes.has(v));
    if (missing.length === 0) continue;
    if (c.kind === 'guard') {
      ctx.addIssue('notice', 'ERROR_UNMAPPED', `The guard "${c.name}" of Portal "${comp.id}" fails with ${missing.map((v) => `"${v}"`).join(', ')} (of ${c.read.type}), which no errors entry maps: each answers the transport's default failure (${fallback}) for the verbs it runs for (${c.runsFor!.join(', ') || 'none'}).`, comp.id, draft, undefined, { at: `guards[${c.index}]`, covers: missing });
    } else {
      ctx.addIssue('notice', 'ERROR_UNMAPPED', `The ${c.kind} "${c.name}" of Portal "${comp.id}" fails with ${missing.map((v) => `"${v}"`).join(', ')} (of ${c.read.type}), which no errors entry maps: each answers the transport's default failure (${fallback}).`, comp.id, draft, undefined, { at: c.kind === 'capability' ? `dispatch[${c.name}]` : c.name, covers: missing });
    }
  }
}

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
  check(ctx) {
    for (const comp of ctx.components) {
      if (comp.componentType !== 'Portal' || comp.abstract === true) continue;
      const draft = ctx.isComponentDraft(comp.id);
      const mapped = comp.errors ?? [];
      // Steps 3-5: only HTTP, gRPC, JSONRPC and CLI have failure statuses.
      if (mapped.length > 0 && !MAPPED_TRANSPORTS.has(comp.transport ?? '')) {
        ctx.addIssue('error', 'ERROR_MAPPING_TRANSPORT', `Portal "${comp.id}" maps failures to statuses, but ${comp.transport ? `its transport ${comp.transport}` : 'it states no transport and'} has no failure statuses: only HTTP, gRPC, JSONRPC and CLI take a mapping.`, comp.id, draft);
        continue;
      }
      const carriers = carriersOf(ctx, comp);
      judgeEntries(ctx, comp, mapped, carriers, draft);
      judgeUnmapped(ctx, comp, mapped, carriers, draft);
    }
  },
};
