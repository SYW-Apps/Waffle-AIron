import * as path from 'path';
import { z } from 'zod';
// The zod 3 wording of refused values, set before any parse (models/zod-messages.ts).
import './zod-messages';
import { CustomTargetSchema } from './agent.js';
import { ExecutionConfigSchema } from './execution.js';
import { isNewerVersion } from '../utils/version.js';
import { ownGet } from '../utils/own.js';
import { identifierProblem, MAX_IDENTIFIER_LENGTH } from './identifiers.js';
import { ClonedFromSchema } from './clone-origin.js';
import { nameWords } from './method-names.js';

// ---------------------------------------------------------------------------
// Project configuration — lives at .wai/project.yaml
//
// This is the primary project-level config. It is human-edited and defines
// which output targets are active, project metadata, and high-level rules.
// ---------------------------------------------------------------------------

/** target_source — where a target's tool gets the wairon MCP server and the built-in skills: the project, or the wairon plugin. */
export const TargetSourceSchema = z.enum(['project', 'plugin']);
export type TargetSource = z.infer<typeof TargetSourceSchema>;

/** The built-in targets whose tool has a wairon plugin; copilot and custom targets have none. */
const PLUGIN_TARGET_TYPES = ['claude', 'codex', 'cursor', 'agy', 'gemini'];

export const BuiltinTargetConfigSchema = z.object({
  type: z.enum(['claude', 'gemini', 'agy', 'cursor', 'copilot', 'codex']),
  /** Output directory for generated agent files, relative to project root */
  outputDir: z.string(),
  /** Whether this target is active */
  enabled: z.boolean().default(true),
  /** Where the tool gets the wairon MCP server and built-in skills; `project` when absent. */
  via: TargetSourceSchema.optional(),
}).refine((t) => t.via !== 'plugin' || PLUGIN_TARGET_TYPES.includes(t.type), {
  message: 'via: plugin is not available for this target: its tool has no wairon plugin',
  path: ['via'],
});
export type BuiltinTargetConfig = z.infer<typeof BuiltinTargetConfigSchema>;

export const CustomTargetConfigSchema = CustomTargetSchema.extend({
  enabled: z.boolean().default(true),
  via: TargetSourceSchema.optional(),
}).refine((t) => t.via !== 'plugin', {
  message: 'via: plugin is not available for a custom target: it has no wairon plugin',
  path: ['via'],
});
export type CustomTargetConfig = z.infer<typeof CustomTargetConfigSchema>;

export const TargetConfigSchema = z.union([BuiltinTargetConfigSchema, CustomTargetConfigSchema]);
export type TargetConfig = z.infer<typeof TargetConfigSchema>;

export const NamingRuleConfigSchema = z.object({
  /** Casing style or regular expression for subsystem names/IDs */
  subsystems: z.string().optional(),
  /** Casing style or regular expression for component names/IDs */
  components: z.string().optional(),
  /** Casing style or regular expression for interface names/IDs */
  interfaces: z.string().optional(),
  /** Casing style or regular expression for general type names/IDs */
  types: z.string().optional(),
  /** Casing style or regular expression for entity type names/IDs */
  entities: z.string().optional(),
  /** Casing style or regular expression for value-object type names/IDs */
  valueObjects: z.string().optional(),
  /**
   * Casing style or regular expression for contract method names. When
   * unset, the project keeps the casing its own contract methods already use
   * (methodCasingFor); the target language never decides it — code renders
   * the neutral names in its own convention (methodCodeName).
   */
  methods: z.string().optional(),
  /** Casing style or regular expression for general type fields */
  fields: z.string().optional(),
  /** Casing style or regular expression for constants/enum variants */
  constants: z.string().optional(),
  /** Casing style or regular expression for parameters/variables */
  variables: z.string().optional(),
  /** Stereotype-specific naming rules (prefixes, suffixes, regexes) */
  stereotypes: z.record(z.string(), z.object({
    match: z.enum(['id', 'name', 'both']).default('both'),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
    regex: z.string().optional(),
  })).optional(),
});
export type NamingRuleConfig = z.infer<typeof NamingRuleConfigSchema>;

/** The casings a project's own method names vote for, in tie-break order (camelCase wins a tie). */
const VOTED_CASINGS: ReadonlyArray<readonly [string, RegExp]> = [
  ['camelCase', /^[a-z][a-zA-Z0-9]*$/],
  ['PascalCase', /^[A-Z][a-zA-Z0-9]*$/],
  ['snake_case', /^[a-z0-9]+(_[a-z0-9]+)*$/],
];

/**
 * naming_rule_config.methodCasingFor — the casing a contract method name must
 * have in this project: the configured `methods` casing when set, else the
 * casing most of the project's own multi-word method names already use
 * (camelCase, PascalCase or snake_case; a tie, or no multi-word name yet, is
 * camelCase). The caller hands only the project's own contract method names —
 * drafts included, never one taken from another project's extension point or
 * an external's pinned contract. One-word names fit every casing and decide
 * nothing. The target language plays no part. Pure.
 */
export function methodCasingFor(naming: Pick<NamingRuleConfig, 'methods'> | undefined, observedNames: Iterable<string>): string {
  if (naming?.methods) return naming.methods;
  const votes = new Map<string, number>();
  for (const name of observedNames) {
    if (nameWords(name).length < 2) continue;
    const casing = VOTED_CASINGS.find(([, pattern]) => pattern.test(name))?.[0];
    if (casing) votes.set(casing, (votes.get(casing) ?? 0) + 1);
  }
  let best = 'camelCase';
  let top = 0;
  let tied = false;
  for (const [casing] of VOTED_CASINGS) {
    const count = votes.get(casing) ?? 0;
    if (count > top) { best = casing; top = count; tied = false; }
    else if (count === top && count > 0) tied = true;
  }
  return tied ? 'camelCase' : best;
}

/** The casing styles a naming setting may name, as the naming-conventions rule reads them. */
const CASING_STYLES: Readonly<Record<string, RegExp>> = {
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  PascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  snake_case: /^[a-z0-9]+(_[a-z0-9]+)*$/,
  'kebab-case': /^[a-z0-9]+(-[a-z0-9]+)*$/,
  UPPER_CASE: /^[A-Z0-9]+(_[A-Z0-9]+)*$/,
};

/**
 * Whether a method name fits a casing (methodCasingFor's answer): a known
 * style, or a configured regular expression on top of the identifier grammar.
 * An unreadable expression refuses nothing here (the naming rule reports it as
 * INVALID_NAMING_PATTERN). Pure.
 */
export function fitsMethodCasing(name: string, casing: string): boolean {
  const known = ownGet(CASING_STYLES, casing);
  if (known) return known.test(name);
  try {
    return new RegExp(casing).test(name);
  } catch {
    return true;
  }
}

export const DocumentationRuleConfigSchema = z.object({
  /** Minimum character length for description fields */
  minDescriptionLength: z.number().int().nonnegative().optional(),
  /** Force subsystem, component, interface, and type specs to have non-empty descriptions */
  requireDescriptions: z.boolean().optional(),
  /** Force interface and type methods to have non-empty descriptions */
  requireMethodDescriptions: z.boolean().optional(),
  /** Force type fields to have non-empty descriptions */
  requireFieldDescriptions: z.boolean().optional(),
});
export type DocumentationRuleConfig = z.infer<typeof DocumentationRuleConfigSchema>;

export const ComplexityRuleConfigSchema = z.object({
  /** Maximum number of parameters allowed on a single interface method */
  maxMethodParams: z.number().int().nonnegative().optional(),
  /** Maximum number of methods allowed on a single interface contract */
  maxInterfaceMethods: z.number().int().nonnegative().optional(),
  /** Maximum number of dependencies allowed on a single component */
  maxComponentDependencies: z.number().int().nonnegative().optional(),
  /**
   * Maximum number of narrative steps allowed in a single method
   * implementation, reported as a warning. The narrative-complexity rule
   * applies a default of 25 when this is unset — the default belongs to the
   * rule, not this schema.
   */
  maxNarrativeSteps: z.number().int().nonnegative().optional(),
  /** Maximum number of direct components allowed in a single subsystem */
  maxSubsystemComponents: z.number().int().nonnegative().optional(),
  /**
   * Maximum cyclomatic complexity a realized function may measure (exact AST
   * grade) while its method is open (no narrative steps, no declared calls) —
   * above it the open-complexity lint fires (UNNARRATED_COMPLEXITY).
   * Default 8 when unset.
   */
  maxUnnarratedComplexity: z.number().int().nonnegative().optional(),
  /**
   * Step count above which a narrative is an error rather than a warning. No
   * default: unset means the step count only ever warns.
   */
  narrativeStepsHardMax: z.number().int().nonnegative().optional(),
  /**
   * The complexity band (linear | simple | moderate | complex | severe) a
   * narrative may reach before it warns. Defaults to moderate when unset, so
   * complex and severe warn.
   */
  cognitiveWarnAbove: z.string().optional(),
  /**
   * The complexity band above which a narrative is an error rather than a
   * warning. No default: unset means the cognitive band only ever warns.
   */
  maxCognitiveLevel: z.string().optional(),
});
export type ComplexityRuleConfig = z.infer<typeof ComplexityRuleConfigSchema>;

/**
 * Where this project's own source code lives, and what of it no spec claims
 * yet. Declaring a source root is what OPTS a project into the
 * unclaimed-source check: with no root the walk finds nothing and the check is
 * silent, so upgrading wairon never floods an existing project.
 *
 * `unclaimed` is a one-way debt register, not a suppression. A lint.allow
 * hides one finding behind one spec, forever, and is read only by whoever
 * opens that spec; this list is the WHOLE debt in one reviewable place, it
 * can only be shortened (an entry the walk no longer finds unclaimed is
 * STALE_UNCLAIMED_ENTRY), and a file that is neither claimed nor listed is
 * reported. That is what makes "the list cannot grow silently" a property
 * rather than a hope.
 */
/**
 * Why a conformance finding is carried instead of fixed. A register that
 * records only WHAT it holds is a suppression list with extra steps; the kind
 * is what lets a reader tell debt to pay from a limit to live with, and it is
 * required for exactly that reason.
 *
 *  - `drift`      the spec and the code genuinely disagree, and an author
 *                 fixes one of them. Debt, and whose it is is known.
 *  - `undecided`  the finding is right and the fix waits on a modelling
 *                 decision nobody has taken. Debt, but a decision comes first.
 *  - `owed`       the design is deliberately ahead of its code: the spec is
 *                 approved and the code has yet to be written. Debt, and
 *                 whose it is is known; the entry stops applying once the code
 *                 realizes the design (UNREALIZED_METHOD,
 *                 METHOD_SOURCE_PATH_MISSING).
 *  - `unreadable` the analysis cannot follow the shape the code is written in,
 *                 so it reports what it did not check. Nothing in this tree is
 *                 wrong: a limit, until the reader learns the shape.
 */
export const CarriedDebtKindSchema = z.enum(['drift', 'undecided', 'owed', 'unreadable']);
export type CarriedDebtKind = z.infer<typeof CarriedDebtKindSchema>;

/**
 * One carried finding, named precisely enough that the register can only hold
 * what would otherwise fire — and, crucially, precisely enough that a finding
 * which AGGREGATES cannot grow behind it.
 */
export const CarriedFindingSchema = z.object({
  /** The issue code, which must be one a rule declares CARRYABLE — anything else is UNCARRYABLE_FINDING, an error. */
  code: z.string(),
  /** The spec the finding is anchored to. */
  spec: z.string(),
  /** The site inside that spec the finding names — for the code-vs-spec call checks, the contract method. */
  at: z.string(),
  /**
   * The units an aggregating finding covers: the crossings of one
   * UNDECLARED_COLOCATED_CALL, the steps of one CALL_STEP_UNREALIZED. Keyed by
   * code + spec + site ALONE, a 24th crossing added to a finding that already
   * lists 23 would be carried by an entry nobody wrote for it — so a live
   * finding is carried only when every unit it reports is listed here, and a
   * unit that appears is reported as new.
   */
  covers: z.array(z.string()).optional(),
});
export type CarriedFinding = z.infer<typeof CarriedFindingSchema>;

/**
 * One REASON, and the conformance findings it explains. The grouping is the
 * point: the same fact usually produces many findings (one file modelled as
 * five components produces a crossing per method), and a reason restated per
 * finding is prose that rots in N places instead of one.
 */
export const CarriedDebtSchema = z.object({
  /** Which of the three kinds this reason is (see CarriedDebtKindSchema). */
  kind: CarriedDebtKindSchema,
  /** The reason itself, in the author's own words — what is true here, and what paying it would take. */
  why: z.string().min(1),
  /**
   * This classification is PROVISIONAL, and this is what would settle it.
   *
   * A confident-sounding `why` that is wrong is worse than a missing one: it
   * reads as settled, so nobody looks again, and the register keeps counting
   * the finding under a kind that was never true. Nothing can check a reason
   * for truth — `kind` and `why` are prose, and STALE_CARRIED_FINDING only
   * ever catches "this stopped applying", never "this still applies for a
   * reason that has become false". What a register CAN do is let an author say
   * out loud that they are not sure yet, and then keep saying it: every run
   * counts the groups marked here beside the kind totals, so the uncertainty
   * is as loud as the debt.
   *
   * It is deliberately a SENTENCE and not a flag, and deliberately on the
   * reason GROUP rather than the finding: what is provisional is the reason,
   * and a reader deciding whether to pick this up needs to know what to
   * measure — "is the adapter really realized by the file that consumes it, or
   * is that a modelling error?" — not merely that somebody once hesitated. A
   * finding whose own classification is uncertain while its neighbours' is not
   * is a different reason, and belongs in its own group.
   *
   * There is no counterpart on `lint.allow`, and that is a decision, not an
   * omission: see the note on ConformanceRuleConfig.carried.
   */
  revisit: z.string().min(1).optional(),
  /** The findings this reason explains. */
  findings: z.array(CarriedFindingSchema),
});
export type CarriedDebt = z.infer<typeof CarriedDebtSchema>;

export const ConformanceRuleConfigSchema = z.object({
  /**
   * Project-relative paths holding this project's own source code; a
   * directory is walked recursively, a file names itself. Absolute or
   * parent-escaping entries are refused by containment, exactly as a
   * sourcePath is.
   */
  sourceRoots: z.array(z.string()).optional(),
  /**
   * Paths inside a source root that are not this project's code to claim —
   * vendored libraries, generated output, a chained subproject's own
   * directory (the child claims its files in its own run). A file at, or
   * under, one of these is never walked, so it is neither reported nor
   * carried as debt.
   */
  exclude: z.array(z.string()).optional(),
  /**
   * Project-relative directories holding this project's TESTS. Declaring none
   * means no test scan and no `testsToRevisit` on any write — opt-in on the
   * same terms as `sourceRoots`, so a project that never asked for it never
   * pays for it.
   *
   * Separate from `sourceRoots` deliberately: tests are not code the specs are
   * expected to claim, and putting them there would make every test file an
   * UNCLAIMED_SOURCE_FILE.
   */
  testRoots: z.array(z.string()).optional(),
  /**
   * The files under the source roots that no spec names yet, frozen. A listed
   * file is not reported; an unlisted one is UNCLAIMED_SOURCE_FILE; an entry
   * that is now claimed, proven a barrel, or no longer found is
   * STALE_UNCLAIMED_ENTRY.
   */
  unclaimed: z.array(z.string()).optional(),
  /**
   * The conformance findings this tree carries as declared debt, grouped by
   * the reason that explains them — `unclaimed`'s shape, for findings about
   * code a spec DOES claim.
   *
   * It is not a second lint.allow, and the difference is the claim each makes.
   * An allow says "this finding is wrong here, by design", and is meant to
   * live forever; an entry here says "this finding is RIGHT, and it is not
   * paid yet". A mechanism that cannot tell those apart can never be asked how
   * much the tree owes. Four properties keep it a register:
   *   • only a code a rule declares CARRYABLE may appear (UNCARRYABLE_FINDING,
   *     an error, which no allow and no --ci waiver can reach);
   *   • an entry carries a finding only when it lists EVERY unit that finding
   *     reports, so an aggregating finding cannot grow behind it;
   *   • an entry that stops applying — gone, or listing a unit no longer
   *     reported — is STALE_CARRIED_FINDING, so the register only shrinks;
   *   • every entry states its kind and its reason, and `wairon validate`
   *     prints the running total, so the debt is loud where a suppression is
   *     silent.
   *
   * A reason group may also declare itself PROVISIONAL (`revisit`), and the
   * total says how many did. There is no such marker on a `lint.allow`, and
   * the asymmetry is the point: an entry here does not silence anything — the
   * finding is counted out loud on every run — so marking one uncertain adds a
   * second dial to something already visible. An allow DOES silence, and a
   * "provisional allow" would buy the silence and defer the decision, which is
   * the one combination that cannot be reviewed: the finding is gone and the
   * doubt is in a field nobody opens. The mechanism for a decision nobody has
   * taken is to not take it — leave the warning firing — or, where the code is
   * carryable, an entry of kind `undecided`, which is exactly that sentence.
   */
  carried: z.array(CarriedDebtSchema).optional(),
  /**
   * Opt-in strictness for teams that want CI to say "every designed component
   * has code": every implementation must have begun (some file it names
   * exists). When true, SOURCE_FILE_PLANNED and MISSING_SOURCE_PATH are
   * reported at error, naming this setting, instead of as notices. Off by
   * default, so a design-only tree passes `validate --ci`. Code-conformance
   * tuning like the rest of `rules.conformance`: it enters the analyzer's
   * digest, never the gate identity, so switching it never stales a lock.
   */
  requireCode: z.boolean().optional(),
});
export type ConformanceRuleConfig = z.infer<typeof ConformanceRuleConfigSchema>;

/**
 * Where a scope's design is held to stop because it is designed elsewhere on
 * purpose. The validator gates EXPECTATION checks by depth — nothing below the
 * declared depth is demanded to exist (no missing-implementation/-endpoint
 * findings) — while SOUNDNESS checks always apply to whatever IS authored. How
 * deep a method is designed is read from what is written, not from this value.
 * Default is `implementations`.
 * Resolution: subsystem.designDepth → project rules.designDepth → the
 * subsystem's pack-profile designDepth → implementations.
 *
 * `narratives`, a depth wairon 6 had, is no value of it: wherever it is written
 * (a project's configuration, a subsystem, a pack's profile) its refusal says in
 * one sentence that it is retired and what to write; any other value takes the
 * common wording.
 */
export const DesignDepthSchema = z.enum(['components', 'interfaces', 'implementations'], {
  error: (issue) => (issue.input === 'narratives'
    ? '`narratives` is retired: write `implementations`, which now means the same'
    : undefined),
});
export type DesignDepth = z.infer<typeof DesignDepthSchema>;

export const RulesConfigSchema = z.object({
  /**
   * Prevent two agents from declaring overlapping ownedPaths.
   * Strongly recommended: true.
   */
  noOverlappingOwnership: z.boolean().default(true),

  /**
   * Require every non-meta agent to have at least one ownedPath.
   */
  requireOwnedPaths: z.boolean().default(true),

  /**
   * Tags that mark an agent as a meta/guardian agent — exempt from
   * requireOwnedPaths.
   */
  metaAgentTags: z.array(z.string()).default(['meta', 'guardian', 'architect']),

  /**
   * Generated outputs should exactly reproduce from the registry.
   * Warn if generated files differ from what the registry would produce.
   */
  enforceReproducibility: z.boolean().default(true),

  /**
   * Retired in 6.1.3, read and ignored: per-component implementer agents are no
   * longer generated. One owner per subsystem owns its components' code, and a
   * component's brief is still composed on demand (sdd_get_agent_brief).
   * `wairon generate` says so while a project states it true.
   */
  generateComponentImplementers: z.boolean().optional(),

  /**
   * Whether `wairon generate` writes per-subsystem owner/architect agent FILES.
   * Off by default: agents are served as LIVE briefs (sdd_get_agent_brief /
   * wairon-agent://), and files are merely the opt-in materialized view of the
   * same briefs. When off, generate reconciles to zero agent files — leftover
   * wairon-managed files are removed (hand-authored files never are).
   */
  materializeAgentFiles: z.boolean().default(false),

  /**
   * Severity overrides for SDD validation rules.
   * Key: rule code (e.g. CIRCULAR_DEPENDENCY), Value: error | warning | notice | off.
   * A notice is still reported, but never makes the tree invalid and never
   * fails `--ci`; off is not reported at all.
   */
  sddRuleSeverity: z.record(z.string(), z.enum(['error', 'warning', 'notice', 'off'])).default({}),

  /**
   * Why a rule code is set below its default severity, keyed by the code in
   * sddRuleSeverity. A lowered rule is never silent: every run reports it with
   * its reason (RULE_LOWERED), and a lowered rule with no reason here is
   * RULE_LOWERED_WITHOUT_REASON.
   */
  severityReasons: z.record(z.string(), z.string()).optional(),

  /** Dynamic naming conventions and stereotype suffix rules */
  naming: NamingRuleConfigSchema.optional(),

  /** Dynamic metadata documentation constraints */
  documentation: DocumentationRuleConfigSchema.optional(),

  /** Dynamic structural complexity caps (method limit, step limit, dependency limit) */
  complexity: ComplexityRuleConfigSchema.optional(),

  /** Where this project's own source lives and what of it no spec claims yet (see ConformanceRuleConfigSchema) */
  conformance: ConformanceRuleConfigSchema.optional(),

  /** Project-default design depth (see DesignDepthSchema); subsystems may override. */
  designDepth: DesignDepthSchema.optional(),
});

export type RulesConfig = z.infer<typeof RulesConfigSchema>;

export const PathsConfigSchema = z.object({
  /** Base directory containing SDD specification files, relative to project root */
  specsDir: z.string().default('.wai/specs'),
});
export type PathsConfig = z.infer<typeof PathsConfigSchema>;

/**
 * A pack SELECTION: the project states which pack it applies, by name, and the
 * pack itself lives in the committed bundle or this wairon install's store.
 *
 * This is the separation the old `--global` install never made: installing a pack
 * on a machine must not grant it authority over every project there, because then
 * the gate differs per developer and CI disagrees with every local run. A project
 * declares its doctrine; the machine merely has it available.
 *
 * See docs/design/pack-scoping.md.
 */
export const PackSelectionSchema = z.object({
  /** The pack name — the only required field. */
  name: z.string().min(1),
  /** Exact version pin. Omitted = the latest version installed in the store. */
  version: z.string().min(1).optional(),
  /** Content digest pin (`sha256-…`), verified on resolution. */
  integrity: z.string().min(1).optional(),
  /**
   * Where to obtain this pack — recorded automatically from the store's install
   * record at selection time, so a fresh machine or CI runner can fetch it
   * (`wairon pack sync`). Supports a `{version}` placeholder and `${VAR}` env
   * expansion for private URLs.
   */
  source: z.string().min(1).optional(),
  /**
   * Commit a copy under `.wai/packs/<name>/<version>/` and resolve from there
   * first, so the project needs no machine setup at all — the answer for private
   * packs, air-gapped CI, and repos that must be self-sufficient.
   */
  bundle: z.boolean().optional(),
});
export type PackSelection = z.infer<typeof PackSelectionSchema>;

/**
 * The identity a profile selection was made by — structurally the hosting
 * layer's PrincipalSubject, modeled here because project.yaml is core's file.
 */
export const ProfileSelectionSubjectSchema = z.object({
  userId: z.string(),
  kind: z.string(),
  issuer: z.string(),
  externalSubject: z.string().optional(),
  displayName: z.string().optional(),
  email: z.string().optional(),
});

/**
 * The profile/pack selection applied to a project by a hosted policy workflow
 * (initialization, an explicit profile write, or reconciliation).
 *
 * Modeled here rather than left as an un-schema'd key because the config is
 * parsed and written back through this schema: an unmodeled key is STRIPPED on
 * the round trip, so a later pack install or removal silently erased the
 * recorded selection. `projectType` is what actually governs validation; this is
 * the record of what was chosen for the project.
 */
export const ProjectProfileSelectionSchema = z.object({
  /** Selected architectural profile ids. The first resolvable one is applied as projectType. */
  profileIds: z.array(z.string()).default([]),
  /** Pack names the governing policy requires for this project. */
  requiredPackNames: z.array(z.string()).default([]),
  /** Pack names applied by default unless explicitly overridden. */
  defaultPackNames: z.array(z.string()).optional(),
  selectedBy: ProfileSelectionSubjectSchema.optional(),
  selectedAt: z.string(),
});
export type ProjectProfileSelection = z.infer<typeof ProjectProfileSelectionSchema>;

/**
 * external_source — where an external's producer is found when the family does
 * not hold it: the producer project's root directory, relative to the declaring
 * project's root (an absolute path is kept as written), or — on a hosted
 * instance — the producer's hosted project record id (stage 7), which reaches a
 * producer in another isolated root where no path can. Exactly one of the two
 * is set; a source naming both or neither is REPORTED (the declaration's
 * problem), never unreadable. A hosted source is read live only through the
 * hosting server's record lookup within the request's reach; anywhere else it
 * is unavailable, never a pass.
 */
export const ExternalSourceSchema = z.object({
  path: z.string().optional(),
  hosted: z.string().optional(),
  /** A git repository URL holding the producer (stage 8). */
  git: z.string().optional(),
  /** git only: the branch or tag a pin or an update follows; never read by a verdict. */
  ref: z.string().optional(),
  /** git members only: the full commit the member is pinned at (an external's commit is its pin's). */
  commit: z.string().optional(),
  /** git only: the producer's root inside the repository. */
  dir: z.string().optional(),
});
export type ExternalSource = z.infer<typeof ExternalSourceSchema>;

/**
 * external_declaration — one `externals` entry of project.yaml as written: the
 * value under an alias key. `billing: {}` declares the producer whose id is
 * the alias; `crm: { project: crm }` names it; `ledger: { project: acme.ledger,
 * source: { path: ../ledger } }` also says where to find it.
 */
export const ExternalDeclarationSchema = z.object({
  /** The producer's project id; defaults to the alias. Plain string: a malformed id is REPORTED, never unreadable. */
  project: z.string().optional(),
  /**
   * Where the producer is found, in either form: the one location string
   * members use (`../geo-sdk`, `hosted:<id>`, `<git url>`, `<git url>#<commit>`
   * — a `#<commit>` read as the ref the pin follows) or the object form
   * ({ path } | { hosted } | { git, ref?, dir? }). Read leniently: any shape
   * loads, and one that is not a source is the declaration's problem
   * (readExternalSource), never a configuration that fails to load.
   */
  source: z.custom<ExternalSource | MemberSource>(() => true).optional(),
  /**
   * The producer's public names this project imports, so its specs may name
   * them bare: `['*']` imports every public name the producer exports to this
   * project, `[shared-error]` only those. Plain strings: a malformed entry is
   * REPORTED (the declaration's problem), never unreadable.
   */
  use: z.array(z.string()).optional(),
  /**
   * What the producer is to this project, in this project's words — the
   * external's twin of MemberDeclaration.description. `member detach` moves a
   * member's description here and `member adopt` moves it back, so detach
   * followed by adopt loses nothing.
   */
  description: z.string().optional(),
  /**
   * The producer's stage this project pins (staging, prod): the pin then reads
   * the version that stage holds, never the producer's dev design. `dev`, the
   * lowest stage of every ladder, reads as no stage. Refused beside a git ref
   * (the stage names the branch). On a hosted source the stage is read from
   * the producer's hosted stage store, so a hosted stage pin is made on the
   * hosting server. Plain string: a misplaced stage is REPORTED
   * (the declaration's problem), never unreadable.
   */
  stage: z.string().optional(),
});
export type ExternalDeclaration =z.infer<typeof ExternalDeclarationSchema>;

/**
 * member_declaration — one `members` entry of project.yaml in its long form:
 * the value under an alias key. The usual form is the string shorthand, which
 * is the member's `source` alone: `scheduler: services/scheduler` (contained),
 * `admin: ../admin` (a sibling checkout), `payments:
 * git@host:acme/payments.git#<commit>` (git at a commit), `marketplace:
 * hosted:marketplace` (a hosted record). The long form `{ source, as?, ref?,
 * dir?, use?, description? }` is only for what the shorthand cannot say. WHAT
 * a member is follows from its content (stage 8): an id, an L0 or a lock make
 * it a project, anything else a part; `as` only asserts it. The pre-stage-8
 * long-form `path` is a wairon 5 form: the declaration is refused (declaredMembers).
 * Plain strings throughout: a malformed source is REPORTED, never unreadable.
 */
export const MemberDeclarationSchema = z.object({
  /** The pre-stage-8 key for a contained member's root: a wairon 5 form, kept so it can be refused. */
  path: z.string().optional(),
  /** Where the member lives, in the one location grammar. */
  source: z.string().optional(),
  /** part | project — only an assertion of what the content makes it. */
  as: z.string().optional(),
  /** git only: the branch or tag `member update` follows. */
  ref: z.string().optional(),
  /** git only: the member's root inside the repository. */
  dir: z.string().optional(),
  /** What the member is to this project, in the declaring project's words. */
  description: z.string().optional(),
  /** The member's public names this project imports, exactly as an external's `use` (project members only). */
  use: z.array(z.string()).optional(),
});
export type MemberDeclaration = z.infer<typeof MemberDeclarationSchema>;

/**
 * part_of — what a NON-CONTAINED part's own .wai/project.yaml says about it
 * (stage 8): the project it is a part of, and where that project's root is
 * when it sits on disk beside it. The only thing such a configuration declares.
 */
export const PartOfSchema = z.object({
  /** The parent project's id, as its project.yaml declares it. */
  project: z.string(),
  /** The parent's root relative to this part's root, when known. Read only by `externals pin` at the part. */
  path: z.string().optional(),
});
export type PartOf = z.infer<typeof PartOfSchema>;

/** A value read as a plain string: absent is empty, anything else its text. */
const plainString = z.preprocess((v) => (v === undefined || v === null ? '' : String(v)), z.string());

/**
 * pack_requirement — one entry of `composition.requirePolicies`: a pack the
 * project requires of its members, by name and semver range, optionally one
 * profile inside it. A requirement, never a selection: nothing loads from it.
 * Plain strings throughout, so a malformed range is REPORTED
 * (POLICY_REQUIREMENT_INVALID), never unreadable.
 */
export const PackRequirementSchema = z.object({
  pack: plainString,
  version: plainString,
  profile: z.string().optional(),
});
export type PackRequirement = z.infer<typeof PackRequirementSchema>;

/**
 * composition_config — what this project requires of the projects it contains
 * when they are composed. Judged in the family run; its own gate checks only
 * the syntax of its requirements. Coexists with, and is never merged into, the
 * hosted instance floor and profileSelection.
 */
export const CompositionConfigSchema = z.object({
  requirePolicies: z.array(PackRequirementSchema).optional(),
  /**
   * Opt-in, off by default (stage 5). When true, this project's lock refuses
   * while any DIRECT member is drifted or never approved, naming each, and
   * writes nothing. Off: the lock proceeds and records each member's state.
   */
  requireApprovedMembers: z.boolean().optional(),
});
export type CompositionConfig = z.infer<typeof CompositionConfigSchema>;

/**
 * network_declaration — a project's declaration that it and every member below
 * it form one isolated network boundary. Logical design, not deployment: no
 * address, range or region. `network: true` is the short form of an empty
 * declaration, read as `{}`; `false` reads as no declaration. Networks nest
 * one level per declaring project; a part cannot declare one.
 */
export const NetworkDeclarationSchema = z.object({
  /** What the boundary encloses, in the declaring project's words; shown on the network diagram. */
  description: z.string().optional(),
});
export type NetworkDeclaration = z.infer<typeof NetworkDeclarationSchema>;

/** A stored `network` value as the configuration reads it: true as `{}`, false or null as none. */
const NetworkFieldSchema = z.preprocess(
  (value) => (value === true ? {} : value === false || value === null ? undefined : value),
  NetworkDeclarationSchema.optional(),
);

/**
 * stage_declaration — one rung of the stage ladder (.wai/project.yaml `stages`,
 * lowest first; the first is dev): its name and, in a git repository, the
 * branch the stage is. Configuration outside the approval.
 */
export const StageDeclarationSchema = z.object({
  /** The stage's name (dev, staging, prod), unique in the ladder; the lowest is dev. */
  name: z.string().min(1),
  /** The git branch this stage is; required for every stage in a git repository, ignored elsewhere. */
  branch: z.string().min(1).optional(),
});
export type StageDeclaration = z.infer<typeof StageDeclarationSchema>;

/**
 * history_settings — a project's dev history settings (`history` in
 * .wai/project.yaml): whether a git-less local project keeps its history log,
 * how many entries it keeps, and how many unkept checkpoints are kept. A field
 * left out takes its default (historySettings). Configuration outside the
 * approval.
 */
export const HistorySettingsSchema = z.object({
  /** Whether a git-less local project appends its locks, checkpoints and resets to .wai/.local/history.jsonl; default true. */
  log: z.boolean().optional(),
  /** How many entries the history log keeps, the oldest dropped beyond it; at least 1, default 200. */
  logEntries: z.number().int().optional(),
  /** How many unkept checkpoints are kept, the oldest dropped beyond it; at least 1, default 10. */
  checkpoints: z.number().int().optional(),
});
export type HistorySettings = z.infer<typeof HistorySettingsSchema>;

const PracticeEntriesSchema = z.array(z.string().min(1));
export const PracticeSelectionSchema = z.object({
  /** Inherited from the family: filled when the configuration is loaded, never read from or written to project.yaml. */
  family: PracticeEntriesSchema.optional(),
  use: PracticeEntriesSchema.optional(),
  subsystems: z.record(z.string(), PracticeEntriesSchema).optional(),
  components: z.record(z.string(), PracticeEntriesSchema).optional(),
  roles: z.record(z.string(), PracticeEntriesSchema).optional(),
});
export type PracticeSelection = z.infer<typeof PracticeSelectionSchema>;

export const ProjectConfigSchema = z.object({
  /**
   * Schema version — used to detect incompatible config formats in future
   * CLI versions.
   */
  schemaVersion: z.string().default('1.0.0'),

  /**
   * The project's stable identity: a slug of [a-z0-9-_.] that starts and ends
   * alphanumeric (PROJECT_ID_RE). Optional in the file: a project that declares
   * none answers to its name slugified (effectiveProjectId) until a deliberate
   * writer sets one — an ordinary save never writes the default. Deliberately a plain
   * string here rather than the grammar: a malformed id must be REPORTED
   * (PROJECT_ID_AMBIGUOUS), not make the whole configuration unreadable.
   */
  id: z.string().optional(),

  /**
   * The wairon major this project's files were written by (sdd_upgrade). Set when
   * the configuration is created and moved only by `wairon upgrade`, which reads
   * it to decide which steps a tree needs; none reads as the oldest major the
   * running release upgrades.
   */
  waironMajor: z.number().int().optional(),

  /**
   * The ids this project answered to before, oldest first, each appended by
   * the rename migration (`wairon project rename`) and never removed or
   * reordered by a writer. A lock that approved one of them reads as renamed
   * (PROJECT_ID_RENAMED, a notice) rather than changed, so the re-lock the
   * rename asks for is not refused. Nothing resolves through it: a reference
   * still naming an old id is rewritten by the rename, or reported.
   */
  previousIds: z.array(z.string()).optional(),

  /** Human-readable display name. Not an identity — `id` is. */
  name: z.string(),

  /**
   * The other projects this project consumes, keyed by alias (the name its
   * references use from stage 3). A producer is found through the family
   * (parent, members, siblings) or an explicit source.path; a member needs no
   * declaration — the mount is its alias. Read by the project graph at scan
   * time; stage 2 writes it by hand only. The alias is a plain record key: a
   * malformed alias is REPORTED (EXTERNAL_UNRESOLVED), never unreadable.
   */
  externals: z.record(z.string(), ExternalDeclarationSchema).optional(),

  /**
   * What this project is made of beyond its own specs folder, keyed by alias,
   * each value one `source` in one grammar — `scheduler: services/scheduler`
   * (contained), `admin: ../admin` (sibling), `payments:
   * git@host:acme/payments.git#<commit>` (git), `marketplace:
   * hosted:marketplace` (hosted) — or the long form (MemberDeclaration). What
   * a member IS follows from its content (stage 8): one whose tree declares an
   * id, holds an L0 or carries a lock is a PROJECT, reached only as
   * `alias::name` through its L0 exports; anything else is a PART, whose
   * subsystems are this project's own. Together with `externals` it is this
   * project's alias table. The long-form `path` key is a wairon 5 form, refused.
   */
  members: z.record(z.string(), z.union([z.string(), MemberDeclarationSchema])).optional(),

  /**
   * Set only in a NON-CONTAINED part's configuration (stage 8: a sibling
   * checkout or a git repository): the project it is a part of, so the part
   * opened alone can say what it belongs to. A configuration that sets it
   * declares nothing else a project declares; absent in every project's.
   */
  partOf: PartOfSchema.optional(),

  /**
   * What this project requires of the projects it contains when they are
   * composed: `requirePolicies`, the packs each member must select (by semver
   * range, optionally one profile). This project's own gate judges only its
   * syntax (POLICY_REQUIREMENT_INVALID); the family run judges members against
   * it, and createMember reads it once when it scaffolds a new member. No
   * member's own gate reads it. Written by hand.
   */
  composition: CompositionConfigSchema.optional(),

  /**
   * Opt-in: this project and every member below it form an isolated network
   * (`network: true`, or `{ description }`). Read by the family run's network
   * rules and by the derived networking outputs; part of the gate identity,
   * because it changes family-run verdicts. Written by hand. Absent in a
   * part's configuration.
   */
  network: NetworkFieldSchema.optional(),

  /**
   * practice_selection — which pack practices apply where: the whole project
   * (`use`), per subsystem, per component and per agent role. Every list adds
   * to the scope around it; `!<id>` drops an inherited practice. Process, not
   * design: outside the approval, so changing it never asks for a re-lock.
   */
  practices: PracticeSelectionSchema.optional(),

  /**
   * The folder holding this project's catalogue of external systems, relative
   * to the project root (`../catalogue` shares one with sibling projects).
   * Absent: `.wai/catalogue`. The key itself is policy: naming, changing or
   * clearing it re-opens the approval. A shared folder's entries are read live;
   * in the own folder, the tokens of the entries the project reaches enter the
   * approval (gate_config.externalSystems). A part has none of its own: it reads
   * its project's.
   */
  catalogue: z.string().min(1).optional(),

  /**
   * Set only in a project made by a clone (cloned_from): the source project's
   * id, the content state it was cloned from and when. Written once by the
   * clone (project_config_store.recordClone), never by an author. It
   * documents the project's origin, like a member's description, and is not
   * part of the approval identity.
   */
  clonedFrom: ClonedFromSchema.optional(),

  /**
   * The stage ladder, lowest first; the lowest is dev. Absent: the project has
   * only dev. In a git repository every stage, dev included, names its branch.
   * A part has none (it shares its parent's). Configuration outside the
   * approval: the approval identity never reads it.
   */
  stages: z.array(StageDeclarationSchema).optional(),

  /**
   * Dev's history settings (history_settings): the git-less history log and
   * the checkpoint cap. Absent: the defaults (historySettings). Configuration
   * outside the approval; a part has none (it shares its parent's dev).
   */
  history: HistorySettingsSchema.optional(),

  /**
   * The type/profile of the project, which configures targeted guidelines, rules,
   * templates, and validation constraints. Open string: built-ins are backend,
   * frontend-reactive, frontend-controller, lowlevel-os, game-ecs,
   * realtime-embedded, plc-cyclic, fullstack, system-of-systems, monorepo;
   * extension packs may register more (unknown names get UNKNOWN_PROFILE).
   */
  projectType: z.string().default('backend'),

  /** Optional short description of this project */
  description: z.string().optional(),

  /**
   * Active output targets. At least one must be enabled.
   * Configured during `wairon init` and editable afterward.
   */
  targets: z.array(TargetConfigSchema).default([]),

  rules: RulesConfigSchema.prefault({}),

  /**
   * Execution budgets — the RESOURCE axis of the derived topology. Controls
   * whether generated agent files carry model/effort/turn/tool constraints in
   * addition to their authority scope.
   *
   * Defaults to tier `off`, so adding this feature changes no existing
   * project's generated output until it is deliberately turned on.
   */
  execution: ExecutionConfigSchema.prefault({ tier: 'off', overrides: {} }),

  /**
   * Extension packs — wairon's plugin surface. Each entry is a relative path
   * to a declarative YAML pack (custom profiles + language/platform tables)
   * or a requireable JS module id (which may also inject SddRule[] `rules`).
   * Loaded identically by CLI and MCP at validation time.
   */
  extensions: z.object({
    /**
     * The packs this project APPLIES. Two forms:
     *
     *  - A SELECTION (preferred): `{ name, version?, integrity?, source?, bundle? }`
     *    — the project names what it wants and the pack is resolved from the
     *    committed bundle, else this wairon install's store. Omitting `version`
     *    means "latest installed".
     *  - A PATH string (`.wai/packs/foo.yaml`, an absolute path, or a
     *    module id) — loaded as it names, as `pack add` registers it.
     *
     * A declared pack that cannot be resolved is an error, never a silent skip:
     * a project whose doctrine is absent is misconfigured, and the gate says so.
     */
    packs: z.array(z.union([z.string(), PackSelectionSchema])).default([]),
    /**
     * Whether to ALSO apply every pack installed machine-wide (WAIRON_PACKS_DIR
     * or ~/.wairon/packs) to this project, without the project naming them.
     *
     * Defaults to **false**: a project's doctrine is what the project declares.
     * Installing a pack on a machine makes it available, not authoritative —
     * otherwise the gate, the skills list, and the MCP instructions differ per
     * developer, and CI (which has no store) disagrees with every local run.
     *
     * Set true to restore the old machine-wide behaviour; `wairon doctor` reports
     * packs that are installed but applied by no route, and `--fix` records them
     * as explicit selections.
     */
    useGlobalPacks: z.boolean().default(false),
  }).optional(),

  paths: PathsConfigSchema.prefault({}),

  /**
   * The profile/pack selection a hosted policy workflow applied to this project.
   * The RECORD of what was chosen; `projectType` above is what actually governs
   * validation. Modeled so the parse/write round trip preserves it (see
   * ProjectProfileSelectionSchema).
   */
  profileSelection: ProjectProfileSelectionSchema.optional(),

  /**
   * Path to a directory containing org/user-level default templates.
   * Resolved before built-in templates but after project-local templates.
   *
   * Default: ~/.wairon/templates
   * Can also be set via WAIRON_TEMPLATES_DIR environment variable.
   */
  globalTemplatesDir: z.string().optional(),

  /** Created by wairon at init time */
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

/** One granular change to a project's `rules` (sdd_update_rules). Paths are relative to `rules` and dotted. */
export interface RulesChange {
  /** Path to value: each value is written at its path and checked against the rules schema. */
  set?: Record<string, unknown>;
  /** Paths removed, so the setting falls back to its default. */
  unset?: string[];
  /** List path to entries appended when absent. */
  add?: Record<string, string[]>;
  /** List path to entries removed. */
  remove?: Record<string, string[]>;
  /** Why the change lowers a rule below its default severity; written as that code's severityReasons entry. */
  why?: string;
}

/** A rule code set below its default severity, and why. */
export interface RuleLowering {
  /** The rule code. */
  code: string;
  /** Its default severity. */
  from: string;
  /** The severity the project sets (warning, notice or off). */
  to: string;
  /** The project's reason, from severityReasons; absent when none is given. */
  why?: string;
}

/** What a RulesChange did, or with dryRun would do. */
export interface RulesRevision {
  /** The rules as stored before the change. */
  before: RulesConfig;
  /** The rules the change writes. */
  after: RulesConfig;
  /** Every rule the change newly sets below its default severity, with the reason written for it. */
  lowered: RuleLowering[];
  /** Whether the configuration was written (false for a dry run and for a change that changes nothing). */
  wrote: boolean;
}

/** What a DebtChange does to the conformance debt register. */
export const DebtActionSchema = z.enum(['add', 'extend', 'revise', 'remove']);
export type DebtAction = z.infer<typeof DebtActionSchema>;

/** One change to the conformance debt register (`rules.conformance.carried`, sdd_carry_findings). */
export interface DebtChange {
  /** What the change does. */
  action: DebtAction;
  /** The reason group's position (0-based); required for extend, revise and remove. */
  group?: number;
  /** The group's kind: required for add, optional for revise. */
  kind?: CarriedDebtKind;
  /** The group's reason: required for add, optional for revise. */
  why?: string;
  /** What would settle a provisional classification; null on revise removes it. */
  revisit?: string | null;
  /** The findings to add (add, extend) or remove (remove; by code, spec and at). */
  findings?: CarriedFinding[];
}

/** What a DebtChange did, or with dryRun would do. */
export interface DebtRevision {
  /** The register as stored before the change. */
  before: CarriedDebt[];
  /** The register the change writes. */
  after: CarriedDebt[];
  /** Whether the configuration was written. */
  wrote: boolean;
}

/** One change to the bound project's own settings in .wai/project.yaml (sdd_configure_project). */
export interface ProjectChange {
  /** The project's human-readable name. */
  name?: string;
  /** The project's description. */
  description?: string;
  /** The governing profile (backend, frontend, ...). */
  projectType?: string;
  /** execution.tier. */
  executionTier?: string;
  /** Packs to select (a re-selected pack moves last). */
  selectPacks?: PackSelection[];
  /** Pack names to deselect. */
  deselectPacks?: string[];
  /** extensions.useGlobalPacks. */
  useGlobalPacks?: boolean;
  /** The output targets, replacing the stored list. */
  targets?: TargetConfig[];
  /** The composition policy, replacing the stored one. */
  composition?: CompositionConfig;
  /**
   * Practice entries to add to practices.use (the whole project), each written once and
   * appended after the entries already there; one already present is kept where it is.
   */
  usePractices?: string[];
  /**
   * The stage ladder, replacing the stored one (an empty list removes it,
   * leaving dev alone). Judged before it is written (ladderProblems). Outside
   * the approval: no re-lock.
   */
  stages?: StageDeclaration[];
  /**
   * Dev's history settings, each field stated replacing the stored one and
   * each left out kept. logEntries and checkpoints are at least 1; on a
   * hosting server only checkpoints may be stated. Outside the approval.
   */
  history?: HistorySettings;
}

/** What a ProjectChange did, or with dryRun would do. */
export interface ProjectRevision {
  /** The configuration as stored before the change. */
  before: ProjectConfig;
  /** The configuration the change writes. */
  after: ProjectConfig;
  /** The parts of the approval the change moves (packs, composition, rules); empty when none. */
  approvalMoves: string[];
  /** Whether the configuration was written. */
  wrote: boolean;
  /**
   * For a ladder change: one sentence per stage removed, saying its versions stay
   * in the store held by no stage until pruned, and that no consumer pinning it
   * was looked for.
   */
  stageNotes?: string[];
  /**
   * With search folders and a ladder change that removes or renames a stage:
   * each consumer found there that pins this project at a stage the new ladder
   * no longer has (its declaration then reads EXTERNAL_STAGE_UNKNOWN and its
   * next pin is refused). Absent when no folder was searched.
   */
  strandedConsumers?: import('./project-family.js').ExternalConsumer[];
}

/**
 * project_config.activeTargetTypes — the target types this configuration
 * enables: every target not explicitly disabled, in declaration order. A string
 * target names its type directly and carries no enabled flag. Empty for a
 * configuration with no enabled targets.
 */
export function activeTargetTypes(config: ProjectConfig): string[] {
  const targets = config.targets as ReadonlyArray<TargetConfig | string>;
  return targets
    .filter((t) => typeof t === 'string' || t.enabled !== false)
    .map((t) => (typeof t === 'string' ? t : t.type));
}

/**
 * project_config.pluginTargetTypes — the enabled target types whose tool gets the
 * wairon MCP server and the built-in skills from the wairon plugin (`via: plugin`),
 * in declaration order. Empty when no target names the plugin.
 */
export function pluginTargetTypes(config: ProjectConfig): string[] {
  const targets = config.targets as ReadonlyArray<TargetConfig | string>;
  return targets
    .filter((t): t is TargetConfig => typeof t !== 'string' && t.enabled !== false && t.via === 'plugin')
    .map((t) => t.type);
}

/**
 * project_config.catalogueFolder — the catalogue folder relative to the project
 * root: `catalogue` when it is set, else `.wai/catalogue`.
 */
export function catalogueFolder(config: Pick<ProjectConfig, 'catalogue'>): string {
  return config.catalogue ?? '.wai/catalogue';
}

/** The one stage every project has: dev, with no branch. */
const DEV_ONLY: StageDeclaration[] = [{ name: 'dev' }];

/**
 * project_config.stageLadder — the ladder in force: `stages` as declared, or a
 * ladder of dev alone (no branch) when none is.
 */
export function stageLadder(config: Pick<ProjectConfig, 'stages'>): StageDeclaration[] {
  const declared = config.stages;
  return declared !== undefined && declared.length > 0 ? declared.map((s) => ({ ...s })) : DEV_ONLY.map((s) => ({ ...s }));
}

/**
 * project_config.stageOfBranch — the name of the stage whose branch is this
 * branch, or undefined when no stage names it.
 */
export function stageOfBranch(config: Pick<ProjectConfig, 'stages'>, branch: string): string | undefined {
  return stageLadder(config).find((s) => s.branch !== undefined && s.branch === branch)?.name;
}

/**
 * project_config.stageBelow — the stage directly below the named one in the
 * ladder: dev for the second rung. Undefined for dev itself and for a name the
 * ladder does not hold.
 */
export function stageBelow(config: Pick<ProjectConfig, 'stages'>, stage: string): StageDeclaration | undefined {
  const ladder = stageLadder(config);
  const at = ladder.findIndex((s) => s.name === stage);
  return at > 0 ? ladder[at - 1] : undefined;
}

/**
 * project_config.ladderProblems — what refuses a ladder change from this
 * configuration's ladder to `next`, each one sentence naming the stage: a part
 * declaring stages; a first stage not named dev, or dev missing; a name or a
 * branch used twice; the stages that stay in another order than they had; in a
 * git repository, a stage naming no branch. An empty `next` removes the ladder
 * and is never refused. Empty result: the change may be written. Removing a
 * stage above dev is not refused (its versions stay in the store, held by no
 * stage).
 */
export function ladderProblems(config: Pick<ProjectConfig, 'stages' | 'partOf'>, next: readonly StageDeclaration[], inGit: boolean): string[] {
  if (next.length === 0) return [];
  const problems: string[] = [];
  if (isPart(config)) problems.push('a part declares no stages: it shares its parent\'s ladder');
  if (!next.some((s) => s.name === 'dev')) problems.push('the ladder has no stage named dev: dev is the lowest stage and cannot be removed');
  else if (next[0].name !== 'dev') problems.push(`the first stage is "${next[0].name}": the lowest stage is named dev`);
  const names = new Set<string>();
  const branches = new Map<string, string>();
  for (const stage of next) {
    if (names.has(stage.name)) problems.push(`the stage "${stage.name}" is named twice`);
    names.add(stage.name);
    if (stage.branch !== undefined) {
      const holder = branches.get(stage.branch);
      if (holder !== undefined && holder !== stage.name) problems.push(`the stage "${stage.name}" names the branch "${stage.branch}", which "${holder}" names too`);
      else branches.set(stage.branch, stage.name);
    } else if (inGit) {
      problems.push(`the stage "${stage.name}" names no branch: every stage names its branch in a git repository`);
    }
  }
  // The stages that stay keep the order they had: a reorder is refused.
  const staying = stageLadder(config).map((s) => s.name).filter((n) => names.has(n));
  const stayingNow = next.map((s) => s.name).filter((n) => staying.includes(n));
  if (staying.some((n, i) => stayingNow[i] !== n)) {
    problems.push(`the stages that stay (${staying.map((n) => `"${n}"`).join(', ')}) are in another order: a reorder is refused`);
  }
  return problems;
}

/**
 * project_config.liveExternals — the aliases of the declared externals that read
 * dev live: every path external (a `../` source) that names no stage above dev.
 */
export function liveExternals(config: Pick<ProjectConfig, 'externals'> & Partial<Pick<ProjectConfig, 'members'>>): string[] {
  return declaredExternals(config).filter((e) => e.sourcePath !== undefined && e.stage === undefined).map((e) => e.alias);
}

// ── project_config type behaviour ───────────────────────────────────────────

/** The extension a pack path reference carries — the pattern server/packs.ts's stem() strips. */
const PACK_EXT_RE = /\.(ya?ml|cjs|js)$/i;

/**
 * The names of the packs a configuration declares, deduplicated in first-seen order:
 * each `extensions.packs` entry (a selection's name, or a path reference's file stem),
 * then the required and default pack names its profile selection records.
 */
export function declaredPackNames(config: Pick<ProjectConfig, 'extensions' | 'profileSelection'>): string[] {
  const selection = config.profileSelection;
  return [...new Set([
    ...(config.extensions?.packs ?? []).map((entry) =>
      (typeof entry === 'string' ? path.basename(entry).replace(PACK_EXT_RE, '') : entry.name)),
    ...(selection?.requiredPackNames ?? []),
    ...(selection?.defaultPackNames ?? []),
  ])];
}

/** The profile ids a configuration's profile selection records, deduplicated; never `projectType`. */
export function declaredProfileIds(config: Pick<ProjectConfig, 'profileSelection'>): string[] {
  return [...new Set(config.profileSelection?.profileIds ?? [])];
}

/** pack_path — a path reference to a pack file, as `pack add` registers it in `extensions.packs`. */
export type PackPath = string;

/** One entry of `extensions.packs`: a by-name selection or a path reference. */
export type PackEntry = PackSelection | PackPath;

/**
 * project_config.withPack — the configuration as it would read after one pack
 * write, without writing it: a selection drops every same-name selection and
 * is appended last (the highest precedence), a path reference is
 * appended only when absent; with `remove`, the same-name selection (or that
 * exact path reference) is dropped instead. The one reading of a pack write
 * the dry validate and the registry share (impact-matches-apply).
 */
export function withPack(config: ProjectConfig, entry: PackEntry, remove = false): ProjectConfig {
  const packs = config.extensions?.packs ?? [];
  const same = (e: PackEntry): boolean => (typeof entry === 'string' ? e === entry : typeof e !== 'string' && e.name === entry.name);
  const others = packs.filter((e) => !same(e));
  let next: PackEntry[];
  if (remove) next = others;
  else if (typeof entry === 'string') next = packs.includes(entry) ? packs : [...packs, entry];
  else next = [...others, entry];
  return { ...config, extensions: { useGlobalPacks: false, ...config.extensions, packs: next } };
}

/**
 * project_config.requiredPolicies — `composition.requirePolicies` in
 * declaration order, a second requirement for a pack already required dropped
 * (the first stands). Empty when nothing is required.
 */
export function requiredPolicies(config: Pick<ProjectConfig, 'composition'>): PackRequirement[] {
  const seen = new Set<string>();
  const out: PackRequirement[] = [];
  for (const requirement of config.composition?.requirePolicies ?? []) {
    if (seen.has(requirement.pack)) continue;
    seen.add(requirement.pack);
    out.push(requirement);
  }
  return out;
}

// ── pack_requirement: an npm-style semver subset ────────────────────────────
//
// Ranges are evaluated with the store's own version comparator
// (utils/version.isNewerVersion) — no semver dependency. Supported: an exact
// version, caret (^1.2) and tilde (~1.2.3) ranges, x-ranges (1.x, 1.2.*, *),
// comparator sets joined by spaces (>=1.2.0 <2.0.0), and `||` alternatives.

/** A concrete version: major.minor.patch with an optional pre-release tag. */
interface ConcreteVersion { major: number; minor: number; patch: number; pre?: string }

/** One comparator of an alternative, its version always concrete. */
interface Comparator { op: '>=' | '>' | '<' | '<=' | '='; version: ConcreteVersion }

/** One `||` alternative: its comparators (empty: any version), and whether it is the bare any-range. */
interface Alternative { comparators: Comparator[]; any: boolean }

const CONCRETE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const PARTIAL_RE = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const OPERATOR_RE = /^(>=|<=|>|<|=|\^|~)/;

function concrete(v: string): ConcreteVersion | null {
  const m = CONCRETE_RE.exec(v.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), ...(m[4] ? { pre: m[4] } : {}) };
}

const text = (v: ConcreteVersion): string => `${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre}` : ''}`;

/** -1, 0 or 1 — through the store's comparator, so a range reads versions the way the store orders them. */
function compare(a: ConcreteVersion, b: ConcreteVersion): number {
  if (isNewerVersion(text(a), text(b))) return -1;
  if (isNewerVersion(text(b), text(a))) return 1;
  return 0;
}

/** A partial version: each part a number, or null for a wildcard or an absent part. */
interface PartialVersion { major: number | null; minor: number | null; patch: number | null; pre?: string }

function partial(v: string): PartialVersion | null {
  const m = PARTIAL_RE.exec(v);
  if (!m) return null;
  const num = (s: string | undefined): number | null => (s === undefined || /^[xX*]$/.test(s) ? null : Number(s));
  const major = num(m[1]);
  const minor = major === null ? null : num(m[2]);
  const patch = minor === null ? null : num(m[3]);
  // A pre-release tag belongs to a full version only.
  if (m[4] && patch === null) return null;
  return { major, minor, patch, ...(m[4] ? { pre: m[4] } : {}) };
}

const cv = (major: number, minor: number, patch: number, pre?: string): ConcreteVersion => ({ major, minor, patch, ...(pre ? { pre } : {}) });

/** The upper bound of a partial's wildcard span: 1 → 2.0.0, 1.2 → 1.3.0. */
function nextOf(p: PartialVersion): ConcreteVersion {
  if (p.minor === null) return cv(p.major! + 1, 0, 0);
  return cv(p.major!, p.minor + 1, 0);
}

/** One operator token expanded into its comparators; null when it cannot be read. */
function expand(token: string): Comparator[] | null {
  const opMatch = OPERATOR_RE.exec(token);
  const op = opMatch ? opMatch[1] : '';
  const p = partial(token.slice(op.length));
  if (!p) return null;
  const low = cv(p.major ?? 0, p.minor ?? 0, p.patch ?? 0, p.pre);
  const exact = p.patch !== null;
  if (p.major === null) return op === '<' || op === '>' ? [{ op: '<', version: cv(0, 0, 0) }] : [];
  switch (op) {
    case '':
    case '=':
      return exact ? [{ op: '=', version: low }] : [{ op: '>=', version: low }, { op: '<', version: nextOf(p) }];
    case '^': {
      const upper = p.major > 0 || p.minor === null ? cv(p.major + 1, 0, 0)
        : p.minor > 0 || p.patch === null ? cv(0, p.minor + 1, 0)
          : cv(0, 0, p.patch + 1);
      return [{ op: '>=', version: low }, { op: '<', version: upper }];
    }
    case '~':
      return [{ op: '>=', version: low }, { op: '<', version: p.minor === null ? cv(p.major + 1, 0, 0) : cv(p.major, p.minor + 1, 0) }];
    case '>=':
      return [{ op: '>=', version: low }];
    case '<':
      return [{ op: '<', version: low }];
    case '>':
      return exact ? [{ op: '>', version: low }] : [{ op: '>=', version: nextOf(p) }];
    case '<=':
      return exact ? [{ op: '<=', version: low }] : [{ op: '<', version: nextOf(p) }];
    default:
      return null;
  }
}

/** The range read into alternatives, or the first token that cannot be read. */
function readRange(range: string): { alternatives: Alternative[] } | { problem: string } {
  if (range.trim() === '') return { problem: 'the range is empty' };
  const alternatives: Alternative[] = [];
  for (const raw of range.split('||')) {
    // An operator written apart from its version (">= 1.2.0") is one token.
    const tokens = raw.trim().split(/\s+/).filter((t) => t !== '');
    const joined: string[] = [];
    for (const t of tokens) {
      if (joined.length > 0 && /^(>=|<=|>|<|=|\^|~)$/.test(joined[joined.length - 1])) joined[joined.length - 1] += t;
      else joined.push(t);
    }
    const comparators: Comparator[] = [];
    for (const token of joined) {
      const expanded = expand(token);
      if (!expanded) return { problem: `"${token}" is neither a version, an x-range nor a comparator` };
      comparators.push(...expanded);
    }
    alternatives.push({ comparators, any: joined.length === 0 || (joined.length === 1 && /^[xX*]$/.test(joined[0])) });
  }
  return { alternatives };
}

function satisfies(version: ConcreteVersion, c: Comparator): boolean {
  const d = compare(version, c.version);
  switch (c.op) {
    case '=': return d === 0;
    case '>=': return d >= 0;
    case '>': return d > 0;
    case '<': return d < 0;
    case '<=': return d <= 0;
  }
}

/**
 * pack_requirement.rangeProblem — why the range cannot be read (the first
 * token that is neither a version, an x-range nor a comparator), or null when
 * it parses. What POLICY_REQUIREMENT_INVALID quotes.
 */
export function rangeProblem(requirement: Pick<PackRequirement, 'version'>): string | null {
  const read = readRange(requirement.version);
  return 'problem' in read ? read.problem : null;
}

/**
 * pack_requirement.admits — whether a concrete pack version satisfies the
 * requirement's range: true when it matches any `||` alternative, each the
 * conjunction of its comparators. An unversioned pack (undefined or empty) is
 * admitted by `*` alone; a pre-release only by an alternative naming the same
 * major.minor.patch with a pre-release tag. A version or range that does not
 * parse admits nothing.
 */
export function admits(requirement: Pick<PackRequirement, 'version'>, version?: string): boolean {
  const read = readRange(requirement.version);
  if ('problem' in read) return false;
  if (version === undefined || version.trim() === '') return read.alternatives.some((a) => a.any);
  const v = concrete(version);
  if (!v) return false;
  return read.alternatives.some((alt) => {
    if (v.pre && !alt.comparators.some((c) => c.version.pre && c.version.major === v.major && c.version.minor === v.minor && c.version.patch === v.patch)) return false;
    return alt.comparators.every((c) => satisfies(v, c));
  });
}

// ── project_config identity ─────────────────────────────────────────────────

/**
 * The project-id grammar: lower-case letters, digits, `-`, `_` and `.`,
 * starting and ending with a letter or a digit. Dots are allowed (a dotted id
 * needs an explicit alias once references name projects); nothing else is.
 */
// The whole identifier grammar for a project id (identifier.problemAs project-id), so every
// `.test` agrees with it: at most 64 characters, never a Windows device name or super.
export const PROJECT_ID_RE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$))(?!super$)(?=.{1,64}$)[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

/** A text with every leading and trailing character outside [a-z0-9] cut, by index rather than a pattern. */
function trimToAlphanumeric(text: string): string {
  const keep = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
  let start = 0;
  let end = text.length;
  while (start < end && !keep(text.charAt(start))) start += 1;
  while (end > start && !keep(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * A display name slugified into the project-id grammar: lower-cased, every run
 * of characters outside [a-z0-9-_.] collapsed to one '-', then trimmed until it
 * starts and ends with a letter or a digit. Null when nothing is left — there is
 * deliberately no fallback, so a name that yields no id is reported, never
 * papered over with an invented one.
 */
function slugifyProjectName(name: string): string | null {
  const slug = trimToAlphanumeric(name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
  // Cut to the cap and re-trimmed; a slug the grammar still refuses (a device
  // name, super) is no id — reported as missing, never papered over.
  const cut = trimToAlphanumeric(slug.slice(0, MAX_IDENTIFIER_LENGTH));
  return cut === '' || identifierProblem(cut, 'project-id') !== null ? null : cut;
}

/**
 * project_config.effectiveId — the declared id as written, else `name`
 * slugified; null when neither yields one.
 */
export function effectiveProjectId(config: Pick<ProjectConfig, 'id' | 'name'>): string | null {
  if (config.id !== undefined) return config.id;
  return slugifyProjectName(config.name);
}

/** One thing wrong with a project's identity, as project_config.identity names it. */
export interface ProjectIdentityProblem {
  kind: 'defaulted' | 'ambiguous' | 'renamed' | 'changed';
  detail: string;
}

/** Where a project's effective id came from. */
export type ProjectIdSource = 'declared' | 'defaulted' | 'none';

/** project_identity — a project's resolved identity and what is wrong with it. */
export interface ProjectIdentity {
  /** The effective id; absent when there is no declared id and the name yields no slug. */
  id?: string;
  /** Where the effective id came from. */
  source: ProjectIdSource;
  /** The display name, as configured. */
  name: string;
  /** The id the current lock approved, when one was given. */
  lockedId?: string;
  /** Every problem with the identity; empty when it is declared, well-formed and matches the lock. */
  problems: ProjectIdentityProblem[];
}

/**
 * project_config.identity — resolve the effective id against the id a lock
 * approved and name every problem with it: defaulted (no id declared, one
 * derived from the name), ambiguous (the name yields none, or the declared id
 * breaks the grammar), renamed (the effective id differs from lockedProjectId,
 * which is one of `previousIds`: the rename migration moved it, and only the
 * re-lock is owed), changed (the effective id — none included — differs from
 * lockedProjectId otherwise).
 */
export function projectIdentity(config: Pick<ProjectConfig, 'id' | 'name' | 'previousIds'>, lockedProjectId?: string): ProjectIdentity {
  const id = effectiveProjectId(config);
  const source: ProjectIdentity['source'] = config.id !== undefined ? 'declared' : id !== null ? 'defaulted' : 'none';
  const problems: ProjectIdentityProblem[] = [];
  if (source === 'defaulted') {
    problems.push({ kind: 'defaulted', detail: `no id is declared; the name "${config.name}" yields "${id}"` });
  } else if (source === 'none') {
    problems.push({ kind: 'ambiguous', detail: `no id is declared, and the name "${config.name}" yields no id` });
  } else if (identifierProblem(config.id!, 'project-id') !== null) {
    problems.push({ kind: 'ambiguous', detail: `the declared id "${config.id}" breaks the project-id grammar: ${identifierProblem(config.id!, 'project-id')}` });
  }
  if (lockedProjectId !== undefined && id !== lockedProjectId && id !== null && (config.previousIds ?? []).includes(lockedProjectId)) {
    problems.push({ kind: 'renamed', detail: `the lock approved "${lockedProjectId}", and the project was renamed to "${id}"` });
  } else if (lockedProjectId !== undefined && id !== lockedProjectId) {
    problems.push({
      kind: 'changed',
      detail: id === null ? `the lock approved "${lockedProjectId}", and the project now has no id` : `the lock approved "${lockedProjectId}", and the project now resolves to "${id}"`,
    });
  }
  return {
    ...(id !== null ? { id } : {}),
    source,
    name: config.name,
    ...(lockedProjectId !== undefined ? { lockedId: lockedProjectId } : {}),
    problems,
  };
}

// ── project_config externals ────────────────────────────────────────────────

/**
 * An external's alias: a reference segment, so no dot (a dotted producer id
 * needs an explicit alias), and never a name Windows reserves for a device
 * (`con`, `aux`, `com1`, …) — the alias names its pin file
 * (`.wai/externals/<alias>.yaml`), which no Windows checkout could hold.
 */
// The whole identifier grammar for an alias (identifier.problemAs alias), so every `.test`
// agrees with it: at most 64 characters, no leading "-", never super or __proto__.
export const EXTERNAL_ALIAS_RE = /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|super|__proto__)$)(?!-)[a-z0-9_-]{1,64}$/;

/** Why an alias breaks EXTERNAL_ALIAS_RE, in words (identifier.problemAs alias): the grammar, a device name, the length, ... */
export function aliasGrammarProblem(alias: string): string {
  const problem = identifierProblem(alias, 'alias') ?? `"${alias}" breaks [a-z0-9-_]+`;
  return `the alias ${problem}${/Windows reserves for a device/.test(problem) ? ' (an alias names a file)' : ''}`;
}

/**
 * declared_external — one external as the configuration declares it,
 * normalized: the alias, the producer id it defaults or names, the explicit
 * source path when one is given, and what is wrong with the declaration on its
 * own (before any producer is looked for).
 */
export interface DeclaredExternal {
  alias: string;
  /** The producer id: the declaration's `project`, else the alias. */
  project: string;
  /** The declaration's `source.path`, as written. */
  sourcePath?: string;
  /** The declaration's `source.hosted`, as written: the producer's hosted record id (stage 7). */
  sourceHosted?: string;
  /** The declaration's `source.git`, as written: the producer's repository URL (stage 8). */
  sourceGit?: string;
  /** The declaration's `source.ref`, as written: the branch or tag a pin follows. */
  sourceRef?: string;
  /** The declaration's `source.dir`, as written: the producer's root inside the repository. */
  sourceDir?: string;
  /** Why the declaration cannot be used as written. */
  problem?: string;
  /** The declaration's `use` as written, deduplicated in first-seen order; empty when it imports nothing. */
  use: string[];
  /**
   * The declaration's `stage`, absent when it names none or names dev (the
   * lowest stage, which reads as none). A staged external is pinned whatever
   * its source: a path producer with a stage is no longer read live.
   */
  stage?: string;
}

/** The forms an external's `source` is accepted in, as a refusal names them. */
export const EXTERNAL_SOURCE_FORMS = 'a location string (`../sibling`, `hosted:<id>`, `<git url>` or `<git url>#<commit>`) or an object ({ path } | { hosted } | { git, ref?, dir? })';

/** An external's source as read: its object form, normalized, or why it cannot be read. */
export interface ReadExternalSource {
  /** The object form; absent when nothing usable was written. */
  source?: ExternalSource;
  /** Why the source cannot be used as written — the declaration's problem, never a load failure. */
  problem?: string;
}

/** The string form of an external's source, read through the one location grammar. */
function readSourceString(written: string): ReadExternalSource {
  const text = written.trim();
  if (text === '') return { problem: `its \`source\` is empty — write ${EXTERNAL_SOURCE_FORMS}` };
  if (GIT_URL_RE.test(text)) {
    const hash = text.lastIndexOf('#');
    const url = hash >= 0 ? text.slice(0, hash) : text;
    const commit = hash >= 0 ? text.slice(hash + 1).trim() : '';
    if (hash < 0 || commit === '') return { source: { git: url } };
    // For an external a `#<commit>` is the ref the pin follows, fixed at that commit.
    if (!FULL_COMMIT_RE.test(commit)) {
      return { source: { git: url }, problem: `its git source pins "${commit}", which is not a full commit — write the full commit after \`#\`, or follow a branch or tag with \`ref\`` };
    }
    return { source: { git: url, ref: commit } };
  }
  const parsed = parseMemberSource(text);
  if (parsed.storage === 'hosted') return { source: parsed.source, ...(parsed.problem ? { problem: parsed.problem } : {}) };
  if (isAbsolutePath(text)) return { source: { path: text }, problem: `its \`source\` is the absolute path "${text}" — a location string is relative to the declaring project (\`../sibling\`)` };
  // `..` segments alone name a project in an enclosing folder (the parent a member
  // consumes): a location for an external, though a member could never be one.
  const segments = segmentsOf(text);
  if (segments.length > 0 && segments.every((s) => s === '..')) return { source: { path: text } };
  return { source: { path: text }, ...(parsed.problem ? { problem: parsed.problem } : {}) };
}

/**
 * external_declaration.source read leniently: the location string or the
 * object form, normalized into the object form. A source of the wrong shape,
 * one naming none or several of path/hosted/git, one naming `commit`, or a
 * string the grammar refuses is answered as the problem — never thrown — so a
 * configuration holding it still loads and every other external still shows.
 */
export function readExternalSource(written: unknown): ReadExternalSource {
  if (written === undefined || written === null) return {};
  if (typeof written === 'string') return readSourceString(written);
  if (typeof written !== 'object' || Array.isArray(written)) {
    return { problem: `its \`source\` is neither of the accepted forms — write ${EXTERNAL_SOURCE_FORMS}` };
  }
  const raw = written as Record<string, unknown>;
  const keys = ['path', 'hosted', 'git', 'ref', 'commit', 'dir'] as const;
  const wrong = keys.find((k) => raw[k] !== undefined && typeof raw[k] !== 'string');
  if (wrong) return { problem: `its \`source.${wrong}\` is not a string — write ${EXTERNAL_SOURCE_FORMS}` };
  const source: ExternalSource = Object.fromEntries(keys.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k] as string]));
  const named = [source.path, source.hosted, source.git].filter((v) => v !== undefined).length;
  if (named === 0) return { source, problem: 'its `source` names none of `path`, `hosted` and `git` — give exactly one' };
  if (named > 1) return { source, problem: 'its `source` names more than one of `path`, `hosted` and `git` — give exactly one' };
  if (source.commit !== undefined) {
    return { source, problem: 'its `source` names `commit`, but an external follows a ref — write `ref: <commit>` or `<url>#<commit>`' };
  }
  return { source };
}

/** One `use` entry: `*`, or a public name of [a-z0-9-_]+. */
export const USE_ENTRY_RE = /^(\*|[a-z0-9_-]+)$/;

/** A `use` list deduplicated in first-seen order, and the first malformed entry's problem, if any. */
function readUse(alias: string, use: unknown): { use: string[]; problem?: string } {
  const list = Array.isArray(use) ? use.map((u) => String(u)) : [];
  const deduped = [...new Set(list)];
  const bad = deduped.find((u) => !USE_ENTRY_RE.test(u));
  return {
    use: deduped,
    ...(bad !== undefined ? { problem: `the \`use\` of "${alias}" lists "${bad}", which is neither \`*\` nor a public name ([a-z0-9-_]+)` } : {}),
  };
}

/**
 * project_config.declaredExternals — the configuration's `externals`, one
 * DeclaredExternal per alias in declaration order. A malformed alias,
 * producer id or `use` entry is recorded as the entry's problem, never dropped.
 */
export function declaredExternals(config: Pick<ProjectConfig, 'externals'> & Partial<Pick<ProjectConfig, 'members'>>): DeclaredExternal[] {
  return Object.entries(config.externals ?? {}).map(([alias, declaration]) => {
    const project = declaration?.project ?? alias;
    const imports = readUse(alias, declaration?.use);
    // Either form of the source, normalized; a malformed one is the declaration's problem.
    const read = readExternalSource(declaration?.source);
    const source = read.source;
    // `dev`, the lowest stage of every ladder, reads as no stage.
    const stage = declaration?.stage !== undefined && declaration.stage.trim() !== '' && declaration.stage.trim() !== 'dev' ? declaration.stage.trim() : undefined;
    const problem = !EXTERNAL_ALIAS_RE.test(alias)
      ? (PROJECT_ID_RE.test(alias) && alias.includes('.')
        ? `the alias "${alias}" is not a reference name ([a-z0-9-_]+) — a dotted producer id needs an explicit alias, e.g. \`${alias.replace(/\./g, '-')}: { project: ${alias} }\``
        : aliasGrammarProblem(alias))
      : ownGet(config.members, alias) !== undefined
        ? `the alias "${alias}" is also declared under \`members\` — one alias names one project`
        : !PROJECT_ID_RE.test(project)
          ? `the producer id "${project}" breaks the project-id grammar`
          : read.problem ?? imports.problem ?? externalStageProblem(stage, source);
    return {
      alias,
      project,
      ...(source?.path !== undefined ? { sourcePath: source.path } : {}),
      ...(source?.hosted !== undefined ? { sourceHosted: source.hosted } : {}),
      ...(source?.git !== undefined ? { sourceGit: source.git } : {}),
      ...(source?.ref !== undefined ? { sourceRef: source.ref } : {}),
      ...(source?.dir !== undefined ? { sourceDir: source.dir } : {}),
      ...(problem ? { problem } : {}),
      use: imports.use,
      ...(stage !== undefined ? { stage } : {}),
    };
  });
}

/**
 * Why a declaration's stage cannot stand beside its source: a git ref (the
 * stage names the branch). Undefined when it can, or when no stage is named;
 * a hosted source's stage is read from the producer's hosted stage store.
 */
function externalStageProblem(stage: string | undefined, source: ExternalSource | undefined): string | undefined {
  if (stage === undefined || source === undefined) return undefined;
  if (source.git !== undefined && source.ref !== undefined) {
    return `it names the stage "${stage}" beside the git ref "${source.ref}" — the stage names the branch: drop the ref (or \`#<ref>\`) or the stage`;
  }
  return undefined;
}

// ── project_config members ──────────────────────────────────────────────────

/** contained | path | git | hosted: where a member's files live (stage 8). */
export type MemberStorage = 'contained' | 'path' | 'git' | 'hosted';

/** What a member is, as its content makes it (stage 8): a part of its parent, or a project of its own. */
export type MemberKind = 'part' | 'project';

/** A full git commit: 40 (sha1) or 64 (sha256) hex digits. */
export const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A git URL: a scheme git speaks, or the scp form user@host:path. */
const GIT_URL_RE = /^(?:(?:https?|ssh|git|file):\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/;

/**
 * member_source — a member's location in its one string grammar: the
 * shorthand a `members` entry may be instead of its long form, and the long
 * form's `source`.
 */
export type MemberSource = string;

/** One source string read: its object form and storage, or why it cannot be read. */
export interface ParsedMemberSource {
  source: ExternalSource;
  storage: MemberStorage;
  problem?: string;
  /** True when the problem is an inner `..`: the path leaves the root other than by a leading `../`. */
  escapes?: boolean;
}

/** An absolute path on any platform this configuration may be read on. */
function isAbsolutePath(p: string): boolean {
  return /^([/\\]|[A-Za-z]:)/.test(p);
}

/** A relative path's segments, either separator. */
function segmentsOf(p: string): string[] {
  return p.split(/[/\\]/).filter((s) => s !== '' && s !== '.');
}

/**
 * member_declaration.source parsed — the one location grammar (stage 8): a
 * `hosted:<id>` record; a git URL with `#<full commit>`; a path beginning with
 * `../` is a SIBLING checkout (leaving the root is only ever this explicit
 * `..`); any other relative path is CONTAINED. Refused: an empty source, an
 * absolute path, an inner `..`, and a git source without its commit — each
 * answered as the problem, never thrown.
 */
export function parseMemberSource(written: MemberSource): ParsedMemberSource {
  const text = written.trim();
  if (text === '') return { source: { path: '' }, storage: 'contained', problem: 'its source is empty' };
  if (text.startsWith('hosted:')) {
    const id = text.slice('hosted:'.length).trim();
    return { source: { hosted: id }, storage: 'hosted', ...(id === '' ? { problem: `its source "${text}" names no hosted record` } : {}) };
  }
  if (GIT_URL_RE.test(text)) {
    const hash = text.lastIndexOf('#');
    const url = hash >= 0 ? text.slice(0, hash) : text;
    const commit = hash >= 0 ? text.slice(hash + 1).trim() : undefined;
    const source: ExternalSource = { git: url, ...(commit ? { commit } : {}) };
    if (!commit) {
      return { source, storage: 'git', problem: `its git source "${url}" names no commit — write it as "${url}#<full commit>" (\`wairon member add\` and \`member update\` write it)` };
    }
    if (!FULL_COMMIT_RE.test(commit)) {
      return { source, storage: 'git', problem: `its git source pins "${commit}", which is not a full commit — a member is pinned at a full commit, never a branch` };
    }
    return { source, storage: 'git' };
  }
  if (isAbsolutePath(text)) {
    return { source: { path: text }, storage: 'contained', problem: `its source is the absolute path "${text}" — a member's location is relative to the project declaring it` };
  }
  const segments = segmentsOf(text);
  let leading = 0;
  while (segments[leading] === '..') leading++;
  if (segments.slice(leading).includes('..')) {
    return { source: { path: text }, storage: leading > 0 ? 'path' : 'contained', problem: `its source "${text}" has an inner \`..\` — leaving the root is only ever a leading \`../\``, escapes: true };
  }
  if (leading > 0 && leading === segments.length) {
    return { source: { path: text }, storage: 'path', problem: `its source "${text}" names a directory above the project but no member in it` };
  }
  return { source: { path: text }, storage: leading > 0 ? 'path' : 'contained' };
}

/**
 * declared_member — one member as the configuration declares it, normalized
 * from the shorthand or the long form: the alias, its source parsed into its
 * object form with the storage that implies, the `as` it asserts (if any), the
 * description, and what is wrong with the declaration on its own (before the
 * loader looks for the directory). What the member IS follows from its
 * content, so it is the scan's to decide, never this value's.
 */
export interface DeclaredMember {
  alias: string;
  /** A contained member's root as written, relative to the declaring root; absent for any other storage. */
  path?: string;
  /** The long form's description, when given. */
  description?: string;
  /** Why the declaration cannot be used as written. */
  problem?: string;
  /** Set beside problem: which part of the declaration failed (its first fault), what the scan routes the problem by and the member-declarations rule picks the fix from. */
  fault?: MemberDeclarationFault;
  /** The long form's `use` as written, deduplicated in first-seen order; empty for the shorthand and when it imports nothing. */
  use: string[];
  /** part | project when the declaration asserts one. */
  as?: string;
  /** The source string parsed: { path } for a contained or sibling path, { git, commit, ref?, dir? }, or { hosted }. */
  source: ExternalSource;
  /** contained | path | git | hosted. */
  storage: MemberStorage;
}

/** A `members` value read the way both forms mean it: the shorthand is the source alone. */
export function memberDeclarationOf(value: string | MemberDeclaration): MemberDeclaration {
  return typeof value === 'string' ? { source: value } : value;
}

/** The one location a `members` value names — its `source` — as written. */
export function memberLocationOf(value: string | MemberDeclaration): string | undefined {
  const declaration = memberDeclarationOf(value);
  return declaration.source;
}

/**
 * The contained path a `members` value names, relative to the declaring root,
 * or undefined when it names any other storage (or nothing readable): what the
 * pre-stage-8 writers and readers that follow a member into a directory under
 * the declaring root still read.
 */
export function containedPathOf(value: string | MemberDeclaration): string | undefined {
  const location = memberLocationOf(value);
  if (location === undefined) return undefined;
  const parsed = parseMemberSource(location);
  return parsed.storage === 'contained' && !parsed.problem ? location : undefined;
}

/**
 * Which part of a member declaration failed, read from its structure (never
 * from the problem's words): the alias against its grammar, the wairon-5
 * long-form `path`, a missing source, the source string (`escape` for an inner
 * `..`), the `as`, a hosted source asserted `as: part`, a git-only field on
 * another source, the alias also declared under `externals`, or the `use`.
 */
export type MemberDeclarationFault = 'alias' | 'long-form-path' | 'no-source' | 'escape' | 'source' | 'as' | 'hosted-part' | 'git-only-field' | 'externals' | 'use';

/** One `members` entry read: its declaration, its source parsed, its imports and its first fault with the words naming it. */
function readMemberDeclaration(alias: string, value: string | MemberDeclaration, config: Partial<Pick<ProjectConfig, 'externals'>>) {
  const declaration = memberDeclarationOf(value) ?? {};
  const source = typeof declaration.source === 'string' ? declaration.source : undefined;
  const parsed = parseMemberSource(source ?? '');
  // The git-only long-form fields join the parsed source.
  if (parsed.storage === 'git') {
    if (declaration.ref !== undefined) parsed.source.ref = declaration.ref;
    if (declaration.dir !== undefined) parsed.source.dir = declaration.dir;
  }
  const imports = readUse(alias, declaration.use);
  const as = declaration.as;
  const fault: [MemberDeclarationFault, string] | undefined = !EXTERNAL_ALIAS_RE.test(alias)
    ? ['alias', `the member ${aliasGrammarProblem(alias).replace(/^the /, '')}`]
    // The long-form `path` is a wairon 5 form, refused.
    : declaration.path !== undefined
      ? ['long-form-path', `the member "${alias}" uses \`path\`, a wairon 5 form; wairon 6 reads \`source\` — \`wairon upgrade\` rewrites a tree wairon 5 wrote`]
      : source === undefined
        ? ['no-source', `the member "${alias}" declares no source`]
        : parsed.problem
          ? [parsed.escapes ? 'escape' : 'source', `the member "${alias}": ${parsed.problem}`]
          : as !== undefined && as !== 'part' && as !== 'project'
            ? ['as', `the member "${alias}" asserts \`as: ${as}\` — a member is a part or a project`]
            : parsed.storage === 'hosted' && as === 'part'
              ? ['hosted-part', `the member "${alias}" is a hosted record asserted \`as: part\` — a part is part of its parent's record, so a hosted source is a project`]
              : (declaration.ref !== undefined || declaration.dir !== undefined) && parsed.storage !== 'git'
                ? ['git-only-field', `the member "${alias}" names \`${declaration.ref !== undefined ? 'ref' : 'dir'}\`, which only a git source carries`]
                : ownGet(config.externals, alias) !== undefined
                  ? ['externals', `the alias "${alias}" is also declared under \`externals\` — one alias names one project`]
                  : imports.problem !== undefined ? ['use', imports.problem] : undefined;
  return { declaration, source, parsed, imports, as, fault };
}

/**
 * project_config.declaredMembers — the configuration's `members`, one
 * DeclaredMember per alias in declaration order: the source string (the
 * shorthand, the long form's `source`) parsed into its object form and storage, the asserted `as`,
 * the description and `use` copied as written. A malformed alias, a missing or
 * unparseable source, a git source without its commit, a bad `as`, a hosted
 * source asserted to be a part, an alias `externals` also declares, or a
 * malformed `use` entry is recorded as the entry's problem, never dropped.
 */
export function declaredMembers(config: Partial<Pick<ProjectConfig, 'members' | 'externals'>>): DeclaredMember[] {
  return Object.entries(config.members ?? {}).map(([alias, value]) => {
    const { declaration, source, parsed, imports, as, fault } = readMemberDeclaration(alias, value, config);
    const location = source ?? '';
    return {
      alias,
      ...(parsed.storage === 'contained' ? { path: location } : {}),
      ...(declaration.description !== undefined ? { description: declaration.description } : {}),
      ...(fault ? { problem: fault[1], fault: fault[0] } : {}),
      use: imports.use,
      ...(as !== undefined ? { as } : {}),
      source: parsed.source,
      storage: parsed.storage,
    };
  });
}

/**
 * project_config.isPart — whether this is a non-contained part's
 * configuration: `partOf` is set. The test every reader that treats such a
 * root differently from a project's asks, so they cannot disagree about it.
 */
export function isPart(config: Pick<ProjectConfig, 'partOf'> | null | undefined): boolean {
  return config?.partOf !== undefined;
}

// ── project_config dev history ──────────────────────────────────────────────

/** The history settings' defaults: the log on, 200 entries, 10 unkept checkpoints. */
const HISTORY_DEFAULTS = { log: true, logEntries: 200, checkpoints: 10 } as const;

/**
 * project_config.historySettings — the history settings in force: `history`
 * as declared with each field it leaves out at its default (log true,
 * logEntries 200, checkpoints 10). A count below 1, which only a hand edit can
 * write, reads as its default.
 */
export function historySettings(config: Pick<ProjectConfig, 'history'> | null | undefined): Required<HistorySettings> {
  const declared = config?.history ?? {};
  const count = (value: number | undefined, fallback: number): number =>
    (value !== undefined && Number.isInteger(value) && value >= 1 ? value : fallback);
  return {
    log: declared.log ?? HISTORY_DEFAULTS.log,
    logEntries: count(declared.logEntries, HISTORY_DEFAULTS.logEntries),
    checkpoints: count(declared.checkpoints, HISTORY_DEFAULTS.checkpoints),
  };
}

/**
 * project_config.withPolicyOf — this configuration with the source's policy
 * fields in place of its own: projectType, rules, composition, network, the
 * pack selections (extensions.packs) and the catalogue folder, each taken as
 * the source states it, set or absent. Every other field stays this
 * configuration's: what a reset writes as dev's project.yaml.
 */
export function withPolicyOf(config: ProjectConfig, source: ProjectConfig): ProjectConfig {
  const next: ProjectConfig = { ...config };
  const take = <K extends 'projectType' | 'rules' | 'composition' | 'network' | 'catalogue'>(key: K): void => {
    if (source[key] === undefined) delete next[key];
    else next[key] = source[key];
  };
  take('projectType');
  take('rules');
  take('composition');
  take('network');
  take('catalogue');
  // The pack selections: extensions.packs as the source states it; the rest of extensions stays this configuration's.
  const extensions = { ...(config.extensions ?? {}) } as Record<string, unknown>;
  const sourcePacks = (source.extensions as Record<string, unknown> | undefined)?.packs;
  if (sourcePacks === undefined) delete extensions.packs;
  else extensions.packs = sourcePacks;
  // A configuration that declared no extensions keeps declaring none when nothing is selected.
  if (config.extensions === undefined && Object.keys(extensions).length === 0) delete next.extensions;
  else next.extensions = extensions as ProjectConfig['extensions'];
  return next;
}

/** A catalogue folder lies inside .wai when its project-relative path starts with `.wai/`. */
function catalogueInsideWai(folder: string): boolean {
  const normalizedFolder = folder.replace(/\\/g, '/').replace(/^\.\//, '');
  return normalizedFolder === '.wai' || normalizedFolder.startsWith('.wai/');
}

/** A `use` list as a set: sorted, each name once. */
function useSet(use: readonly string[]): string {
  return JSON.stringify([...new Set(use)].sort());
}

/** One alias's declaration as a reset compares it: where it points, the stage it reads, its `use` as a set. */
interface ComparedDeclaration {
  section: 'members' | 'externals';
  where: string;
  stage: string;
  use: string;
}

/** Every alias's declaration of a configuration, members and externals alike, as a reset compares them. */
function comparedDeclarations(config: Partial<Pick<ProjectConfig, 'members' | 'externals'>>): Map<string, ComparedDeclaration> {
  const out = new Map<string, ComparedDeclaration>();
  for (const member of declaredMembers(config)) {
    out.set(member.alias, { section: 'members', where: JSON.stringify(member.source), stage: '', use: useSet(member.use) });
  }
  for (const external of declaredExternals({ externals: config.externals ?? {}, ...(config.members ? { members: config.members } : {}) })) {
    const where = JSON.stringify({
      project: external.project,
      path: external.sourcePath, hosted: external.sourceHosted, git: external.sourceGit, ref: external.sourceRef, dir: external.sourceDir,
    });
    out.set(external.alias, { section: 'externals', where, stage: external.stage ?? '', use: useSet(external.use) });
  }
  return out;
}

/**
 * project_config.resetProblems — what refuses resetting this project's dev to
 * the source, each one sentence naming the difference: another effective
 * project id; other parts (a part one declares that the other does not, or the
 * same alias at another path); another specs folder; a catalogue folder the
 * source names outside .wai that differs from this one's; an alias the source
 * uses that this configuration declares differently (missing, with another
 * source, reading another stage, or importing another `use` list, compared as
 * sets). The aliases the source uses are `used` plus every path external the
 * source declares. Empty when the reset may be written.
 *
 * Parts are read from the configurations alone as their contained members:
 * whether a contained member is a part or a project is its content's, which no
 * configuration says, so every contained member is compared both ways. A
 * contained PROJECT member that one side declares and the other does not is
 * refused here too; the family check of the reset's sources refuses that same
 * difference first (the source's projects by id are not the family's).
 */
export function resetProblems(config: ProjectConfig, source: ProjectConfig, used: readonly string[]): string[] {
  const problems: string[] = [];
  // Another effective project id.
  const devId = effectiveProjectId(config);
  const sourceId = effectiveProjectId(source);
  if (devId !== sourceId) {
    problems.push(`the source is the project "${sourceId ?? '(no id)'}", dev is "${devId ?? '(no id)'}": a reset never changes a project's id`);
  }
  // Other parts: a contained member one side declares that the other does not, or at another path.
  const devContained = new Map(declaredMembers(config).filter((m) => m.storage === 'contained').map((m) => [m.alias, m.path ?? '']));
  const sourceContained = new Map(declaredMembers(source).filter((m) => m.storage === 'contained').map((m) => [m.alias, m.path ?? '']));
  for (const [alias, at] of sourceContained) {
    if (!devContained.has(alias)) problems.push(`the source declares the part "${alias}" (${at}), which dev does not: declare it in dev first`);
    else if (devContained.get(alias) !== at) problems.push(`the source stores the part "${alias}" at ${at}, dev at ${devContained.get(alias)}: move it back first`);
  }
  for (const [alias, at] of devContained) {
    if (!sourceContained.has(alias)) problems.push(`dev declares the part "${alias}" (${at}), which the source does not: no archive of the source can reset it`);
  }
  // Another specs folder: paths.specsDir stays dev's, so the source's specs would land elsewhere.
  const specsOf = (c: ProjectConfig): string => String((c.paths as { specsDir?: unknown } | undefined)?.specsDir ?? '.wai/specs');
  if (specsOf(config) !== specsOf(source)) {
    problems.push(`the source keeps its specs in ${specsOf(source)}, dev in ${specsOf(config)}: a reset keeps dev's paths, so the source's specs would land elsewhere`);
  }
  // A catalogue folder outside .wai the source names that differs from dev's: no archive carries it.
  const sourceCatalogue = catalogueFolder(source);
  if (!catalogueInsideWai(sourceCatalogue) && sourceCatalogue !== catalogueFolder(config)) {
    problems.push(`the source reads its catalogue from ${sourceCatalogue}, outside .wai, and dev from ${catalogueFolder(config)}: no archive carries a folder outside .wai, so it cannot be restored`);
  }
  // Every alias the source uses: the ones it pins, its members, and its path externals (read live, never pinned).
  const sourceDeclarations = comparedDeclarations(source);
  const devDeclarations = comparedDeclarations(config);
  const aliases = new Set<string>(used);
  for (const external of declaredExternals({ externals: source.externals ?? {}, ...(source.members ? { members: source.members } : {}) })) {
    if (external.sourcePath !== undefined) aliases.add(external.alias);
  }
  for (const alias of aliases) {
    const theirs = sourceDeclarations.get(alias);
    const ours = devDeclarations.get(alias);
    if (theirs === undefined) continue; // pinned by the lock but no longer declared: nothing to compare it with
    if (ours === undefined) {
      problems.push(`the source uses the alias "${alias}", which dev does not declare: declare it in dev as the source does`);
      continue;
    }
    if (ours.section !== theirs.section) {
      problems.push(`the source declares "${alias}" under ${theirs.section}, dev under ${ours.section}`);
    } else if (ours.where !== theirs.where && !(devContained.has(alias) && sourceContained.has(alias))) {
      // (a contained member at another path is named once, above, as a part)
      problems.push(`the source declares "${alias}" with another source than dev does`);
    } else if (ours.stage !== theirs.stage) {
      problems.push(`the source reads "${alias}" at ${theirs.stage === '' ? 'dev' : `stage ${theirs.stage}`}, dev at ${ours.stage === '' ? 'dev' : `stage ${ours.stage}`}`);
    } else if (ours.use !== theirs.use) {
      problems.push(`the source imports another \`use\` list from "${alias}" than dev does: its bare names would not resolve alike under dev's gate`);
    }
  }
  return problems;
}

/** internalize_destination — where a member's own metadata goes when `member internalize` folds it into its parent (stage 6). */
export interface InternalizeDestination {
  /** The parent subsystem that receives the member's metadata. */
  home: string;
  /** The member's packs: adopt | drop. */
  packs?: string;
  /** The member's L0 export names carried into the parent's L0. */
  exports?: string[];
}

// ── Reading a .wai/project.yaml document ────────────────────────────────────

/** The stand-in timestamp a part's configuration reads with (never written). */
const PART_EPOCH = '1970-01-01T00:00:00.000Z';

/**
 * A non-contained part's configuration (stage 8) holds its partOf and nothing
 * a project declares — no name, no timestamps. It is read with an empty name
 * (so it answers to no id) and stand-in timestamps, which are never written:
 * the store writes a part's configuration as its partOf alone.
 */
export function readableConfigDocument(document: unknown): unknown {
  if (typeof document !== 'object' || document === null || Array.isArray(document) || (document as { partOf?: unknown }).partOf === undefined) return document;
  return { name: '', createdAt: PART_EPOCH, updatedAt: PART_EPOCH, ...(document as Record<string, unknown>) };
}

/** The configuration without practices.family: inherited at load, never read from or written to a project's own file. */
export function withoutInheritedFamily(config: ProjectConfig): ProjectConfig {
  if (config.practices?.family === undefined) return config;
  const { family: _family, ...rest } = config.practices;
  const { practices: _practices, ...others } = config;
  return (Object.keys(rest).length > 0 ? { ...others, practices: rest } : others) as ProjectConfig;
}

/**
 * What a .wai/project.yaml document reads as: parsed against the
 * configuration schema with its defaults, a part's stand-ins filled in, the
 * inherited practices.family left out. Pure; a document that fails the schema
 * throws the schema's error.
 */
export function parseProjectConfigDocument(document: unknown): ProjectConfig {
  return withoutInheritedFamily(ProjectConfigSchema.parse(readableConfigDocument(document)));
}

/**
 * Where a root keeps its specs, read from its .wai/project.yaml document as
 * written (before any schema parsing, so a configuration the schema rejects
 * still locates its specs): the document's own `paths.specsDir` when it states
 * a non-empty text, resolved against the root; else <root>/.wai/specs. Pure and
 * never throws: a missing or unreadable document is passed as null and falls
 * back like one that states nothing.
 */
export function specsDirIn(document: unknown, root: string): string {
  const declared = ownField(ownField(document, 'paths'), 'specsDir');
  if (typeof declared === 'string' && declared) return path.resolve(root, declared);
  return path.join(root, '.wai', 'specs');
}

/** A mapping's own field, or undefined when the value is no mapping or does not set it. */
function ownField(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.prototype.hasOwnProperty.call(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
