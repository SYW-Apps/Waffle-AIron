// ---------------------------------------------------------------------------
// The design export's format types (`design_*`, owned by sdd_surfaces).
//
// The design export is one JSON document per project holding the whole design,
// resolved (docs/design/generic-design-model/stage-4-5-export.md). Its zod
// schemas live here; the JSON Schema shipped with the package
// (schemas/design-export-<major>.json) is generated from DesignExportSchema at build
// time (scripts/gen-design-schema.mjs), and a test fails when the two drift.
//
// Every object is `passthrough`: the compatibility promise is that a MINOR
// format version only adds, and a consumer ignores what it does not know, so a
// document written by a newer minor still validates against an older schema.
// Closed sets the format may grow (a stereotype, a status, a transport) are
// strings here for the same reason.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import {
  DispatchBindingSchema,
  EnumValueSchema,
  EventBindingSchema,
  ExternalLinkSchema,
  GroupMemberKindSchema,
  PatternRefSchema,
  DeclaredInvocationSchema as StoredDeclaredInvocationSchema,
  InvariantSchema,
  LifecycleEntrypointSchema,
  NarrativeStepSchema,
  PortalAuthSchema,
  WireFormatSchema,
} from './specs.js';
import type { TypeExpression, TypeVocabulary } from './type-grammar.js';

/** The document's `format` marker. */
export const DESIGN_FORMAT = 'wairon-design';

/**
 * The format version this wairon emits: `MAJOR.MINOR`. A minor only adds; a
 * major removes, renames or changes a meaning and is named in the CHANGELOG.
 * One major is emitted at a time, and a design change is never a format change.
 * 2.0 is the reachability model's: listener mounts and portalType removed,
 * transport, abi and the Portal-level invokedBy added, invokedBy kinds
 * narrowed to entry and runtime with a scope. 2.1 added a per-method-body depth flag (now `binding`); 2.2 adds the type group tree and each type's group (since renamed groups, see below); 2.3 adds
 * abstractions: a component's `abstract` mark and a contract's `implements` and `omits`;
 * 2.4 adds typeVocabulary, the type grammar's reading table. 3.0 is the external systems
 * model's: an implementation's technologies are removed, its reaches and the document's
 * externalSystems added, and with groups of every kind (typeGroups renamed groups, each group
 * carrying holds, intent and responsibility, and a group key on each subsystem and component);
 * 3.0 has shipped in development builds only, so the changes share it.
 */
export const DESIGN_FORMAT_VERSION = '3.0';

/**
 * design_approval — the approval state a design export is stamped with: the
 * lock-check verdict the caller decided against the gate identity, handed down
 * from the CLI to the exporter, or `unjudged` when no verdict was handed in
 * (an in-process caller that did not obtain one), which claims nothing either
 * way. Declared order is the spec's.
 */
export const DESIGN_APPROVALS = ['locked', 'stale', 'unlocked', 'unjudged'] as const;
export const DesignApprovalSchema = z.enum(DESIGN_APPROVALS);
export type DesignApproval = z.infer<typeof DesignApprovalSchema>;

/** design_dependency_role — how the exported project relates to a project it depends on. */
export const DESIGN_DEPENDENCY_ROLES = ['member', 'external'] as const;
export const DesignDependencyRoleSchema = z.enum(DESIGN_DEPENDENCY_ROLES);
export type DesignDependencyRole = z.infer<typeof DesignDependencyRoleSchema>;

/** A pack's extension data, passed through untouched under each pack's key. */
const ExtSchema = z.record(z.string(), z.unknown());

/**
 * type_expression, as the export carries it: a parsed type position whose named
 * members carry the resolved KEY of the type they name.
 */
export const TypeExpressionSchema: z.ZodType<TypeExpression> = z.lazy(() =>
  z.object({
    form: z.enum(['primitive', 'named', 'list', 'set', 'map', 'optional', 'union', 'async', 'applied', 'result']),
    name: z.string().optional(),
    args: z.array(TypeExpressionSchema),
  }).passthrough(),
);

/** design_type_ref — one type position: its canonical text and, when the grammar reads it, its parse with keys resolved. */
export const DesignTypeRefSchema = z.object({
  text: z.string(),
  expression: TypeExpressionSchema.optional(),
}).passthrough();
export type DesignTypeRef = z.infer<typeof DesignTypeRefSchema>;

/** design_param — one parameter of a method or a signature type, in declared order. */
export const DesignParamSchema = z.object({
  name: z.string(),
  type: DesignTypeRefSchema,
  optional: z.boolean(),
  description: z.string().optional(),
  /** The parameter's rename trace (its previousNames), oldest first; absent when never renamed. */
  formerly: z.array(z.string()).optional(),
}).passthrough();
export type DesignParam = z.infer<typeof DesignParamSchema>;

/** design_field — one field of an entity or value-object, in declared order. */
export const DesignFieldSchema = z.object({
  name: z.string(),
  type: DesignTypeRefSchema,
  optional: z.boolean(),
  description: z.string().optional(),
  key: z.string().optional(),
  references: z.string().optional(),
  /** The field's rename trace, oldest first — present only when it was renamed. */
  formerly: z.array(z.string()).optional(),
  /** On a kinded type: the kinds (values of the discriminator's enum) that carry this field; absent when every kind does. */
  when: z.array(z.string()).optional(),
}).passthrough();
export type DesignField = z.infer<typeof DesignFieldSchema>;

/** declared_invocation — a caller outside the modelled graph, as the contract or the Portal declares it. */
const DeclaredInvocationSchema = StoredDeclaredInvocationSchema.passthrough();

/** design_method — a contract method, or a type's pure method, with its signature resolved. */
export const DesignMethodSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().optional(),
  params: z.array(DesignParamSchema),
  returns: DesignTypeRefSchema,
  signature: z.string(),
  signatureType: z.string().optional(),
  effect: z.string().optional(),
  guarantees: z.array(z.string()),
  invokedBy: DeclaredInvocationSchema.optional(),
  endpoint: z.record(z.string(), z.string()).optional(),
  formerly: z.array(z.string()),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignMethod = z.infer<typeof DesignMethodSchema>;

/** design_export_entry — one row of a resolved export table: a public name bound to its canonical target's key. */
export const DesignExportEntrySchema = z.object({
  publicName: z.string(),
  targetKind: z.string(),
  target: z.string(),
  audience: z.string().optional(),
  version: z.string().optional(),
  stability: z.string().optional(),
  /** The entry's export kind, derived from the backing Portal's transport; absent for a type export. */
  type: z.string().optional(),
  /** implement for an extension point; absent for call, the default. */
  role: z.string().optional(),
}).passthrough();
export type DesignExportEntry = z.infer<typeof DesignExportEntrySchema>;

/** design_dependency — a project the exported one references: named, never inlined. */
export const DesignDependencySchema = z.object({
  alias: z.string(),
  projectId: z.string(),
  role: DesignDependencyRoleSchema,
  digest: z.string().optional(),
  uses: z.array(z.string()),
}).passthrough();
export type DesignDependency = z.infer<typeof DesignDependencySchema>;

/** design_source — which tree the export was projected from, and the approval verdict over it. */
export const DesignSourceSchema = z.object({
  projectId: z.string(),
  stateId: z.string(),
  approved: z.boolean(),
  approval: DesignApprovalSchema,
}).passthrough();
export type DesignSource = z.infer<typeof DesignSourceSchema>;

/** design_project — the exported project's L0, with its resolved export table. No program-or-library kind: a consumer reads the facts. */
export const DesignProjectSchema = z.object({
  name: z.string(),
  vision: z.string(),
  boundaries: z.array(z.string()),
  requirements: z.array(z.string()),
  targetLanguage: z.string().optional(),
  exports: z.array(DesignExportEntrySchema),
}).passthrough();
export type DesignProject = z.infer<typeof DesignProjectSchema>;

/** design_subsystem — one subsystem, with its lifecycle roots and its resolved L1 export table. */
export const DesignSubsystemSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.string(),
  profile: z.string().optional(),
  targetLanguage: z.string().optional(),
  lifecycle: z.array(LifecycleEntrypointSchema.passthrough()),
  exports: z.array(DesignExportEntrySchema),
  trustedLinks: z.array(z.string()),
  /** The key of the group the subsystem sits in (a key of DesignExport.groups, holding subsystems); absent for an ungrouped subsystem. */
  group: z.string().optional(),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignSubsystem = z.infer<typeof DesignSubsystemSchema>;

/** design_component — one component with its stereotype and edges, every reference a key. */
export const DesignComponentSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.string(),
  subsystem: z.string(),
  /** The key of the group the component sits in (a key of DesignExport.groups, holding components of its subsystem); absent for an ungrouped component. */
  group: z.string().optional(),
  stereotype: z.string(),
  variant: z.string().optional(),
  /** True on an abstraction: a component whose contract other components implement and callers depend on instead of an implementer; absent otherwise. */
  abstract: z.boolean().optional(),
  dependencyClass: z.string().optional(),
  durability: z.string().optional(),
  /** On a Portal: its transport (format 2.0 replaces portalType and its HTTP_API spelling). */
  transport: z.string().optional(),
  /** On an InProcess Portal that declares one: how a foreign language links it. */
  abi: z.string().optional(),
  /** On a Portal that declares one: the entry its verbs inherit (format 2.0 replaces the listener mounts). */
  invokedBy: DeclaredInvocationSchema.optional(),
  owns: z.array(z.string()),
  dependsOn: z.array(z.string()),
  emits: z.array(EventBindingSchema.passthrough()),
  subscribesTo: z.array(EventBindingSchema.passthrough()),
  auth: PortalAuthSchema.passthrough().optional(),
  basePath: z.string().optional(),
  dispatch: z.array(DispatchBindingSchema.passthrough()),
  /** The pack-declared patterns the component realizes, as declared. */
  patterns: z.array(PatternRefSchema.passthrough()),
  /** The opaque external references the component documents, as declared. */
  externalLinks: z.array(ExternalLinkSchema.passthrough()),
  formerly: z.array(z.string()),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignComponent = z.infer<typeof DesignComponentSchema>;

/** design_interface — one contract with its methods resolved. */
export const DesignInterfaceSchema = z.object({
  key: z.string(),
  component: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.string(),
  methods: z.array(DesignMethodSchema),
  /** The abstractions the contract realizes, each a component key or `alias::publicName` across projects, in declared order; absent when it implements none. */
  implements: z.array(z.string()).optional(),
  /** On a Portal implementing a Portal abstraction: the verbs its transport deliberately does not serve, each with its reason; absent otherwise. */
  omits: z.array(z.object({ method: z.string(), reason: z.string() })).optional(),
  formerly: z.array(z.string()),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignInterface = z.infer<typeof DesignInterfaceSchema>;

/** design_method_body — one method's body: a flat numbered step list, or an intent paragraph. */
export const DesignMethodBodySchema = z.object({
  method: z.string(),
  /** Derived: true when the method has written narrative steps or declared calls (its claims are the whole list); false is an open method. */
  binding: z.boolean(),
  intent: z.string().optional(),
  calls: z.array(z.string()),
  narrative: z.array(NarrativeStepSchema.passthrough()),
}).passthrough();
export type DesignMethodBody = z.infer<typeof DesignMethodBodySchema>;

/** external_system_version — one named version of an external system, as exported (open, like every object here). */
export const DesignExternalSystemVersionSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  docs: z.string().optional(),
}).passthrough();

/** external_system — one catalogue entry, as exported. */
export const DesignExternalSystemSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  docs: z.string().optional(),
  matches: z.array(z.string()).optional(),
  packages: z.array(z.string()).optional(),
  versions: z.array(DesignExternalSystemVersionSchema).optional(),
}).passthrough();
export type DesignExternalSystem = z.infer<typeof DesignExternalSystemSchema>;

/** design_implementation — one L4 realization of a contract, with its method bodies. */
export const DesignImplementationSchema = z.object({
  key: z.string(),
  contract: z.string(),
  component: z.string(),
  name: z.string(),
  description: z.string(),
  status: z.string(),
  /** The external systems it reaches, each as written: `<entry id>` or `<entry id>@<version>`. */
  reaches: z.array(z.string()),
  sourcePath: z.string().optional(),
  methods: z.array(DesignMethodBodySchema),
  formerly: z.array(z.string()),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignImplementation = z.infer<typeof DesignImplementationSchema>;

/** design_type — one type, every type position canonical and parsed. */
export const DesignTypeSchema = z.object({
  key: z.string(),
  kind: z.string(),
  name: z.string(),
  description: z.string().optional(),
  status: z.string().optional(),
  fields: z.array(DesignFieldSchema),
  methods: z.array(DesignMethodSchema),
  params: z.array(DesignParamSchema),
  returns: DesignTypeRefSchema.optional(),
  values: z.array(EnumValueSchema.passthrough()),
  holds: z.string().optional(),
  /** A named scalar's wire format as the type states it (an open value's format among it). */
  wire: WireFormatSchema.optional(),
  /** A kinded value-object's discriminator field: the enum field whose value says which kind a value is. */
  discriminator: z.string().optional(),
  invariants: z.array(InvariantSchema.passthrough()),
  componentClass: z.string().optional(),
  database: z.string().optional(),
  table: z.string().optional(),
  linkedEntity: z.string().optional(),
  /** The key of the group this type sits in (a key in DesignExport.groups, holding types); absent for an ungrouped type. */
  group: z.string().optional(),
  formerly: z.array(z.string()),
  ext: ExtSchema.optional(),
}).passthrough();
export type DesignType = z.infer<typeof DesignTypeSchema>;

/** design_type_group — one group of any kind with its reasoning; zero functional effect, parents named by key. */
export const DesignTypeGroupSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string().optional(),
  parent: z.string().optional(),
  subsystem: z.string().optional(),
  /** What the group holds: types, subsystems or components. */
  holds: GroupMemberKindSchema,
  /** Why the segment exists. */
  intent: z.string().optional(),
  /** What the group holds together. */
  responsibility: z.string().optional(),
}).passthrough();
export type DesignTypeGroup = z.infer<typeof DesignTypeGroupSchema>;

/** type_vocabulary — the type grammar's reading table, as exported. */
export const TypeVocabularySchema: z.ZodType<TypeVocabulary> = z.object({
  primitives: z.array(z.string()),
  aliases: z.record(z.string(), z.string()),
  generics: z.record(z.string(), z.string()),
  notNeutral: z.record(z.string(), z.string()),
}).passthrough();

/** design_export — one project's whole design, resolved: the one documented integration point. */
export const DesignExportSchema = z.object({
  format: z.literal(DESIGN_FORMAT),
  formatVersion: z.string().regex(/^\d+\.\d+$/),
  generator: z.string(),
  source: DesignSourceSchema,
  project: DesignProjectSchema,
  dependencies: z.array(DesignDependencySchema),
  subsystems: z.array(DesignSubsystemSchema),
  components: z.array(DesignComponentSchema),
  interfaces: z.array(DesignInterfaceSchema),
  implementations: z.array(DesignImplementationSchema),
  types: z.array(DesignTypeSchema),
  /** Every group of the project, of any kind, sorted by key; omitted when the project has no groups. */
  groups: z.array(DesignTypeGroupSchema).optional(),
  /** The type grammar's reading table the generator read every position with. */
  typeVocabulary: TypeVocabularySchema,
  /** The project's catalogue of external systems as it reads now, ordered by id; what each implementation's reaches name. */
  externalSystems: z.array(DesignExternalSystemSchema),
}).passthrough();
export type DesignExport = z.infer<typeof DesignExportSchema>;
