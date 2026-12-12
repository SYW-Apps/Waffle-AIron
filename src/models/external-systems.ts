/**
 * external-systems — the catalogue of external systems an implementation
 * `reaches`: something the design uses but does not build.
 *
 * One catalogue entry is one `<id>.yaml` file. wairon records what the system
 * is and who reaches it, never its insides: nothing is fetched, pinned or
 * diffed. An entry's tokens are what the leakage and contract checks police,
 * defined once here instead of on each implementation, and they must be
 * distinctive identifiers — a package or crate name, one of the API's own
 * identifiers — never an intent word the design uses anyway. Never this
 * project's own code: a subsystem or a wairon project is never an entry.
 */
import { z } from 'zod';

/**
 * external_system_kind — what kind of software a catalogue entry is; every kind
 * is built by someone else. Every kind but `runtime` is a swap seam the
 * leakage, contract-name and binding checks keep behind its reachers; a
 * `runtime` entry records a working library the whole codebase uses and never
 * swaps (an async runtime, serialization), documented and never policed.
 */
export const ExternalSystemKindSchema = z.enum(['library', 'api', 'partner', 'tool', 'runtime']);

/** Whether an entry is a runtime entry: reached from any component, its tokens and packages policed nowhere. */
export const isRuntimeSystem = (entry: Pick<ExternalSystem, 'kind'> | undefined): boolean => entry?.kind === 'runtime';
export type ExternalSystemKind = z.infer<typeof ExternalSystemKindSchema>;

/** external_system_version_status — where one version stands, as the entry's owner records it. */
export const ExternalSystemVersionStatusSchema = z.enum(['current', 'deprecated', 'retired']);
export type ExternalSystemVersionStatus = z.infer<typeof ExternalSystemVersionStatusSchema>;

/** external_system_version — one named version of an external system (a label that needs no contract). */
export const ExternalSystemVersionSchema = z.object({
  id: z.string().min(1),
  status: ExternalSystemVersionStatusSchema.optional(),
  docs: z.string().min(1).optional(),
}).strict();
export type ExternalSystemVersion = z.infer<typeof ExternalSystemVersionSchema>;

/**
 * external_system — one catalogue entry. Strict: an unknown key is a problem
 * rather than a silent drop, so a misspelt field is never ignored.
 */
export const ExternalSystemSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: ExternalSystemKindSchema,
  docs: z.string().min(1).optional(),
  matches: z.array(z.string().min(1)).min(1).optional(),
  packages: z.array(z.string().min(1)).optional(),
  versions: z.array(ExternalSystemVersionSchema).optional(),
}).strict();
export type ExternalSystem = z.infer<typeof ExternalSystemSchema>;

/** The form an entry id takes: lower case letters, digits, `-` and `_`. */
export const EXTERNAL_SYSTEM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** The fewest significant (letter or digit) characters a matching token carries. */
export const MIN_TOKEN_LENGTH = 3;

/** external_system.tokens — the tokens the leakage and contract checks match: its `matches`, else its id alone. */
export function externalSystemTokens(entry: Pick<ExternalSystem, 'id' | 'matches'>): string[] {
  return entry.matches && entry.matches.length > 0 ? [...entry.matches] : [entry.id];
}

/** external_system.version — the listed version with this label, matched exactly; undefined when none. */
export function externalSystemVersion(entry: Pick<ExternalSystem, 'versions'>, label: string): ExternalSystemVersion | undefined {
  return (entry.versions ?? []).find((v) => v.id === label);
}

/**
 * What is wrong with an entry as authored, one sentence each naming the fix:
 * an id that is not lower case letters, digits, `-` and `_`, a `matches` token
 * under 3 significant characters, a duplicate version label. Pure; the
 * own-code check needs the project and is the catalogue workflow's.
 */
export function externalSystemProblems(entry: Pick<ExternalSystem, 'id' | 'matches' | 'versions'>): string[] {
  const problems: string[] = [];
  if (!EXTERNAL_SYSTEM_ID_PATTERN.test(entry.id)) {
    problems.push(`id "${entry.id}" is not lower case letters, digits, "-" and "_" (starting with a letter or digit): write it like "postnl" or "payment-gateway"`);
  }
  for (const token of entry.matches ?? []) {
    // Counted as the matcher counts them: Unicode letters and digits, NFC-normalized.
    if ([...token.normalize('NFC').replace(/[^\p{L}\p{N}]/gu, '')].length < MIN_TOKEN_LENGTH) {
      problems.push(`matches token "${token}" has under ${MIN_TOKEN_LENGTH} significant characters: use a distinctive package or API identifier`);
    }
  }
  const seen = new Set<string>();
  for (const version of entry.versions ?? []) {
    if (seen.has(version.id)) problems.push(`version label "${version.id}" is listed twice: each label is unique within the entry`);
    seen.add(version.id);
  }
  return problems;
}

/** external_reach — one entry of an implementation's `reaches`, read. */
export interface ExternalReach {
  /** The catalogue entry's id. */
  system: string;
  /** The version label after `@`; absent when the reach names none. */
  version?: string;
}

/**
 * external_reach.read — one written reach: the text before the first `@` is the
 * entry id, the text after it the version label, both trimmed; no `@` names no
 * version. Never fails: an empty id or version is reported by the rule that
 * resolves it.
 */
export function readReach(text: string): ExternalReach {
  const at = text.indexOf('@');
  if (at < 0) return { system: text.trim() };
  return { system: text.slice(0, at).trim(), version: text.slice(at + 1).trim() };
}

/** external_reach.text — the reach written back: `<system>@<version>`, or the id alone when it names no version. */
export function reachText(reach: ExternalReach): string {
  return reach.version === undefined ? reach.system : `${reach.system}@${reach.version}`;
}

/** catalogue_problem — one catalogue file that could not be read as an entry. */
export interface CatalogueProblem {
  /** The file, relative to the project root. */
  file: string;
  /** What is wrong with it and what to write instead. */
  message: string;
}

/** catalogue_read — a project's catalogue as one read found it. */
export interface CatalogueRead {
  /** The catalogue folder it was read from, as the caller named it. */
  folder: string;
  /** The entries that read, ordered by id. */
  entries: ExternalSystem[];
  /** The files that did not read, ordered by file. */
  problems: CatalogueProblem[];
}

/** external_system_change_action — what a catalogue write did to one entry. */
export type ExternalSystemChangeAction = 'added' | 'updated' | 'unchanged' | 'removed';

/** external_system_change — the receipt of one catalogue write. */
export interface ExternalSystemChange {
  id: string;
  action: ExternalSystemChangeAction;
  /** The entry's file, relative to the project root. */
  file: string;
  /** True when nothing was written. */
  dryRun: boolean;
  /** The entry as stored after the write; null after a removal. */
  entry: ExternalSystem | null;
  /** The entry as stored before the write; null when there was none. */
  before: ExternalSystem | null;
  /** The implementations whose reaches name the entry, each `<implementation id>: <reach as written>`. */
  reachedBy: string[];
}

/** technology_retirement_outcome — what the retirement did with one declared technology. */
export type TechnologyRetirementOutcome = 'moved' | 'own_code' | 'language' | 'platform';

/** retired_technology — one technology name the retirement met, and what became of it. */
export interface RetiredTechnology {
  /** The name as declared (a bare entry, or the `name` of a `{ name, matches }` entry). */
  name: string;
  /** The implementations that declared it, by id. */
  implementations: string[];
  outcome: TechnologyRetirementOutcome;
  /** The catalogue entry id its reaches name, when moved. */
  entryId?: string;
  /** True when the retirement wrote the entry into the project's own catalogue. */
  entryWritten: boolean;
  /** The entry as proposed: written, or, with a shared catalogue folder, for its owner to add; null when the technology moved to an entry already held or was dropped. */
  proposal: ExternalSystem | null;
  /** One line saying what happened and what, if anything, the author owes. */
  message: string;
}

/** technology_retirement — the plan, or the result, of retiring wairon 6's `technologies`. */
export interface TechnologyRetirement {
  /** True when the rewrite was written; false for a plan. */
  applied: boolean;
  /** The project's catalogue folder, relative to its root. */
  catalogueFolder: string;
  /** True when project.yaml names the catalogue folder: entries are then proposed, never written. */
  sharedCatalogue: boolean;
  /** Every technology name met, ordered by name. */
  technologies: RetiredTechnology[];
  /** The implementations rewritten, by id; each is a design change that re-opens its approval. */
  rewritten: string[];
}

/** Whether two entries are the same entry: every key equal, key order and absent keys aside. */
export function sameExternalSystem(a: ExternalSystem, b: ExternalSystem): boolean {
  const canonical = (e: ExternalSystem): string => JSON.stringify([
    e.id, e.name, e.kind, e.docs ?? null, e.matches ?? null, e.packages ?? null,
    e.versions?.map((v) => [v.id, v.status ?? null, v.docs ?? null]) ?? null,
  ]);
  return canonical(a) === canonical(b);
}
