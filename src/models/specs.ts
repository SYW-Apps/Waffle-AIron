import { createHash } from 'crypto';
import { z } from 'zod';
import { canonicalize } from '../utils/canonical-json.js';
// The zod 3 wording of refused values, set before any parse (models/zod-messages.ts).
import './zod-messages';
import { INVISIBLE_CHARACTERS, MAX_IDENTIFIER_LENGTH } from './identifiers.js';
import { readReach, type ExternalReach } from './external-systems.js';
import { DesignDepthSchema } from './project.js';
import { fieldTypeRefs, methodTypeRefs, qualifiedTypeId, resolveTypeRef, signatureTypeRefs } from './type-references.js';
import { writtenTypeRefs } from './type-grammar.js';

// ---------------------------------------------------------------------------
// Common Identifier Schema
// ---------------------------------------------------------------------------
/**
 * The names Windows reserves for devices: `con`, `prn`, `aux`, `nul`,
 * `com0`-`com9` and `lpt0`-`lpt9`, in any case and with any extension-like
 * suffix (`aux.yaml` is the device too). A file or folder of that name cannot
 * be created, checked out or `git add`-ed on Windows, so an id that becomes a
 * path segment must never be one — refused on EVERY platform, because a tree
 * written on Linux is checked out on Windows. (`com0`/`lpt0` are listed by
 * Microsoft's own naming rules beside 1-9.)
 */
export const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

/** Whether a path segment is a name Windows reserves for a device (see WINDOWS_RESERVED_NAME_RE). */
export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME_RE.test(name);
}

/**
 * The longest spec id. An id is a folder and a file name under `.wai/specs/`
 * (`<subsystem>/<component>/.implementation.yaml`, a generated agent file),
 * and git for Windows refuses paths over 260 characters by default
 * (core.longpaths off), while NTFS refuses a single segment over 255 — the
 * 270-character id of the round-4 trial died on a raw ENOENT. 64 keeps two
 * nested ids plus the file name near 150 characters, leaving the rest of the
 * 260 for the checkout's own path, and is no real constraint on a name (a
 * DNS label or a Kubernetes name stops at 63).
 */
export const MAX_SPEC_ID_LENGTH = 64;

export const SpecIdSchema = z.string()
  .regex(/^[a-z0-9-_]+$/, 'Identifier must be lowercase alphanumeric with dashes or underscores')
  .max(MAX_SPEC_ID_LENGTH, `Identifier is longer than ${MAX_SPEC_ID_LENGTH} characters: an id becomes a folder and a file name, and a longer one breaks the path limits of a Windows checkout`)
  .regex(/^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)/, 'Identifier is a name Windows reserves for a device (con, prn, aux, nul, com0-9, lpt0-9): no Windows checkout could hold its file, and `git add` fails for the whole repository — choose another id (e.g. "aux_store", "console")')
  // identifier.problemAs spec-id: the floor every kind of id shares.
  .regex(/^(?!-)/, 'Identifier starts with "-", which every command line reads as an option, so no CLI command could name it — start it with a letter or a digit')
  .regex(/^(?!__proto__$)/, 'Identifier is "__proto__", the name JavaScript reserves for an object\'s prototype: the YAML and JSON readers drop a key of that name, so nothing keyed on it could be found — choose another id');

/**
 * A method, parameter or field name: identifier.problemAs method | param |
 * field — an ASCII identifier (a letter or underscore, then letters, digits or
 * underscores), at most 64 characters, never "__proto__". Whether the target
 * language reserves it is the member-names rule's question (it needs the
 * tree's targetLanguage, which a schema cannot see).
 */
function memberNameSchema(noun: string) {
  return z.string()
    .min(1, `${noun} is empty: it needs at least one character`)
    .max(MAX_IDENTIFIER_LENGTH, `${noun} is longer than ${MAX_IDENTIFIER_LENGTH} characters: every kind of id and name stops at ${MAX_IDENTIFIER_LENGTH}, as a DNS label or a database identifier does`)
    .regex(/^(?![0-9])/, `${noun} starts with a digit, which no programming language accepts at the start of an identifier`)
    .regex(/^(?:[A-Za-z_][A-Za-z0-9_]*)?$/, `${noun} is not an identifier (a letter or underscore, then letters, digits or underscores)`)
    .regex(/^(?!__proto__$)/, `${noun} is "__proto__", the name JavaScript reserves for an object's prototype: the YAML and JSON readers drop a key of that name — choose another`);
}
export const MethodNameSchema = memberNameSchema('Method name');
export const ParamNameSchema = memberNameSchema('Parameter name');
export const FieldNameSchema = memberNameSchema('Field name');

/**
 * A spec's human-readable `name`: display_name.problem — never empty or blank,
 * and no control, NUL or zero-width character (invisible in every view, cut
 * short by some tools, and a diagram holding one is a binary file).
 */
export const DisplayNameSchema = z.string()
  .regex(/\S/, 'Name is empty: give it a readable name')
  .regex(new RegExp(`^[^${INVISIBLE_CHARACTERS}]*$`), 'Name holds an invisible character (a control, NUL or zero-width character), which no view shows and some tools cut the text at — retype it');

/**
 * Split a qualified id at its last `::` into the namespace prefix and the local
 * id. An unqualified id has an empty prefix and is its own local id.
 */
export function splitNamespace(qualifiedId: string): { prefix: string; localId: string } {
  if (!qualifiedId.includes('::')) {
    return { prefix: '', localId: qualifiedId };
  }
  const parts = qualifiedId.split('::');
  const localId = parts.pop()!;
  return { prefix: parts.join('::'), localId };
}

export const SpecStatusSchema = z.enum(['draft', 'design', 'complete']).default('complete');
export type SpecStatus = z.infer<typeof SpecStatusSchema>;


export const BoundaryItemSchema = z.union([
  z.string(),
  z.object({
    name: z.string(),
    description: z.string().optional(),
  }),
]);
export type BoundaryItem = z.infer<typeof BoundaryItemSchema>;

export const RequirementItemSchema = z.union([
  z.string(),
  z.object({
    description: z.string(),
  }),
]);
export type RequirementItem = z.infer<typeof RequirementItemSchema>;

export const DatabaseSpecSchema = z.object({
  id: SpecIdSchema,
  name: z.string(),
  engine: z.string(), // e.g. "postgresql", "mysql", "sqlite", "redis"
  description: z.string().optional(),
  tables: z.array(SpecIdSchema).optional(),
});
export type DatabaseSpec = z.infer<typeof DatabaseSpecSchema>;

/** How the canvas routes its edges. */
export const DiagramLineStyleSchema = z.enum(['bezier', 'straight', 'taxi']);
export type DiagramLineStyle = z.infer<typeof DiagramLineStyleSchema>;

/** Which view the canvas opens on (and the view a share link captures). */
export const DiagramViewSchema = z.enum(['architecture', 'types', 'databases', 'network']);
export type DiagramView = z.infer<typeof DiagramViewSchema>;

export const DiagramConfigSchema = z.object({
  lineStyle: DiagramLineStyleSchema.optional(),
  defaultView: DiagramViewSchema.optional(),
  showDatabases: z.boolean().optional(),
});
export type DiagramConfig = z.infer<typeof DiagramConfigSchema>;

// ---------------------------------------------------------------------------
// Reachability vocabulary: how a Portal's verbs are reached, and from where.
// ---------------------------------------------------------------------------

/**
 * How callers reach a Portal's verbs. ONE vocabulary: the Portal's own
 * `transport` and the endpoint's discriminator. Network transports (HTTP,
 * gRPC, GraphQL, MessageBus, Custom) cross a network, take scoped entries and
 * produce flows; local ones (CLI, NamedPipe, IPC, JSONRPC) stay on one host;
 * InProcess is a library call that binds no endpoint. The retired portalType
 * spelling is a wairon 5 form the loader refuses.
 */
export const TransportSchema = z.enum(['HTTP', 'gRPC', 'GraphQL', 'MessageBus', 'CLI', 'NamedPipe', 'IPC', 'JSONRPC', 'InProcess', 'Custom']);
export type Transport = z.infer<typeof TransportSchema>;

/** What crossing a transport makes: only network transports take scopes, fall under the gateway rule and produce flows. */
export const TransportKindSchema = z.enum(['network', 'local', 'in-process']);
export type TransportKind = z.infer<typeof TransportKindSchema>;

/**
 * transport.kind — network for HTTP, gRPC, GraphQL, MessageBus and Custom;
 * local for CLI, NamedPipe, IPC and JSONRPC; in-process for InProcess. Pure.
 */
export function transportKind(transport: Transport): TransportKind {
  switch (transport) {
    case 'CLI':
    case 'NamedPipe':
    case 'IPC':
    case 'JSONRPC':
      return 'local';
    case 'InProcess':
      return 'in-process';
    default:
      return 'network';
  }
}

/**
 * transport.requiresEndpoint — whether each verb of a Portal on this transport
 * needs an endpoint binding: every transport except InProcess (the verb is the
 * contract method itself) and Custom (the free-form escape hatch). Pure.
 */
export function transportRequiresEndpoint(transport: Transport): boolean {
  return transport !== 'InProcess' && transport !== 'Custom';
}

/** The derived export kinds an entry is shown as (the legacy authored `type`). */
export const PublicInterfaceTypeSchema = z.enum(['REST', 'GraphQL', 'MessageBus', 'RPC', 'Custom']);
export type PublicInterfaceType = z.infer<typeof PublicInterfaceTypeSchema>;

/**
 * transport.exportKind — the export kind a published entry backed by a Portal
 * on this transport is shown as, derived instead of authored: HTTP is REST,
 * gRPC and JSONRPC are RPC, GraphQL and MessageBus are themselves, and
 * InProcess, CLI, IPC, NamedPipe and Custom are Custom. Pure.
 */
export function transportExportKind(transport: Transport): PublicInterfaceType {
  switch (transport) {
    case 'HTTP': return 'REST';
    case 'gRPC':
    case 'JSONRPC': return 'RPC';
    case 'GraphQL': return 'GraphQL';
    case 'MessageBus': return 'MessageBus';
    default: return 'Custom';
  }
}

/**
 * Where the callers of an entry come from, relative to the component: outside
 * the innermost declared network around it (the default), or inside it.
 */
export const EntryScopeSchema = z.enum(['outside', 'network']);
export type EntryScope = z.infer<typeof EntryScopeSchema>;

/** What consumers do with an exported contract: call it (the default) or implement it (an extension point). */
export const ExportRoleSchema = z.enum(['call', 'implement']);
export type ExportRole = z.infer<typeof ExportRoleSchema>;

/**
 * Who invokes a method from outside the modelled narrative graph: `entry`
 * (callers outside the design reach a Portal verb over its transport) or
 * `runtime` (the process's own runtime: a composition root, scheduler, signal
 * or framework callback). The retired kinds `external` and `sibling-subsystem`
 * are wairon 5 forms the loader refuses (v5FormsIn), never authored.
 */
export const InvocationKindSchema = z.enum(['entry', 'runtime']);
export type InvocationKind = z.infer<typeof InvocationKindSchema>;

/** The invokedBy kinds the reachability model retired: wairon 5 forms the loader refuses. */
export const RETIRED_INVOCATION_KINDS: ReadonlySet<string> = new Set(['external', 'sibling-subsystem']);

/**
 * A declared invocation from outside the modelled narrative graph, on an L3
 * contract method or on a component: a Portal's entry every verb inherits (a
 * verb may override only its scope), or any component's runtime hook every
 * method inherits (a method's own declaration replaces it). Seeds
 * unused-detection. The caller prose is checked by INVOKED_BY_UNDESCRIBED, so
 * a missing one parses and is reported rather than refused.
 */
export const DeclaredInvocationSchema = z.object({
  kind: InvocationKindSchema,
  caller: z.string().optional(),
  /** Entry on a network transport only: outside (the default) or network. */
  scope: EntryScopeSchema.optional(),
  /**
   * The caller is planned, not built yet: the declaration still reaches the
   * method, and ENTRY_CALLER_PLANNED says so until the caller exists and the
   * flag is dropped.
   */
  planned: z.boolean().optional(),
});
export type DeclaredInvocation = z.infer<typeof DeclaredInvocationSchema>;

/**
 * Ascending audience reach for L0 gateway entries. An entry travels only as
 * far as its audience allows: project (family-internal — exported only into
 * own chained children), department (owning org-unit subtree), instance
 * (whole hosted instance), partner (grant-gated cross-tenant), external
 * (publicly consumable / 3rd-party-facing).
 */
export const SURFACE_AUDIENCES = ['project', 'department', 'instance', 'partner', 'external'] as const;
export const SurfaceAudienceSchema = z.enum(SURFACE_AUDIENCES);
export type SurfaceAudience = z.infer<typeof SurfaceAudienceSchema>;

/**
 * One entry of the project's L0 gateway surface — the ONLY thing another
 * project may consume. Fields are lenient (existing trees authored this
 * un-schema'd); the surface projector applies defaults where sensible.
 */
export const SystemPublicInterfaceSchema = z.object({
  /**
   * A wairon 5 form, no longer authored: the public name, now `as`. The loader
   * refuses it (v5FormsIn).
   */
  id: z.string().optional(),
  name: z.string().optional(),
  /**
   * A wairon 5 form, no longer authored: the source subsystem, now `from`. The
   * loader refuses it (v5FormsIn).
   */
  subsystem: z.string().optional(),
  /** The component re-exported one to one; without it and without `typeDef`, a wildcard. */
  component: z.string().optional(),
  /** The L3 interface the export narrows to. */
  interface: z.string().optional(),
  /** The source subsystem the entry re-exports from. */
  from: z.string().optional(),
  /** A type exported as is, giving it a public name. */
  typeDef: z.string().optional(),
  /** The public name: defaults to `interface`, then `component` or `typeDef`. */
  as: z.string().optional(),
  /**
   * A wairon 5 form, no longer authored: the export kind is derived from the
   * backing Portal's transport (transportExportKind). The loader refuses it
   * (v5FormsIn).
   */
  type: z.string().optional(),
  details: z.string().optional(),
  /** Exposure ceiling (see SurfaceAudienceSchema). Defaults to 'instance' at projection time. */
  audience: z.string().optional(),
  authPolicy: z.string().optional(),
  version: z.string().optional(),
  stability: z.string().optional(),
  /** What consumers do with the entry: call it (the default) or implement it (an extension point). */
  role: ExportRoleSchema.optional(),
});
export type SystemPublicInterface = z.infer<typeof SystemPublicInterfaceSchema>;

export const SystemSpecSchema = z.object({
  schemaVersion: z.string().default('1.0.0'),
  name: DisplayNameSchema,
  vision: z.string(),
  boundaries: z.array(BoundaryItemSchema).default([]),
  globalRequirements: z.array(RequirementItemSchema).default([]),
  /**
   * The project's gateway surface: entries intentionally exported beyond the
   * project, each backed by a subsystem-published Portal and carrying an
   * audience ceiling. Cross-PROJECT consumption may only target these.
   */
  publicInterfaces: z.array(SystemPublicInterfaceSchema).optional(),
  /**
   * System-level databases. Enables database table mapping, PK/FK views,
   * and isolated ERD schemas.
   */
  databases: z.array(DatabaseSpecSchema).default([]),
  /** Optional defaults for the interactive diagram canvas. */
  diagram: DiagramConfigSchema.optional(),
  /**
   * Default implementation language for the whole system (e.g. "typescript",
   * "rust", "python"). Subsystems may override. Drives language-aware
   * validation (builtin-type vocabulary, language rule packs); free-form but
   * normalized to lowercase by the validator.
   */
  targetLanguage: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type SystemSpec = z.infer<typeof SystemSpecSchema>;

// ---------------------------------------------------------------------------
// Level 1: Subsystem / Service Spec (subsystems/*.yaml)
// ---------------------------------------------------------------------------
/**
 * One entry of a subsystem's export table. An OWN item binds details to a
 * component (or a type) the subsystem owns; a RE-EXPORT names another
 * subsystem of the project in `from` and one component, interface narrowing or
 * type from that subsystem's table, optionally renamed with `as` — `from` alone
 * re-exports everything it exports. A re-export inherits its target's details,
 * so only an own component item must state them. The export kind is derived
 * from the backing Portal's transport; an authored `type` is legacy.
 */
export const PublicInterfaceSchema = z.object({
  /**
   * A wairon 5 form, no longer authored: derived from the backing Portal's
   * transport (transportExportKind). The loader refuses it.
   */
  type: PublicInterfaceTypeSchema.optional(),
  /** Consumer-facing description of an own item; a re-export inherits its target's. */
  details: z.string().optional(),
  /** For an own item, the L2 component that realizes it; for a re-export, the component re-exported from `from`. */
  component: SpecIdSchema.optional(),
  /** Optional L3 interface the entry narrows to. */
  interface: SpecIdSchema.optional(),
  /** Re-export source: another subsystem of the same project. */
  from: SpecIdSchema.optional(),
  /** A type exported as is: owned by this subsystem, or re-exported from `from`. */
  typeDef: SpecIdSchema.optional(),
  /** The public name; defaults to the narrowed interface, then the component or type id. */
  as: z.string().optional(),
  /**
   * The subsystems this surface is published to. Absent, anyone may depend on
   * it; present, only these subsystems may — when every entry publishing the
   * component names consumers, the union of those lists is the whole set.
   */
  consumers: z.array(SpecIdSchema).optional(),
  /** What consumers do with the entry: call it (the default) or implement it (an extension point an Adapter may back). */
  role: ExportRoleSchema.optional(),
  /**
   * An own Adapter item published as shared: any component of any subsystem of
   * this project may depend on it directly, with no client Adapter, trustedLink
   * or Portal in front. Read on an own component item only.
   */
  shared: z.boolean().optional(),
}).refine(pi => pi.from !== undefined || pi.typeDef !== undefined || pi.details !== undefined, {
  message: 'An own component entry states its `details`; only a re-export (`from`) or a type export (`typeDef`) may leave them out. Its export kind is derived from the backing Portal\'s transport, so `type` is no longer authored.',
  path: ['details'],
});

export type PublicInterface = z.infer<typeof PublicInterfaceSchema>;

/** Whether an L1 entry is an OWN component item — neither a re-export nor a type export. */
export function isOwnComponentEntry(pi: PublicInterface): boolean {
  return pi.from === undefined && pi.typeDef === undefined;
}

/**
 * An explicitly sanctioned tight coupling with a peer subsystem — e.g. a
 * latency "fast lane" where a trusted sibling calls directly instead of going
 * over the message bus. Mutual subsystem dependencies are flagged unless one
 * side declares the link, turning the exception into reviewable spec instead
 * of tribal knowledge. Declared on the SOURCE subsystem, the link licenses
 * direct in-process edges into the peer WITHOUT the client-Adapter shim; the
 * target must still be published (the peer's Portal in publicInterfaces) — a
 * trusted link never licenses reaching internals, and a target-side
 * declaration waives nothing for callers.
 */
export const TrustedLinkSchema = z.object({
  /** The peer subsystem id this link sanctions tight coupling with. */
  subsystem: SpecIdSchema,
  /** Why this coupling is sanctioned (e.g. "runtime dispatch latency — bus round-trip too slow"). */
  reason: z.string(),
});
export type TrustedLink = z.infer<typeof TrustedLinkSchema>;

/**
 * Per-spec lint suppression — wairon's #[allow(...)]. An allow silences
 * WARNING- and NOTICE-severity findings of the named code on THIS spec only; error
 * findings are architecture violations and are never locally suppressible
 * (a human can still re-tune codes globally via rules.sddRuleSeverity in
 * project.yaml). Same philosophy as trustedLinks: the exception becomes
 * reviewable spec — reason required, stale allows are flagged.
 *
 * An allow covers EXACTLY the finding it names, and `at`/`covers` are how it
 * names one. They are the conformance debt register's vocabulary on purpose —
 * the same words (FindingParts: the site inside the spec, and the units an
 * aggregating finding wears one message for) for the same idea, because a
 * second vocabulary for "which occurrence" would be the worse outcome. A rule
 * that reports a site fires once PER SITE, and one coarse allow used to
 * silence every one of them: measured on wairon's own tree, 32 allows
 * suppressed 46 findings, so 14 occurrences — 30% — were invisible even to the
 * allow that named them.
 */
export const LintAllowSchema = z.object({
  /** The issue code being allowed (see `wairon rules list`). */
  code: z.string(),
  /**
   * The SITE inside this spec the allow covers, named exactly as the finding
   * names it (a contract method, an import edge "from -> to", a declared edge
   * "component -> target"). A finding that names a site is covered ONLY by an
   * allow naming that same site; a finding that names none is covered only by
   * an allow that names none either.
   */
  at: z.string().min(1).optional(),
  /**
   * The units of an AGGREGATING finding this allow covers — the steps of one
   * CALL_STEP_UNREALIZED, the crossings of one UNDECLARED_COLOCATED_CALL —
   * each named the way the finding's own message names it. The allow silences
   * the finding only when it lists EVERY unit reported, so a unit nobody
   * decided on surfaces on the day it appears instead of inheriting a decision
   * taken about its neighbours. Meaningless without `at`, and refused there.
   */
  covers: z.array(z.string()).optional(),
  /**
   * A PROVEN SHORTCUT's condition: each entry names a measure the allowed code
   * declares (rule_code.measures) and the limit its measured value must not exceed.
   * The allow covers the finding while every named value is at or below its limit
   * and lapses the day one exceeds it; a measure the code does not declare, or a
   * limit below zero or above the measure's cap, is refused by the lint-allows
   * audit and covers nothing.
   */
  while: z.record(z.string(), z.number().int()).optional(),
  /** Why this finding is acceptable here (e.g. "dispatcher — fan-out is the point"). */
  reason: z.string().min(1),
  /**
   * What was measured to make the reason true, each entry one check a reader can
   * repeat (a file and line, a search and its result, a command and its output).
   * Outside the approval like code linkage: lintAllowDesignView drops it, so
   * re-measuring never re-opens an approval. Absent: the reason is an unmeasured claim.
   */
  evidence: z.array(z.string().min(1)).optional(),
}).refine(a => !a.covers?.length || !!a.at, {
  message: '`covers` names the units of ONE finding, so it needs the `at` that says which finding — add the site, or drop covers.',
  path: ['covers'],
});
export type LintAllow = z.infer<typeof LintAllowSchema>;

export const LintConfigSchema = z.object({
  allow: z.array(LintAllowSchema).default([]),
});
export type LintConfig = z.infer<typeof LintConfigSchema>;

/**
 * Open, namespaced extension-data channel: an opaque map packs and tools may
 * attach structured domain data to (ISR priorities, topic names, memory
 * budgets, …). Never validated, relativized, or interpreted by the core —
 * preserved verbatim through load/save so pack rules have something to read.
 * Key discipline (e.g. "mypack:priority") is the pack's concern.
 */
export const ExtDataSchema = z.record(z.string(), z.unknown());
export type ExtData = z.infer<typeof ExtDataSchema>;

/** The flow a declared lifecycle entrypoint roots. */
export const LifecyclePhaseSchema = z.enum(['init', 'shutdown', 'cyclic', 'interrupt', 'scheduled']);
export type LifecyclePhase = z.infer<typeof LifecyclePhaseSchema>;

/**
 * A declared lifecycle flow root: a component.method the runtime invokes at a
 * lifecycle phase. Reachability analysis (unused-detection, durability
 * round-trip) treats these as entrypoints alongside Portals, Observers, and
 * published components — boot-time wiring like hydration and environment
 * provisioning becomes statically checkable instead of a blanket lint-allow
 * ("called at startup, invisible to the walker"). Beyond init/shutdown, the
 * execution-model roots open the walker to non-request/response systems:
 * `cyclic` (invoked every scan/tick — the PLC/game-loop model), `interrupt`
 * (invoked by a hardware/OS interrupt), `scheduled` (invoked by a
 * timer/cron). Only `init` flows feed the durable-Store hydration check.
 */
export const LifecycleEntrypointSchema = z.object({
  /** Which lifecycle/execution flow this roots. */
  phase: LifecyclePhaseSchema,
  /** Component id whose method the runtime invokes at this phase. */
  component: z.string(),
  /** Method name on that component's interface. */
  method: z.string(),
  /** What this lifecycle flow establishes or tears down. */
  description: z.string().optional(),
});
export type LifecycleEntrypoint = z.infer<typeof LifecycleEntrypointSchema>;

export const SubsystemSpecSchema = z.object({
  id: SpecIdSchema,
  name: DisplayNameSchema,
  description: z.string(),
  /** The subsystems group (group_spec) this subsystem sits in; its folder lives in the group's folder. */
  group: z.string().optional(),
  parentSystem: z.string(), // References L0 System Name or file
  publicInterfaces: z.array(PublicInterfaceSchema).default([]),
  /** Declared init/shutdown flow roots (see LifecycleEntrypointSchema). */
  lifecycle: z.array(LifecycleEntrypointSchema).optional(),
  /**
   * Optional subsystem profile override (e.g. for fullstack systems). Open
   * string: built-ins are backend, frontend-reactive, frontend-controller,
   * lowlevel-os, game-ecs, realtime-embedded, plc-cyclic; extension packs
   * may register more. Unknown names get UNKNOWN_PROFILE.
   */
  profile: z.string().optional(),
  projectPath: z.string().optional(), // A wairon 5 form (a legacy L1 mount): refused by the loader (v5FormsIn)
  /** Optional override of the system-level targetLanguage for this subsystem. */
  targetLanguage: z.string().optional(),
  /** Explicitly sanctioned tight couplings with peer subsystems (see TrustedLinkSchema). */
  trustedLinks: z.array(TrustedLinkSchema).default([]),
  /**
   * Per-subsystem design-depth override (components | interfaces |
   * implementations): where the design of THIS subsystem is held to stop.
   * Overrides the project rules.designDepth — a black-box or externally-owned
   * subsystem can stop at interfaces while its siblings go to implementations,
   * or one flagship subsystem can go deeper than the project default.
   * Expectation checks below the depth are gated; soundness of authored
   * content never is.
   */
  designDepth: DesignDepthSchema.optional(),
  /** Per-spec lint suppressions (see LintConfigSchema). */
  lint: LintConfigSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
  status: SpecStatusSchema.optional().default('complete'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type SubsystemSpec = z.infer<typeof SubsystemSpecSchema>;

/** subsystem_spec.isDraft — whether the subsystem's status is draft or design. */
export function isDraftSubsystem(subsystem: Pick<SubsystemSpec, 'status'>): boolean {
  return subsystem.status === 'draft' || subsystem.status === 'design';
}

// ---------------------------------------------------------------------------
// Level 2: Component Spec (components/*.yaml)
// ---------------------------------------------------------------------------
export const ComponentTypeSchema = z.enum([
  // Building blocks
  'Portal',
  'Orchestrator',
  'Supervisor',
  'Actor',
  'Store',
  'Index',
  'Query', // Repository member for computed reads over its Store
  'Registry',
  'Adapter',
  'Observer',
  'View', // Pure presenter/UI component
  // Patterns (compositions of blocks)
  'Repository',
  'FeatureComponent', // Logic Hook + View Presenter pattern
  'RouterComponent',  // Switch/routing component pattern
  // Retired stereotypes: parsed so the loader can name them when it refuses
  // one (v5FormsIn). Never authored new.
  'Specialist', // logic is an Orchestrator with a dependencyClass
  'Gateway',    // a gateway is a Portal with the gateway variant
]);
export type ComponentType = z.infer<typeof ComponentTypeSchema>;

/** Component types that are patterns (own member blocks) rather than building blocks. */
export const PATTERN_TYPES: ReadonlySet<ComponentType> = new Set(['Repository', 'FeatureComponent', 'RouterComponent']);

/** Retired component types: wairon 5 forms the loader refuses. */
export const RETIRED_STEREOTYPES: ReadonlySet<ComponentType> = new Set(['Specialist', 'Gateway']);

/**
 * One entry of a generic-dispatch Portal's machine-readable dispatch table:
 * maps a runtime capability name to the component.method serving it. Makes
 * dynamic dispatch visible to the static walker — each binding is validated
 * against the serving component's interface (UNSERVED_CAPABILITY) and
 * traversed by unused-detection, so a portal with a table no longer needs
 * "invisible to the static walker" lint-allows (which then go stale and are
 * flagged by the stale-allow audit).
 */
export const DispatchBindingSchema = z.object({
  /** Capability name exactly as dispatched at runtime (e.g. "shadow_module.get"). */
  capability: z.string().min(1),
  /** Component id serving this capability (local, super::-relative, or ::-absolute). */
  component: z.string(),
  /** Method name on the serving component's interface. */
  method: z.string(),
  /** What this capability does. */
  description: z.string().optional(),
  /**
   * The scopes a caller's credential must grant to reach this capability, as a
   * Portal verb's contract method declares them (SCOPE_UNDECLARED judges them
   * against the schemes that run for the capability). Design; a carried fact on
   * the surface, never digested. Absent: none beyond its schemes.
   */
  scopes: z.array(z.string().min(1)).optional(),
});
export type DispatchBinding = z.infer<typeof DispatchBindingSchema>;

/** The capability of a dispatch step that routes the matched verb through the Portal's whole table. */
export const WHOLE_TABLE_CAPABILITY = '*';

/**
 * The bindings of a Portal's dispatch table a dispatch step reaches: the ONE
 * binding whose capability equals a named capability, or EVERY binding for the
 * capability "*". Empty when the table has no matching binding.
 */
export function dispatchBindingsOf(table: readonly DispatchBinding[] | undefined, capability: string | undefined): DispatchBinding[] {
  if (!table || capability === undefined) return [];
  return capability === WHOLE_TABLE_CAPABILITY ? [...table] : table.filter(b => b.capability === capability);
}

/**
 * Store durability declaration — the orthogonal axis to the access shape
 * (bare Store vs Repository). Every Store should declare one
 * (MISSING_DURABILITY otherwise):
 * - `durable`        — persisted RAM projection: survives restart AND holds a
 *                      RAM copy, so the round-trip rule requires a hydration
 *                      read-back reachable from a lifecycle init entrypoint
 *                      (MISSING_HYDRATION otherwise).
 * - `read-through`   — persisted with NO RAM copy: every read hits the
 *                      backing medium, so every read IS the read-back —
 *                      hydration exempt by definition (the file-backed
 *                      config/record store).
 * - `ram-projection` — rebuilt, not restored; exempt from the round-trip.
 * - `cache`          — evictable memo state whose loss is behavior-preserving;
 *                      hydration exempt (the honest home for TTL caches that
 *                      would otherwise hide inside an Orchestrator).
 */
export const DurabilitySchema = z.enum(['ram-projection', 'durable', 'read-through', 'cache']);
export type Durability = z.infer<typeof DurabilitySchema>;

/**
 * Orchestrator dependency-class declaration — what a logic Orchestrator may
 * depend on, enforced as a Store's durability is. Declared only on an
 * Orchestrator (DEPENDENCY_CLASS_ON_NON_ORCHESTRATOR otherwise); a dependency
 * the class does not allow is DEPENDENCY_CLASS_VIOLATION:
 * - `pure` — depends only on pure Orchestrators: a computation over the values
 *            it is handed (an arbiter, a codec).
 * - `read` — also depends on read Orchestrators and on Repositories, Indexes
 *            and Adapters, whose write methods it never calls (judged once
 *            facade methods carry effect tags).
 * Unset, the Orchestrator is a workflow.
 */
export const DependencyClassSchema = z.enum(['pure', 'read']);
export type DependencyClass = z.infer<typeof DependencyClassSchema>;

/** A reference from a component to a pack-declared reusable pattern (resolved against loaded packs' PatternDefs; UNKNOWN_PATTERN_REF when unresolved). */
export const PatternRefSchema = z.object({
  id: z.string(),
  version: z.string().optional(),
});
export type PatternRef = z.infer<typeof PatternRefSchema>;

/**
 * One event edge of the pub/sub topology: a topic this component emits to or
 * consumes from. First-class so the event graph is STATABLE, not prose — the
 * event-topology rule pairs every emitted topic with a subscriber and vice
 * versa (UNCONSUMED_TOPIC / UNSOURCED_SUBSCRIPTION). MessageBus endpoints on
 * Portal methods (direction publish|subscribe) count into the same pairing.
 */
export const EventBindingSchema = z.object({
  /** Topic/channel name exactly as used on the bus. */
  topic: z.string().min(1),
  /** Optional event name within the topic (informational in v1 — pairing is by topic). */
  event: z.string().optional(),
  description: z.string().optional(),
});
export type EventBinding = z.infer<typeof EventBindingSchema>;

/**
 * An opaque external reference on a component — a documented URL wairon does NOT
 * fetch, resolve, or validate. `implementation` marks the external source-of-record
 * (a cloud console, a Make.com scenario, a GitHub file) and stands in for a local
 * sourcePath; `informative` is context only (docs, dashboards).
 */
export const ExternalLinkTypeSchema = z.enum(['implementation', 'informative']);
export type ExternalLinkType = z.infer<typeof ExternalLinkTypeSchema>;

export const ExternalLinkSchema = z.object({
  url: z.string(),
  /** Defaults to 'informative' so an untyped link never silently satisfies the source requirement. */
  type: ExternalLinkTypeSchema.default('informative'),
  label: z.string().optional(),
});
export type ExternalLink = z.infer<typeof ExternalLinkSchema>;

/**
 * A Portal's authentication scheme, OpenAPI-securityScheme-shaped. Drives the
 * generated OpenAPI `securitySchemes`/`security`. `none` (or omitted) ⇒ no
 * security. Fields are per-scheme: apiKey (in+name), bearer (bearerFormat),
 * oauth2 (flow + urls + scopes), openIdConnect (openIdConnectUrl), custom
 * (free-form, carried via description/name). wairon never contacts these URLs.
 */
export const PortalAuthSchemeSchema = z.enum(['none', 'apiKey', 'bearer', 'basic', 'oauth2', 'openIdConnect', 'custom']);
export type PortalAuthScheme = z.infer<typeof PortalAuthSchemeSchema>;

/** Where an apiKey scheme's key travels. */
export const ApiKeyLocationSchema = z.enum(['header', 'query', 'cookie']);
export type ApiKeyLocation = z.infer<typeof ApiKeyLocationSchema>;

/** The OAuth2 flow an oauth2 scheme uses. */
export const OAuthFlowSchema = z.enum(['authorizationCode', 'clientCredentials', 'implicit', 'password']);
export type OAuthFlow = z.infer<typeof OAuthFlowSchema>;

export const PortalAuthSchema = z.object({
  scheme: PortalAuthSchemeSchema,
  in: ApiKeyLocationSchema.optional(),
  name: z.string().optional(),
  bearerFormat: z.string().optional(),
  authorizationUrl: z.string().optional(),
  tokenUrl: z.string().optional(),
  refreshUrl: z.string().optional(),
  /**
   * Any scheme: the scopes (or roles) the scheme offers. A Portal verb's scopes
   * must each be one a scheme that runs for it lists (SCOPE_UNDECLARED).
   */
  scopes: z.array(z.object({ name: z.string(), description: z.string() })).optional(),
  flow: OAuthFlowSchema.optional(),
  openIdConnectUrl: z.string().optional(),
  description: z.string().optional(),
  example: z.string().optional(),
  /**
   * bearer, oauth2 and openIdConnect: the audience a presented token must carry
   * (not `audience`, which means the exposure ceiling on a surface entry). Part
   * of a scheme's identity in the OpenAPI export; a carried fact on the surface.
   */
  tokenAudience: z.string().optional(),
});
export type PortalAuth = z.infer<typeof PortalAuthSchema>;

/**
 * portal_guard — one entry of a Portal's ordered request pipeline: a guard
 * component's method every request it runs for passes before dispatch. The
 * component is an Orchestrator of the guard variant the Portal depends on
 * (GUARD_NOT_A_GUARD), the method is on its contract (GUARD_METHOD_UNKNOWN),
 * and one component and method listed twice is GUARD_DUPLICATE. Identified in
 * an sdd_update_spec delta by component and method. Design.
 */
export const PortalGuardSchema = z.object({
  /** The guard component's id. Rewritten by a component rename. */
  component: z.string().min(1),
  /** The method on the guard's contract that runs for each request. Rewritten by a method rename. */
  method: z.string().min(1),
  /** The scheme this guard authenticates by, when it is an authenticating guard. */
  auth: PortalAuthSchema.optional(),
  /** The Portal verbs (or dispatch capabilities) it runs for; absent, every one (GUARD_VERB_UNKNOWN). */
  verbs: z.array(z.string().min(1)).optional(),
});
export type PortalGuard = z.infer<typeof PortalGuardSchema>;

/**
 * error_mapping — one entry of a Portal's failure mapping: a failure value of a
 * verb's, a dispatch capability's or a guard's result failure type, mapped to
 * the transport status the Portal answers it with. Identified in an
 * sdd_update_spec delta by code. Design.
 */
export const ErrorMappingSchema = z.object({
  /** A value of a failure type the Portal answers for (ERROR_CODE_UNKNOWN otherwise). */
  code: z.string().min(1),
  /**
   * The transport status, as written for the Portal's transport: an HTTP status
   * 400-599, a gRPC status name, a JSON-RPC error code, a CLI exit code 1-255.
   * A number written in YAML is read as its decimal text.
   */
  status: z.preprocess((v) => (typeof v === 'number' ? String(v) : v), z.string().min(1)),
  /** What the failure means to a caller, carried into the exported response. */
  description: z.string().optional(),
});
export type ErrorMapping = z.infer<typeof ErrorMappingSchema>;

/**
 * The duration literal grammar, shared by a deadline's limit and a duration
 * setting's default: a non-negative number followed by one unit of ms, s, m or
 * h, with no space (500ms, 1.5s, 30s, 5m, 2h).
 */
export const DURATION_LITERAL_RE = /^\d+(?:\.\d+)?(?:ms|s|m|h)$/;

/** Whether a text is a duration literal (DURATION_LITERAL_RE). */
export function isDurationLiteral(text: string): boolean {
  return DURATION_LITERAL_RE.test(text);
}

/** A duration literal, refused in any other spelling. */
export const DurationLiteralSchema = z.string().regex(DURATION_LITERAL_RE, 'A duration is a number and a unit of ms, s, m or h, with no space (500ms, 30s, 5m, 2h)');

/**
 * setting_declaration — one setting a component receives when it is built: the
 * composition root reads the value and hands it in. Logical design only: its
 * name, type, default, check and secrecy, never its value per environment, and
 * never the name the code reads it under (implementation_spec.settingBindings).
 */
export const SettingDeclarationSchema = z.object({
  /** An identifier in the project's method casing, unique within the component (by name key). */
  name: z.string().min(1),
  /** A neutral type expression naming a primitive scalar, a named scalar or an enum. A type position. */
  type: z.string().min(1),
  /** The value when none is given, in the held type's literal form; absent, the setting is required. */
  default: z.string().optional(),
  /** Prose: what makes a value valid, checked at start-up. */
  check: z.string().optional(),
  /** The value is a secret: never logged, read through a secrets port when the project has one. */
  secret: z.boolean().optional(),
  /** What the setting is for. */
  description: z.string().optional(),
});
export type SettingDeclaration = z.infer<typeof SettingDeclarationSchema>;

/** The `auth.from` prefix that cites a setting of the presenting step's own component. */
export const SETTING_AUTH_SOURCE = 'setting:';

/**
 * A spec's RENAME TRACE: every id it held before, oldest first. Written only by
 * the rename tools (renameComponent, renameType), never by an author, and never
 * rewritten or bound as a reference — it names keys that no longer exist, so it
 * is deliberately absent from the reference-field table. The design export
 * shows it as `formerly`. Another spec of the same kind may not take an id
 * listed here (id-retired at write, RENAME_TRACE_CONFLICT on a hand edit);
 * unsetting it releases those ids.
 */
export const PreviousIdsSchema = z.array(z.string().min(1));

/**
 * A contract method's rename trace: every key it held before, oldest first,
 * each `<interface id>.<method name>` — a rename keeps the interface and
 * changes the name, a move changes the interface. Written only by renameMethod
 * and moveMethods; like PreviousIdsSchema never rewritten or bound.
 */
export const PreviousNamesSchema = z.array(z.string().min(1));

/** The holders spec_index.retiredBy reads: each kind's specs with their rename traces. */
export interface RenameTraceHolders {
  components: ReadonlyArray<{ id: string; previousIds?: string[] }>;
  interfaces: ReadonlyArray<{ id: string; previousIds?: string[] }>;
  implementations: ReadonlyArray<{ id: string; previousIds?: string[] }>;
  types: ReadonlyArray<{ id: string; subsystem?: string; previousIds?: string[] }>;
}

/**
 * spec_index.retiredBy — the spec of this kind whose rename trace
 * (previousIds) lists `id`, or none: the holder that retired it, named by its
 * key (a subsystem-owned type by `subsystem::id`). A trace entry is read
 * within its holder's own namespace — a type's within its owner, a member's
 * spec within its member — so a bare entry is qualified as the holder's own id
 * is. The writer and the rename tools ask it before giving an id to a new
 * spec, and refuse with id-retired naming the holder. Pure, so every
 * subsystem that holds an index asks it the same way.
 */
export function specIndexRetiredBy(index: RenameTraceHolders, kind: string, id: string): string | undefined {
  const holders: ReadonlyArray<{ id: string; subsystem?: string; previousIds?: string[] }> =
    kind === 'component' ? index.components
      : kind === 'interface' ? index.interfaces
        : kind === 'implementation' ? index.implementations
          : kind === 'type' ? index.types
            : [];
  for (const holder of holders) {
    if (!holder.previousIds?.length) continue;
    const key = kind === 'type' && holder.subsystem && !holder.id.startsWith(`${holder.subsystem}::`)
      ? `${holder.subsystem}::${holder.id}`
      : holder.id;
    const cut = key.lastIndexOf('::');
    const namespace = cut >= 0 ? key.slice(0, cut + 2) : '';
    for (const previous of holder.previousIds) {
      const previousKey = previous.includes('::') ? previous : namespace + previous;
      if (previousKey === id) return key;
    }
  }
  return undefined;
}

export const ComponentSpecSchema = z.object({
  id: SpecIdSchema,
  name: DisplayNameSchema,
  description: z.string(),
  subsystem: z.string(), // References L1 Subsystem id
  /** The components group (group_spec) this component sits in; its files live in the group's folder. */
  group: z.string().optional(),
  componentType: ComponentTypeSchema,
  /** Member block ids privately owned by this component (patterns only; one hop). */
  owns: z.array(z.string()).default([]),
  /** Other L2 component ids this component collaborates with (facades / standalone blocks). */
  dependsOn: z.array(z.string()).default([]),
  /**
   * On a Portal (and expected on every Portal): how callers reach its verbs
   * (see TransportSchema). Replaces the retired portalType, which the loader
   * refuses. Which process serves
   * which Portal is implementation: there are no listener mounts. On an
   * Adapter, optional: the transport it calls its target Portal over —
   * inferred from the target when absent, and ADAPTER_TRANSPORT_MISMATCH when
   * stated and different from the target's. On no other block.
   */
  transport: TransportSchema.optional(),
  /**
   * Portal-only, InProcess only: how a foreign language links this library
   * verb set — `c` (a C-ABI shared library, DLL or FFI) or `wasm` (a
   * WebAssembly component). Absent means a native API in the project's
   * targetLanguage.
   */
  abi: z.string().optional(),
  /**
   * The declaration every method inherits: on a Portal, the entry of every
   * verb (kind entry, with a scope on a network transport; a verb's own
   * invokedBy overrides only the scope); on any component, kind runtime, the
   * hook the process's own runtime calls every method through (a method's own
   * declaration replaces it). Never defaulted by a tool and never invented by
   * a migration.
   */
  invokedBy: DeclaredInvocationSchema.optional(),
  basePath: z.string().optional(),
  /** Portal-only: the API's authentication scheme (see PortalAuthSchema) — projected
   *  into the generated OpenAPI's securitySchemes/security. Portals with different auth
   *  must be separate components (one auth per portal ⇒ one OpenAPI spec per portal). */
  auth: PortalAuthSchema.optional(),
  /** Portal-only: capability → component.method dispatch table (see DispatchBindingSchema). */
  dispatch: z.array(DispatchBindingSchema).optional(),
  /** Store-only: whether held state survives restart (see DurabilitySchema). */
  durability: DurabilitySchema.optional(),
  /** Orchestrator-only: what the logic may depend on; unset means a workflow (see DependencyClassSchema). */
  dependencyClass: DependencyClassSchema.optional(),
  /** Topics this component publishes to (see EventBindingSchema). */
  emits: z.array(EventBindingSchema).optional(),
  /** Topics this component consumes (see EventBindingSchema) — typical on Observers. */
  subscribesTo: z.array(EventBindingSchema).optional(),
  /** Pack-declared reusable patterns this component realizes (resolved against loaded packs; UNKNOWN_PATTERN_REF). */
  patterns: z.array(PatternRefSchema).optional(),
  /** Optional component variant — a declared, base-anchored specialization of this component's stereotype (resolved against the variant registry; UNKNOWN_VARIANT / VARIANT_BASE_MISMATCH). */
  variant: z.string().optional(),
  /**
   * Marks an abstraction: a component that holds a contract several OTHER components implement, so
   * callers depend on it rather than on an implementer (ABSTRACT_NOT_ALLOWED / ABSTRACT_PORTAL_BINDS).
   */
  abstract: z.boolean().optional(),
  /** Opaque external references (see ExternalLinkSchema) — documented URLs wairon does
   *  not fetch or validate. An `implementation` link is the external source-of-record and
   *  satisfies the source requirement for a source-less implementation (suppresses
   *  MISSING_SOURCE_PATH); `informative` links are context only. */
  externalLinks: z.array(ExternalLinkSchema).optional(),
  /** The rename trace (see PreviousIdsSchema). */
  previousIds: PreviousIdsSchema.optional(),
  /**
   * Portal-only: the ordered request pipeline (see PortalGuardSchema). An
   * abstract Portal takes none (ABSTRACT_PORTAL_BINDS); a non-Portal declaring
   * guards is UNEXPECTED_PORTAL_FIELD. Design.
   */
  guards: z.array(PortalGuardSchema).optional(),
  /**
   * Portal-only: the failure mapping (see ErrorMappingSchema). An abstract
   * Portal takes none (ABSTRACT_PORTAL_BINDS); a non-Portal declaring errors is
   * UNEXPECTED_PORTAL_FIELD. Design.
   */
  errors: z.array(ErrorMappingSchema).optional(),
  /**
   * The settings this component receives when it is built, each declared once
   * (see SettingDeclarationSchema). Cited by its implementations' steps and
   * step-less methods; bound to code names by implementation_spec.settingBindings. Design.
   */
  settings: z.array(SettingDeclarationSchema).optional(),
  /** Per-spec lint suppressions (see LintConfigSchema). */
  lint: LintConfigSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
  status: SpecStatusSchema.optional().default('complete'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

/**
 * component_spec.defaultConformanceTier — the conformance tier the component's
 * methods get when neither the method nor its implementation sets one:
 * anchored for a Portal, declared otherwise (and declared when the component
 * does not resolve).
 */
export function defaultConformanceTier(component?: Pick<ComponentSpec, 'componentType'>): ConformanceTier {
  return component?.componentType === 'Portal' ? 'anchored' : 'declared';
}

/**
 * component_spec.isPattern — whether the component is a pattern that owns
 * member blocks (Repository, FeatureComponent or RouterComponent) rather than a
 * building block.
 */
export function isPattern(component: Pick<ComponentSpec, 'componentType'>): boolean {
  return PATTERN_TYPES.has(component.componentType);
}

/**
 * component_spec.isLogic — whether the component's methods are flowcharts of
 * the system's logic: an Orchestrator, Supervisor or Actor, or a Specialist
 * until it is retired (a type the loader refuses).
 */
export function isLogic(component: Pick<ComponentSpec, 'componentType'>): boolean {
  const componentType = component.componentType;
  return componentType === 'Orchestrator' || componentType === 'Supervisor' || componentType === 'Actor' || componentType === 'Specialist';
}

/**
 * component_spec.holdsState — whether the component owns domain or runtime
 * state between calls: a Store, Index, Supervisor or Actor.
 */
export function holdsState(component: Pick<ComponentSpec, 'componentType'>): boolean {
  const componentType = component.componentType;
  return componentType === 'Store' || componentType === 'Index' || componentType === 'Supervisor' || componentType === 'Actor';
}

/**
 * component_spec.isRetired — whether the component's type is a retired
 * stereotype (Specialist or Gateway): a wairon 5 form. No rule judges one: the
 * loader refuses it before any rule runs.
 */
export function isRetired(component: Pick<ComponentSpec, 'componentType'>): boolean {
  return RETIRED_STEREOTYPES.has(component.componentType);
}

/**
 * Building-block words a component id's head noun names WHAT the component is
 * (a Store, an Adapter, …), as opposed to what it is about. Used by both
 * headNoun and conceptNoun; kept lowercase since ids are.
 */
const BLOCK_NOUNS: ReadonlySet<string> = new Set([
  'portal', 'orchestrator', 'supervisor', 'actor', 'store', 'index', 'query',
  'registry', 'adapter', 'observer', 'repository', 'view',
]);

/**
 * component_spec.headNoun — the last word of the component's id, which names
 * what the component IS: the head noun of "pack_store_adapter" is "adapter",
 * and of "share_snapshot_store" is "store". Qualifiers before it name
 * what the component works on, so only the head noun says what it IS.
 */
export function headNoun(component: Pick<ComponentSpec, 'id'>): string {
  const words = component.id.split(/[-_]/).filter(Boolean);
  return words[words.length - 1] ?? '';
}

/**
 * component_spec.conceptNoun — the last word of the id that does NOT name a
 * building block: what the component is about, rather than what it is.
 * "pack_store" is about packs, "architecture_diagrams" about diagrams,
 * "cli_packs_adapter" about packs. Empty when every word names a block.
 */
export function conceptNoun(component: Pick<ComponentSpec, 'id'>): string {
  const words = component.id.split(/[-_]/).filter(Boolean);
  for (let i = words.length - 1; i >= 0; i--) {
    if (!BLOCK_NOUNS.has(words[i])) return words[i];
  }
  return '';
}

// ---------------------------------------------------------------------------
// Level 3: Interface / Contract Spec (interfaces/*.yaml)
// ---------------------------------------------------------------------------
export const HttpMethodSchema = z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']);
export type HttpMethod = z.infer<typeof HttpMethodSchema>;

// A method's concrete wire endpoint — ONE generic field, discriminated by `transport`
// (the Portal's own transport, see TransportSchema), so HTTP / gRPC / GraphQL /
// MessageBus / NamedPipe / IPC / CLI / JSONRPC / Custom all bind
// through the same slot (set via the `sdd_set_endpoints` MCP tool). Each transport keeps
// its own precise address fields, so the gate validates exact shape, not just presence.
export const EndpointSchema = z.discriminatedUnion('transport', [
  // `status`: the success code the operation answers with when it is not the
  // verb's convention (202 Accepted, a 3xx redirect, a 201 for a workflow verb
  // that files something) — the design's own word, which the OpenAPI export uses.
  z.object({ transport: z.literal('HTTP'), method: HttpMethodSchema, path: z.string(), status: z.number().int().min(200).max(399).optional() }),
  z.object({ transport: z.literal('gRPC'), service: z.string(), method: z.string() }),
  z.object({ transport: z.literal('GraphQL'), operation: z.enum(['query', 'mutation', 'subscription']), field: z.string() }),
  z.object({ transport: z.literal('MessageBus'), topic: z.string(), event: z.string(), queue: z.string().optional(), direction: z.enum(['subscribe', 'publish']).default('subscribe') }),
  z.object({ transport: z.literal('NamedPipe'), pipe: z.string() }),
  z.object({ transport: z.literal('IPC'), channel: z.string() }),
  z.object({ transport: z.literal('CLI'), command: z.string() }),
  z.object({ transport: z.literal('JSONRPC'), method: z.string() }),
  z.object({ transport: z.literal('Custom'), address: z.string() }),
]);
/** The transports a verb can bind an endpoint for: every transport but InProcess, whose verb is the contract method itself. */
export type EndpointTransport = Endpoint['transport'];
export type Endpoint = z.infer<typeof EndpointSchema>;

/**
 * Method-level semantic guarantee tokens. SEMANTIC_GUARANTEES is wairon's BUILTIN
 * vocabulary — the cross-level consistency check (narrative claim ↔ contract guarantee)
 * and the prose-claim linter are data-driven over it (add a builtin here + its narrative
 * keyword in validation.ts). The schema itself is OPEN so extension packs can declare
 * platform vocabularies (`guarantees:` in a pack manifest); a token that is neither
 * builtin nor pack-declared is flagged by the guarantee-token rule (UNKNOWN_GUARANTEE),
 * not rejected at parse time. Still NOT a place for free-form prose — every token must
 * be declared somewhere.
 */
export const SEMANTIC_GUARANTEES = ['idempotent', 'atomic', 'transactional', 'exactly-once'] as const;
export const GuaranteeSchema = z.string().min(1);
export type Guarantee = z.infer<typeof GuaranteeSchema>;

/**
 * A structured method parameter. When a method declares `params`, they are the
 * AUTHORITATIVE source for type-reference validation — the free-form
 * `signature` string becomes display-only and is never tokenized. Strongly
 * preferred over prose signatures: it removes the whole heuristic-parsing
 * class of false positives/negatives.
 */
export const MethodParamSchema = z.object({
  name: ParamNameSchema,
  /**
   * A type expression in the neutral type grammar (src/models/type-grammar.ts):
   * a primitive, a named type (`billing.Invoice`, `alias::name`), `list<T>`,
   * `set<T>`, `map<K, V>`, `T?`, a union of named types. Stored canonical; an
   * alias (`Invoice[]`, `Invoice | null`, `boolean`) is normalised on write.
   */
  type: z.string(),
  description: z.string().optional(),
  optional: z.boolean().optional(),
  /**
   * The parameter's rename trace: every name it held before, oldest first —
   * written by the rename-param tool, shown as `formerly` in the design export.
   */
  previousNames: z.array(z.string().min(1)).optional(),
});
export type MethodParam = z.infer<typeof MethodParamSchema>;

/**
 * One finding code a contract method can report: the unit of a method's
 * `findings` list. The code must be anchored in the method's source file, as a
 * string literal or a property-access name such as Codes.X (UNREALIZED_FINDING);
 * below exact analysis grade any identifier counts. For a validator rule, its
 * findings are its catalog entry.
 */
export const FindingDeclarationSchema = z.object({
  /** UPPER_SNAKE and unique within the method; a pack's codes carry the pack prefix (<PACK>_<CODE>). */
  code: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Finding code must be UPPER_SNAKE, e.g. UNREALIZED_FINDING'),
  /** The default before project severity overrides and draft-context downgrades; a notice is reported but never fails the gate. */
  severity: z.enum(['error', 'warning', 'notice']),
  /** One line saying what the finding means. */
  summary: z.string().min(1, 'Finding summary must say what the finding means'),
});
export type FindingDeclaration = z.infer<typeof FindingDeclarationSchema>;

/**
 * What a contract method does to its component's held state, and whether it
 * reaches outside the process: `none` computes over its arguments only, `read`
 * observes held state, `write` modifies it, `lifecycle` creates or destroys an
 * entity's existence, `io` reaches files, the network, the clock or randomness.
 */
export const MethodEffectSchema = z.enum(['none', 'read', 'write', 'lifecycle', 'io'], {
  error: (iss) => iss.input === 'pure'
    ? '`pure` is not an effect: a pure method is spelled `none`'
    : 'Invalid effect: expected one of none, read, write, lifecycle, io',
});
export type MethodEffect = z.infer<typeof MethodEffectSchema>;

/** deadline_policy — whether a caller passes a contract method a deadline: always, when it wants, or never. */
export const DeadlinePolicySchema = z.enum(['required', 'optional', 'none']);
export type DeadlinePolicy = z.infer<typeof DeadlinePolicySchema>;

/**
 * deadline_declaration — a contract method's deadline, a property of the method
 * and never of its signature: its policy and an optional upper bound, a duration
 * literal (the schema refuses any other spelling). The writers refuse a limit
 * beside policy none.
 */
export const DeadlineDeclarationSchema = z.object({
  policy: DeadlinePolicySchema,
  /** The longest deadline a caller may grant; absent, no upper bound. Only under required or optional. */
  limit: DurationLiteralSchema.optional(),
});
export type DeadlineDeclaration = z.infer<typeof DeadlineDeclarationSchema>;

/**
 * One contract method as a spec file STORES it (method_signature). The shape
 * on disk differs from the resolved shape every consumer types against
 * (MethodSignature below):
 *
 * - `signature` is DERIVED from name, params and returns whenever params are
 *   present (deriveMethodSignature), so it is optional on disk then, and absent
 *   from the stored form of a method naming a `signatureFrom`;
 * - `returns` is absent from the stored form of a method naming a
 *   `signatureFrom`, whose source supplies it on every load.
 *
 * The per-method requirements left are enforced where a stored method is
 * parsed (StoredMethodSignatureSchema). This object stays a plain ZodObject so
 * its shape can be read field by field (the MCP field-coverage suite does).
 */
export const MethodSignatureSchema = z.object({
  name: MethodNameSchema,
  description: z.string(),
  signature: z.string().optional(), // e.g. "save(key: string, data: Buffer): Promise<void>"
  // A type expression in the neutral grammar, at the returns position — the only
  // one `async T` and `void` may stand in: "async void", "Invoice?". Stored
  // canonical; see src/models/type-grammar.ts.
  returns: z.string().optional(),
  /** Structured parameters (authoritative for type checking when present). */
  params: z.array(MethodParamSchema).optional(),
  /**
   * Where this method takes its params and returns from instead of stating
   * them: a signature type (`billing.change_listener`, `alias::name`), or a
   * contract method `component.method` its component reaches along a
   * dependsOn/owns edge. Resolved both ways by the loader (signature_resolver);
   * the writer stores a sourced method with only its source.
   */
  signatureFrom: z.string().min(1).optional(),
  /** Concrete wire binding for this method when its component is a Portal (set via sdd_set_endpoints). */
  endpoint: EndpointSchema.optional(),
  /**
   * First-class semantic guarantees this method's contract promises (combinable). The
   * implementer MUST honour them, and the gate checks *consistency*: a narrative step that
   * asserts a guarantee must call a method that declares it here. Whether the guarantee is
   * actually delivered is implementation correctness (implementer tests), not a static check.
   */
  guarantees: z.array(GuaranteeSchema).optional(),
  /**
   * What this method does to its component's held state: `read` observes it, `write`
   * modifies an entity's domain fields, and `lifecycle` creates, destroys, or
   * (un)registers an entity's existence or membership without modifying its fields —
   * closed under composition (a lifecycle method calls only read and lifecycle methods,
   * LIFECYCLE_CALLS_WRITE). Required on a durable Store's contract methods so the
   * durability round-trip rule can pair mutations with hydration read-backs
   * (MISSING_HYDRATION); a Supervisor may call a data component it does not own only
   * through read and lifecycle methods (SUPERVISOR_WRITE_SHORTCUT). Optional elsewhere.
   */
  effect: MethodEffectSchema.optional(),
  /**
   * Typed acknowledgment of a real caller OUTSIDE the modeled narrative graph
   * (see DeclaredInvocationSchema): an `entry` on a Portal verb (overriding the
   * Portal-level entry's scope), or a `runtime` hook. Unused-detection seeds
   * the method as an entrypoint, so reachability PROPAGATES through its
   * narrative — unlike a lint.allow, which only silences the finding. `caller`
   * states WHO invokes it (placeholder-thin prose is INVOKED_BY_UNDESCRIBED;
   * a runtime method the internal walk already reaches is INVOKED_BY_REDUNDANT).
   * Prefer a `register` narrative step when the wiring is internal — the
   * registration itself is then a modeled, checkable edge.
   */
  invokedBy: DeclaredInvocationSchema.optional(),
  /**
   * The finding codes this method can report, each with its default severity
   * and summary (see FindingDeclarationSchema). Each declared code must be
   * anchored in the method's source file as a string literal or a
   * property-access name (UNREALIZED_FINDING). A code is declared once per
   * method.
   */
  findings: z.array(FindingDeclarationSchema).superRefine((findings, ctx) => {
    const seen = new Set<string>();
    findings.forEach((finding, i) => {
      if (seen.has(finding.code)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'code'],
          message: `Finding code "${finding.code}" is declared more than once in this method`,
        });
      }
      seen.add(finding.code);
    });
  }).optional(),
  /** The method's rename trace (see PreviousNamesSchema). */
  previousNames: PreviousNamesSchema.optional(),
  /**
   * A Portal verb's required scopes (or roles): each must be one a scheme that
   * runs for the verb lists (SCOPE_UNDECLARED). Design; a carried fact on the surface.
   */
  scopes: z.array(z.string().min(1)).optional(),
  /**
   * The method's deadline (see DeadlineDeclarationSchema). Absent: read as
   * none. Never inherited through signatureFrom. Design; the policy joins the
   * method's shape digest on a published surface, the limit is carried.
   */
  deadline: DeadlineDeclarationSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
});

/** A method as a spec file holds it: what the writer writes and the loader parses. */
export type StoredMethodSignature = z.infer<typeof MethodSignatureSchema>;

/**
 * The stored method's own requirements: a method naming no signatureFrom states
 * its returns, and a prose signature unless params derive one. A method naming
 * a signatureFrom needs nothing more — and one that ALSO states params or
 * returns still parses, because the source wins at load and the validator
 * reports the restatement (only an authored write is refused for it).
 */
function requireStoredSignature(
  method: { signatureFrom?: string; params?: unknown; signature?: string; returns?: string },
  ctx: z.RefinementCtx,
): void {
  if (method.signatureFrom !== undefined) return;
  if (method.returns === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['returns'], message: 'Required: a method without a signatureFrom states its returns' });
  }
  if (method.params === undefined && method.signature === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signature'], message: 'Required: a method without params or a signatureFrom states a prose signature' });
  }
}

/** The stored method with its per-method requirements — what an interface's methods list parses through. */
export const StoredMethodSignatureSchema = MethodSignatureSchema.superRefine(requireStoredSignature);

/**
 * The RESOLVED method every consumer reads: the loader always fills the
 * signature (derived from params, or the prose) and the returns (the method's
 * own, or its source's).
 */
export const ResolvedMethodSignatureSchema = MethodSignatureSchema.extend({
  signature: z.string(),
  returns: z.string(),
  /**
   * On the loaded model only: the effect in force came from the source and the
   * method states none. Set by signature_resolver.resolveTree alone, read by
   * storedForm, which drops the effect by it. No key of the stored schema, and
   * no answer, design view, export, snapshot or identity shows it.
   */
  effectInherited: z.boolean().optional(),
});
export type MethodSignature = z.infer<typeof ResolvedMethodSignatureSchema>;

/** The text one param shows in a derived signature: `name: type`, `name?: type` when optional. */
function paramText(p: Pick<MethodParam, 'name' | 'type' | 'optional'>): string {
  return `${p.name}${p.optional ? '?' : ''}: ${p.type}`;
}

/** The generic parameter list a stored text opens with (`find<T>(` gives `<T>`), angle brackets balanced; '' when none. */
function leadingGenericList(name: string, stored: string | undefined): string {
  if (!stored) return '';
  const text = stored.trimStart();
  if (!text.startsWith(name)) return '';
  let i = name.length;
  while (text[i] === ' ') i++;
  if (text[i] !== '<') return '';
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    if (text[j] === '<') depth++;
    else if (text[j] === '>') depth--;
    if (depth === 0) {
      const rest = text.slice(j + 1).trimStart();
      return rest.startsWith('(') ? text.slice(i, j + 1) : '';
    }
  }
  return '';
}

/**
 * method_signature.derivedSignature (and type_method.derivedSignature) — the
 * signature text structured params determine: `name(a: T, b?: U): R`, each
 * param `name: type` in declared order with `?` after an optional one's name,
 * the types exactly as the params write them, then the returns. A generic list
 * the stored text opens with (`find<T>(`) is carried over, since nothing
 * structured declares it yet. Undefined for a method without params, whose
 * prose is its signature.
 */
export function deriveMethodSignature(
  method: { name: string; params?: ReadonlyArray<Pick<MethodParam, 'name' | 'type' | 'optional'>>; returns?: string; signature?: string },
): string | undefined {
  if (!method.params) return undefined;
  const generics = leadingGenericList(method.name, method.signature);
  return `${method.name}${generics}(${method.params.map(paramText).join(', ')}): ${method.returns ?? 'unknown'}`;
}

/**
 * method_signature.storedForm — the method as a spec file holds it: a method
 * naming a signatureFrom keeps the source and drops params, returns and
 * signature, which the source supplies on every load, and with them an effect
 * the loader inherited, so a file holds only an effect its author stated; the
 * mark itself is dropped on every save. A method with params has its signature
 * replaced by derivedSignature(); a prose method is returned as it is. What
 * every save writes, whoever saves.
 */
export function storedMethodSignature<M extends StoredMethodSignature>(method: M): StoredMethodSignature {
  if (method.signatureFrom !== undefined) {
    const { params: _params, returns: _returns, signature: _signature, effectInherited, ...rest } = method as M & { effectInherited?: boolean };
    if (effectInherited) delete rest.effect;
    return rest;
  }
  // The mark is dropped on every save; a method without it is answered as it is.
  const own = 'effectInherited' in method ? withoutFields(method, ['effectInherited']) as M : method;
  const derived = deriveMethodSignature(own);
  return derived === undefined ? own : { ...own, signature: derived };
}

/** A loaded contract without the mark on an inherited effect: the effect in force stays, the mark is no content. */
export function withoutInheritedMarks<T extends object>(contract: T): T {
  const methods = (contract as { methods?: unknown }).methods;
  if (!Array.isArray(methods) || !methods.some((m) => m && typeof m === 'object' && 'effectInherited' in m)) return contract;
  return { ...contract, methods: methods.map((m) => withoutFields(m, ['effectInherited'])) };
}

// The intent floor: prose short enough to be a placeholder cannot specify
// behavior an implementer could be held to.
const INTENT_FLOOR_MIN_CHARS = 40;

/**
 * method_signature.passesIntentFloor — whether prose is substantial enough to
 * specify the method: at least 40 characters once trimmed, and not just the
 * method's name (compared ignoring case and punctuation).
 */
export function passesIntentFloor(text: string | undefined, methodName: string): boolean {
  if (!text) return false;
  const t = text.trim();
  if (t.length < INTENT_FLOOR_MIN_CHARS) return false;
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (norm(t) === norm(methodName)) return false;
  return true;
}

/**
 * A verb a Portal implementer deliberately does not serve: the abstract Portal's method it leaves
 * out, with the reason this transport has no form of it.
 */
export const OmittedMethodSchema = z.object({
  /** The name of a method the implemented Portal abstraction declares. */
  method: z.string().min(1),
  /** Why this transport does not serve it. */
  reason: z.string().min(1),
});
export type OmittedMethod = z.infer<typeof OmittedMethodSchema>;

export const InterfaceSpecSchema = z.object({
  id: SpecIdSchema.regex(/^i[a-z0-9-_]+$/, 'Interface id must be prefixed with a lowercase "i"'),
  name: DisplayNameSchema,
  description: z.string(),
  component: z.string(), // References L2 Component id
  methods: z.array(StoredMethodSignatureSchema).default([]),
  /** The rename trace (see PreviousIdsSchema). */
  previousIds: PreviousIdsSchema.optional(),
  /** Per-spec lint suppressions (see LintConfigSchema). */
  lint: LintConfigSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
  /**
   * The abstractions this contract realizes: each entry a local abstract component id or
   * alias::name, another project's export entry with role implement. A single string is read as
   * a one-element list. Every method of each is declared here with the same signature
   * (IMPLEMENTS_MISMATCH); the methods count as reached when the abstraction's are.
   */
  implements: z.preprocess((v) => (typeof v === 'string' ? [v] : v), z.array(z.string().min(1))).optional(),
  /**
   * Only on a Portal's contract that implements a Portal abstraction: the verbs this transport
   * deliberately does not serve, each with a reason (OMISSION_NOT_ALLOWED).
   */
  omits: z.array(OmittedMethodSchema).optional(),
  status: SpecStatusSchema.optional().default('complete'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

/** An interface as a spec file holds it: each method in its stored form. */
export type StoredInterfaceSpec = z.infer<typeof InterfaceSpecSchema>;
/**
 * An interface as the loader answers it: every method resolved
 * (MethodSignature). A schema of its own so the shape is one this file writes
 * out — and the type-shape check reads — rather than an Omit-and-intersect.
 */
export const ResolvedInterfaceSpecSchema = InterfaceSpecSchema.extend({
  methods: z.array(ResolvedMethodSignatureSchema).default([]),
});
export type InterfaceSpec = z.infer<typeof ResolvedInterfaceSpecSchema>;

// ---------------------------------------------------------------------------
// Level 5: Method / Narrative Step (embedded in L4)
//
// Narratives are a FLAT ordered list whose order mimics the code lines. Flow
// structure is expressed by special step types whose config jumps by step
// number ("when false, jump to step 6") — blocks are just skipped regions.
// Syntax variants are config on one type (all four loop forms are `loop` +
// `loopKind`), so renderers/validators handle one shape per concept.
// Structural soundness (jump targets exist, regions well-formed) is enforced
// by the narrative-step-config validation rule, not the schema.
// ---------------------------------------------------------------------------
export const NarrativeStepTypeSchema = z.enum([
  'local',    // in-component work
  'call',     // cross-component call (targetComponent/targetMethod)
  'dispatch', // capability routed through a generic Portal's dispatch table (targetComponent + capability)
  'register', // runtime-callback handoff (targetComponent/targetMethod): reachability edge, never an invocation
  'branch',   // if/else: condition + onTrueStep (default next) / onFalseStep
  'switch',   // multiway dispatch: on + cases[{value, step}] + defaultStep
  'loop',     // header step; body = next..endStep; loopKind picks the form
  'try',      // guarded region: body = next..endStep; catches[{error, step}] + finallyStep
  'parallel', // concurrent fan-out/join: body = next..endStep; branches[{step}] name the arm entries; flow continues after endStep once ALL arms complete
  'jump',     // unconditional goto (break / continue / rejoin-after-catch)
  'return',   // terminator (happy or handled-failure exit)
  'throw',    // error terminator: this path raises/propagates
]);
export type NarrativeStepType = z.infer<typeof NarrativeStepTypeSchema>;

export const LoopKindSchema = z.enum(['forEach', 'for', 'while', 'doWhile']);
export type LoopKind = z.infer<typeof LoopKindSchema>;

export const SwitchCaseSchema = z.object({
  value: z.string(),                        // the matched value/case label
  step: z.number().int().positive(),        // first step of this case's region
});
export type SwitchCase = z.infer<typeof SwitchCaseSchema>;

export const CatchClauseSchema = z.object({
  error: z.string(),                        // error/condition caught (free text; 'any' for catch-all)
  step: z.number().int().positive(),        // first step of the handler region
});
export type CatchClause = z.infer<typeof CatchClauseSchema>;

/**
 * One arm of a parallel fan-out. Arms are contiguous, ordered sub-regions of
 * the parallel body: arm i spans its entry step through the step before arm
 * i+1's entry (the last arm ends at the parallel's endStep). The join is
 * implicit — flow continues after endStep once ALL arms complete; an arm
 * never falls through into its neighbor.
 */
export const ParallelBranchSchema = z.object({
  step: z.number().int().positive(),        // first step of this arm's region
  name: z.string().optional(),              // optional arm label for renderers/readers
});
export type ParallelBranch = z.infer<typeof ParallelBranchSchema>;

export const NarrativeStepSchema = z.object({
  stepNumber: z.number().int().positive(),
  /**
   * Optional symbolic anchor for this step. Authoring surfaces accept *Label
   * twins of every jump-by-number field (toLabel, onTrueLabel, …) resolved
   * against these anchors at WRITE time (updateSpec / sdd_write_narrative) —
   * the stored numeric fields stay the single flow representation. Labels
   * persist so later deltas can reference existing steps symbolically.
   */
  label: z.string().min(1).optional(),
  /**
   * A one-line name for the step (the flowchart box shows it in place of the
   * description's own text). At most 80 characters, no line break.
   */
  title: z.string()
    .max(80, 'A step title is at most 80 characters: it is the one-line name the flowchart box shows; the description holds the full text')
    .regex(/^[^\r\n]*$/, 'A step title is one line: it holds no line break')
    .optional(),
  description: z.string(),
  type: NarrativeStepTypeSchema,
  targetComponent: z.string().optional(), // Required if type is 'call', 'register' or 'dispatch', references L2 Component id
  targetMethod: z.string().optional(),    // Required if type is 'call' or 'register', references Method name on target interface
  capability: z.string().optional(),      // Required if type is 'dispatch': the capability routed through the target Portal's dispatch table
  /**
   * call/dispatch only: the credential this step presents to an authed callee
   * Portal, and WHERE it is loaded from (`from`). Two forms: an OPAQUE source
   * (`env:API_KEY`, a config key, `vault:path`, a free note) — a design note
   * wairon never resolves; or a MODELED reference `component:<id>` pointing at
   * the Adapter/Store that provides the secret — validated to resolve, be an
   * Adapter/Store, and be wired to the presenter (a checked graph edge). The
   * actual secret is never stored here. Absence on a call into a Portal whose
   * `auth ≠ none` warns (PORTAL_AUTH_UNMET), so credential loading is never
   * overlooked.
   */
  auth: z.object({ from: z.string(), note: z.string().optional() }).optional(),
  assertsGuarantees: z.array(GuaranteeSchema).optional(),
  /**
   * Declared entity invariants this step upholds, as "<type-id>.<invariant-id>"
   * references (type id optionally subsystem-qualified). The invariant-backing
   * rule resolves each against the entity's declared invariants
   * (UNKNOWN_INVARIANT_REF) and counts the step as the write-path assertion the
   * entity's write methods must carry (UNASSERTED_INVARIANT otherwise).
   */
  assertsInvariants: z.array(z.string()).optional(),

  // --- flow config (per type; validated by narrative-step-config) -----------
  condition: z.string().optional(),        // branch; loop (while/doWhile)
  onTrueStep: z.number().int().positive().optional(),  // branch (default: next step)
  onFalseStep: z.number().int().positive().optional(), // branch (required)
  on: z.string().optional(),               // switch: the dispatched value
  cases: z.array(SwitchCaseSchema).optional(),          // switch (required)
  defaultStep: z.number().int().positive().optional(),  // switch (default: next step)
  loopKind: LoopKindSchema.optional(),     // loop (default: forEach when `over`, else while)
  over: z.string().optional(),             // loop (forEach/for): iteration source
  endStep: z.number().int().positive().optional(),      // loop/try/parallel: last step of the body region
  catches: z.array(CatchClauseSchema).optional(),        // try; also a call's own catch edges
  finallyStep: z.number().int().positive().optional(),   // try: first step of the always-runs region
  branches: z.array(ParallelBranchSchema).optional(),    // parallel (required, >= 2 arms)
  toStep: z.number().int().positive().optional(),        // jump (required)
  /**
   * call/dispatch only: fire-and-forget — the call is issued and this
   * narrative CONTINUES without awaiting the result (no result is consumed
   * by later steps). Language/platform packs may gate it via unsupportedFlow.
   */
  detach: z.boolean().optional(),
  outcome: z.string().optional(),          // return: 'success' / 'not found' / …
  error: z.string().optional(),            // throw: the raised error
  /**
   * Any step type: the settings of its own component this step uses, by name
   * (SETTING_UNDECLARED when the component declares none of that name). A
   * citation keeps a declared setting from SETTING_UNUSED. Design.
   */
  settings: z.array(z.string().min(1)).optional(),
});

export type NarrativeStep = z.infer<typeof NarrativeStepSchema>;

// ---------------------------------------------------------------------------
// Level 4: Implementation Spec (implementations/*.yaml)
// ---------------------------------------------------------------------------

/**
 * The conformance dial — declared per method (or per spec as a
 * default). Absent = the component
 * stereotype's default (Portal → anchored, everything else → declared).
 * `declared` requires a declaration-tier anchor for each contract method in
 * the sourcePath file; `anchored` also accepts exact string-literal
 * occurrences (tool/route registrations); `off` skips method checks for
 * generated/vendored code (the sourcePath existence check always applies).
 */
export const ConformanceTierSchema = z.enum(['declared', 'anchored', 'off']);
export type ConformanceTier = z.infer<typeof ConformanceTierSchema>;

export const MethodImplementationSchema = z.object({
  name: MethodNameSchema, // Must match a method name in the L3 interface contract
  /**
   * The source file realizing THIS method when it is not the implementation's
   * sourcePath, such as a command whose body lives in its own file; the
   * implementation's sourcePath is the default. Relative to the root of the
   * project holding the spec (a chained subproject's own root).
   */
  sourcePath: z.string().optional(),
  narrative: z.array(NarrativeStepSchema).default([]), // Level 5 Narrative
  /**
   * Behavioral specification as prose — the narrative substitute of an
   * open method (one with neither steps nor declared calls). Subject to the INTENT_FLOOR check: non-trivial, and
   * failure behavior stated here or in the contract's guarantees.
   */
  intent: z.string().optional(),
  /** Conformance tier for THIS method (overrides the spec-level default). */
  conformance: ConformanceTierSchema.optional(),
  /**
   * The calls this method makes, when its narrative does not show them.
   *
   * The mirror of the contract's `invokedBy`: that declares the caller
   * OUTSIDE the modeled graph, this declares the callees INSIDE it. It lives
   * here and not on the L3 method because what a method CALLS is a property
   * of the realization — the absence of steps it stands in for is here, and two
   * implementations of one contract may reach different collaborators —
   * whereas an external caller is a fact about the contract's role that must
   * hold for every realization.
   *
   * Each entry names one target the way the debt register and a lint allow
   * name a unit: `<component>.<method>` (a `covers` entry is the same
   * spelling with the step number a declaration has no equivalent of). A
   * third vocabulary for "which method" would be the worse outcome.
   *
   * The narrative graph walk takes exactly these edges for a method with no
   * narrative, and NOTHING else: an undeclared collaborator is not reached,
   * so a method with no steps no longer vouches for everything the component
   * declares. Each entry gets the same target validation a `call` step gets
   * (the component resolves, the caller declares it, the method is on its
   * contract) AND the same code↔spec reading (call-conformance, both
   * directions): an entry asserts the same call a step does, minus the
   * position in the flow that check never reads, so it can no more buy
   * reachability without the code than a step can. Refused beside a non-empty
   * narrative, where the steps already say what is called and a second
   * spelling could only disagree.
   */
  calls: z.array(z.string().min(1)).optional(),
  /**
   * The code-level name realizing this contract method in the sourcePath
   * file, when it legitimately differs from the intent-language contract
   * name — e.g. a store's `put` realized by `saveSnapshot`.
   */
  symbol: z.string().optional(),
  /**
   * The exported binding a consumer imports to REACH this method, when the
   * realization is published as a value that COMPOSES it rather than exported
   * in its own right — a rule module publishes `callConformanceRule`, and the
   * method is the `check` inside it.
   *
   * `symbol` cannot say this: it names the code-level name REALIZING the
   * contract method — the function itself — so a file whose whole published
   * surface is the composing value publishes a name no contract mentions, and
   * the surface check reads an unpromised export where the design has a
   * promised one. Naming the handle here is what closes that gap.
   *
   * A declaration, never a waiver: a handle the method's own source file
   * does not actually export is reported (UNREALIZED_EXPORT_HANDLE) and
   * allows nothing, so the field can never become a free-text suppression.
   */
  exportedVia: z.string().optional(),
  /**
   * The settings this method uses, by name, when it has no narrative steps —
   * beside its calls, and like them refused beside a non-empty narrative, where
   * the steps say it (narrative step settings). Design.
   */
  settings: z.array(z.string().min(1)).optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
});

export type MethodImplementation = z.infer<typeof MethodImplementationSchema>;

/**
 * One `calls` entry read apart (declared_call): the component the reference
 * names and the method on it. Spelled `<component>.<method>` — the spelling
 * the conformance debt register and a lint allow name a unit with.
 */
export interface DeclaredCall {
  compId: string;
  methodName: string;
}

/**
 * method_implementation.parseCall — one `calls` entry split into the component
 * it names and the method on it, or null when it is not `<component>.<method>`.
 * Split at the LAST dot: a component id may be namespaced with `::` but never
 * holds a dot, and a method name is alphanumeric.
 */
export function parseDeclaredCall(ref: string): DeclaredCall | null {
  const at = ref.lastIndexOf('.');
  if (at <= 0 || at === ref.length - 1) return null;
  return { compId: ref.slice(0, at), methodName: ref.slice(at + 1) };
}

/** One call a method claims: a narrative `call` step (with its number), or a declared `calls` entry (no step). */
export interface CallClaim {
  /** The narrative step's number; absent on a declared call, which has no step to point at. */
  step?: number;
  component: string;
  method: string;
  /** A step marked detach: the method goes on without waiting for the call. Absent on a declared call. */
  detach?: boolean;
  /**
   * A call step that names catches of its own, or one inside the body of a try
   * step that names a catch — any enclosing one — so the design says an error the
   * call raises is caught there. The try's catch and finally regions are not its
   * body. Absent on a declared call.
   */
  caught?: boolean;
}

/**
 * The try steps of a narrative that catch, each with the steps of its BODY:
 * after the header, up to the first handler region (a catch's first step or the
 * finally step) or the try's endStep.
 */
function catchingBodies(narrative: readonly NarrativeStep[]): { from: number; to: number }[] {
  const bodies: { from: number; to: number }[] = [];
  for (const step of narrative) {
    if (step.type !== 'try' || step.endStep === undefined || !(step.catches?.length)) continue;
    const handlers = [...step.catches.map(c => c.step), ...(step.finallyStep !== undefined ? [step.finallyStep] : [])];
    bodies.push({ from: step.stepNumber + 1, to: Math.min(step.endStep, ...handlers.map(h => h - 1)) });
  }
  return bodies;
}

/**
 * method_implementation.callClaims — everything a method states it calls:
 * its narrative `call` steps, then its declared `calls`. Both are statements
 * and every rule judging what a method calls reads both. A `dispatch` step
 * names a capability routed through a runtime table, not a method, so it is
 * no claim; a declared reference that is not `<component>.<method>` names no
 * target (MALFORMED_DECLARED_CALL's finding).
 */
export function callClaims(method: Pick<MethodImplementation, 'narrative' | 'calls'>): CallClaim[] {
  const claims: CallClaim[] = [];
  const bodies = catchingBodies(method.narrative ?? []);
  for (const step of method.narrative ?? []) {
    if (step.type !== 'call' || !step.targetComponent || !step.targetMethod) continue;
    const caught = !!step.catches?.length || bodies.some(b => step.stepNumber >= b.from && step.stepNumber <= b.to);
    claims.push({
      step: step.stepNumber, component: step.targetComponent, method: step.targetMethod,
      ...(step.detach ? { detach: true } : {}),
      ...(caught ? { caught: true } : {}),
    });
  }
  for (const ref of method.calls ?? []) {
    const parsed = parseDeclaredCall(ref);
    if (parsed) claims.push({ component: parsed.compId, method: parsed.methodName });
  }
  return claims;
}

/**
 * method_implementation.statesCalls — whether the method states what it calls:
 * written narrative steps, or declared calls. Stated, its claims are binding —
 * the whole list; with neither, the method is open and every route the
 * component's dependsOn allows is open, never assumed.
 */
export function statesCalls(method: Pick<MethodImplementation, 'narrative' | 'calls'>): boolean {
  return (method.narrative ?? []).length > 0 || (method.calls?.length ?? 0) > 0;
}

/** How a finding points at a claim: its step, or the declared call. */
export function claimSite(claim: CallClaim): string {
  return claim.step !== undefined ? `step ${claim.step}` : 'a declared call';
}

export const ImplementationSpecSchema = z.object({
  id: SpecIdSchema,
  name: DisplayNameSchema,
  description: z.string(),
  contract: z.string(), // References L3 Interface id
  sourcePath: z.string().optional(), // Path to the concrete source code file (e.g. "src/storage/vfs.ts")
  /**
   * The committed integration-sim harness for this implementation (N:1
   * sharing allowed, like sourcePath — one subsystem sim may cover several
   * components). The integration-conformance rule proves the harness EXISTS
   * and its import graph WIRES the real modules (this component's and each
   * direct dependency's); whether it passes is CI's job. Declaring the first
   * simPath in a subsystem activates MISSING_INTEGRATION_SIM for that
   * subsystem's other complete non-leaf implementations.
   */
  simPath: z.string().optional(),
  /**
   * The hand-written binding modules (project-relative, N:1 sharing allowed)
   * through which this realization reaches another project's code: a typed
   * binding to a native library, a client stub declaring a producer's
   * functions and types. Code linkage, outside the approval like sourcePath.
   * Binding conformance compares each with the pinned snapshots of the
   * externals the component reaches, so a re-pin that renames, removes or
   * reshapes a name the binding still declares is reported.
   */
  bindings: z.array(z.string()).optional(),
  /**
   * The external systems this implementation's code reaches — each a catalogue
   * entry id, `<id>@<version>` when the entry lists versions (readReach reads
   * one): third-party, never the project's own code. The manifest line of the
   * realization, declared here rather than on the component because two
   * realizations of one contract reach different systems. Declaring one makes
   * this component's ownership tree the system's home in this project: its
   * tokens referenced anywhere outside it are flagged (EXTERNAL_LEAKAGE),
   * contract identifiers must stay intent-language (EXTERNAL_NAME_IN_CONTRACT),
   * and only data-layer stereotypes should reach one directly
   * (EXTERNAL_ON_LOGIC_COMPONENT). Never derived from narrative steps.
   */
  reaches: z.array(z.string().min(1)).optional(),
  /**
   * The parameter names THIS realization takes BEFORE the ones its contract
   * declares — a config object, a data root, the transport handles a portal is
   * handed. Supplied by whatever wires the component up, never by the caller
   * the contract describes, which is why they belong to the realization and
   * not to the contract: another realization of the same contract may hold
   * them as fields instead.
   *
   * Declared rather than guessed, because a leading parameter the contract
   * does not name is otherwise indistinguishable from one it named under a
   * different name — `seed(config)` realized as `bootstrapInstance(cfg)` reads
   * as a dropped parameter to anything that infers. A leading parameter this
   * list does not name is a finding (UNDECLARED_PARAM), and only a LEADING run
   * is dropped: one of these names appearing after the contract's own
   * parameters is not wiring, it is an argument in the middle of the caller's
   * list.
   */
  injectedParams: z.array(z.string()).optional(),
  /**
   * Portal-only code linkage: the router entry this Portal's own file exports.
   * Whatever process serves the Portal hands it its requests through this
   * entry, which replaces the retired listener mount's `via`. Route coverage
   * reads the routes out of it, and export conformance holds the file to it.
   * Outside the approval, like every linkage field.
   */
  router: z.string().min(1).optional(),
  /**
   * Code linkage: the name each setting of this implementation's component is
   * read under in code, by setting name (`{ databaseUrl: DATABASE_URL }`).
   * Outside the approval, like sourcePath; it belongs to this implementation
   * alone, and is never a citation (SETTING_UNUSED still counts it unused).
   */
  settingBindings: z.record(z.string(), z.string().min(1)).optional(),
  methods: z.array(MethodImplementationSchema).default([]).superRefine((methods, ctx) => {
    // `calls` is the NARRATIVE-LESS spelling of a call. A method that has a
    // narrative already says what it calls, in steps the flow rules check; a
    // second spelling beside them could only ever disagree with the first.
    methods.forEach((m, i) => {
      if (!m.calls?.length || m.narrative.length === 0) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [i, 'calls'],
        message: `Method "${m.name}" declares calls AND a narrative — \`calls\` says what a method calls when its narrative does not show it, and this one has ${m.narrative.length} step(s) that already do. Add the call step, or drop the declaration.`,
      });
    });
    // `settings` on the method is the narrative-less spelling of a citation,
    // exactly as `calls` is: beside steps it could only disagree with them.
    methods.forEach((m, i) => {
      if (!m.settings?.length || m.narrative.length === 0) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [i, 'settings'],
        message: `Method "${m.name}" declares settings AND a narrative — a method's own \`settings\` says which settings it uses when it has no steps, and this one has ${m.narrative.length} step(s): cite each setting on the step that uses it (a step's \`settings\`), or drop the declaration.`,
      });
    });
  }),
  /** Spec-level conformance tier default (each method may override). */
  conformance: ConformanceTierSchema.optional(),
  /** The rename trace (see PreviousIdsSchema). */
  previousIds: PreviousIdsSchema.optional(),
  /** Per-spec lint suppressions (see LintConfigSchema). */
  lint: LintConfigSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
  status: SpecStatusSchema.optional().default('complete'),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type ImplementationSpec = z.infer<typeof ImplementationSpecSchema>;

/**
 * The file a method is realized in: its own sourcePath, else the
 * implementation's sourcePath passed in, else none
 * (method_implementation.sourceFile).
 */
export function methodSourceFile(
  method: Pick<MethodImplementation, 'sourcePath'>,
  implementationSourcePath?: string,
): string | undefined {
  return method.sourcePath || implementationSourcePath || undefined;
}

/**
 * method_implementation.cognitiveScore — the cognitive weight of this
 * method's narrative: a branch, switch, loop or parallel step counts one plus
 * its nesting depth; each catch clause of a try counts the same (the try step
 * itself scores nothing on its own); each jump counts one, flat, regardless
 * of nesting. Nesting depth is the number of loop/try/parallel regions
 * (header step through its endStep) that STRICTLY contain the step — a step
 * at n is inside a region [a, b] when n > a and n <= b — so a flat sequence
 * of call and local steps scores zero however long it is.
 */
export function cognitiveScore(method: Pick<MethodImplementation, 'narrative'>): number {
  const steps = method.narrative ?? [];
  const regions = steps
    .filter((s) => (s.type === 'loop' || s.type === 'try' || s.type === 'parallel') && s.endStep !== undefined)
    .map((s) => ({ start: s.stepNumber, end: s.endStep as number }));
  const nestingDepthAt = (stepNumber: number): number =>
    regions.filter((r) => stepNumber > r.start && stepNumber <= r.end).length;

  let score = 0;
  for (const s of steps) {
    switch (s.type) {
      case 'branch':
      case 'switch':
      case 'loop':
      case 'parallel':
        score += 1 + nestingDepthAt(s.stepNumber);
        break;
      case 'try':
      case 'call':
        for (const c of s.catches ?? []) score += 1 + nestingDepthAt(c.step);
        break;
      case 'jump':
        score += 1;
        break;
      default:
        break;
    }
  }
  return score;
}

/**
 * method_implementation.complexityLevel — the band its cognitiveScore falls
 * in: linear (0), simple (1-4), moderate (5-9), complex (10-19) or severe (20
 * and above). The band, not the raw score, is what a threshold is configured
 * against.
 */
export function complexityLevel(method: Pick<MethodImplementation, 'narrative'>): string {
  const score = cognitiveScore(method);
  if (score >= 20) return 'severe';
  if (score >= 10) return 'complex';
  if (score >= 5) return 'moderate';
  if (score >= 1) return 'simple';
  return 'linear';
}

/**
 * Every source file an implementation names — its own sourcePath, then each
 * method's — deduplicated, in declaration order
 * (implementation_spec.sourceFiles). The simPath harness is not a source file
 * of the implementation and is never included.
 */
export function implementationSourceFiles(
  impl: Pick<ImplementationSpec, 'sourcePath'> & { methods?: ReadonlyArray<Pick<MethodImplementation, 'sourcePath'>> },
): string[] {
  const files: string[] = [];
  const add = (file: string | undefined): void => {
    if (file && !files.includes(file)) files.push(file);
  };
  add(impl.sourcePath);
  for (const method of impl.methods ?? []) add(method.sourcePath);
  return files;
}

// ---------------------------------------------------------------------------
// Types: entities and value objects (the data the components operate on).
// Defined once by their owner; referenced — never redefined — elsewhere.
// ---------------------------------------------------------------------------
/**
 * entity | value-object (data) | signature (a named function type: params and
 * returns, nothing else) | enum (a closed, ordered set of named values).
 */
export const TypeKindSchema = z.enum(['entity', 'value-object', 'signature', 'enum']);
export type TypeKind = z.infer<typeof TypeKindSchema>;

export const TypeFieldSchema = z.object({
  name: FieldNameSchema,
  // A type expression in the neutral grammar (src/models/type-grammar.ts): a
  // primitive, a named type ("billing.Invoice"), list/set/map, `T?`, a union
  // of named types. Stored canonical.
  type: z.string(),
  description: z.string().optional(),
  optional: z.boolean().default(false),
  /**
   * Identity marker for ERD / database schema derivation:
   * - 'primary' (PK)
   * - 'unique' (UK)
   * - 'foreign' (FK)
   */
  key: z.enum(['primary', 'unique', 'foreign']).optional(),
  /**
   * For foreign keys, the referenced type/table ID (e.g. "billing.Invoice")
   * and optionally field (e.g. "billing.Invoice.id").
   */
  references: z.string().optional(),
  /**
   * The field's rename trace: every name it held before, oldest first.
   * Written only by the rename-field tool, never rewritten; the design export
   * shows it as `formerly`, so a consumer holding the old name can follow it.
   */
  previousNames: PreviousNamesSchema.optional(),
  /**
   * On a kinded value-object: the values of the discriminator's enum whose
   * kinds carry this field; absent when every kind carries it
   * (KINDED_TYPE_INVALID).
   */
  when: z.array(z.string()).optional(),
});
export type TypeField = z.infer<typeof TypeFieldSchema>;

/**
 * A pure, self-contained method on an entity (no external collaborators) —
 * type_method. Like a contract method it may carry structured params, which
 * then DERIVE its shown signature (deriveMethodSignature), so the signature is
 * optional on disk when params are present. It takes no signatureFrom: it
 * reaches no component, so it has no edge to take one along.
 */
export const TypeMethodSchema = z.object({
  name: MethodNameSchema,
  signature: z.string().optional(),
  /** Structured parameters in the contract method's param shape — authoritative for type checking when present. */
  params: z.array(MethodParamSchema).optional(),
  returns: z.string(),
  description: z.string().optional(),
  /**
   * Source file realizing this method when it is not the type's own
   * sourcePath. A type's pure methods routinely live apart from its
   * declaration: the declaration is a struct or an interface, the methods are
   * free functions, and a language without methods-on-data has nowhere else
   * to put them.
   */
  sourcePath: z.string().optional(),
  /**
   * The code-level name realizing this method, when it legitimately differs
   * from the method name — e.g. `narrative_step.foreignFields` realized by
   * `narrativeStepForeignFields`, the free-function form a pure type method
   * takes in a language whose data carries no methods.
   */
  symbol: z.string().optional(),
});
/** A type method as a spec file holds it. */
export type StoredTypeMethod = z.infer<typeof TypeMethodSchema>;
/** A type method as the loader answers it: its signature always filled (derived from params, or the prose). */
export const ResolvedTypeMethodSchema = TypeMethodSchema.extend({
  signature: z.string(),
});
export type TypeMethod = z.infer<typeof ResolvedTypeMethodSchema>;

/** The stored type method with its requirement: a prose signature unless params derive one. */
export const StoredTypeMethodSchema = TypeMethodSchema.superRefine((method, ctx) => {
  if (method.params === undefined && method.signature === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['signature'], message: 'Required: a type method without params states a prose signature' });
  }
});

/**
 * A declared domain invariant on an entity — a property every write path must
 * uphold (e.g. "slug unique among siblings"). A DECLARATION, not a proof: the
 * invariant-backing rule checks that each write-effect method of the entity's
 * componentClass carries a narrative step asserting it (assertsInvariants) —
 * it never verifies the narrative actually enforces the property. It catches
 * "nobody considered this here", not incorrectness.
 */
export const InvariantSchema = z.object({
  /** Stable invariant id, unique within the entity (referenced as "<type-id>.<invariant-id>"). */
  id: SpecIdSchema,
  /** The property that must hold, stated precisely enough to test against. */
  description: z.string().min(1),
});
export type Invariant = z.infer<typeof InvariantSchema>;

/**
 * enum_value — one value of an enum type: its name, which is also the value as
 * data carries it, and an optional description. Ordered and unique by nameKey
 * within its enum (ENUM_MEMBERS); no ordinal and no separate wire value.
 */
export const EnumValueSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  /**
   * The value's spelling on this project's wire when it differs from its name;
   * two values of one enum spelled alike on the wire is WIRE_FORMAT_INVALID. Design.
   */
  wire: z.string().min(1).optional(),
});
export type EnumValue = z.infer<typeof EnumValueSchema>;

/** wire_bool_spellings — how the wire spells the two values of a bool named scalar. */
export const WireBoolSpellingsSchema = z.object({
  true: z.string(),
  false: z.string(),
});
export type WireBoolSpellings = z.infer<typeof WireBoolSpellingsSchema>;

/**
 * wire_format — how a named scalar travels on this project's own wire when that
 * differs from the primitive it holds. Only on a named scalar; what it may say
 * is judged by WIRE_FORMAT_INVALID (the schema reads the shape only). Design.
 */
export const WireFormatSchema = z.object({
  /** The primitive the wire carries: string, int, float or bool. Absent: the held primitive. */
  as: z.string().optional(),
  /** The format as readable text (YYYY-MM-DD). */
  grammar: z.string().optional(),
  /** The format as a regular expression; exported as the OpenAPI pattern. */
  regex: z.string().optional(),
  /** An IANA time zone; only on a named scalar holding date or datetime. */
  timeZone: z.string().optional(),
  /** How the wire spells true and false; only on a named scalar holding bool. */
  spellings: WireBoolSpellingsSchema.optional(),
  /** An open value's (holds any) encoding, any value of which it admits: msgpack, json, cbor. Only there, and required there. */
  format: z.string().optional(),
  /** One valid wire value, as the wire writes it. */
  example: z.string().optional(),
});
export type WireFormat = z.infer<typeof WireFormatSchema>;

export const TypeSpecSchema = z.object({
  kind: TypeKindSchema, // discriminator — entity | value-object | signature | enum
  id: SpecIdSchema,
  name: DisplayNameSchema,
  description: z.string().optional(),
  /** Authoring readiness, as on every other spec; outside the approval and no finding reads it. Absent: unstated. */
  status: z.enum(['draft', 'design', 'complete']).optional(),
  /** Owning subsystem id (entities). Omit for system-level shared value objects. */
  subsystem: z.string().optional(),
  /** Optional logical group ID to organize this type in subfolders. */
  group: z.string().optional(),
  fields: z.array(TypeFieldSchema).default([]),
  /** Pure intrinsic behaviour only — anything needing a collaborator belongs on a component. */
  methods: z.array(StoredTypeMethodSchema).default([]),
  /**
   * Linked Component ID if this system entity is implemented as a class Component
   * (e.g., a Store or Registry that owns this entity's lifecycle and methods).
   */
  componentClass: z.string().optional(),
  /**
   * Declared domain invariants on this entity (see InvariantSchema). Anchored
   * through componentClass: its write-effect contract methods must each carry
   * a narrative step asserting every declared invariant.
   */
  invariants: z.array(InvariantSchema).optional(),
  /**
   * The database ID this schema belongs to (marks it as a database table schema).
   */
  database: z.string().optional(),
  /**
   * The database table name for this schema (e.g., "users").
   */
  table: z.string().optional(),
  /**
   * If this type is a database table schema, the ID of the corresponding
   * logical system entity type it maps to.
   */
  linkedEntity: z.string().optional(),
  /**
   * The source file holding this type's declaration, and the default for
   * every method that names no sourcePath of its own. Relative to the root of
   * the project that holds the spec.
   *
   * Naming one turns the type into a CLAIM on code, judged exactly as an
   * implementation's sourcePath is: the file must resolve, and the
   * declaration must be anchored in it (UNREALIZED_TYPE). A type that names
   * none claims nothing and is never reported.
   */
  sourcePath: z.string().optional(),
  /**
   * The code-level name realizing this type's declaration, when it
   * legitimately differs from `name` — a type named "Invoice Line" declared
   * as `InvoiceLine`.
   */
  symbol: z.string().optional(),
  /** The rename trace (see PreviousIdsSchema): ids this type held within its owner. */
  previousIds: PreviousIdsSchema.optional(),
  /** Per-spec lint suppressions (see LintConfigSchema). */
  lint: LintConfigSchema.optional(),
  /** Opaque pack/tool extension data (see ExtDataSchema) — preserved verbatim. */
  ext: ExtDataSchema.optional(),
  /**
   * A signature's parameters, in the contract method's param shape; only on
   * kind signature (SIGNATURE_TYPE_MEMBERS otherwise).
   */
  params: z.array(MethodParamSchema).optional(),
  /** A signature's one output type; required on kind signature and only there (SIGNATURE_TYPE_MEMBERS). */
  returns: z.string().optional(),
  /**
   * An enum's values, in declared order (the order is part of the design),
   * unique by nameKey; required and non-empty on kind enum and only there
   * (ENUM_MEMBERS).
   */
  values: z.array(EnumValueSchema).optional(),
  /**
   * A named scalar's one primitive (string, int, float, bool, bytes, date,
   * datetime or duration), in place of fields: a value-object that is a
   * newtype or type alias in every language. Read as a type position (the
   * grammar's `holds` position); only on a value-object and never beside
   * fields (NAMED_SCALAR_MEMBERS).
   */
  holds: z.string().optional(),
  /**
   * Makes a value-object kinded: names one of its own fields, whose type is an
   * enum, as its kind; the fields that name a value in `when` are carried by
   * that kind only. Never beside holds (KINDED_TYPE_INVALID).
   */
  discriminator: z.string().optional(),
  /**
   * A named scalar's representation on this project's own wire where it
   * differs from what it holds (see WireFormatSchema). Design; it joins the
   * type's shape digest on a published surface.
   */
  wire: WireFormatSchema.optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
/** A type as a spec file holds it: each method in its stored form. */
export type StoredTypeSpec = z.infer<typeof TypeSpecSchema>;
/** A type as the loader answers it: every method's signature filled. */
export const ResolvedTypeSpecSchema = TypeSpecSchema.extend({
  methods: z.array(ResolvedTypeMethodSchema).default([]),
});
export type TypeSpec = z.infer<typeof ResolvedTypeSpecSchema>;

/**
 * type_spec.derivedSignature — a signature type's shown text, `(a: T, b?: U): R`,
 * derived from its params and returns the way a method's is, without a name;
 * undefined on an entity or a value-object.
 */
export function deriveTypeSignature(type: Pick<StoredTypeSpec, 'kind' | 'params' | 'returns'>): string | undefined {
  if (type.kind !== 'signature') return undefined;
  return `(${(type.params ?? []).map(paramText).join(', ')}): ${type.returns ?? 'unknown'}`;
}

/** A type method's stored form: a method with params stores the text they derive; a prose method as it is. */
export function storedTypeMethod<M extends StoredTypeMethod>(method: M): StoredTypeMethod {
  const derived = deriveMethodSignature(method);
  return derived === undefined ? method : { ...method, signature: derived };
}

/**
 * Every source file a type names — its own sourcePath, then each method's —
 * deduplicated, in declaration order (type_spec.sourceFiles).
 */
export function typeSourceFiles(
  type: Pick<TypeSpec, 'sourcePath'> & { methods?: ReadonlyArray<Pick<TypeMethod, 'sourcePath'>> },
): string[] {
  const files: string[] = [];
  const add = (file: string | undefined): void => {
    if (file && !files.includes(file)) files.push(file);
  };
  add(type.sourcePath);
  for (const method of type.methods ?? []) add(method.sourcePath);
  return files;
}

// ---------------------------------------------------------------------------
// The design view — a spec as the approval sees it
//
// Code linkage says WHERE or HOW a design is realized in code, never WHAT the
// design is: pointing a spec at the file that realizes it must not reopen the
// human approval. Readiness — a spec's `status`, draft, design or complete —
// says how far AUTHORING is, never what the design says either: promoting a
// spec to complete must not reopen it. One table names every field of the
// kinds that carry either, in or out, and the projections below drop exactly
// the `linkage` and `readiness` halves (with the volatile timestamps). Both
// the gate identity (state_hash.ownDesign) and the per-spec approval digests
// read it, so the two can never disagree about what is design.
//
// A test classifies EVERY schema field against this table, so a new field
// cannot slip into (or out of) the approval silently: it must be placed.
// ---------------------------------------------------------------------------

/** Each schema's fields, split into the design (approved), the code linkage and the readiness (neither approved). */
export const DESIGN_VIEW_FIELDS = {
  implementation: {
    linkage: ['sourcePath', 'simPath', 'bindings', 'router', 'injectedParams', 'settingBindings', 'conformance', 'createdAt', 'updatedAt'],
    readiness: ['status'],
    design: ['id', 'name', 'description', 'contract', 'reaches', 'methods', 'previousIds', 'lint', 'ext'],
  },
  implementationMethod: {
    linkage: ['sourcePath', 'symbol', 'exportedVia', 'conformance'],
    readiness: [],
    design: ['name', 'narrative', 'intent', 'calls', 'settings', 'ext'],
  },
  type: {
    linkage: ['sourcePath', 'symbol', 'createdAt', 'updatedAt'],
    readiness: ['status'],
    design: [
      'kind', 'id', 'name', 'description', 'subsystem', 'group', 'fields', 'methods', 'componentClass', 'invariants',
      'database', 'table', 'linkedEntity', 'previousIds', 'lint', 'ext', 'params', 'returns', 'values', 'holds', 'discriminator',
      'wire',
    ],
  },
  typeMethod: {
    linkage: ['sourcePath', 'symbol'],
    readiness: [],
    design: ['name', 'signature', 'params', 'returns', 'description'],
  },
  component: {
    linkage: ['externalLinks', 'createdAt', 'updatedAt'],
    readiness: ['status'],
    design: [
      'id', 'name', 'description', 'subsystem', 'group', 'componentType', 'owns', 'dependsOn', 'transport', 'abi', 'invokedBy',
      'basePath', 'auth', 'dispatch', 'durability', 'dependencyClass', 'emits', 'subscribesTo', 'patterns', 'variant',
      'abstract', 'previousIds', 'guards', 'errors', 'settings', 'lint', 'ext',
    ],
  },
  subsystem: {
    linkage: ['createdAt', 'updatedAt'],
    readiness: ['status'],
    design: [
      'id', 'name', 'description', 'group', 'parentSystem', 'publicInterfaces', 'lifecycle', 'profile', 'projectPath',
      'targetLanguage', 'trustedLinks', 'designDepth', 'lint', 'ext',
    ],
  },
  interface: {
    linkage: ['createdAt', 'updatedAt'],
    readiness: ['status'],
    design: ['id', 'name', 'description', 'component', 'methods', 'previousIds', 'lint', 'ext', 'implements', 'omits'],
  },
  lintAllow: {
    linkage: ['evidence'],
    readiness: [],
    design: ['code', 'at', 'covers', 'while', 'reason'],
  },
} as const;

/**
 * lint_allow.designView — this allow as the approval sees it: its evidence
 * left out (what was measured is not what was decided), code, at, covers,
 * while and reason kept. Pure.
 */
export function lintAllowDesignView<T>(allow: T): T {
  return withoutFields(allow, DESIGN_VIEW_FIELDS.lintAllow.linkage);
}

/** A view whose `lint.allow` entries are read through lintAllowDesignView; anything malformed passes through. */
function withLintDesignView<T>(view: T): T {
  const lint = (view as { lint?: unknown }).lint;
  if (!lint || typeof lint !== 'object' || Array.isArray(lint)) return view;
  const allow = (lint as { allow?: unknown }).allow;
  if (!Array.isArray(allow)) return view;
  return { ...view, lint: { ...lint, allow: allow.map(lintAllowDesignView) } };
}

/** What the approval leaves out of one kind's top level: its linkage and its readiness. */
function outOfApproval(kind: keyof typeof DESIGN_VIEW_FIELDS): readonly string[] {
  return [...DESIGN_VIEW_FIELDS[kind].linkage, ...DESIGN_VIEW_FIELDS[kind].readiness];
}

/** A copy of an object without the named keys; anything that is not a plain object passes through. */
function withoutFields<T>(value: T, fields: readonly string[]): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (!fields.includes(key)) out[key] = field;
  }
  return out as T;
}

/** Each element of an array field projected; an absent or malformed field stays as it is. */
function eachOf<T>(items: T, project: (item: unknown) => unknown): T {
  return (Array.isArray(items) ? items.map(project) : items) as T;
}

/**
 * implementation_spec.designView — this implementation as the approval sees it:
 * its own sourcePath, simPath, injectedParams and conformance tier, each
 * method's sourcePath, symbol, exportedVia and conformance tier, and the
 * readiness (status) and the timestamps left out. Everything else — the
 * contract, reaches, each method's narrative, intent and
 * calls, the rename trace, lint, ext — stays. Pure: a sourcePath added, moved
 * or removed, or a status promoted, never changes it. Reads a stored (raw)
 * spec as readily as a loaded one.
 */
export function implementationDesignView<T extends object>(impl: T): T {
  const view = withoutFields(impl, outOfApproval('implementation')) as Record<string, unknown>;
  if ('methods' in view) view.methods = eachOf(view.methods, (m) => withoutFields(m, DESIGN_VIEW_FIELDS.implementationMethod.linkage));
  return withLintDesignView(view) as T;
}

/**
 * implementation_spec.externalReaches — every reach this implementation
 * declares, read, in declared order; empty when it declares none. Pure.
 */
export function implementationReaches(impl: Pick<ImplementationSpec, 'reaches'>): ExternalReach[] {
  return (impl.reaches ?? []).map(readReach);
}

/**
 * type_spec.designView — this type as the approval sees it: its own sourcePath
 * and symbol, each method's sourcePath and symbol, and the timestamps left
 * out; its fields, methods' signatures and descriptions, invariants, values,
 * holds, rename trace, lint and ext stay. Pure.
 */
export function typeDesignView<T extends object>(type: T): T {
  const view = withoutFields(type, outOfApproval('type')) as Record<string, unknown>;
  if ('methods' in view) view.methods = eachOf(view.methods, (m) => withoutFields(m, DESIGN_VIEW_FIELDS.typeMethod.linkage));
  return withLintDesignView(view) as T;
}

/**
 * component_spec.designView — this component as the approval sees it: its
 * externalLinks, its readiness (status) and the timestamps left out; every
 * other field stays,
 * including transport, abi and invokedBy. Pure. It reads a stored (raw) file
 * as readily as a loaded spec.
 */
export function componentDesignView<T extends object>(component: T): T {
  return withLintDesignView(withoutFields(component, outOfApproval('component')));
}

/**
 * subsystem_spec.designView — this subsystem as the approval sees it: its
 * readiness (status) and the timestamps left out; every other field stays.
 * Pure, and reads a stored (raw) spec as readily as a loaded one.
 */
export function subsystemDesignView<T extends object>(subsystem: T): T {
  return withLintDesignView(withoutFields(subsystem, outOfApproval('subsystem')));
}

/**
 * `raw` without the keys `parsed` (its schema's reading) no longer carries —
 * exactly the keys unknownKeysIn names, followed the same way. Builds a copy;
 * `raw` is untouched.
 */
function withoutUnknownKeys(raw: unknown, parsed: unknown): unknown {
  if (Array.isArray(raw)) {
    if (!Array.isArray(parsed) || parsed.length !== raw.length) return raw;
    return raw.map((item, i) => withoutUnknownKeys(item, parsed[i]));
  }
  if (!raw || typeof raw !== 'object' || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key in (parsed as Record<string, unknown>)) out[key] = withoutUnknownKeys(value, (parsed as Record<string, unknown>)[key]);
  }
  return out;
}

/** The schema each spec kind with a design view is read with. */
const SCHEMA_OF_KIND = {
  implementation: ImplementationSpecSchema,
  type: TypeSpecSchema,
  component: ComponentSpecSchema,
  subsystem: SubsystemSpecSchema,
  interface: InterfaceSpecSchema,
} as const;

/**
 * A stored spec document as the loader reads it: every key its kind's schema
 * reads, and none it drops. A dropped key (UNKNOWN_SPEC_KEY, or a tolerated
 * one like schemaVersion) means nothing to the loaded tree, so the gate
 * identity, which digests the loaded specs, never sees it — and the per-spec
 * approval digests, which read the stored file, must not either, or `status`
 * and `lock-check` disagree over an edit that changed no design. Nothing is added — no schema default — so a document holding only known
 * keys comes back as it is. A document its schema refuses comes back as it is.
 */
export function asSchemaReads(kind: keyof typeof SCHEMA_OF_KIND, doc: Record<string, unknown>): Record<string, unknown> {
  const parsed = SCHEMA_OF_KIND[kind].safeParse(doc);
  if (!parsed.success) return doc;
  return withoutUnknownKeys(doc, parsed.data) as Record<string, unknown>;
}

/**
 * interface_spec.designView — this contract as the approval sees it: its
 * readiness (status) and the timestamps left out; every other field stays,
 * the methods, endpoints and findings included. A method naming a
 * signatureFrom is read as authored: the params, returns and signature text
 * its source supplies are left out (the source's design, digested where the
 * source is), so a producer read live never moves this approval through them;
 * its signatureFrom stays, and so does the effect in force, an inherited one
 * included (its callers are judged by it), without the loader's mark. Its implements is read in one
 * canonical form, so a re-save that writes the same entries differently never
 * moves the approval: a one-entry list reads as that entry's plain string and an
 * empty list as absent (the form an approval recorded over a string survives a
 * save in). Pure, and reads a stored (raw) spec as readily as a loaded one.
 */
export function interfaceDesignView<T extends object>(contract: T): T {
  let view = withLintDesignView(withoutFields(withoutInheritedMarks(contract), outOfApproval('interface'))) as T & { methods?: unknown; implements?: unknown };
  if (Array.isArray(view.implements)) {
    const entries = view.implements;
    const { implements: _stated, ...rest } = view;
    view = (entries.length === 0 ? rest : { ...rest, implements: entries.length === 1 ? entries[0] : entries }) as typeof view;
  }
  if (!Array.isArray(view.methods)) return view;
  return { ...view, methods: eachOf(view.methods, asAuthored) } as T;
}

/** A contract method as its author wrote it: a sourced method without what its source supplies. */
function asAuthored(method: unknown): unknown {
  if (!method || typeof method !== 'object' || (method as { signatureFrom?: unknown }).signatureFrom === undefined) return method;
  return withoutFields(method, ['params', 'returns', 'signature']);
}

/**
 * component_spec.entryFor — the declaration a method of this component has:
 * the method's own invokedBy when it declares one, else the component's, with
 * a verb's scope taking precedence over its Portal's entry. A non-Portal
 * passes on only a runtime declaration (an entry there is
 * ENTRY_ON_NON_PORTAL, and reaches nothing). Pure.
 */
export function componentEntryFor(
  component: Pick<ComponentSpec, 'componentType' | 'invokedBy'>,
  method?: DeclaredInvocation,
): DeclaredInvocation | undefined {
  const own = component.componentType === 'Portal' || component.invokedBy?.kind === 'runtime' ? component.invokedBy : undefined;
  if (method) {
    if (method.kind === 'entry' && own?.kind === 'entry') {
      const scope = method.scope ?? own.scope;
      return { ...own, ...method, ...(scope !== undefined ? { scope } : {}) };
    }
    return method;
  }
  return own;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** The kinds of stored document that can hold a wairon 5 form (v5FormsIn). */
export type V5FormHolder = 'system' | 'subsystem' | 'component' | 'interface';

/**
 * An L0 export entry's public name: `as`. The wairon 5 `id` is a form the
 * loader refuses (v5FormsIn).
 */
export function l0ExportName(entry: { as?: string; id?: string }): string | undefined {
  return entry.as;
}

/**
 * An L0 export entry's source subsystem: `from`. The wairon 5 `subsystem` is a
 * form the loader refuses, as it refuses `id`.
 */
export function l0ExportFrom(entry: { from?: string; subsystem?: string }): string | undefined {
  return entry.from;
}

/** The component types wairon 5 had and wairon 6 does not, with what replaces each. */
const RETIRED_COMPONENT_TYPES: Readonly<Record<string, string>> = {
  Specialist: 'an Orchestrator with a `dependencyClass` (pure, read, or none for a workflow)',
  Gateway: 'a Portal with `variant: gateway`',
};

/**
 * The wairon 5 forms one stored spec document holds, each as a sentence that
 * names the form and what wairon 6 reads instead. The core reads only the
 * running major's forms: the loader refuses a document holding a wairon 5 form
 * with these sentences. Pure over the document.
 */
export function v5FormsIn(holder: V5FormHolder, doc: Record<string, unknown>): string[] {
  const found: string[] = [];
  if (holder === 'component') {
    if ('portalType' in doc) found.push('`portalType` is a wairon 5 form; wairon 6 reads `transport`');
    if ('mounts' in doc) {
      found.push('`mounts` (a listener\'s mounts) is a wairon 5 form; wairon 6 reads the Portal\'s `invokedBy` entry and the implementation\'s `router`');
    }
    const type = doc.componentType;
    if (typeof type === 'string' && Object.prototype.hasOwnProperty.call(RETIRED_COMPONENT_TYPES, type)) {
      found.push(`\`componentType: ${type}\` is a wairon 5 form; wairon 6 reads ${RETIRED_COMPONENT_TYPES[type]}`);
    }
    return found;
  }
  if (holder === 'interface') {
    const kinds = new Set<string>();
    for (const method of Array.isArray(doc.methods) ? doc.methods : []) {
      const invokedBy = isRecord(method) ? method.invokedBy : undefined;
      if (isRecord(invokedBy) && typeof invokedBy.kind === 'string' && RETIRED_INVOCATION_KINDS.has(invokedBy.kind)) kinds.add(invokedBy.kind);
    }
    if (kinds.has('external')) found.push('`invokedBy: { kind: external }` is a wairon 5 form; wairon 6 reads `kind: entry` on a Portal\'s verb (or `kind: runtime`)');
    if (kinds.has('sibling-subsystem')) found.push('`invokedBy: { kind: sibling-subsystem }` is a wairon 5 form; wairon 6 models the caller with a `call` step (or reads `kind: runtime`)');
    return found;
  }
  if (holder === 'subsystem' && typeof doc.projectPath === 'string' && doc.projectPath.trim() !== '') {
    found.push('`projectPath` (a legacy L1 mount) is a wairon 5 form; wairon 6 declares the member under `members` in .wai/project.yaml');
  }
  const entries = Array.isArray(doc.publicInterfaces) ? doc.publicInterfaces : [];
  if (entries.some((entry) => isRecord(entry) && entry.type !== undefined)) {
    found.push('an export entry\'s `type` is a wairon 5 form; wairon 6 derives the export kind from the backing Portal\'s transport');
  }
  if (holder === 'system') {
    if (entries.some((entry) => isRecord(entry) && entry.id !== undefined)) {
      found.push('an L0 export entry\'s `id` is a wairon 5 form; wairon 6 reads `as`');
    }
    if (entries.some((entry) => isRecord(entry) && entry.subsystem !== undefined)) {
      found.push('an L0 export entry\'s `subsystem` is a wairon 5 form; wairon 6 reads `from`');
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Surface snapshots — the portable, contract-grade public-surface artifact
// (Public Surface Exchange). One format, three origins: generated (own
// parent/child family), exchanged (another wairon project), authored (an
// external 3rd-party system, hand-declared or imported from OpenAPI).
// ---------------------------------------------------------------------------

export const SurfaceOriginSchema = z.enum(['generated', 'exchanged', 'authored']);
export type SurfaceOrigin = z.infer<typeof SurfaceOriginSchema>;

/** A self-contained type definition embedded in a snapshot (closure member). */
export const SurfaceTypeDefSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string().default('value-object'),
  fields: z.array(z.object({
    name: z.string(),
    type: z.string(),
    description: z.string().optional(),
    optional: z.boolean().optional(),
    /**
     * The field's rename trace as the producer recorded it (previousNames), so
     * a consumer pinned to a former field name reads a rename, never an
     * anonymous shape change. Provenance: it enters no digest.
     */
    formerly: z.array(z.string()).optional(),
    /** On a kinded type: the kinds that carry this field; absent when every kind does. Digested. */
    when: z.array(z.string()).optional(),
  })).default([]),
  /** A signature's parameters (name, type, optional, description, rename trace) in declared order; only on kind signature. */
  params: z.array(z.object({
    name: z.string(),
    type: z.string(),
    description: z.string().optional(),
    optional: z.boolean().optional(),
    formerly: z.array(z.string()).optional(),
  })).optional(),
  /** A signature's one output type; only on kind signature. */
  returns: z.string().optional(),
  /** An enum's values in declared order; only on kind enum. */
  values: z.array(EnumValueSchema).optional(),
  /** A named scalar's one primitive, in place of fields; only on a value-object that declares it. */
  holds: z.string().optional(),
  /** A kinded value-object's discriminator field. */
  discriminator: z.string().optional(),
  /**
   * A named scalar's wire format as the producer declares it; shape, so it
   * enters the type's digest. An enum's wire spellings travel on its values.
   */
  wire: WireFormatSchema.optional(),
  /**
   * The type's own methods (its checked constructors, its pure operations),
   * each with its signature, params and returns, so a binding written against
   * the pin knows them. Carried, never digested: a pin taken before they were
   * carried lacks them and reads as stale (re-pin), never as incompatible.
   */
  methods: z.array(z.object({
    name: z.string(),
    signature: z.string(),
    params: z.array(z.object({ name: z.string(), type: z.string(), description: z.string().optional(), optional: z.boolean().optional() })).optional(),
    returns: z.string(),
    description: z.string().optional(),
  })).optional(),
  /**
   * The type's rename trace as the producer recorded it (previousIds), so a
   * consumer pinned to a former name reads a rename rather than a removal.
   * Provenance, never signature: it enters no digest. Absent when never renamed.
   */
  formerly: z.array(z.string()).optional(),
});
export type SurfaceTypeDef = z.infer<typeof SurfaceTypeDefSchema>;

/** A type the producer exports by name (a typeDef export); its definition is in the type closure. */
export const SurfaceTypeExportSchema = z.object({
  /** The type's public name in the producer's export table. */
  id: z.string(),
  /** The id of the type's definition in the snapshot's type closure. */
  type: z.string(),
  /** Exposure level from the L0 entry. */
  audience: z.string().default('instance'),
});
export type SurfaceTypeExport = z.infer<typeof SurfaceTypeExportSchema>;

/**
 * surface_guard — one guard of a surface contract entry's request pipeline,
 * projected from the backing Portal's guards: which verbs it runs for, the
 * scheme it authenticates by, and its method's failure type and values. A
 * carried fact, never digested itself.
 */
export const SurfaceGuardSchema = z.object({
  /** The guard component's local name in the producing project (informational). */
  component: z.string(),
  /** The method on the guard's contract that runs for each request. */
  method: z.string(),
  /** The scheme the guard authenticates by, when it authenticates. */
  auth: PortalAuthSchema.optional(),
  /** The entry's verbs (or capabilities) it runs for, narrowed to the entry's interface; absent, every one. */
  verbs: z.array(z.string()).optional(),
  /** The guard method's failure values in declared order; absent with no failure type, or a foreign one. */
  failures: z.array(z.string()).optional(),
  /** The guard method's failure type E: an own canonical type reference, or a foreign reference as carried. */
  failureType: z.string().optional(),
  /** For a failure type a declared external owns: the producer's project id. */
  failureProducer: z.string().optional(),
});
export type SurfaceGuard = z.infer<typeof SurfaceGuardSchema>;

/**
 * surface_capability — one dispatch capability of a generic dispatch Portal's
 * surface entry: the failure type and values of the method its binding
 * targets, and the verbs that dispatch it. A carried fact, never digested itself.
 */
export const SurfaceCapabilitySchema = z.object({
  /** The capability name, as the entry's dispatch table spells it. */
  capability: z.string(),
  /** The failure type E of the method the binding targets: an own canonical reference, or a foreign one as carried. */
  failureType: z.string().optional(),
  /** That failure type's values in declared order; absent with failureType, or for a foreign type. */
  failures: z.array(z.string()).optional(),
  /** The entry's verbs whose narratives dispatch it; absent, every verb counts. */
  dispatchedBy: z.array(z.string()).optional(),
  /** For a failure type a declared external owns: the producer's project id. */
  failureProducer: z.string().optional(),
});
export type SurfaceCapability = z.infer<typeof SurfaceCapabilitySchema>;

/** One exported interface at CONTRACT grade — full methods + dispatch table. */
export const SurfaceContractEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Exposure level of the L0 entry (see SurfaceAudienceSchema). */
  audience: z.string().default('instance'),
  /** Export kind: REST, GraphQL, MessageBus, RPC, or Custom — derived from the backing Portal's transport. */
  type: z.string().default('Custom'),
  /** Local name of the backing Portal in the producing project. */
  component: z.string(),
  /**
   * Full contract methods (params, returns, guarantees, effect, endpoint),
   * resolved: a snapshot names no producer-internal source. A renamed method
   * carries its former names as `formerly` (provenance, outside every digest).
   */
  methods: z.array(ResolvedMethodSignatureSchema.extend({ formerly: z.array(z.string()).optional() })).default([]),
  /** The backing portal's capability dispatch table, when generic-dispatch. */
  dispatch: z.array(DispatchBindingSchema).optional(),
  details: z.string().default(''),
  version: z.string().optional(),
  stability: z.string().optional(),
  /** Projected copy of the backing Portal's auth (see PortalAuthSchema) — the codec
   *  emits it as OpenAPI securitySchemes/security. */
  auth: PortalAuthSchema.optional(),
  /** The backing Portal's basePath — joined before every endpoint path of the per-portal OpenAPI document. */
  basePath: z.string().optional(),
  /** Stereotype of the backing component; absent on snapshots written before exports carried it. */
  componentType: z.string().optional(),
  /** The L3 interface the export narrows to, when it narrows. */
  interface: z.string().optional(),
  /**
   * The rename trace behind the entry's public name: the former public names
   * the producer's rename trace (the narrowed interface's, else the backing
   * component's previousIds) records. Carried into the pin snapshot and the
   * surface export so a consumer can follow a rename instead of reading a
   * delete plus an add. Provenance, never signature: it enters neither
   * memberDigest nor contentDigest. Absent when never renamed.
   */
  formerly: z.array(z.string()).optional(),
  /**
   * The backing Portal's transport: a consumer tells a library (InProcess,
   * called directly) from a network or local surface by it. Absent on
   * snapshots written before it was carried, read then as the derived kind.
   */
  transport: z.string().optional(),
  /** The backing InProcess Portal's abi, when it declares one. */
  abi: z.string().optional(),
  /** The entry's export role, call (the default) or implement. */
  role: z.string().optional(),
  /**
   * On a PINNED snapshot only: the method names an earlier pin of this entry
   * held that the producer has since removed (gone, and in no method's
   * `formerly`), carried forward while they stay absent — so a binding still
   * declaring a removed verb is told so. Provenance: no digest, no carried
   * fact and no drift comparison reads it; a fresh projection never has it.
   */
  retired: z.array(z.string()).optional(),
  /**
   * Per verb (or dispatch capability), the schemes of the backing Portal's
   * authenticating guards that run for it, in pipeline order; a verb absent
   * from the map is secured by the entry's auth. A carried fact, never digested.
   */
  verbSecurity: z.record(z.string(), z.array(PortalAuthSchema)).optional(),
  /** The backing Portal's failure mapping. A carried fact, never digested. */
  errors: z.array(ErrorMappingSchema).optional(),
  /** The backing Portal's request pipeline, in pipeline order. A carried fact, never digested. */
  guards: z.array(SurfaceGuardSchema).optional(),
  /** For a generic dispatch Portal, one entry per capability. A carried fact, never digested. */
  capabilities: z.array(SurfaceCapabilitySchema).optional(),
});
export type SurfaceContractEntry = z.infer<typeof SurfaceContractEntrySchema>;

/**
 * surface_unresolved_export — a public name the producer's L0 still declares
 * but no longer resolves, carried so a consumer that used it is told why it is
 * gone and where the source's rename trace leads. Provenance, never contract.
 */
export const SurfaceUnresolvedExportSchema = z.object({
  /** The public name the entry declares. */
  id: z.string(),
  /** Where it re-exports from: the `from` the entry names. */
  source: z.string(),
  /** The name the source's rename trace carries the item to, when it records one. */
  renamedTo: z.string().optional(),
});
export type SurfaceUnresolvedExport = z.infer<typeof SurfaceUnresolvedExportSchema>;

export const SurfaceSnapshotSchema = z.object({
  /** Producing project/system name — the snapshot's resolution identity. */
  projectName: z.string(),
  origin: SurfaceOriginSchema,
  /** Producing spec tree's StateId at generation time (wairon-produced snapshots). */
  stateId: z.string().optional(),
  /** Contract version for authored/3rd-party surfaces without a StateId. */
  version: z.string().optional(),
  generatedAt: z.string(),
  interfaces: z.array(SurfaceContractEntrySchema).default([]),
  /** Transitive type closure of every exported signature and exported type — self-contained. */
  types: z.array(SurfaceTypeDefSchema).default([]),
  /** The producing project's effective id, beside the display-oriented projectName. */
  projectId: z.string().optional(),
  /** The types the producer exports by name, listed apart from the contract entries. */
  exportedTypes: z.array(SurfaceTypeExportSchema).optional(),
  /**
   * The audience ceiling the producer's export table was filtered to: project
   * for a snapshot pinned from the family, instance for one pinned through
   * source.path; absent on surfaces written before externals and on imports.
   */
  audience: z.string().optional(),
  /**
   * The producer's targetLanguage (L0), lowercased: what a consumer in another
   * language judges a native-ABI library call against. Absent when the
   * producer declares none, or on snapshots written before it was carried.
   */
  targetLanguage: z.string().optional(),
  /**
   * The public names the producer's L0 declares that no longer resolve (a
   * named re-export whose source dropped or renamed the item), with the
   * source's rename trace when it has one. Provenance, outside every digest;
   * absent when every entry resolves.
   */
  unresolvedExports: z.array(SurfaceUnresolvedExportSchema).optional(),
});
export type SurfaceSnapshot = z.infer<typeof SurfaceSnapshotSchema>;

// ---------------------------------------------------------------------------
// Build inputs (.wai/inputs.lock.yaml + .wai/externals/<alias>.yaml)
// ---------------------------------------------------------------------------

/**
 * external_lock_entry — what `wairon externals pin` recorded for one alias:
 * the producer, the snapshot, its content digest, and the digest of every
 * member the consumer's references use (public name → member → sha256:…).
 */
export const ExternalLockEntrySchema = z.object({
  project: z.string(),
  snapshot: z.string(),
  digest: z.string(),
  used: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  /** The producer's commit at pin time (stage 8): provenance, never compared by a verdict. */
  commit: z.string().optional(),
  /** external | member | parent (stage 8); absent reads as external. */
  role: z.string().optional(),
  /** The producer's stage the pin was taken from, for a staged external only. */
  stage: z.string().optional(),
  /** The number of the version a git-less producer's stage held at pin time (StageVersion.number); a git producer's version is its commit. */
  version: z.number().int().optional(),
});
export type ExternalLockEntry = z.infer<typeof ExternalLockEntrySchema>;

/**
 * locked_pack — one selected pack as the inputs lock records it (keyed by pack
 * name): what the selection resolved to when `wairon pack sync` or `wairon
 * lock` last recorded it. A build input, never part of the approval: when the
 * pack loaded now digests differently, the build owes a sync (InputDebtKind
 * pack), and the approval holds.
 */
export const LockedPackSchema = z.object({
  /** The version the selection declares in .wai/project.yaml, as written. */
  declared: z.string().optional(),
  /** The version the selection resolved to, from the pack's manifest. */
  resolved: z.string().optional(),
  /** Where it was resolved from: the bundled path, the source URL, or `installed`. */
  source: z.string().optional(),
  /** The pack's doctrine digest (approval_identity.packContents). */
  digest: z.string(),
});
export type LockedPack = z.infer<typeof LockedPackSchema>;

/**
 * inputs_lock — the content of .wai/inputs.lock.yaml: the project's build
 * inputs from outside its own files, recorded mechanically and judged beside
 * the approval, never part of it. `externals` holds one entry per pinned
 * producer (a hosted or git external, a referenced git or hosted member); a
 * path producer is read live and has no entry. `parent` holds a
 * non-contained part's pinned parent excerpt. `packs` records each extension
 * pack as resolved.
 */
export const InputsLockSchema = z.object({
  externals: z.record(z.string(), ExternalLockEntrySchema).default({}),
  parent: ExternalLockEntrySchema.optional(),
  packs: z.record(z.string(), LockedPackSchema).default({}),
});
export type InputsLock = z.infer<typeof InputsLockSchema>;

/** An external's lock entry without its provenance: the commit it was pinned at and, once externals pin stages, its stage and version. */
function withoutProvenance(entry: ExternalLockEntry): Record<string, unknown> {
  const { commit: _commit, stage: _stage, version: _version, ...rest } = entry;
  return rest;
}

/**
 * inputs_lock.releaseDigest — the inputs half of a release key: sha256 hex over
 * this inputs lock as canonical JSON (keys sorted at every depth, no
 * whitespace), with its provenance fields left out: each external's and the
 * parent's `commit` (and `stage` and `version`), and each pack's `source`.
 * Line endings, and a producer that moved or promoted without changing its
 * surface, never change it; a re-pin that changes a snapshot digest or the uses
 * does. Pure.
 */
export function releaseDigest(inputs: InputsLock): string {
  const read = InputsLockSchema.parse(inputs);
  const body = {
    externals: Object.fromEntries(Object.entries(read.externals).map(([alias, entry]) => [alias, withoutProvenance(entry)])),
    ...(read.parent !== undefined ? { parent: withoutProvenance(read.parent) } : {}),
    packs: Object.fromEntries(Object.entries(read.packs).map(([name, { source: _source, ...rest }]) => [name, rest])),
  };
  return createHash('sha256').update(canonicalize(body)).digest('hex');
}

/**
 * parent_excerpt — the pinned slice of a parent that a part opened alone is
 * judged against (stage 8): the parent's specs the part's files reference,
 * verbatim and canonical, closed over what judging them needs, plus the
 * governing configuration the parent judges its parts under. Stored in the
 * part's .wai/externals/<parent id>.yaml and named by its lock's `parent`.
 */
export const ParentExcerptSchema = z.object({
  /** The parent's project id at pin time; must equal the part's PartOf.project. */
  project: z.string(),
  /** The commit of the work tree holding the parent at pin time — provenance only. */
  commit: z.string().optional(),
  /** The parent's governing projectType. */
  projectType: z.string().optional(),
  /** The parent's rule configuration, as its configuration records it. */
  rules: z.record(z.string(), z.unknown()).default({}),
  /** The parent's pack selections as its configuration records them. */
  packs: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).default([]),
  /** The parent's spec documents the part references, and the closure judging them needs (its L0 included). */
  specs: z.array(z.record(z.string(), z.unknown())).default([]),
  /** sha256:… over the canonical excerpt without its commit. */
  digest: z.string(),
});
export type ParentExcerpt = z.infer<typeof ParentExcerptSchema>;

/**
 * pinned_parent — a part's parent as the part's own gate judges against it
 * (stage 8): the lock's parent entry and the excerpt it names, read from the
 * part's own files and nothing else.
 */
export interface PinnedParent {
  /** The parent's id: the part's PartOf.project. */
  project: string;
  /** The lock's parent entry; absent when the part was never pinned. */
  entry?: ExternalLockEntry;
  /** The excerpt the entry names; absent when unpinned, or the file is missing or malformed. */
  excerpt?: ParentExcerpt;
  /** Why there is nothing to judge against. */
  problem?: string;
}

/**
 * pinned_external — one declared external as the owner's gate judges against
 * it: its lock entry and the snapshot that entry names, read from the bound
 * project's own .wai/inputs.lock.yaml and .wai/externals/ and nothing else.
 * The producer is never read.
 */
export interface PinnedExternal {
  /** The alias the project declares in project.yaml externals. */
  alias: string;
  /** The producer's project id the lock recorded (the declaration's, when never pinned). */
  project: string;
  /** The lock's entry for the alias; absent when it was declared but never pinned. */
  entry?: ExternalLockEntry;
  /** The pinned snapshot the entry names; absent when unpinned, or the file is missing or malformed. */
  snapshot?: SurfaceSnapshot;
  /** Why the alias has nothing to judge against; absent when the entry and the snapshot are both present. */
  problem?: string;
}

/** What pinning did for one alias. */
export type ExternalPinOutcome = 'pinned' | 'unchanged' | 'unresolved' | 'unreachable' | 'refused';

/** external_pin — what pinning did for one alias. */
export interface ExternalPin {
  alias: string;
  outcome: ExternalPinOutcome;
  project?: string;
  snapshot?: string;
  digest?: string;
  /** How many public names the lock records as used. */
  usedNames: number;
  /** The consumer's references into the producer that land on no public name it may see. */
  unexported: import('./project-family.js').CrossProjectReference[];
  /** Why an alias was unresolved or unreachable, or which used members could not be pinned. */
  detail?: string;
}

/**
 * producer_pin — what pinning one hosted or git producer from its approved
 * state did: the outcome reported for the alias and, when it pinned, the lock
 * entry that replaces the previous one. No entry means the previous pin stays.
 */
export interface ProducerPin {
  /** The outcome for the alias, as pinExternals reports it. */
  pin: ExternalPin;
  /** The new lock entry; absent when the pin was refused or the producer was unreachable. */
  entry?: ExternalLockEntry;
}

/**
 * external_request — what `wairon externals add` and sdd_add_external ask for:
 * one external to declare in the bound project's `.wai/project.yaml`, written
 * exactly as a person would say it.
 */
export interface ExternalRequest {
  /** The alias the project's specs will reference it by (`alias::name`). */
  alias: string;
  /** Where the producer is, in the one location grammar (`../geo-sdk`, `hosted:<id>`, `<git url>`, `<git url>#<commit>`). Omitted, it is filled in from the family: the relative path of the family project on disk that answers to the producer id, so the external is read live like a path dependency; refused when no family project on disk answers to it. */
  source?: string;
  /** The producer's project id when it differs from the alias. */
  project?: string;
  /** git only: the branch, tag or full commit the pin follows. */
  ref?: string;
  /** git only: the producer's root inside the repository. */
  dir?: string;
  /** Public names to import bare (`*` for all). */
  use?: string[];
  /** What the producer is to this project. */
  description?: string;
  /** Pin it right after declaring it (default true). */
  pin?: boolean;
  /** Answer what would be declared, writing nothing. */
  dryRun?: boolean;
  /** The producer's stage to pin (staging, prod); dev, or none, reads its dev design. Refused beside a ref or a `#<ref>` source: the stage names the branch. */
  stage?: string;
}

/**
 * external_addition — the answer to declaring one external: what was written
 * (or would be, on a dry run), the producer it reached and the pin — or why
 * nothing was written, as one sentence naming the accepted form.
 */
export interface ExternalAddition {
  alias: string;
  /** Whether `.wai/project.yaml` now carries the declaration (false on a refusal and on a dry run). */
  written: boolean;
  /** The declaration as written (object form, normalized); null on a refusal. */
  declaration: import('./project.js').ExternalDeclaration | null;
  /** The producer's project id as the producer answered to it. */
  project?: string;
  /** The pin taken right after, when asked. */
  pin?: ExternalPin | null;
  /** Why nothing was written, in one sentence naming the accepted form. */
  refusal?: string;
  /** Set when the declaration was written but its producer could not be read: why, and that nothing was pinned. */
  unreachable?: string;
}

/**
 * external_removal — the answer to removing one external: whether its
 * declaration and its pin (lock entry and snapshot) went, or why nothing was
 * removed, in one sentence.
 */
/** external_removal_plan — what removing one external takes out: its declaration, its pin, or both. */
export interface ExternalRemovalPlan {
  /** Whether the declaration in `.wai/project.yaml` goes. */
  declaration: boolean;
  /** Whether the lock entry and pinned snapshot go. */
  pin: boolean;
}

export interface ExternalRemoval {
  alias: string;
  /** Whether this call took the declaration out of `.wai/project.yaml` (false on a refusal, a dry run, and an orphaned pin). */
  removed: boolean;
  /** Whether this call removed the alias's lock entry and pinned snapshot (false on a refusal and a dry run). */
  unpinned: boolean;
  /** Present, true, on a dry run: nothing was written, and `wouldRemove` says what the real run removes. */
  dryRun?: boolean;
  /** On a dry run: what the real run would take out — the declaration, the pin, or both. */
  wouldRemove?: ExternalRemovalPlan;
  /** Why nothing was removed: the alias is neither declared nor pinned. */
  refusal?: string;
}

/**
 * external_use_request — what `wairon externals use` and sdd_update_external
 * ask for: names to add to and remove from one declared external's `use`.
 */
export interface ExternalUseRequest {
  alias: string;
  /** Public names to import bare (`*` for all). */
  add?: string[];
  /** Names to stop importing. */
  remove?: string[];
  /** A new location for the producer, in the one location grammar; checked against the producer exactly as declaring one is, the pin following it (dropped for a path producer, which is read live; re-taken for a git or hosted one). */
  source?: string;
  /** Answer what the `use` would become, writing nothing. */
  dryRun?: boolean;
  /** Move the external to this stage of its producer; `dev` removes the stage. Refused while its source carries a git ref. */
  stage?: string;
}

/**
 * external_use_change — the answer to changing one external's `use`: the
 * list after the change, what was added and removed, or the refusal.
 */
export interface ExternalUseChange {
  alias: string;
  /** Whether `.wai/project.yaml` now carries the changed `use` (false on a refusal, a dry run and when nothing changed). */
  written: boolean;
  /** The `use` list after the change, in order. */
  use: string[];
  /** The names this change imports that were not imported before. */
  added: string[];
  /** The names this change stops importing. */
  removed: string[];
  /** Why nothing was written, in one sentence. */
  refusal?: string;
  /** The location the declaration names after the change, when the change set one. */
  source?: string;
  /** What the location change did to the pin: dropped (a path producer, read live) or re-taken; absent when the location did not change. */
  pin?: string;
}

/** The verdict on one used member of a pinned external. */
export type ExternalUseState = 'unchanged' | 'changed' | 'removed' | 'unlocked' | 'unavailable' | 'renamed';

/** external_use_status — the verdict on one used member of one pinned external. */
export interface ExternalUseStatus {
  publicName?: string;
  member?: string;
  state: ExternalUseState;
  /** EXTERNAL_CHECK_UNAVAILABLE on an unavailable entry — never a pass. */
  code?: string;
  detail?: string;
  /**
   * On a renamed use: the public name (and member, as `name.member`) the live
   * producer's rename trace carries the used name forward to — what the
   * consumer's references should now name.
   */
  renamedTo?: string;
}

/** external_status — the status of one declared external. */
export interface ExternalStatus {
  alias: string;
  project: string;
  sourceKind: import('./project-family.js').ExternalSourceKind;
  pinned: boolean;
  reachable: boolean;
  stale: boolean;
  drifted?: boolean;
  uses: ExternalUseStatus[];
  detail?: string;
  /**
   * True when the producer's root lies outside the request's reach and was
   * therefore not read: a family run that narrowed the reach to its selection
   * counts it in its hint rather than as a comparison that failed.
   */
  outOfReach?: boolean;
  /** The content digest the lock recorded for this producer; provenance only, never compared here. */
  pinnedDigest?: string;
  /** The producer's commit as the lock recorded it (another repository only); provenance only. */
  pinnedCommit?: string;
  /**
   * The carried facts the pinned snapshot no longer matches in the live
   * producer (an abi, a transport, a role, the targetLanguage, a rename
   * trace): the snapshot is stale and a re-pin refreshes it. Absent when the
   * producer was not read or nothing carried moved.
   */
  staleFacts?: string[];
  /** The producer's stage a staged external pins. */
  stage?: string;
  /** For a staged external, the version the pin records: its commit, or `v<number>` for a git-less producer. */
  pinnedVersion?: string;
  /** For a staged external, the version its stage holds now, spelled as pinnedVersion; drifted when it differs. */
  liveVersion?: string;
  /** The reason the producer recorded for promoting that live version past incompatible consumers. */
  overrideReason?: string;
}

/** ok | drifted | incompatible | unavailable — a relation's health in one word. */
export type RelationHealth = 'ok' | 'drifted' | 'incompatible' | 'unavailable';

/**
 * external_status.health — the relation's health in one word, the same on the
 * canvas's edges and on the hosted Relations tab. A known break outranks the
 * unknown, and the unknown outranks a benign change, so nothing that could not
 * be checked ever reads as ok. Pure: over the status's own fields.
 */
export function relationHealth(status: ExternalStatus): RelationHealth {
  if (status.uses.some((u) => u.state === 'changed' || u.state === 'removed' || u.state === 'renamed')) return 'incompatible';
  if (!status.reachable || status.outOfReach || status.uses.some((u) => u.state === 'unavailable' || u.state === 'unlocked')) return 'unavailable';
  if (status.drifted || (status.staleFacts?.length ?? 0) > 0) return 'drifted';
  return 'ok';
}

/**
 * project_relations — one project of a family with its externals status, read
 * at its own root: what the canvas colours its consumption edges from.
 */
export interface ProjectRelations {
  /** The consuming project's key in the bound family ('' for the bound root). */
  project: string;
  /** Its externals status, per use — and one per contained project member it references. */
  externals: ExternalStatus[];
  /** ISO-8601 time the statuses were read. */
  comparedAt: string;
  /** Why the project's statuses could not be read at all; then externals is empty. */
  detail?: string;
}

/** external_listing — one row of `wairon externals list`. */
export interface ExternalListing {
  alias: string;
  project: string;
  sourceKind: import('./project-family.js').ExternalSourceKind;
  relation?: import('./project-family.js').ExternalRelation;
  directory?: string;
  audience: string;
  lock?: ExternalLockEntry;
  problem?: string;
}

/** One rendered per-portal OpenAPI document (see the codec's toOpenApiSet). */
export const NamedOpenApiSpecSchema = z.object({
  portalId: z.string(),
  name: z.string(),
  document: z.string(),
});
export type NamedOpenApiSpec = z.infer<typeof NamedOpenApiSpecSchema>;

/** What a group holds: one kind per group, so a member's files and its group's folder sit in one place. */
export const GroupMemberKindSchema = z.enum(['types', 'subsystems', 'components']);
export type GroupMemberKind = z.infer<typeof GroupMemberKindSchema>;

export const GroupSpecSchema = z.object({
  kind: z.literal('group'),
  id: SpecIdSchema,
  name: z.string(),
  description: z.string().optional(),
  /** What the group holds; absent means types. */
  holds: GroupMemberKindSchema.optional(),
  /** Why the segment exists (the groups rule requires it, 40 characters or more). */
  intent: z.string().optional(),
  /** What the group holds together (the groups rule requires it, 40 characters or more). */
  responsibility: z.string().optional(),
  /** The group this one sits under (the groups form a tree); absent for a top-level group. Same home as this group. */
  parent: SpecIdSchema.optional(),
  /** The home: the subsystem holding the group (its types folder, or the components it groups); absent for a group homed at the system. */
  subsystem: z.string().optional(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type GroupSpec = z.infer<typeof GroupSpecSchema>;

/** One group or grouped-type file that does not sit where its parent chain or group names it. */
export interface MisplacedGroupFile {
  kind: 'group' | 'type';
  id: string;
  /** The file as it sits. */
  file: string;
  /** The folder the file belongs in; absent when the folder cannot be named (a top-level group in a folder of another name). */
  expectedDir?: string;
  /** What is off, in a sentence for a finding. */
  reason: string;
}

const slashes = (p: string): string => p.split('\\').join('/');
/** Whether following parent from a group, through the groups handed in, reaches it again. */
const leadsToItself = (group: GroupSpec, all: readonly GroupSpec[]): boolean => {
  const seen = new Set<string>();
  let at = group.parent;
  while (at !== undefined && !seen.has(at)) {
    if (at === group.id) return true;
    seen.add(at);
    at = all.find((g) => g.id === at)?.parent;
  }
  return false;
};
const dirOf = (p: string): string => { const q = slashes(p); const i = q.lastIndexOf('/'); return i < 0 ? '' : q.slice(0, i); };
const baseOf = (p: string): string => { const q = slashes(p); return q.slice(q.lastIndexOf('/') + 1); };
/** The folder a top-level group belongs in: its id, inside the nearest ancestor folder named `types` of its file (its home's types folder); undefined when no ancestor is one. */
const topLevelDir = (file: string, id: string): string | undefined => {
  for (let d = dirOf(file); d !== ''; d = dirOf(d)) if (baseOf(d) === 'types') return `${d}/${id}`;
  return undefined;
};
const sameFolder = (a: string, b: string): boolean => slashes(a).toLowerCase() === slashes(b).toLowerCase();

/**
 * The group and grouped-type files that sit outside the folder their parent
 * chain or group names — type-groups' layout judgement, which `wairon doctor
 * --fix` repairs by moving the file. A group sits in a folder named for its id,
 * inside its parent's folder (a top-level group inside a `types` folder); a
 * type sits beside its group's index. A group whose chain is broken or cyclic is
 * not compared (its errors are reported), and neither are the types in it.
 */
export function misplacedGroupFiles(groups: readonly GroupSpec[], groupFiles: Readonly<Record<string, string>>, typeFiles: Readonly<Record<string, string>>, types: ReadonlyArray<Pick<TypeSpec, 'id' | 'group'>>): MisplacedGroupFile[] {
  const out: MisplacedGroupFile[] = [];
  const sound = new Set<string>();
  for (const g of groups) {
    if (groupFiles[g.id] === undefined || leadsToItself(g, groups) || (g.parent !== undefined && !groups.some((p) => p.id === g.parent))) continue;
    sound.add(g.id);
  }
  for (const g of groups) {
    const file = groupFiles[g.id];
    if (!sound.has(g.id) || file === undefined) continue;
    const folder = dirOf(file);
    const parentFile = g.parent !== undefined ? groupFiles[g.parent] : undefined;
    if (baseOf(folder) !== g.id) {
      out.push({ kind: 'group', id: g.id, file, expectedDir: parentFile ? `${dirOf(dirOf(parentFile))}/${g.parent}/${g.id}` : topLevelDir(file, g.id), reason: `group "${g.id}" sits in a folder named "${baseOf(folder)}", not "${g.id}"` });
    } else if (parentFile !== undefined) {
      const wanted = `${dirOf(parentFile)}/${g.id}`;
      if (!sameFolder(folder, wanted)) out.push({ kind: 'group', id: g.id, file, expectedDir: wanted, reason: `group "${g.id}" sits in ${folder}, not inside its parent "${g.parent}" (${dirOf(parentFile)})` });
    } else if (baseOf(dirOf(folder)) !== 'types') {
      out.push({ kind: 'group', id: g.id, file, expectedDir: topLevelDir(file, g.id), reason: `top-level group "${g.id}" sits in ${folder}, not directly in a types folder` });
    }
  }
  for (const t of types) {
    const file = typeFiles[t.id];
    if (t.group === undefined || file === undefined || !sound.has(t.group)) continue;
    const wanted = dirOf(groupFiles[t.group]);
    if (!sameFolder(dirOf(file), wanted)) out.push({ kind: 'type', id: t.id, file, expectedDir: wanted, reason: `type "${t.id}" sits in ${dirOf(file)}, not in the folder of its group "${t.group}" (${wanted})` });
  }
  return out;
}

/** The ids from the top-level group down to a group, following parent through the groups handed in (a cycle is cut). */
const chainOf = (group: GroupSpec, all: readonly GroupSpec[]): string[] => {
  const chain = [group.id];
  let at = group;
  while (at.parent !== undefined) {
    const up = all.find((g) => g.id === at.parent);
    if (!up || chain.includes(up.id)) break;
    chain.unshift(up.id);
    at = up;
  }
  return chain;
};

/** The placement problems of a group (or the placement it is about to take) against the groups of the tree. */
export interface GroupPlacementProblem {
  code: 'GROUP_PARENT_UNKNOWN' | 'GROUP_PARENT_CROSS_HOME' | 'GROUP_CYCLE';
  message: string;
}

const homeLabel = (home: string, holds: GroupMemberKind | undefined): string => (home === '' ? (holds === 'subsystems' ? 'the system' : 'the shared types folder') : `subsystem "${home}"`);

/**
 * Whether a group may sit where it says it sits: its parent exists, shares its
 * home, and does not lead back to it. The one judgement the type-groups rule,
 * the authoring gate and a group move share. Pure over the groups handed in
 * (the candidate replaces a stored group of its id).
 */
export function groupPlacementProblem(candidate: Pick<GroupSpec, 'id' | 'parent' | 'subsystem'> & { holds?: GroupMemberKind }, all: readonly GroupSpec[]): GroupPlacementProblem | null {
  if (candidate.parent === undefined || candidate.parent === '') return null;
  const others = all.filter((g) => g.id !== candidate.id);
  const self = { ...candidate, kind: 'group', name: candidate.id, createdAt: '', updatedAt: '' } as GroupSpec;
  if (candidate.parent === candidate.id) {
    return { code: 'GROUP_CYCLE', message: `group "${candidate.id}" names itself as its parent` };
  }
  const parent = others.find((g) => g.id === candidate.parent);
  if (!parent) {
    return { code: 'GROUP_PARENT_UNKNOWN', message: `group "${candidate.id}" names the parent "${candidate.parent}", which no group declares — define it first (sdd_add_group), or omit parent` };
  }
  if (leadsToItself(self, [...others, self])) {
    const loop = [...chainOf(self, [...others, self])];
    return { code: 'GROUP_CYCLE', message: `group "${candidate.id}" would sit under its own descendant "${candidate.parent}" (${loop.join(' > ')}) — the parent chain must end at a top-level group` };
  }
  if ((parent.subsystem ?? '') !== (candidate.subsystem ?? '')) {
    return { code: 'GROUP_PARENT_CROSS_HOME', message: `group "${candidate.id}" lives in ${homeLabel(candidate.subsystem ?? '', candidate.holds)} but its parent "${parent.id}" lives in ${homeLabel(parent.subsystem ?? '', parent.holds)} — a group and its parent share one home; move one of the two` };
  }
  if ((parent.holds ?? 'types') !== (candidate.holds ?? 'types')) {
    return { code: 'GROUP_PARENT_CROSS_HOME', message: `group "${candidate.id}" holds ${candidate.holds ?? 'types'} but its parent "${parent.id}" holds ${parent.holds ?? 'types'} — a group and its parent hold the same kind` };
  }
  return null;
}

// ---------------------------------------------------------------------------
// spec_index.subtreeOf / spec_index.referencesTo — what a deletion takes, and
// what it would leave dangling. Pure, over the index a scan read, so the
// authoring seam can plan a delete (and answer a dry run) before anything goes.
// ---------------------------------------------------------------------------

/** sdd_core::SpecRef — one spec addressed by its kind and id. */
export interface SpecRef {
  kind: 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group';
  id: string;
}

/** sdd_core::SpecReference — one reference a spec holds to another: who holds it, where, and what it names. */
export interface SpecReference {
  kind: SpecRef['kind'];
  id: string;
  /** Where the reference sits, as a dotted path (dependsOn, publicInterfaces, methods.run.narrative.step 3). */
  position: string;
  target: SpecRef;
}

/** The specs of an index the two methods read; the L0 is not in a scan's index, so it is passed beside it. */
export interface SpecTreeIndex {
  subsystems: ReadonlyArray<SubsystemSpec>;
  components: ReadonlyArray<ComponentSpec>;
  interfaces: ReadonlyArray<InterfaceSpec>;
  implementations: ReadonlyArray<ImplementationSpec>;
  types: ReadonlyArray<TypeSpec>;
  /** The type groups; absent where an index holds none (a group is layout, never design). */
  groups?: ReadonlyArray<GroupSpec>;
}

/**
 * spec_index.subtreeOf — every spec deleting this one takes with it, the spec
 * itself last and its content innermost first: an implementation is only
 * itself; a contract takes its implementations; a component takes its
 * contracts (each with its implementations) and the members it owns, each with
 * its own subtree; a subsystem takes its components and the types it owns.
 * Empty when no spec of the kind holds the id. A type is addressed by its id
 * or by `subsystem::id`.
 */
export function specIndexSubtreeOf(index: SpecTreeIndex, kind: SpecRef['kind'], id: string): SpecRef[] {
  const out: SpecRef[] = [];
  const seen = new Set<string>();
  const add = (ref: SpecRef): void => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  const contract = (contractId: string): void => {
    for (const impl of index.implementations) if (impl.contract === contractId) add({ kind: 'implementation', id: impl.id });
    add({ kind: 'interface', id: contractId });
  };
  const visiting = new Set<string>();
  const component = (componentId: string): void => {
    const spec = index.components.find((c) => c.id === componentId);
    if (!spec || visiting.has(componentId)) return;
    visiting.add(componentId);
    for (const member of spec.owns ?? []) component(member);
    for (const intf of index.interfaces) if (intf.component === componentId) contract(intf.id);
    add({ kind: 'component', id: componentId });
  };
  switch (kind) {
    case 'implementation':
      if (index.implementations.some((i) => i.id === id)) add({ kind, id });
      break;
    case 'interface':
      if (index.interfaces.some((i) => i.id === id)) contract(id);
      break;
    case 'component':
      component(id);
      break;
    case 'subsystem':
      if (!index.subsystems.some((s) => s.id === id)) break;
      for (const comp of index.components) if (comp.subsystem === id) component(comp.id);
      for (const type of index.types) if (type.subsystem === id) add({ kind: 'type', id: type.id });
      add({ kind, id });
      break;
    case 'type': {
      const type = index.types.find((t) => t.id === id || (t.subsystem !== undefined && `${t.subsystem}::${t.id}` === id));
      if (type) add({ kind, id: type.id });
      break;
    }
    case 'group':
      // A group takes only itself: its types and child groups stay, and name it (referencesTo).
      if ((index.groups ?? []).some((g) => g.id === id)) add({ kind, id });
      break;
    default:
      break;
  }
  return out;
}

/** What one spec's references are noted against while referencesTo walks it. */
type ReferenceNote = (position: string, target: SpecRef) => void;

/**
 * spec_index.referencesTo — every reference a spec OUTSIDE the targets holds
 * to one of them, each with its position: a component's subsystem, owns,
 * dependsOn and dispatch, a Portal's guards (a guard's component, and the
 * method of a target contract it runs); a contract's component and the head of a signature
 * source; an implementation's contract, a step's target and a declared call; a
 * subsystem's published interfaces, lifecycle entrypoints and trusted links;
 * the L0's export table; and every type position naming a target type by its
 * name or id. A reference from one target to another leaves with both.
 */
export function specIndexReferencesTo(index: SpecTreeIndex, targets: ReadonlyArray<SpecRef>, system?: SystemSpec | null): SpecReference[] {
  const inTargets = (kind: SpecRef['kind'], id: string): boolean => targets.some((t) => t.kind === kind && t.id === id);
  const ids = (kind: SpecRef['kind']): Set<string> => new Set(targets.filter((t) => t.kind === kind).map((t) => t.id));
  const subsystems = ids('subsystem');
  const components = ids('component');
  const interfaces = ids('interface');
  const groups = ids('group');
  const targetTypes = index.types.filter((t) => inTargets('type', t.id));
  const out: SpecReference[] = [];
  const holder = (kind: SpecRef['kind'], id: string): ReferenceNote => (position, target) => { out.push({ kind, id, position, target }); };
  // A reference counts when it RESOLVES to a target — the referrer's subsystem first, as the loader and
  // the validator read it — never because it shares a display name with one the reference binds past.
  const types = (note: ReferenceNote, position: string, refs: string[], from?: string): void => {
    if (targetTypes.length === 0) return;
    for (const ref of new Set(refs)) {
      const resolution = resolveTypeRef(ref, from, index.types);
      if (resolution.outcome !== 'resolved') continue;
      const hit = targetTypes.find((t) => t.id === resolution.type && resolution.candidates.includes(qualifiedTypeId(t)));
      if (hit) note(position, { kind: 'type', id: hit.id });
    }
  };
  const component = (note: ReferenceNote, position: string, ref: string | undefined): void => {
    if (ref !== undefined && components.has(ref)) note(position, { kind: 'component', id: ref });
  };
  const published = (note: ReferenceNote, entries: ReadonlyArray<Record<string, unknown>> | undefined, owner?: string): void => {
    for (const entry of entries ?? []) {
      const text = (key: string): string | undefined => (typeof entry[key] === 'string' ? entry[key] as string : undefined);
      const from = text('from');
      if (from !== undefined && subsystems.has(from)) note('publicInterfaces.from', { kind: 'subsystem', id: from });
      component(note, 'publicInterfaces', text('component'));
      const intf = text('interface');
      if (intf !== undefined && interfaces.has(intf)) note('publicInterfaces', { kind: 'interface', id: intf });
      const typeDef = text('typeDef');
      if (typeDef !== undefined) types(note, 'publicInterfaces.typeDef', [typeDef], owner);
    }
  };

  if (system) published(holder('system', 'system'), system.publicInterfaces as unknown as ReadonlyArray<Record<string, unknown>>);
  for (const sub of index.subsystems) {
    if (inTargets('subsystem', sub.id)) continue;
    const note = holder('subsystem', sub.id);
    published(note, sub.publicInterfaces as unknown as ReadonlyArray<Record<string, unknown>>, sub.id);
    for (const entry of sub.lifecycle ?? []) component(note, 'lifecycle', entry.component);
    for (const link of sub.trustedLinks ?? []) if (subsystems.has(link.subsystem)) note('trustedLinks', { kind: 'subsystem', id: link.subsystem });
    if (sub.group !== undefined && groups.has(sub.group)) note('group', { kind: 'group', id: sub.group });
  }
  for (const comp of index.components) {
    if (inTargets('component', comp.id)) continue;
    const note = holder('component', comp.id);
    if (subsystems.has(comp.subsystem)) note('subsystem', { kind: 'subsystem', id: comp.subsystem });
    if (comp.group !== undefined && groups.has(comp.group)) note('group', { kind: 'group', id: comp.group });
    for (const ref of comp.owns ?? []) component(note, 'owns', ref);
    for (const ref of comp.dependsOn ?? []) component(note, 'dependsOn', ref);
    for (const binding of comp.dispatch ?? []) component(note, 'dispatch', binding.component);
    // A Portal's request pipeline: each guard's component, and the method of a
    // target contract it runs.
    (comp.guards ?? []).forEach((guard, i) => {
      component(note, `guards[${i}].component`, guard.component);
      const contract = index.interfaces.find((intf) => interfaces.has(intf.id) && intf.component === guard.component && intf.methods.some((m) => m.name === guard.method));
      if (contract) note(`guards[${i}].method`, { kind: 'interface', id: contract.id });
    });
    // Each setting's type: a type use, read from the component's subsystem.
    for (const setting of comp.settings ?? []) types(note, `settings.${setting.name}.type`, writtenTypeRefs(setting.type, 'field'), comp.subsystem);
  }
  for (const intf of index.interfaces) {
    if (inTargets('interface', intf.id)) continue;
    const note = holder('interface', intf.id);
    component(note, 'component', intf.component);
    // A local implements entry names the abstraction as a component, like a dependsOn does.
    for (const entry of intf.implements ?? []) component(note, 'implements', entry);
    for (const method of intf.methods) {
      const source = method.signatureFrom;
      const cut = source?.lastIndexOf('.') ?? -1;
      if (source !== undefined && cut > 0) component(note, `methods.${method.name}.signatureFrom`, source.slice(0, cut));
      types(note, `methods.${method.name}`, methodTypeRefs(method), index.components.find((c) => c.id === intf.component)?.subsystem);
    }
  }
  for (const impl of index.implementations) {
    if (inTargets('implementation', impl.id)) continue;
    const note = holder('implementation', impl.id);
    if (interfaces.has(impl.contract)) note('contract', { kind: 'interface', id: impl.contract });
    for (const method of impl.methods) {
      for (const step of method.narrative ?? []) component(note, `methods.${method.name}.narrative.step ${step.stepNumber}`, step.targetComponent);
      for (const entry of method.calls ?? []) component(note, `methods.${method.name}.calls`, parseDeclaredCall(entry)?.compId);
    }
  }
  // A type, component or subsystem naming a target group, and a child group naming one as its parent.
  for (const g of index.groups ?? []) {
    if (inTargets('group', g.id)) continue;
    if (g.parent !== undefined && groups.has(g.parent)) holder('group', g.id)('parent', { kind: 'group', id: g.parent });
  }
  for (const type of index.types) {
    if (inTargets('type', type.id)) continue;
    const note = holder('type', type.id);
    if (type.group !== undefined && groups.has(type.group)) note('group', { kind: 'group', id: type.group });
    if (type.subsystem !== undefined && subsystems.has(type.subsystem)) note('subsystem', { kind: 'subsystem', id: type.subsystem });
    for (const field of type.fields ?? []) types(note, `fields.${field.name}`, fieldTypeRefs(type, field.type), type.subsystem);
    types(note, 'signature', signatureTypeRefs(type), type.subsystem);
    for (const method of type.methods ?? []) types(note, `methods.${method.name}`, methodTypeRefs(method), type.subsystem);
  }
  return out;
}

/**
 * spec_index.methodReferencesTo — every reference a spec holds to one of the
 * named contract methods of `component`, each with its position: a call,
 * register or dispatch narrative step naming component and method, a declared
 * call `<component>.<method>`, a dispatch-table binding, a subsystem lifecycle
 * entrypoint, a contract method taking its signature from it
 * (signatureFrom), a Portal's guards entry naming component and method, and,
 * on the Portal itself, a guard's verbs entry naming the method. Each target is the component's contract declaring the
 * method (the component itself when no contract of the index declares it).
 * What a removal of those methods would leave dangling. Pure.
 */
export function specIndexMethodReferences(index: SpecTreeIndex, component: string, methods: ReadonlyArray<string>): SpecReference[] {
  const named = new Set(methods);
  const contracts = index.interfaces.filter((i) => i.component === component);
  const target = (method: string): SpecRef => {
    const holder = contracts.find((i) => i.methods.some((m) => m.name === method));
    return holder ? { kind: 'interface', id: holder.id } : { kind: 'component', id: component };
  };
  const hits = (comp: string | undefined, method: string | undefined): method is string =>
    comp === component && method !== undefined && named.has(method);
  const out: SpecReference[] = [];
  for (const sub of index.subsystems) {
    for (const entry of sub.lifecycle ?? []) {
      if (hits(entry.component, entry.method)) out.push({ kind: 'subsystem', id: sub.id, position: 'lifecycle', target: target(entry.method) });
    }
  }
  for (const comp of index.components) {
    for (const binding of comp.dispatch ?? []) {
      if (hits(binding.component, binding.method)) out.push({ kind: 'component', id: comp.id, position: 'dispatch', target: target(binding.method) });
    }
    // A Portal's guards: the guard method a pipeline runs, and, on the Portal
    // itself, a verb a guard runs for.
    (comp.guards ?? []).forEach((guard, i) => {
      if (hits(guard.component, guard.method)) out.push({ kind: 'component', id: comp.id, position: `guards[${i}]`, target: target(guard.method) });
      if (comp.id !== component) return;
      for (const verb of guard.verbs ?? []) {
        if (named.has(verb)) out.push({ kind: 'component', id: comp.id, position: `guards[${i}].verbs`, target: target(verb) });
      }
    });
  }
  for (const intf of index.interfaces) {
    for (const method of intf.methods) {
      const source = method.signatureFrom;
      const cut = source?.lastIndexOf('.') ?? -1;
      if (source === undefined || cut <= 0) continue;
      const name = source.slice(cut + 1);
      if (hits(source.slice(0, cut), name)) out.push({ kind: 'interface', id: intf.id, position: `methods.${method.name}.signatureFrom`, target: target(name) });
    }
  }
  for (const impl of index.implementations) {
    for (const method of impl.methods) {
      for (const step of method.narrative ?? []) {
        if (hits(step.targetComponent, step.targetMethod)) {
          out.push({ kind: 'implementation', id: impl.id, position: `methods.${method.name}.narrative.step ${step.stepNumber}`, target: target(step.targetMethod!) });
        }
      }
      for (const entry of method.calls ?? []) {
        const call = parseDeclaredCall(entry);
        if (call && hits(call.compId, call.methodName)) out.push({ kind: 'implementation', id: impl.id, position: `methods.${method.name}.calls`, target: target(call.methodName) });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// group-layout — where the files of a group's members belong. Pure over the
// groups, members and file paths handed in: the groups rule reports what it
// finds (GROUP_MISPLACED) and `wairon doctor --fix` moves what it names.
//
// A group holds one kind. Beside a group's `.index.yaml`:
//  - subsystems (homed at the system): nested, each member's folder
//    <chain>/<id>/.index.yaml; flat, <chain>/<id>.yaml.
//  - components (homed in one subsystem): nested, each member's folder
//    <chain>/<id>/ holds the component, contract and implementation; flat,
//    components/<chain>/<id>.yaml, with the contract at
//    interfaces/<chain>/<id>.yaml and the implementation at
//    implementations/<chain>/<id>.yaml.
// A member owned by a pattern nests in its owner's folder and is not judged.
// (The groups that hold types are judged by misplacedGroupFiles.)
// ---------------------------------------------------------------------------

export type MisplacedMemberKind = 'group' | 'component' | 'contract' | 'implementation' | 'subsystem';

/** One group, subsystem, component, contract or implementation file outside the folder its group names. */
export interface MisplacedGroupMember {
  kind: MisplacedMemberKind;
  id: string;
  /** The file as it sits (for a nested member, its index file). */
  file: string;
  /** The folder it belongs in; absent when it cannot be named. */
  expectedDir?: string;
  /** True when the whole folder of the file moves to expectedDir (a group, a nested subsystem or component), false when only the file moves into it. */
  folder: boolean;
  /** What is off, in a sentence for a finding. */
  reason: string;
}

/** What the layout judgement reads: the groups and members, and the file each was read from. */
export interface GroupLayoutInput {
  groups: readonly GroupSpec[];
  groupFiles: Readonly<Record<string, string>>;
  subsystems: ReadonlyArray<Pick<SubsystemSpec, 'id' | 'group'>>;
  components: ReadonlyArray<Pick<ComponentSpec, 'id' | 'group' | 'subsystem' | 'owns'>>;
  interfaces: ReadonlyArray<Pick<InterfaceSpec, 'id' | 'component'>>;
  implementations: ReadonlyArray<Pick<ImplementationSpec, 'id' | 'contract'>>;
  subsystemFiles: Readonly<Record<string, string>>;
  componentFiles: Readonly<Record<string, string>>;
  interfaceFiles: Readonly<Record<string, string>>;
  implementationFiles: Readonly<Record<string, string>>;
}

const same = (a: string, b: string): boolean => slashes(a).toLowerCase() === slashes(b).toLowerCase();

/** What a group holds (types when absent). */
export const holdsOf = (g: Pick<GroupSpec, 'holds'>): 'types' | 'subsystems' | 'components' => g.holds ?? 'types';

const leadsBack = (g: GroupSpec, all: readonly GroupSpec[]): boolean => {
  const seen = new Set<string>();
  let at = g.parent;
  while (at !== undefined && !seen.has(at)) {
    if (at === g.id) return true;
    seen.add(at);
    at = all.find((x) => x.id === at)?.parent;
  }
  return false;
};

/** The ids from the top-level group down to `g` through `all`; a break or a cycle ends the walk. */
function chainIds(g: GroupSpec, all: readonly GroupSpec[]): string[] {
  const chain = [g.id];
  let at = g;
  while (at.parent !== undefined) {
    const up = all.find((x) => x.id === at.parent);
    if (!up || chain.includes(up.id)) break;
    chain.unshift(up.id);
    at = up;
  }
  return chain;
}

/** The folder `levels` above `dir`. */
const up = (dir: string, levels: number): string => { let d = dir; for (let i = 0; i < levels; i++) d = dirOf(d); return d; };

/**
 * The files of groups holding subsystems or components, and of their members,
 * that sit outside the folder their group chain names. A group whose chain is
 * broken or cyclic is not compared: its errors are reported elsewhere.
 */
export function misplacedGroupMembers(input: GroupLayoutInput): MisplacedGroupMember[] {
  const out: MisplacedGroupMember[] = [];
  const groups = input.groups.filter((g) => holdsOf(g) !== 'types');
  const sound = new Map<string, GroupSpec>();
  for (const g of groups) {
    if (input.groupFiles[g.id] === undefined || leadsBack(g, input.groups)) continue;
    if (g.parent !== undefined && !input.groups.some((p) => p.id === g.parent)) continue;
    sound.set(g.id, g);
  }
  judgeGroups(input, sound, out);
  judgeSubsystems(input, sound, out);
  judgeComponents(input, sound, out);
  return out;
}

function judgeGroups(input: GroupLayoutInput, sound: Map<string, GroupSpec>, out: MisplacedGroupMember[]): void {
  for (const g of sound.values()) {
    const file = input.groupFiles[g.id];
    const folder = dirOf(file);
    const holds = holdsOf(g);
    const parentFile = g.parent !== undefined ? input.groupFiles[g.parent] : undefined;
    const container = dirOf(folder);
    if (parentFile !== undefined) {
      const wanted = `${dirOf(parentFile)}/${g.id}`;
      if (!same(folder, wanted)) out.push({ kind: 'group', id: g.id, file, expectedDir: wanted, folder: true, reason: `group "${g.id}" sits in ${folder}, not inside its parent "${g.parent}" (${dirOf(parentFile)})` });
      continue;
    }
    const nestedHome = holds === 'components' && g.subsystem !== undefined ? input.subsystemFiles[g.subsystem] : undefined;
    const homeFolder = nestedHome !== undefined && baseOf(nestedHome) === '.index.yaml' ? dirOf(nestedHome) : undefined;
    const containerOk = holds === 'subsystems'
      ? ['specs', 'subsystems'].includes(baseOf(container))
      : baseOf(container) === 'components' || (homeFolder !== undefined && same(container, homeFolder));
    if (!containerOk) {
      out.push({
        kind: 'group', id: g.id, file, folder: true,
        ...(homeFolder !== undefined ? { expectedDir: `${homeFolder}/${g.id}` } : {}),
        reason: `top-level group "${g.id}" sits in ${folder}, not directly in ${holds === 'subsystems' ? 'the system\'s specs folder' : 'its subsystem\'s folder or the components folder'}`,
      });
    } else if (baseOf(folder) !== g.id) {
      out.push({ kind: 'group', id: g.id, file, expectedDir: `${container}/${g.id}`, folder: true, reason: `group "${g.id}" sits in a folder named "${baseOf(folder)}", not "${g.id}"` });
    }
  }
}

function judgeSubsystems(input: GroupLayoutInput, sound: Map<string, GroupSpec>, out: MisplacedGroupMember[]): void {
  for (const s of input.subsystems) {
    const g = s.group === undefined ? undefined : sound.get(s.group);
    const file = input.subsystemFiles[s.id];
    if (g === undefined || holdsOf(g) !== 'subsystems' || file === undefined) continue;
    const groupFolder = dirOf(input.groupFiles[g.id]);
    if (baseOf(file) === '.index.yaml') {
      const wanted = `${groupFolder}/${s.id}`;
      if (!same(dirOf(file), wanted)) out.push({ kind: 'subsystem', id: s.id, file, expectedDir: wanted, folder: true, reason: `subsystem "${s.id}" sits in ${dirOf(file)}, not in the folder of its group "${g.id}" (${wanted})` });
    } else if (!same(dirOf(file), groupFolder)) {
      out.push({ kind: 'subsystem', id: s.id, file, expectedDir: groupFolder, folder: false, reason: `subsystem "${s.id}" sits in ${dirOf(file)}, not in the folder of its group "${g.id}" (${groupFolder})` });
    }
  }
}

function judgeComponents(input: GroupLayoutInput, sound: Map<string, GroupSpec>, out: MisplacedGroupMember[]): void {
  // A pattern's owned member is placed by its owner, whatever group it names: inside the
  // owner's folder when nested, beside the owner's file when flat.
  const ownerOf = new Map<string, Pick<ComponentSpec, 'id' | 'group' | 'subsystem'>>();
  for (const o of input.components) for (const m of o.owns ?? []) if (m !== o.id) ownerOf.set(m, o);
  for (const c of input.components) {
    const file = input.componentFiles[c.id];
    if (file === undefined || c.id.includes('::')) continue;
    const owner = ownerOf.get(c.id);
    if (owner !== undefined) {
      judgeOwnedMember(input, sound, c.id, file, owner, out);
      continue;
    }
    const placer = c;
    const g = placer.group === undefined ? undefined : sound.get(placer.group);
    if (g === undefined || holdsOf(g) !== 'components' || (g.subsystem ?? '') !== placer.subsystem) continue;
    const chain = chainIds(g, input.groups);
    const groupFolder = dirOf(input.groupFiles[g.id]);
    const whose = `its group "${g.id}"`;
    if (baseOf(file) === '.index.yaml') {
      // Nested: the contract and implementation travel with the folder.
      const wanted = `${groupFolder}/${c.id}`;
      if (!same(dirOf(file), wanted)) out.push({ kind: 'component', id: c.id, file, expectedDir: wanted, folder: true, reason: `component "${c.id}" sits in ${dirOf(file)}, not in the folder of ${whose} (${wanted})` });
      continue;
    }
    if (!same(dirOf(file), groupFolder)) out.push({ kind: 'component', id: c.id, file, expectedDir: groupFolder, folder: false, reason: `component "${c.id}" sits in ${dirOf(file)}, not in the folder of ${whose} (${groupFolder})` });
    // The contract and implementation folders mirror the components folder the chain sits under.
    const componentsRoot = up(groupFolder, chain.length);
    if (baseOf(componentsRoot) !== 'components') continue;
    const sibling = (name: string): string => `${dirOf(componentsRoot)}/${name}/${chain.join('/')}`;
    for (const i of input.interfaces.filter((x) => x.component === c.id)) {
      const f = input.interfaceFiles[i.id];
      const wanted = sibling('interfaces');
      if (f !== undefined && baseOf(f) !== '.interface.yaml' && !same(dirOf(f), wanted)) out.push({ kind: 'contract', id: i.id, file: f, expectedDir: wanted, folder: false, reason: `contract "${i.id}" sits in ${dirOf(f)}, not in the folder of its component's group "${g.id}" (${wanted})` });
      for (const m of input.implementations.filter((x) => x.contract === i.id)) {
        const mf = input.implementationFiles[m.id];
        const mwanted = sibling('implementations');
        if (mf !== undefined && baseOf(mf) !== '.implementation.yaml' && !same(dirOf(mf), mwanted)) out.push({ kind: 'implementation', id: m.id, file: mf, expectedDir: mwanted, folder: false, reason: `implementation "${m.id}" sits in ${dirOf(mf)}, not in the folder of its component's group "${g.id}" (${mwanted})` });
      }
    }
  }
}

/**
 * An owned member's files sit with its owner's (integrity_rules.groups step 9):
 * nested, its folder inside the owner's; flat, its file beside the owner's and
 * its contract and implementation in the owner's group chain. An owner in
 * another layout than its member, or one whose group chain is broken, is not
 * judged here.
 */
function judgeOwnedMember(
  input: GroupLayoutInput, sound: Map<string, GroupSpec>, id: string, file: string,
  owner: Pick<ComponentSpec, 'id' | 'group' | 'subsystem'>, out: MisplacedGroupMember[],
): void {
  const ownerFile = input.componentFiles[owner.id];
  if (ownerFile === undefined) return;
  const nested = baseOf(file) === '.index.yaml';
  if (nested !== (baseOf(ownerFile) === '.index.yaml')) return;
  if (nested) {
    const wanted = `${dirOf(ownerFile)}/${id}`;
    if (!same(dirOf(file), wanted)) out.push({ kind: 'component', id, file, expectedDir: wanted, folder: true, reason: `owned member "${id}" sits in ${dirOf(file)}, not inside its owner "${owner.id}"'s folder (${wanted})` });
    return;
  }
  const wanted = dirOf(ownerFile);
  if (!same(dirOf(file), wanted)) out.push({ kind: 'component', id, file, expectedDir: wanted, folder: false, reason: `owned member "${id}" sits in ${dirOf(file)}, not beside its owner "${owner.id}" (${wanted})` });
  // The contract and implementation sit in the owner's group chain under interfaces/ and implementations/.
  const g = owner.group === undefined ? undefined : sound.get(owner.group);
  if (owner.group !== undefined && g === undefined) return;
  const chain = g !== undefined ? chainIds(g, input.groups) : [];
  // The owner's group names where the contract files go, wherever the owner's own file sits now.
  const componentsRoot = g !== undefined ? up(dirOf(input.groupFiles[g.id]), chain.length) : wanted;
  if (baseOf(componentsRoot) !== 'components') return;
  const sibling = (name: string): string => [`${dirOf(componentsRoot)}/${name}`, ...chain].join('/');
  for (const i of input.interfaces.filter((x) => x.component === id)) {
    const f = input.interfaceFiles[i.id];
    const iwanted = sibling('interfaces');
    if (f !== undefined && baseOf(f) !== '.interface.yaml' && !same(dirOf(f), iwanted)) out.push({ kind: 'contract', id: i.id, file: f, expectedDir: iwanted, folder: false, reason: `contract "${i.id}" sits in ${dirOf(f)}, not with its owner "${owner.id}"'s contract files (${iwanted})` });
    for (const m of input.implementations.filter((x) => x.contract === i.id)) {
      const mf = input.implementationFiles[m.id];
      const mwanted = sibling('implementations');
      if (mf !== undefined && baseOf(mf) !== '.implementation.yaml' && !same(dirOf(mf), mwanted)) out.push({ kind: 'implementation', id: m.id, file: mf, expectedDir: mwanted, folder: false, reason: `implementation "${m.id}" sits in ${dirOf(mf)}, not with its owner "${owner.id}"'s implementation files (${mwanted})` });
    }
  }
}
