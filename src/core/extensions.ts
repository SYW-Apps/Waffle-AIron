import { files } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { z } from 'zod';
import { readYamlFile } from '../utils/yaml.js';
import { getProjectRoot } from '../utils/fs.js';
import { projectConfigRepository } from '../config/project-config.js';
import { isNewerVersion } from '../utils/version.js';
import { compareOrdinal } from '../utils/canonical-json.js';
import type { SddRule } from './rules/types.js';
import { RulesConfigSchema, type PackSelection, type ProjectConfig } from '../models/project.js';
import type { PackCandidate } from '../models/pack-impact.js';
import { INSTRUCTION_CHANNELS, type InstructionChannel } from '../models/pack-instructions.js';
// The store is a sibling adapter; both modules reach each other only inside
// function bodies, so the import cycle never runs at module-init time.
import { resolveInstalledPack, packStoreDir, listInstalledPacks, computePackDigest } from './packstore.js';
// iextension_orchestrator's two pack-store WRITES, bound the same way its three
// read siblings above are: named from the store, so the orchestrator's method
// and the store's function stay the same function. They are published as well
// as bound, because installing and removing a pack is an effect and the core
// portal must be able to forward it without reaching an Adapter itself —
// `wairon packs add|remove` comes through here, never through ./packstore.js.
import { installPackFromDirectory, uninstallPack } from './packstore.js';
export { installPackFromDirectory, uninstallPack };
// The store listing, published for the core orchestrator's member scaffolding
// (createMember picks each required pack's highest installed version), so the
// orchestrator reaches the store through this component, never the adapter.
export { listInstalledPacks };
// The two remaining reads iextension_orchestrator forwards (packStoreDir,
// resolveInstalledPack), published so the core portal forwards all five from here.
export { packStoreDir, resolveInstalledPack };

// ---------------------------------------------------------------------------
// Extension packs — wairon's plugin surface.
//
// Wairon core defines the rule contract and the enforcement engine; platform-
// specific profiles and rules are injected from outside so wrappers (e.g. an
// automation-platform SDD tool) never fork core and core never learns about
// their platform. Two pack forms, both listed in `.wai/project.yaml` under
// `extensions.packs`:
//
//   - Declarative YAML (path ending in .yaml/.yml, relative to project root):
//     custom profile definitions and language/platform tables. Data only.
//   - Programmatic JS (anything else — a requireable module id or relative
//     path): the same data plus `rules: SddRule[]` written against wairon's
//     exported rule API. Loaded via createRequire from the project root
//     (Node resolution semantics for module ids).
//
// Packs load identically in the CLI and the MCP server: validateProject
// auto-loads them from project config unless the caller passes its own
// LoadedExtensions (the programmatic-wrapper path). A pack that fails to
// load becomes an EXTENSION_LOAD_ERROR issue — never a silent skip.
// ---------------------------------------------------------------------------

/** A profile's doctrine family, which opts it into the built-in stereotype fencing. */
export const ProfileFamilySchema = z.enum(['backend-like', 'frontend-like', 'neutral']);
export type ProfileFamily = z.infer<typeof ProfileFamilySchema>;

/**
 * A pack-defined architectural profile. `family` opts into the built-in
 * stereotype fencing (backend-like ⇒ frontend stereotypes are violations,
 * frontend-like ⇒ backend runtime stereotypes are warned); the explicit
 * stereotype lists carry the profile's own doctrine with a stated reason.
 */
export const ProfileDefSchema = z.object({
  family: ProfileFamilySchema.default('neutral'),
  forbiddenStereotypes: z.array(z.object({ types: z.array(z.string()).min(1), reason: z.string().min(1) })).default([]),
  discouragedStereotypes: z.array(z.object({ types: z.array(z.string()).min(1), reason: z.string().min(1) })).default([]),
  /**
   * Edge deltas — the ALLOW half of the profile-scoped dependency matrix. An
   * entry LICENSES intra-subsystem dependsOn edges the builtin stereotype
   * matrix refuses, for components governed by this profile (the platform's
   * own idiom, e.g. an ECS system reading component Stores directly), with
   * the stated reason. Scoped to the stereotype matrix only: cross-subsystem
   * boundary rules and pattern containment are never relaxable. The DENY
   * half is a `forbid-edge` declarative assertion.
   */
  allowedEdges: z.array(z.object({
    from: z.array(z.string().min(1)).min(1),
    to: z.array(z.string().min(1)).min(1),
    reason: z.string().min(1),
  })).default([]),
  rules: RulesConfigSchema.partial().optional(),
});
export type ProfileDef = z.infer<typeof ProfileDefSchema>;

/**
 * A pack-defined target language/platform. `unsupportedFlow` maps a narrative
 * flow construct (branch | switch | forEach | for | while | doWhile | try |
 * throw | jump | parallel | detach) to remodeling guidance — merged over the
 * built-in table, so a
 * pack can gate constructs for its platform (warning severity: "possible but
 * not clean" is guidance, not prohibition).
 *
 * `foreignBuiltins` was removed: contracts are written in the neutral type
 * grammar and a language is chosen at L4. A pack still declaring it fails to
 * load with an error naming the field.
 */
export const LanguagePackDefSchema = z.preprocess((value, ctx) => {
  if (typeof value === 'object' && value !== null && 'foreignBuiltins' in value) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['foreignBuiltins'], message: '`foreignBuiltins` was removed — contracts are written in the neutral type grammar and a language is chosen at L4; delete the field' });
  }
  return value;
}, z.object({
  unsupportedFlow: z.record(z.string(), z.string()).default({}),
}));
export type LanguagePackDef = z.infer<typeof LanguagePackDefSchema>;

/**
 * A declarative AI-agent skill shipped by a pack: a SKILL.md discovered relative
 * to the pack directory and installed (namespaced `<pack-id>-<skill-id>`) into
 * supported client targets and the MCP resource mirror. Not an MCP tool.
 */
export const PackSkillSchema = z.preprocess((value, ctx) => {
  // `extends` is retired: a pack never edits a built-in skill, it fills its slots through a practice.
  if (typeof value === 'object' && value !== null && 'extends' in value) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['extends'], message: "a pack skill can no longer `extends` a built-in skill: declare a practice whose `fills` fill the skill's slots instead, and keep a skill only as a new one of the pack's own, with an `id`" });
  }
  return value;
}, z.object({
  /** A new skill of the pack's own, installed namespaced as `<pack-id>-<id>`. */
  id: z.string().min(1),
  source: z.string().min(1),
  targets: z.array(z.string()).default([]),
}));
export type PackSkill = z.infer<typeof PackSkillSchema>;

/**
 * One block of agent guidance contributed by a pack, delivered under an
 * attributed heading through the channels it names (wairon's OWN MCP
 * `initialize` instructions by default, the generated guide, live briefs).
 *
 * The split is deliberate and load-bearing: wairon owns the SDD model, so
 * wairon teaches it by default (see core/instructions.ts). A pack states its
 * platform DELTA only — "and here is what each of those means on my platform" —
 * and never restates the model, which would drift on every wairon release.
 * `profile` scopes a block to the governing profile exactly as declarative
 * assertions scope their doctrine.
 */
export interface PackInstructionBlock {
  /** The guidance itself — the pack's platform delta, never a restatement of wairon's model. */
  text: string;
  /** Optional scope: deliver only where the governing profile is one of these. */
  profile?: string[];
  /** Optional: the channels this block reaches. Absent = the server instructions only. */
  channels?: InstructionChannel[];
}

// Annotated rather than inferred: the string arm normalizes to the SAME shape as
// the object arm, so consumers see one block type instead of a union they have to
// narrow before reading `profile`.
export const PackInstructionBlockSchema: z.ZodType<PackInstructionBlock, unknown> = z.union([
  // Scalar shorthand: `instructions: >- …` — the common case, unscoped.
  z.string().min(1).transform((text) => ({ text })),
  z.object({
    text: z.string().min(1),
    profile: z.array(z.string().min(1)).min(1).optional(),
    channels: z.array(z.enum(INSTRUCTION_CHANNELS)).min(1).optional(),
  }),
]);

/**
 * A pack's `instructions` field, normalized to a list. Accepts a bare string, a
 * single block, or a list of either — so the simple case stays one line of YAML
 * while a pack that needs profile scoping can spell blocks out.
 */
const PackInstructionsSchema = z.preprocess(
  (raw) => (raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw]),
  z.array(PackInstructionBlockSchema),
);

/**
 * A named, versioned reusable architecture pattern declared by a pack. Core
 * resolves references to it and surfaces it in tooling; the actual pattern
 * constraints are enforced by the pack's own programmatic rules.
 */
export const PatternDefSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type PatternDef = z.infer<typeof PatternDefSchema>;

/**
 * slot_fill — one slot of a built-in skill that a practice fills: appended to
 * the slot's default, or (a replaceable slot only) replacing it. The skill and
 * slot are checked against the shipped templates by the practice-references
 * rule (PRACTICE_FILL_INVALID), not here.
 */
export const SlotFillSchema = z.object({
  skill: z.string().min(1),
  slot: z.string().min(1),
  mode: z.enum(['append', 'replace']),
  text: z.string().min(1),
});
export type SlotFill = z.infer<typeof SlotFillSchema>;

/**
 * practice_def — a practice a pack declares: a way of working or a priority a
 * project selects per scope in its project.yaml `practices` section. Process,
 * never architecture doctrine: it adjusts the built-in skills by filling their
 * slots (`fills`) and may carry general guidance besides, delivered to the
 * agents working where it is selected. Declaring one applies it nowhere. A
 * practice declares fills, guidance or both.
 */
export const PracticeDefSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  guidance: z.string().min(1).optional(),
  fills: z.array(SlotFillSchema).optional(),
}).refine((p) => p.guidance !== undefined || (p.fills?.length ?? 0) > 0, {
  message: 'a practice declares fills, guidance or both',
});
export type PracticeDef = z.infer<typeof PracticeDefSchema>;

/**
 * Selector for declarative assertions (closed, v1): absent keys match all,
 * present keys AND together. `profile` matches the component's governing
 * profile — how a platform pack scopes doctrine to its own subsystems.
 * `id` is a simple glob (`*` wildcard only).
 */
export const AssertionSelectorSchema = z.object({
  componentType: z.array(z.string().min(1)).optional(),
  profile: z.array(z.string().min(1)).optional(),
  id: z.string().min(1).optional(),
});
export type AssertionSelector = z.infer<typeof AssertionSelectorSchema>;

const assertionBase = {
  /** Pack-local code; surfaced namespaced as <PACK_NAME>_<CODE>. */
  code: z.string().min(1),
  severity: z.enum(['warning', 'error']).default('warning'),
  /** The doctrine, stated for the finding message. */
  reason: z.string().min(1),
};

/**
 * Declarative rule assertions (docs/design/declarative-rule-dsl.md): packs
 * add INSTANCES of closed assertion kinds, never rule logic — the hosted-safe
 * doctrine channel. An unknown `kind` fails the pack load loudly (an old
 * wairon must never silently not-enforce a newer pack's doctrine).
 */
export const PackAssertionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('forbid-edge'),
    ...assertionBase,
    from: AssertionSelectorSchema,
    to: AssertionSelectorSchema,
    relation: z.array(z.enum(['dependsOn', 'owns'])).default(['dependsOn', 'owns']),
  }),
  z.object({
    kind: z.literal('require-field'),
    ...assertionBase,
    on: AssertionSelectorSchema,
    level: z.enum(['component', 'interface', 'implementation']).default('component'),
    /** A top-level spec field name, or one `ext.*` path — nothing else is addressable. */
    field: z.string().min(1),
    /** Optional closed value set (string equality). */
    values: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('endpoint-shape'),
    ...assertionBase,
    on: AssertionSelectorSchema,
    /** Optional transport allowlist. */
    transport: z.array(z.string().min(1)).optional(),
    /** Optional anchored regex over the transport's address field (path/topic/command/…). */
    pathPattern: z.string().min(1).optional(),
  }),
]);
export type PackAssertion = z.infer<typeof PackAssertionSchema>;

/** A pack assertion tagged with provenance and its namespaced finding code. */
export type LoadedAssertion = PackAssertion & { pack: string; fullCode: string };

/**
 * <PACK_NAME>_<CODE>, upper-snake, non-alphanumerics collapsed — collision-free
 * across packs, provenance legible in every finding. The scope of a scoped name
 * is written with a double underscore (`@acme/sec-lint` → `ACME__SEC_LINT_<CODE>`),
 * so it never collides with a flat `acme-sec-lint`; a flat name is unchanged.
 */
export function assertionFullCode(packName: string, code: string): string {
  const norm = (s: string): string => s.toUpperCase().split(/[^A-Z0-9]+/).filter((part) => part !== '').join('_');
  const scoped = /^@([^/]+)\/(.+)$/.exec(packName);
  const prefix = scoped ? `${norm(scoped[1])}__${norm(scoped[2])}` : norm(packName);
  return `${prefix}_${norm(code)}`;
}

export const DeclarativePackSchema = z.object({
  name: z.string().min(1),
  version: z.string().optional(),
  /** One line saying what the pack is for, shown where packs are listed. */
  description: z.string().min(1).optional(),
  /** The pack's home page URL. */
  homepage: z.string().min(1).optional(),
  /** The URL of the pack's source repository. */
  repository: z.string().min(1).optional(),
  /** The pack's license, as an SPDX identifier. */
  license: z.string().min(1).optional(),
  profiles: z.record(z.string(), ProfileDefSchema).default({}),
  languages: z.record(z.string(), LanguagePackDefSchema).default({}),
  skills: z.array(PackSkillSchema).default([]),
  patterns: z.array(PatternDefSchema).default([]),
  /** Practices this pack declares; a project selects them in project.yaml `practices`. */
  practices: z.array(PracticeDefSchema).default([]).refine(
    (list) => new Set(list.map((p) => p.id)).size === list.length,
    { message: 'a practice id is declared twice in this pack' },
  ),
  /** Declarative rule assertions — instances of closed kinds, hosted-safe. */
  assertions: z.array(PackAssertionSchema).default([]),
  /**
   * Semantic guarantee tokens this pack adds to the builtin vocabulary
   * (SEMANTIC_GUARANTEES). Declaring a token makes it legal on L3 method
   * `guarantees` and narrative `assertsGuarantees`; referenced tokens outside
   * builtin + declared are flagged UNKNOWN_GUARANTEE by the validator.
   */
  guarantees: z.array(z.string().min(1)).default([]),
  /**
   * Package names an external system's code is imported by, keyed by its
   * catalogue entry id — extending the built-in table the code twin of the
   * leakage rule (EXTERNAL_LEAKAGE_IN_CODE) compares imports with, for a driver
   * or SDK the table does not know. Data only.
   */
  externalSystemPackages: z.record(z.string(), z.array(z.string().min(1))).default({}),
  /**
   * Connecting-agent guidance appended to wairon's own MCP `initialize`
   * instructions, attributed to this pack, in pack load order.
   */
  instructions: PackInstructionsSchema,
  /**
   * Seed this pack into the selections of projects created from now on
   * (`wairon init`), rather than applying it retroactively to every project on
   * the machine.
   *
   * This is what a machine-wide install *should* mean: a default for new work,
   * explicit in the new project's `project.yaml` where it is visible in review
   * and removable — never silent authority over projects that never mentioned it.
   */
  applyByDefault: z.boolean().default(false),
});
export type DeclarativePack = z.infer<typeof DeclarativePackSchema>;

/**
 * extension_pack — a parsed pack manifest as the loader reads it: the
 * declarative document with any programmatic rules attached (empty for a
 * declarative pack).
 */
export type ExtensionPack = DeclarativePack & { rules: SddRule[] };

/** A pack skill tagged with the pack that ships it (provenance for install + `skills list`) and the absolute path to its SKILL.md. */
export type LoadedPackSkill = PackSkill & { pack: string; packVersion?: string; sourcePath: string };

/** loaded_practice — a pack practice tagged with the pack that declares it. */
export type LoadedPractice = PracticeDef & { pack: string };
/** A pack pattern definition tagged with the pack that declares it. */
export type LoadedPattern = PatternDef & { pack: string };
/** A pack instruction block tagged with the pack that contributes it (the attribution rendered into the composed instructions). */
export type LoadedInstructionBlock = PackInstructionBlock & { pack: string };

/**
 * Whether machine-wide packs also apply to a project, when the project has not
 * said. **False**: doctrine is what a project declares. Kept as one exported
 * constant so every reader and every config writer agrees on the default.
 */
export const GLOBAL_PACKS_DEFAULT = false;

/**
 * extension_orchestrator.checkDeclarativePack — judge a parsed manifest as a
 * DECLARATIVE pack: the first schema error's message, or null when it is one.
 * How a caller that must refuse rule and code packs (the hosted pack store,
 * which accepts packs over the API) tells them apart before installing
 * anything. The schema is this module's, so the judgement is too.
 */
export function checkDeclarativePack(manifest: unknown): string | null {
  const result = DeclarativePackSchema.safeParse(manifest);
  return result.success ? null : (result.error.issues[0]?.message ?? 'shape mismatch');
}

/**
 * extension_orchestrator.parseDeclarativePack — read a parsed manifest as a
 * DECLARATIVE pack: the ExtensionPack the loader builds from a YAML pack on
 * disk (the schema's defaults filled in, no programmatic rules). Throws the
 * first schema error when it is not one. How a caller holding a pack's content
 * before anything is on disk (a hosted preview, a policy write measured before
 * its vendoring) supplies it as a pack impact candidate's manifest.
 */
export function parseDeclarativePack(manifest: unknown): ExtensionPack {
  // Step 1: the schema, its defaults filled in; a mismatch throws its first error.
  const result = DeclarativePackSchema.safeParse(manifest);
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? 'shape mismatch');
  // Step 2: as the loader reads a YAML pack — no programmatic rules.
  return { ...result.data, rules: [] };
}

/** Does this project apply machine-wide packs on top of its own selections? */
export function globalPacksEnabled(config: { extensions?: { useGlobalPacks?: boolean } }): boolean {
  return config.extensions?.useGlobalPacks ?? GLOBAL_PACKS_DEFAULT;
}

/**
 * Why a declared pack selection could not be resolved. Distinct codes because the
 * remedies differ: obtain the pack, adjust the pin, or reconcile the content.
 */
export type PackFailureCode =
  | 'PACK_NOT_INSTALLED'
  | 'PACK_VERSION_UNSATISFIED'
  | 'PACK_INTEGRITY_MISMATCH'
  | 'PACK_STORE_DRIFT';

/**
 * One problem with a declared selection, carrying the code the gate reports it
 * under. Most are errors that also stop the pack from applying; `PACK_STORE_DRIFT`
 * is a warning and the pack still resolves, so the severity travels with the
 * finding rather than being inferred from the code at the reporting end.
 */
export interface PackSelectionFailure {
  code: PackFailureCode;
  severity: 'error' | 'warning';
  /** The declared pack name, so a finding can be attributed. */
  name: string;
  message: string;
}

/** Where a pack came from — global installs load before (and lose to) project packs. */
export type PackScope = 'global' | 'project';

/** A loaded pack's origin: the packs wairon ships (builtin, loaded first), or an installed one. */
export type LoadedPackScope = PackScope | 'builtin';

/** The name reserved for the packs wairon ships; no project or global pack may take it. */
export const BUILTIN_PACK_NAME = 'wairon';

export interface PackRef {
  ref: string;
  scope: LoadedPackScope;
}

export interface LoadedExtensions {
  packNames: string[];
  /** Per-pack provenance (name, resolved ref, scope). */
  packs: { name: string; ref: string; scope: LoadedPackScope; version?: string }[];
  /** Programmatic rules, run after the built-in registry. */
  rules: SddRule[];
  /** Pack-registered profiles, keyed by profile id. */
  profiles: Record<string, ProfileDef>;
  /** Pack-registered language/platform tables, keyed by normalized language. */
  languages: Record<string, LanguagePackDef>;
  /** Pack-provided AI-agent skills across all loaded packs (with provenance). */
  skills: LoadedPackSkill[];
  /** Pack-registered reusable pattern definitions (with provenance). */
  patterns: LoadedPattern[];
  /** Pack-declared practices (with provenance), in load order; a later pack's repeat of an id is reported in `errors`. */
  practices: LoadedPractice[];
  /** Pack-declared semantic guarantee tokens (merged, deduped) — the extension half of the guarantee vocabulary. */
  guarantees: string[];
  /** Pack-contributed package names per catalogue entry id (lower-cased, deduped across packs). */
  externalSystemPackages: Record<string, string[]>;
  /** Declarative rule assertions across all loaded packs (with provenance + namespaced codes). */
  assertions: LoadedAssertion[];
  /**
   * Pack-contributed MCP instruction blocks, with provenance. The one merged
   * field whose ORDER is semantic: preserved in pack LOAD order, because that
   * is the order they are appended to wairon's own instructions.
   */
  instructions: LoadedInstructionBlock[];
  /**
   * Provenance of the merged doctrine: what each pack contributed by itself —
   * the profiles, languages, guarantee tokens and rules the merged fields above
   * fold across packs — keyed by pack name. What a pack's own digest covers
   * (approval_identity.packContents).
   */
  contributions: Record<string, PackContribution>;
  /** Pack loading failures — surfaced as EXTENSION_LOAD_ERROR (error). */
  errors: string[];
  /**
   * Declared SELECTIONS that could not be resolved, each with a specific code.
   * Kept separate from `errors` so the gate can report *why* a project is not
   * getting the doctrine it declared — absent, wrong version, or wrong content —
   * instead of one undifferentiated load error. Every code is error severity.
   */
  selectionFailures: PackSelectionFailure[];
}

/** What one pack contributed to the merged doctrine by itself. */
export interface PackContribution {
  profiles: Record<string, ProfileDef>;
  languages: Record<string, LanguagePackDef>;
  guarantees: string[];
  rules: SddRule[];
}

/** The contribution a pack's own record holds, created on first use. */
function contributionOf(out: LoadedExtensions, pack: string): PackContribution {
  return (out.contributions[pack] ??= { profiles: {}, languages: {}, guarantees: [], rules: [] });
}

export function emptyExtensions(): LoadedExtensions {
  return { packNames: [], packs: [], rules: [], profiles: {}, languages: {}, skills: [], patterns: [], practices: [], guarantees: [], externalSystemPackages: {}, assertions: [], instructions: [], contributions: {}, errors: [], selectionFailures: [] };
}

// ---------------------------------------------------------------------------
// Global packs — machine-wide installs, auto-loaded for every project.
// ---------------------------------------------------------------------------

/**
 * pack_source_adapter.builtinPacksDir — the directory holding the packs wairon
 * ships: dist/packs beside the running build when it exists, otherwise packs/ at
 * the package root (a source checkout), the way the built-in skill templates are
 * found. Pure path resolution that never fails.
 */
export function builtinPacksDir(): string {
  const packaged = path.resolve(__dirname, '..', 'packs');
  if (files.exists(packaged)) return packaged;
  return path.resolve(__dirname, '..', '..', 'packs');
}

/**
 * The global packs directory: WAIRON_PACKS_DIR or ~/.wairon/packs (same
 * convention as global templates). Every pack found here is loaded for every
 * project on this machine, BEFORE the project's own packs (so project packs
 * win on collision). A project can opt out via
 * `extensions.useGlobalPacks: false`. Note: repo-defining doctrine belongs
 * in project packs (committed, so CI and every clone enforce it); the global
 * folder is for personal/org-wide additions on this machine.
 */
export function globalPacksDir(): string {
  return process.env.WAIRON_PACKS_DIR ?? path.join(os.homedir(), '.wairon', 'packs');
}

/** Entry-file names that make a directory a pack. */
export const PACK_DIR_ENTRIES = ['pack.yaml', 'pack.yml', 'pack.cjs', 'pack.js', 'index.cjs', 'index.js'];

/** The entry file of a directory pack, or null if the directory isn't one. */
export function packDirEntry(dir: string): string | null {
  for (const name of PACK_DIR_ENTRIES) {
    const p = path.join(dir, name);
    if (files.exists(p)) return p;
  }
  return null;
}

/**
 * The newest `<name>/<version>/` subdirectory of a versioned store entry, or null
 * when the directory holds no version subdirectory with a pack entry file.
 */
function latestVersionDir(nameDir: string): string | null {
  let versions: files.DirEntry[];
  try {
    versions = files.listEntries(nameDir);
  } catch {
    return null;
  }
  let best: { version: string; dir: string } | null = null;
  for (const v of versions) {
    if (!v.isDirectory()) continue;
    const dir = path.join(nameDir, v.name);
    if (!packDirEntry(dir)) continue;
    if (!best || isNewerVersion(best.version, v.name)) best = { version: v.name, dir };
  }
  return best?.dir ?? null;
}

/**
 * Pack refs discovered in a directory (used for the global packs folder):
 * *.yaml/*.yml/*.cjs/*.js files, and subdirectories containing a pack entry
 * file. Sorted for deterministic load order.
 *
 * Also understands the pack store's VERSIONED layout (`<name>/<version>/`,
 * see core/packstore.ts), resolving such an entry to its newest installed
 * version. Without this, a pack installed through `wairon pack install` would be
 * invisible to the legacy auto-load path — the doctrine would silently stop
 * applying, which is the one failure direction that must never happen quietly.
 *
 * The sort is ORDINAL, because this order is load order and load order decides
 * which pack wins a collision — so it reaches both the verdict and the gate
 * identity that digests the merged doctrine. A locale-aware comparison here
 * would make the winner a property of the machine.
 */
export function discoverPacks(dir: string): string[] {
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(dir);
  } catch {
    return [];
  }
  const refs: string[] = [];
  for (const e of entries.sort((a, b) => compareOrdinal(a.name, b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && e.name.startsWith('@')) {
      // A scope folder (`@scope/pack/<version>/`): each pack in it, latest version.
      refs.push(...discoverPacks(full).filter((ref) => !/\.(ya?ml|cjs|js)$/i.test(ref)));
    } else if (e.isDirectory()) {
      if (packDirEntry(full)) refs.push(full);
      else {
        const latest = latestVersionDir(full);
        if (latest) refs.push(latest);
      }
    } else if (/\.(ya?ml|cjs|js)$/i.test(e.name)) {
      refs.push(full);
    }
  }
  return refs;
}

/**
 * The lock file every install into one packs folder holds from its name check
 * through its write, whoever installs (the hosted server, `wairon host packs`,
 * `wairon pack add`/`install`): inside the folder for a machine-wide packs
 * folder, and for a project's .wai/packs inside the project's lock folder,
 * which its .wai/.gitignore already keeps out of git. Hold it with the shared
 * generation lock primitive (src/utils/file-lock.ts).
 */
export function packInstallLockFile(packsDir: string, scope: PackScope): string {
  return scope === 'project'
    ? path.join(path.dirname(packsDir), '.spec-write.lock', 'packs-install')
    : path.join(packsDir, '.install');
}

/** The name the pack at a discovered ref declares, or undefined when it does not load. */
function declaredPackName(ref: string): string | undefined {
  try {
    const entry = files.stat(ref).isDirectory() ? packDirEntry(ref) : ref;
    if (!entry) return undefined;
    return readManifest(entry, path.dirname(entry)).name;
  } catch {
    return undefined;
  }
}

/**
 * The install entry (the file or folder directly in `packsDir`) of a pack there
 * that declares `name`, or null when none does. A ref at or under one of
 * `except` (the install's own target, its staging folder) is skipped, so a
 * reinstall over the same file or folder, a versioned folder's versions
 * included, is a refresh and not a clash.
 */
export function findPackDeclaring(packsDir: string, name: string, except: string[]): string | null {
  const skipped = except.map((p) => path.resolve(p));
  for (const ref of discoverPacks(packsDir)) {
    const at = path.resolve(ref);
    if (skipped.some((s) => at === s || at.startsWith(s + path.sep))) continue;
    if (declaredPackName(ref) === name) return path.relative(packsDir, ref).split(path.sep)[0];
  }
  return null;
}

function isRuleShaped(r: unknown): r is SddRule {
  if (!r || typeof r !== 'object') return false;
  const c = r as Record<string, unknown>;
  return typeof c.name === 'string' && Array.isArray(c.codes) && typeof c.check === 'function';
}

function mergePack(out: LoadedExtensions, pack: DeclarativePack, ref: string, scope: LoadedPackScope, packDir: string): void {
  // The built-in pack's name is reserved: a project or global pack never takes it.
  if (scope !== 'builtin' && pack.name === BUILTIN_PACK_NAME) {
    throw new Error(`the pack name "${BUILTIN_PACK_NAME}" is reserved for the packs wairon ships; rename this pack`);
  }
  out.packNames.push(pack.name);
  out.packs.push({ name: pack.name, ref, scope, version: pack.version });
  // Later packs win on collision — pack order in project.yaml is precedence.
  const own = contributionOf(out, pack.name);
  Object.assign(out.profiles, pack.profiles);
  Object.assign(own.profiles, pack.profiles);
  for (const [lang, def] of Object.entries(pack.languages)) {
    const key = lang.toLowerCase();
    const existing = out.languages[key];
    out.languages[key] = { unsupportedFlow: { ...existing?.unsupportedFlow, ...def.unsupportedFlow } };
    own.languages[key] = { unsupportedFlow: { ...own.languages[key]?.unsupportedFlow, ...def.unsupportedFlow } };
  }
  // Skills and patterns are namespaced by pack id (skills at install time, pattern
  // ids by convention), so they accumulate across packs with their provenance.
  for (const s of pack.skills) out.skills.push({ ...s, pack: pack.name, packVersion: pack.version, sourcePath: path.resolve(packDir, s.source) });
  for (const p of pack.patterns) out.patterns.push({ ...p, pack: pack.name });
  // Practices are selected by bare id, so an id means one practice: the first
  // pack to declare it keeps it, and a later repeat is a load error.
  for (const p of pack.practices) {
    const first = out.practices.find((q) => q.id === p.id);
    if (first) {
      out.errors.push(`Extension pack "${pack.name}" declares practice "${p.id}", which pack "${first.pack}" already declares; the later declaration is ignored.`);
      continue;
    }
    out.practices.push({ ...p, pack: pack.name });
  }
  // Guarantee tokens are a flat vocabulary — same token from two packs is one token.
  out.guarantees = [...new Set([...out.guarantees, ...pack.guarantees])];
  own.guarantees = [...new Set([...own.guarantees, ...pack.guarantees])];
  // External-system packages accumulate per catalogue entry id, lower-cased and deduped.
  for (const [id, packages] of Object.entries(pack.externalSystemPackages ?? {})) {
    const key = id.toLowerCase();
    out.externalSystemPackages[key] = [...new Set([...(out.externalSystemPackages[key] ?? []), ...packages.map((p) => p.toLowerCase())])];
  }
  // Assertions accumulate with provenance; the namespaced code keeps packs collision-free.
  for (const a of pack.assertions) out.assertions.push({ ...a, pack: pack.name, fullCode: assertionFullCode(pack.name, a.code) });
  // Instruction blocks accumulate in LOAD order — unlike every other merged
  // field, order is meaning here (it is append order in the composed
  // instructions), so blocks are never deduped or overwritten on collision.
  for (const b of pack.instructions) out.instructions.push({ ...b, pack: pack.name });
}

/**
 * Load extension packs from scoped refs. Path-like refs (relative, absolute,
 * or *.yaml) resolve against the project root; a directory ref loads its
 * pack entry file; anything else resolves as a module id from the project
 * root (Node semantics).
 */
const isYamlPath = (p: string): boolean => /\.ya?ml$/i.test(p);

/**
 * Resolve a ref to a concrete load target: a path-like ref (relative, absolute,
 * or *.yaml) against the project root — a directory resolving to its pack entry
 * file (throwing when it has none) — otherwise a Node module id returned as-is
 * for resolution from the project root.
 */
export function resolvePackRef(ref: string, projectRoot: string): string {
  const pathLike = ref.startsWith('.') || path.isAbsolute(ref) || isYamlPath(ref);
  if (!pathLike) return ref;
  const resolved = path.resolve(projectRoot, ref);
  if (files.exists(resolved) && files.stat(resolved).isDirectory()) {
    const entry = packDirEntry(resolved);
    if (!entry) throw new Error(`directory pack has no entry file (${PACK_DIR_ENTRIES.join(' | ')})`);
    return entry;
  }
  return resolved;
}

/**
 * Read a resolved target's pack manifest, deserializing it into a DeclarativePack
 * (with any programmatic rules attached): a *.yaml/*.yml target is parsed as YAML
 * (throwing on a missing/empty file); any other target is required as a CommonJS
 * module resolved from `resolveFrom` (the directory a relative module target is
 * resolved against) and its default/module export used. A read/require/
 * parse failure propagates to the caller, which records an EXTENSION_LOAD_ERROR.
 */
export function readManifest(target: string, resolveFrom: string): ExtensionPack {
  if (isYamlPath(target)) {
    const raw = readYamlFile(target);
    if (raw == null) throw new Error('file not found or empty');
    return { ...DeclarativePackSchema.parse(raw), rules: [] };
  }
  const req = createRequire(path.join(resolveFrom, 'package.json'));
  const modRaw: unknown = req(target);
  const mod = ((modRaw as { default?: unknown })?.default ?? modRaw) as Record<string, unknown>;
  const parsed = DeclarativePackSchema.parse({
    name: mod.name ?? target,
    version: mod.version,
    description: mod.description,
    homepage: mod.homepage,
    repository: mod.repository,
    license: mod.license,
    profiles: mod.profiles ?? {},
    languages: mod.languages ?? {},
    skills: mod.skills ?? [],
    patterns: mod.patterns ?? [],
    practices: mod.practices ?? [],
    guarantees: mod.guarantees ?? [],
    externalSystemPackages: mod.externalSystemPackages ?? {},
    assertions: mod.assertions ?? [],
    instructions: mod.instructions ?? [],
    applyByDefault: mod.applyByDefault ?? false,
  });
  const rules: SddRule[] = [];
  for (const r of (mod.rules as unknown[] | undefined) ?? []) {
    if (!isRuleShaped(r)) throw new Error('each entry of `rules` must be an SddRule ({ name, description, codes, check })');
    rules.push(r);
  }
  return { ...parsed, rules };
}

export function loadExtensionPacks(refs: PackRef[], projectRoot: string): LoadedExtensions {
  const out = emptyExtensions();
  for (const ref of refs) loadRefInto(out, ref, projectRoot);
  return out;
}

/** One ref to load, or — for a candidate whose manifest is supplied — the manifest to merge in its place. */
interface LoadItem extends PackRef {
  manifest?: ExtensionPack;
}

/** A programmatic rule, merged and recorded with the pack it came from. */
function pushRule(out: LoadedExtensions, pack: string, rule: SddRule): void {
  out.rules.push(rule);
  contributionOf(out, pack).rules.push(rule);
}

/** Load one ref into the accumulated result; a failure is recorded as a load error, never thrown. */
function loadRefInto(out: LoadedExtensions, { ref, scope, manifest: supplied }: LoadItem, projectRoot: string): void {
  try {
    if (supplied) {
      // A manifest supplied with a candidate (not on disk yet) is merged at its entry's position.
      mergePack(out, supplied, ref, scope, path.resolve(projectRoot, ref));
      for (const r of supplied.rules) pushRule(out, supplied.name, r);
      return;
    }
    const target = resolvePackRef(ref, projectRoot);
    const manifest = readManifest(target, projectRoot);
    mergePack(out, manifest, ref, scope, path.dirname(target));
    for (const r of manifest.rules) pushRule(out, manifest.name, r);
  } catch (e) {
    out.errors.push(`Extension pack "${ref}" failed to load: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Load extension packs from plain refs (all project-scoped). The simple
 * programmatic API — see loadExtensionPacks for scoped loading.
 */
export function loadExtensions(packRefs: string[], projectRoot: string): LoadedExtensions {
  return loadExtensionPacks(packRefs.map(ref => ({ ref, scope: 'project' as const })), projectRoot);
}

/**
 * extension_orchestrator.loadProjectExtensions — load everything governing the
 * current project: the stored configuration loaded by loadFor, the same loader
 * a dry run uses over a candidate configuration. Used by validateProject when
 * the caller doesn't inject extensions explicitly; an uninitialized project,
 * or one whose configuration cannot be read, simply has none.
 */
export function loadProjectExtensions(): LoadedExtensions {
  // Step 1: the stored configuration.
  let config: ProjectConfig | null;
  try {
    config = projectConfigRepository.load();
  } catch {
    config = null;
  }
  // Steps 2-3: no readable configuration, no packs.
  if (!config) return emptyExtensions();
  // Steps 4-5: the one loader.
  return loadFor(config);
}

/** Whether a configured entry is the candidate's own entry (the same selection name, or the same path). */
function isCandidateEntry(entry: string | PackSelection, candidate: PackCandidate | undefined): boolean {
  const target = candidate?.entry;
  if (target === undefined) return false;
  if (typeof target === 'string') return entry === target;
  return typeof entry !== 'string' && entry.name === target.name;
}

/**
 * extension_orchestrator.loadFor — load everything that would govern a project
 * under the given configuration, which need not be the stored one: machine-wide
 * packs when the configuration enables them, then its declared entries (legacy
 * path refs, and by-name selections resolved against the bundle then the
 * store), project packs winning on collision, an unresolvable selection
 * recorded under its own code. With a candidate whose manifest is supplied,
 * that manifest is merged at the candidate entry's position instead of
 * resolving the entry. Writes nothing. Never throws.
 */
export function loadFor(config: ProjectConfig, candidate?: PackCandidate): LoadedExtensions {
  try {
    const projectRoot = getProjectRoot();
    const refs: LoadItem[] = [];
    const unresolved: PackSelectionFailure[] = [];
    const supplied = candidate?.manifest && !candidate.remove ? candidate.manifest : undefined;

    // Steps 3-5: the packs wairon ships come first, for every project; they apply nowhere
    // until a project's practices selection names one of their practices.
    for (const ref of discoverPacks(builtinPacksDir())) refs.push({ ref, scope: 'builtin' });

    // Machine-wide packs next — off by default, a project's doctrine is what it declares.
    if (globalPacksEnabled(config)) {
      for (const ref of discoverPacks(globalPacksDir())) refs.push({ ref, scope: 'global' });
    }

    for (const entry of config.extensions?.packs ?? []) {
      // Step 5 (candidate half): a supplied manifest stands in for its entry.
      if (supplied && isCandidateEntry(entry, candidate)) {
        refs.push({ ref: packEntryLabel(entry), scope: 'project', manifest: supplied });
        continue;
      }
      // Legacy path/module ref — resolved as it always was.
      if (typeof entry === 'string') {
        refs.push({ ref: entry, scope: 'project' });
        continue;
      }
      // Step 1: a SELECTION resolved to a concrete pack, or why it could not be.
      const resolution = resolveSelection(entry, projectRoot);
      // A ref and a finding are not exclusive: drift resolves AND reports.
      if (resolution.ref) refs.push({ ref: resolution.ref, scope: 'project' });
      if (resolution.failure) unresolved.push(resolution.failure);
    }

    // Steps 4-5: each ref resolved, read, parsed and merged.
    const loaded = emptyExtensions();
    for (const item of refs) loadRefInto(loaded, item, projectRoot);
    // A declared-but-unresolvable pack is reported under its OWN code (absent /
    // wrong version / wrong content) rather than as a generic load error, because
    // the remedies differ. Never a silent skip: validation must not appear clean
    // while the declared doctrine is absent.
    loaded.selectionFailures.push(...unresolved);
    // Step 6.
    return loaded;
  } catch {
    return emptyExtensions();
  }
}

/**
 * extension_orchestrator.manifestOf — the manifest one pack entry resolves to,
 * read the loader's way: a selection resolved against the bundle then the
 * store (a pinned integrity verified), a legacy path ref against the project
 * root. Null when it does not resolve or fails to parse. Writes nothing.
 */
export function manifestOf(entry: string | PackSelection): ExtensionPack | null {
  const projectRoot = getProjectRoot();
  let ref: string;
  // Step 1: a by-name selection?
  if (typeof entry !== 'string') {
    // Step 2: resolved against the bundle, then the store.
    const resolution = resolveSelection(entry, projectRoot);
    // Steps 3-4: nothing resolved.
    if (!resolution.ref) return null;
    ref = resolution.ref;
  } else {
    ref = entry;
  }
  try {
    // Step 5: the concrete load target. Step 6: its manifest.
    const target = resolvePackRef(ref, projectRoot);
    // Step 7.
    return readManifest(target, projectRoot);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Migration diagnostics (`wairon doctor`)
//
// Global packs auto-load for every project unless a project opts out, which means
// doctrine can apply to a project that never mentioned it. Moving to explicit
// selection has one dangerous direction: a project that relied on implicit global
// loading would silently lose rules and go QUIET rather than loud. These
// diagnostics make the implicit set visible BEFORE that happens, so `doctor --fix`
// can convert it into explicit selections that survive the change.
// ---------------------------------------------------------------------------

/** What `wairon doctor` reports about this project's packs. */
export interface PackDiagnosis {
  /** True when the project never decided about machine-wide packs — so the default governs it. */
  globalsUndeclared: boolean;
  /**
   * Installed packs this project does NOT apply. When `globalsUndeclared`, these
   * are the packs that WOULD have applied under the old machine-wide default —
   * the migration set, worth flagging in case the project relied on them.
   */
  notApplied: { name: string; version: string; origin?: string }[];
  /** Declared selections that do not resolve; the gate already errors on these. */
  unresolved: { label: string; message: string }[];
  /** Machine-wide packs this project applies because it opted IN explicitly. */
  globalsApplied: { name: string; version: string }[];
}

/**
 * The store packs whose manifests declare `applyByDefault: true`, as selections
 * ready to seed into a NEW project (`wairon init`).
 *
 * The distinction that matters: a machine-wide install becomes a default for
 * projects created from now on — written into the new project's config, visible in
 * review and removable — rather than retroactive authority over every project on
 * disk. Never throws; a machine with no such packs seeds nothing.
 */
export function defaultPackSelections(): PackSelection[] {
  try {
    const out: PackSelection[] = [];
    for (const pack of listInstalledPacks()) {
      const entry = packDirEntry(pack.path) ?? pack.path;
      let manifest: DeclarativePack;
      try {
        manifest = readManifest(entry, path.dirname(entry));
      } catch {
        continue; // a pack that will not load seeds nothing
      }
      if (!manifest.applyByDefault) continue;
      out.push({
        name: pack.name,
        version: pack.version,
        ...(pack.origin && /^[a-z][a-z0-9+.-]*:\/\//i.test(pack.origin) ? { source: pack.origin } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Diagnose this project's pack situation for `wairon doctor`. Never throws. */
export function diagnoseProjectPacks(): PackDiagnosis {
  const empty: PackDiagnosis = { globalsUndeclared: false, notApplied: [], unresolved: [], globalsApplied: [] };
  try {
    const config = projectConfigRepository.load();
    if (!config) return empty;
    // Whether `extensions.useGlobalPacks` is set in the document itself. The schema
    // defaults it to false, so the parsed configuration cannot tell "never decided"
    // from "explicitly false". Only a project that never decided may have relied on
    // machine-wide packs applying by default, so only that project needs migrating.
    const globalsUndeclared = !projectConfigRepository.declaresGlobalPacks();
    const projectRoot = getProjectRoot();
    const entries = config.extensions?.packs ?? [];

    // Selections that do not resolve — reported with the same message the gate uses.
    const unresolved: PackDiagnosis['unresolved'] = [];
    const selectedNames = new Set<string>();
    for (const entry of entries) {
      if (typeof entry === 'string') continue;
      selectedNames.add(entry.name);
      const resolution = resolveSelection(entry, projectRoot);
      if (resolution.failure) {
        unresolved.push({ label: packEntryLabel(entry), message: `[${resolution.failure.code}] ${resolution.failure.message}` });
      }
    }

    const installed = listInstalledPacks();
    const globalsOn = globalPacksEnabled(config);

    // Machine-wide packs this project applies by opting in — surfaced so the
    // dependency on machine state is visible rather than assumed.
    const globalsApplied: PackDiagnosis['globalsApplied'] = [];
    if (globalsOn) {
      for (const ref of discoverPacks(globalPacksDir())) {
        const match = installed.find((p) => path.resolve(p.path) === path.resolve(ref));
        if (match) globalsApplied.push({ name: match.name, version: match.version });
      }
    }

    const applying = new Set([...selectedNames, ...globalsApplied.map((p) => p.name)]);
    const notApplied = installed
      .filter((p) => !applying.has(p.name))
      .map((p) => ({ name: p.name, version: p.version, origin: p.origin }));

    return { globalsUndeclared, notApplied, unresolved, globalsApplied };
  } catch {
    return empty;
  }
}

/**
 * A stable human label for a config pack entry — the path for a legacy ref, or
 * `name[@version]` for a selection. For messages and listings, never for loading.
 */
export function packEntryLabel(entry: string | PackSelection): string {
  if (typeof entry === 'string') return entry;
  return entry.version ? `${entry.name}@${entry.version}` : entry.name;
}

/**
 * The loadable ref for one config pack entry: a legacy path/module ref passes
 * through unchanged; a selection is resolved against the committed bundle, then
 * the store. Returns null when a selection cannot be resolved (the caller decides
 * whether that is an error it reports or an entry it skips).
 */
export function packEntryRef(entry: string | PackSelection, projectRoot: string): string | null {
  if (typeof entry === 'string') return entry;
  return resolveSelection(entry, projectRoot).ref ?? null;
}

/**
 * Resolve one pack selection to a loadable ref: the committed BUNDLE first (so a
 * clone and CI resolve with an empty store and no network), then this wairon
 * install's STORE. Returns the failure message instead of throwing, so one
 * unresolvable selection never suppresses the packs that did resolve.
 */
function resolveSelection(
  selection: PackSelection,
  projectRoot: string,
): { ref?: string; failure?: PackSelectionFailure } {
  const wanted = selection.version ? `${selection.name}@${selection.version}` : selection.name;
  const fail = (code: PackFailureCode, message: string) =>
    ({ failure: { code, severity: 'error' as const, name: selection.name, message } });

  // 1. The committed bundle under .wai/packs/<name>/[<version>/].
  const bundled = findBundledPack(projectRoot, selection);
  if (bundled) {
    // The bundle WINS over the store, which makes it the most important place to
    // honour a pin — not the place to skip it. Verified from actual content.
    const mismatch = verifyIntegrity(selection, bundled, `the committed bundle at ${bundled}`);
    if (mismatch) return { ref: undefined, failure: mismatch };
    // Drift does NOT block: the bundle is the repository's truth and still
    // applies. It is reported so "my store edit isn't taking effect" is visible
    // instead of mysterious.
    return { ref: bundled, failure: detectBundleStoreDrift(selection, bundled) };
  }

  // 2. The machine's pack store.
  const installed = resolveInstalledPack(selection.name, selection.version);
  if (!installed) {
    const hint = selection.source
      ? `Run \`wairon pack sync\` to install every declared pack from its recorded source (this one: ${selection.source}).`
      : 'Install it with `wairon pack install <source>` and re-select it — this selection records no source, so it cannot be fetched automatically.';

    // A pinned version missing while OTHER versions of the pack are installed is
    // a different problem from the pack being absent entirely, and the fix
    // differs: adjust the pin, versus obtain the pack at all.
    const otherVersions = listInstalledPacks().filter((p) => p.name === selection.name);
    if (selection.version && otherVersions.length > 0) {
      return fail(
        'PACK_VERSION_UNSATISFIED',
        `Pack "${wanted}" is declared by this project, but no installed version satisfies the pin. Installed: ${otherVersions.map((p) => p.version).join(', ')}. Re-pin the selection (\`wairon pack use ${selection.name}@<version> --pin\`), or install the pinned version. ${hint}`,
      );
    }
    return fail(
      'PACK_NOT_INSTALLED',
      `Pack "${wanted}" is declared by this project but is not installed in this wairon install (${packStoreDir()}) and is not bundled under .wai/packs/. ${hint}`,
    );
  }
  // Verified from CONTENT, not from the digest recorded in the store's install
  // record: a recorded digest is only as trustworthy as the last thing that wrote
  // it, so trusting it would let an edited store pack satisfy a pin it no longer
  // matches. A pin means "these bytes", or it means nothing.
  const mismatch = verifyIntegrity(selection, installed.path, installed.path);
  if (mismatch) return { ref: undefined, failure: mismatch };
  return { ref: installed.path };
}

/**
 * Check a resolved pack's actual content against the selection's `integrity` pin.
 * Returns null when nothing is pinned (the pin is opt-in) or when it matches.
 *
 * Deliberately recomputes rather than reading any recorded digest: the whole
 * point of a pin is to detect content that changed without the metadata changing.
 * Only runs when a pin exists, so the cost lands exactly where the guarantee was
 * requested and nowhere else.
 */
function verifyIntegrity(
  selection: PackSelection,
  packDir: string,
  where: string,
): PackSelectionFailure | null {
  if (!selection.integrity) return null;
  const actual = computePackDigest(packDir);
  if (actual === selection.integrity) return null;
  const wanted = selection.version ? `${selection.name}@${selection.version}` : selection.name;
  return {
    code: 'PACK_INTEGRITY_MISMATCH',
    severity: 'error',
    name: selection.name,
    message: `Pack "${wanted}" resolved to content that does not match the pinned integrity: expected ${selection.integrity}, found ${actual} (${where}). The pack was modified after it was pinned — reinstall or re-bundle the pinned version, or update the pin with \`wairon pack use ${selection.name} --pin\` if the change is intended.`,
  };
}

/**
 * Warn when a committed bundle and the pack store hold DIFFERENT content for the
 * same `name@version`. The bundle wins, so without this the store copy is simply
 * ignored — which reads as "my edit to the pack had no effect" with no explanation.
 *
 * Only compares when a store copy of that exact version exists, so a project that
 * merely bundles its packs pays no extra I/O. A hand-placed bundle directly under
 * `<name>/` carries no version and is skipped: there is nothing unambiguous to
 * compare it against.
 */
/**
 * Whether a bundle is the committed copy of a legacy single-file store pack: the
 * bundle directory holds that file's bytes as its entry file and nothing else.
 * The two digests differ only by the entry's name, which is not a difference in
 * content.
 */
function bundlesSingleFile(bundleDir: string, storePath: string): boolean {
  try {
    if (!files.stat(storePath).isFile()) return false;
    const entry = packDirEntry(bundleDir);
    if (!entry || files.list(bundleDir).length !== 1) return false;
    return files.readBytes(entry).equals(files.readBytes(storePath));
  } catch {
    return false;
  }
}

function detectBundleStoreDrift(
  selection: PackSelection,
  bundleDir: string,
): PackSelectionFailure | undefined {
  const bundledVersion = path.basename(bundleDir);
  const installed = resolveInstalledPack(selection.name, bundledVersion);
  if (!installed) return undefined;

  const bundleDigest = computePackDigest(bundleDir);
  const storeDigest = computePackDigest(installed.path);
  if (bundleDigest === storeDigest) return undefined;
  if (bundlesSingleFile(bundleDir, installed.path)) return undefined;

  return {
    code: 'PACK_STORE_DRIFT',
    severity: 'warning',
    name: selection.name,
    message: `Pack "${selection.name}@${bundledVersion}" differs between the committed bundle and the pack store: bundle ${bundleDigest}, store ${storeDigest}. The BUNDLE applies (it is the repository's own copy), so changes to the installed copy have no effect here. Re-bundle to adopt the store's version (\`wairon pack bundle ${selection.name}\`), or publish the change as a new version.`,
  };
}

/**
 * A bundled copy of a selection, if the project commits one. `<name>/<version>/`
 * is preferred; `<name>/` directly is accepted so a hand-placed bundle works.
 */
function findBundledPack(projectRoot: string, selection: PackSelection): string | null {
  const base = path.join(projectRoot, '.wai', 'packs', selection.name);
  if (selection.version) {
    const pinned = path.join(base, selection.version);
    return packDirEntry(pinned) ? pinned : null;
  }
  if (packDirEntry(base)) return base;
  // Unpinned: take the newest bundled version.
  let versions: files.DirEntry[];
  try {
    versions = files.listEntries(base);
  } catch {
    return null;
  }
  let best: { version: string; dir: string } | null = null;
  for (const v of versions) {
    if (!v.isDirectory()) continue;
    const dir = path.join(base, v.name);
    if (!packDirEntry(dir)) continue;
    if (!best || isNewerVersion(best.version, v.name)) best = { version: v.name, dir };
  }
  return best?.dir ?? null;
}
