import { files } from '../io/index.js';
import * as path from 'path';
import { z } from 'zod';
import { RulesConfigSchema } from '../models/project.js';
import { INSTRUCTION_CHANNELS, type InstructionChannel } from '../models/pack-instructions.js';

// Shared by extension_orchestrator (extensions.ts) and pack_source_adapter
// (pack-sources.ts): the declarative pack manifest schemas the orchestrator
// judges and the adapter parses, and the entry-file lookup both resolve packs by.

/** Entry-file names that make a directory a pack. */
const PACK_DIR_ENTRIES = ['pack.yaml', 'pack.yml', 'pack.cjs', 'pack.js', 'index.cjs', 'index.js'];

/** The entry-file names that make a directory a pack, for messages. */
export const packDirEntryNames = (): string[] => PACK_DIR_ENTRIES;

/** The entry file of a directory pack, or null if the directory isn't one. */
export function packDirEntry(dir: string): string | null {
  for (const name of PACK_DIR_ENTRIES) {
    const p = path.join(dir, name);
    if (files.exists(p)) return p;
  }
  return null;
}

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

