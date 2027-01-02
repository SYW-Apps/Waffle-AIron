import * as path from 'path';
import { WaironError } from '../utils/errors.js';
import { identifierProblem } from '../models/identifiers.js';
import {
  declaredExternals,
  declaredMembers,
  type DesignDepth,
  type ProjectConfig,
} from '../models/project.js';
import type { SubsystemSpec } from '../models/specs.js';
import type { ClonedFrom } from '../models/clone-origin.js';
import type { ChainedRootsInspection, ScannedPart } from './specs.js';

// ---------------------------------------------------------------------------
// Clone Plan Orchestrator (clone_plan_orchestrator_impl) — src/core/clone-plan.ts
//
// What a clone does, as a pure function over the values it is handed: the
// request, the facts about the source and the destination, the source's
// configuration, its chained-roots inspection, its scanned parts, its L1s, the
// loaded profiles' design depths and its implementation ids. It reads no disk
// and no clock, so --report derives the plan without writing anything and a
// real clone applies the same plan.
// ---------------------------------------------------------------------------

/** clone_depth — how much of the source design a clone keeps, shallowest first. */
export type CloneDepth = 'interfaces' | 'implementations';

/** clone_request — what the caller asks of a clone of the bound project. */
export interface CloneRequest {
  /** The clone's project id (the project-id grammar), different from the source's. */
  id: string;
  /** How much of the design the clone keeps; omitted, implementations. */
  depth?: CloneDepth;
  /** The language the clone is realized in, written as its L0 targetLanguage; omitted, the source's languages stay. */
  language?: string;
  /** Keep every spec's code linkage, every allow's evidence and the allows of code findings. */
  keepLinkage?: boolean;
  /** Answer the plan and write nothing in the source or the destination. */
  dryRun?: boolean;
  /**
   * The issue codes of the active rules that judge code, given by the caller
   * from its rule set (the clone's core reads no rules of its own). Read only
   * when linkage is dropped; omitted, no allow is dropped for its code.
   */
  codeFindingCodes?: Set<string> | null;
  /**
   * Given by a hosted clone, whose folders are server-internal: the origin
   * record names `hosted:<sourceId>`, each directly declared contained project
   * member left out is declared by its hosted record (refused without one), and
   * every other location that would be rewritten as a path is refused.
   * Omitted, a local clone: paths relative to the destination.
   */
  hostedRecords?: CloneHostedRecords;
}

/** clone_hosted_records — the hosted records a hosted clone copies from. */
export interface CloneHostedRecords {
  /** The source's hosted record id: the origin record's source is `hosted:<sourceId>`. */
  sourceId: string;
  /** Each member record whose parent is the source, by its memberPath (relative to the source root, forward slashes), to its record id. */
  members: Record<string, string>;
}

/** clone_source — the facts about the source and where the clone goes, gathered before the plan. */
export interface CloneSource {
  /** The source project's effective id. */
  projectId: string;
  /** The content state the export stamps on the archive. */
  stateId: string;
  /** The source project root, absolute. */
  root: string;
  /** The clone's project root, absolute. */
  destination: string;
  /** The time the clone is made (ISO 8601). */
  at: string;
  /** Whether the destination folder existed before the clone. */
  destinationExists: boolean;
  /** Whether the destination's parent folder exists. */
  destinationParentExists: boolean;
  /** The source root's native real path. */
  realRoot: string;
  /** The destination's real path: its nearest existing ancestor resolved natively, the rest appended. */
  realDestination: string;
}

/** clone_relocation — one location in the source's project.yaml rewritten for the clone. */
export interface CloneRelocation {
  /** The member's or external's alias; for a legacy pack path entry, the entry as written. */
  alias: string;
  /** The relative location as the source declares it. */
  from: string;
  /** The same folder, relative to the destination. */
  to: string;
}

/** clone_config_change — the one write that makes a staged project.yaml the clone's. */
export interface CloneConfigChange {
  id: string;
  clonedFrom: ClonedFrom;
  /** The rules.designDepth the clone sets, or none. */
  designDepth: DesignDepth | null;
  /** Empty the conformance debt register. */
  dropCarriedDebt: boolean;
  members: CloneRelocation[];
  externals: CloneRelocation[];
  /** The rewritten catalogue folder, or none to leave the key as it is. */
  catalogue: string | null;
  packPaths: CloneRelocation[];
}

/** clone_part_copy — one non-contained part brought into the copy as a contained part. */
export interface ClonePartCopy {
  /** The part's members key. */
  alias: string;
  /** The absolute folder whose .wai is copied. */
  from: string;
  /** The contained path the part takes in the clone: its alias. */
  to: string;
}

/** clone_plan — what a clone does, derived from the source before anything is staged. */
export interface ClonePlan {
  config: CloneConfigChange;
  depth: CloneDepth;
  droppedImplementations: string[];
  dropLinkage: boolean;
  leftOutRoots: string[];
  copiedParts: ClonePartCopy[];
  createsDestination: boolean;
  subsystemDepths: Record<string, DesignDepth>;
  /** The issue codes whose lint allows every kept spec loses: the request's codeFindingCodes when linkage is dropped, else empty. */
  droppedAllowCodes: Set<string>;
  /**
   * The kept implementations that reach a catalogue library, by id, each with
   * those library ids (no version), ordered by implementation id and then by
   * library id: the ones to review when the clone moves to another stack.
   * Empty at depth interfaces and when linkage is kept.
   */
  implementationsToReview: Record<string, string[]>;
  /** The L0 targetLanguage the clone writes, trimmed; none when the language does not change. */
  language: string | null;
  /** When the language changes, each own L1 whose override names another language, with that language: the clone clears it. */
  subsystemLanguagesCleared: Record<string, string>;
}

/** clone_report — what a clone did, or under dryRun would do. */
export interface CloneReport {
  destination: string;
  plan: ClonePlan;
  roots: string[];
  approvalsDropped: string[];
  dryRun: boolean;
  backupPath: string | null;
  /** The staging directory inside the destination the commit could not remove after the clone was made; absent when it was removed, and under dryRun. */
  stagingLeftBehind?: string;
}

/** The design depths, shallowest first. */
const DEPTH_ORDER: readonly DesignDepth[] = ['components', 'interfaces', 'implementations'];

/** The folders inside a .wai that the copy never carries as design: machine-local and derived. */
const UNCARRIED_WAI_FOLDERS: readonly string[] = ['.local', 'transactions', 'generated', 'docs'];

/**
 * clone_plan_orchestrator.derive — the plan a clone applies, from the source
 * alone; refuses, naming what it refuses, whatever the clone cannot take.
 */
export function derive(
  request: CloneRequest,
  source: CloneSource,
  config: ProjectConfig,
  inspection: ChainedRootsInspection,
  rootsWithoutTree: string[],
  parts: ScannedPart[],
  partsWithoutTree: string[],
  subsystems: SubsystemSpec[],
  profileDepths: Record<string, DesignDepth>,
  implementationIds: string[],
  partSpecsDirs: Record<string, string>,
  implementationReaches: Record<string, string[]>,
  libraries: Set<string>,
  systemLanguage: string | null | undefined,
): ClonePlan {
  // Step 1: judge the clone's id against the project-id grammar.
  const idProblem = identifierProblem(request.id, 'project-id');
  // Step 2: outside the grammar, or the source's own id?
  if (idProblem !== null || request.id === source.projectId) {
    // Step 3: refuse, naming the grammar's sentence or the source's id.
    throw new WaironError(idProblem !== null
      ? `Refusing the clone: invalid-id — ${idProblem}.`
      : `Refusing the clone: id-taken — "${request.id}" is the source project's own id; a clone is a new project and needs an id of its own.`);
  }
  // Step 4: is the language asked for one the clone cannot take — blank, or a change asked with keepLinkage?
  const language = request.language;
  const changesLanguage = language !== undefined && language.trim() !== '' && languageKey(language) !== languageKey(systemLanguage?.trim() || 'typescript');
  if (language !== undefined && (language.trim() === '' || (changesLanguage && request.keepLinkage === true))) {
    // Step 5: refuse, naming the language.
    throw new WaironError(language.trim() === ''
      ? 'Refusing the clone: invalid-language — --language names no language.'
      : `Refusing the clone: language-with-linkage — "${language.trim()}" is another language than the source's, and a clone that keeps linkage shares the source's code, none of which is in "${language.trim()}".`);
  }
  // Step 6: is the destination somewhere a clone cannot go?
  const placement = destinationProblem(source);
  if (placement !== null) {
    // Step 7: refuse, naming the destination and why.
    throw new WaironError(`Refusing the clone into ${source.destination}: ${placement}.`);
  }
  // Step 8: would the export refuse the tree, or leave design out?
  const unpackable = unpackableTree(source, config, inspection, rootsWithoutTree);
  if (unpackable.length > 0) {
    // Step 9: refuse, naming each skipped mount, root without a .wai and specsDir outside .wai.
    throw new WaironError(`Refusing the clone: unpackable-tree — the source holds design the export cannot pack: ${unpackable.join('; ')}. The clone takes no partial tree.`);
  }
  // Step 10: the depth and the implementations it leaves out.
  const depth: CloneDepth = request.depth ?? 'implementations';
  const droppedImplementations = depth === 'interfaces' ? [...implementationIds] : [];
  // Step 11: the project's and each L1's design depth, by effective depth.
  const depths = depthsFor(depth, config, subsystems, profileDepths);
  // Step 12: code linkage goes unless kept, and the debt register with it.
  const dropLinkage = request.keepLinkage !== true;
  // Step 13: the language, and the L1 overrides naming another language that it clears.
  const subsystemLanguagesCleared: Record<string, string> = {};
  if (changesLanguage) {
    for (const subsystem of subsystems) {
      const override = subsystem.targetLanguage;
      if (override !== undefined && override.trim() !== '' && languageKey(override) !== languageKey(language)) subsystemLanguagesCleared[subsystem.id] = override;
    }
  }
  // Step 14: the kept implementations to review — only when implementations are kept and linkage goes.
  const implementationsToReview = depth === 'implementations' && dropLinkage
    ? reviewList(implementationIds, implementationReaches, libraries)
    : {};
  // Step 15: every contained project member stays out of the copy, referenced from the source's folder.
  //   Under request.hostedRecords each is declared by its member record instead; one without a record is refused at step 21.
  const leftOutRoots = [...inspection.roots];
  const leftOut = leftOutMemberRelocations(source, config, leftOutRoots, request.hostedRecords);
  const memberRelocations = leftOut.relocations;
  // Step 16: every non-contained part comes into the copy at `<alias>`.
  const copiedParts = partCopies(parts);
  for (const copy of copiedParts) memberRelocations.push({ alias: copy.alias, from: memberSourceOf(config, copy.alias), to: copy.to });
  // Step 17: can every part be copied, and is every `<alias>` path free?
  const partProblems = partRefusals(parts, partsWithoutTree, partSpecsDirs, inspection, copiedParts);
  if (partProblems.length > 0) {
    // Step 18: refuse, naming the part and why.
    throw new WaironError(`Refusing the clone: a part the clone cannot bring into its copy — ${partProblems.join('; ')}.`);
  }
  // Step 19: the remaining relocations, one rule for every relative location resolved against the root.
  //   Under request.hostedRecords none is rewritten: each location this rule would rewrite is refused at step 21.
  const carried = carriedWaiDirs(source.root, inspection.parts, leftOutRoots);
  const hosted = request.hostedRecords !== undefined;
  const located = relocate(source, config, carried, copiedParts, memberRelocations, hosted);
  // Step 20: can every rewritten location be expressed relative to the destination, and, hosted, is there none to rewrite and a record for every left-out member?
  const unreachable = located.unreachable;
  const hostedProblems = [...leftOut.withoutRecord, ...located.hostedPaths];
  if (unreachable.length > 0 || hostedProblems.length > 0) {
    // Step 21: refuse, naming each such location and its field.
    throw new WaironError(relocationRefusal(unreachable, hostedProblems, source.destination));
  }
  // Step 22: assemble the configuration write, and the allow codes that go with the linkage.
  const change: CloneConfigChange = {
    id: request.id,
    clonedFrom: { project: source.projectId, stateId: source.stateId, at: source.at },
    designDepth: depths.designDepth,
    dropCarriedDebt: dropLinkage,
    members: located.members,
    externals: located.externals,
    catalogue: located.catalogue,
    packPaths: located.packPaths,
  };
  // Step 23: return the plan.
  return {
    config: change,
    depth,
    droppedImplementations,
    dropLinkage,
    leftOutRoots,
    copiedParts,
    createsDestination: !source.destinationExists,
    subsystemDepths: depths.subsystemDepths,
    droppedAllowCodes: dropLinkage ? new Set(request.codeFindingCodes ?? []) : new Set<string>(),
    implementationsToReview,
    language: changesLanguage ? language.trim() : null,
    subsystemLanguagesCleared,
  };
}

/**
 * Step 21's refusal: each location no relative path reaches, and, for a hosted
 * clone, each location it would record as a path and each left-out member
 * without a record. The hosted part names locations only as written, never a
 * server folder.
 */
function relocationRefusal(unreachable: string[], hostedProblems: string[], destination: string): string {
  const reasons: string[] = [];
  if (unreachable.length > 0) {
    reasons.push(`relocation-not-relative — ${unreachable.join('; ')}: a location must be expressed relative to ${destination} as a folder other than the destination itself — an absolute location is a problem in the clone, and one naming the clone itself is no location at all`);
  }
  if (hostedProblems.length > 0) {
    reasons.push(`relocation-hosted — ${hostedProblems.join('; ')}: a hosted project reaches another root only by a \`hosted:\` location, so a hosted clone records no path`);
  }
  return `Refusing the clone: ${reasons.join('. ')}.`;
}

/** A language as the clone compares it: trimmed and case-folded. */
function languageKey(language: string): string {
  return language.trim().toLowerCase();
}

// ── step 14: the implementations to review ─────────────────────────────────

/**
 * Each implementation whose reaches name a catalogue library, with those
 * libraries: ordered by implementation id, then by library id, each library
 * once. An api, partner, tool or runtime entry, and a reach the catalogue does
 * not hold, never put an implementation on the list.
 */
function reviewList(
  implementationIds: readonly string[],
  implementationReaches: Record<string, string[]>,
  libraries: Set<string>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const id of [...implementationIds].sort()) {
    const reached = Object.prototype.hasOwnProperty.call(implementationReaches, id) ? implementationReaches[id] : [];
    const bound = [...new Set(reached.filter((entry) => libraries.has(entry)))].sort();
    if (bound.length > 0) out[id] = bound;
  }
  return out;
}

// ── step 6: the destination ─────────────────────────────────────────────────

/** A path's segments, either separator, compared exactly. */
function segmentsOf(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s !== '');
}

/** Whether `inner` is `outer` or lies beneath it, segment by segment. */
function within(inner: string[], outer: string[]): boolean {
  return outer.length <= inner.length && outer.every((segment, i) => inner[i] === segment);
}

/** Why the destination cannot take the clone, or null. */
function destinationProblem(source: CloneSource): string | null {
  if (!source.destinationParentExists) {
    return 'destination-parent-missing — its parent folder does not exist, and the clone creates no folder but the destination itself';
  }
  const destination = segmentsOf(source.realDestination);
  const root = segmentsOf(source.realRoot);
  if (within(destination, root)) {
    return `destination-in-source — it is the source project's own folder (${source.root}) or a folder inside it`;
  }
  if (within(root, destination)) {
    return `destination-in-source — it contains the source project's folder (${source.root})`;
  }
  return null;
}

// ── step 8: what the export would refuse ────────────────────────────────────

/** Whether `inner` lies inside `outer` (or is it), on resolved paths. */
function inside(inner: string, outer: string): boolean {
  const rel = path.relative(path.resolve(outer), path.resolve(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Each reason the export would refuse the tree or leave design out. */
function unpackableTree(
  source: CloneSource,
  config: ProjectConfig,
  inspection: ChainedRootsInspection,
  rootsWithoutTree: string[],
): string[] {
  const reasons = inspection.skipped.map((s) => `${s.mount} (${s.reason})`);
  for (const root of rootsWithoutTree) reasons.push(`${root} (no-spec-tree)`);
  const specsDir = config.paths?.specsDir;
  if (specsDir !== undefined && !inside(path.resolve(source.root, specsDir), path.join(source.root, '.wai'))) {
    reasons.push(`paths.specsDir "${specsDir}" lies outside .wai, which is all the export packs`);
  }
  return reasons;
}

// ── step 11: depths ──────────────────────────────────────────────────────────

/** The shallower of two design depths. */
function shallower(a: DesignDepth, b: DesignDepth): DesignDepth {
  return DEPTH_ORDER.indexOf(a) <= DEPTH_ORDER.indexOf(b) ? a : b;
}

/** The project's rules.designDepth to write and each L1's own designDepth, at depth interfaces. */
function depthsFor(
  depth: CloneDepth,
  config: ProjectConfig,
  subsystems: SubsystemSpec[],
  profileDepths: Record<string, DesignDepth>,
): { designDepth: DesignDepth | null; subsystemDepths: Record<string, DesignDepth> } {
  const subsystemDepths: Record<string, DesignDepth> = {};
  if (depth !== 'interfaces') return { designDepth: null, subsystemDepths };
  const profileDepth = (profile: string | undefined): DesignDepth | undefined =>
    (profile !== undefined && Object.prototype.hasOwnProperty.call(profileDepths, profile) ? profileDepths[profile] : undefined);
  const sourceRules = config.rules?.designDepth;
  const projectDepth = sourceRules ?? profileDepth(config.projectType) ?? 'implementations';
  const designDepth: DesignDepth | null = DEPTH_ORDER.indexOf(projectDepth) > DEPTH_ORDER.indexOf('interfaces') ? 'interfaces' : null;
  const cloneRules = designDepth ?? sourceRules;
  for (const subsystem of subsystems) {
    const effective = (rules: DesignDepth | undefined): DesignDepth =>
      subsystem.designDepth ?? rules ?? profileDepth(subsystem.profile) ?? profileDepth(config.projectType) ?? 'implementations';
    const target = shallower(effective(sourceRules), 'interfaces');
    if (effective(cloneRules) !== target) subsystemDepths[subsystem.id] = target;
  }
  return { designDepth, subsystemDepths };
}

// ── steps 15-16: members left out, parts copied in ──────────────────────────

/** A location relative to the destination, in forward slashes; absolute when none reaches it. */
function fromDestination(destination: string, target: string): string {
  const rel = path.relative(destination, target);
  return path.isAbsolute(rel) ? rel : rel.split(path.sep).join('/');
}

/** The source string a `members` entry declares for an alias, as written. */
function memberSourceOf(config: ProjectConfig, alias: string): string {
  const value = Object.prototype.hasOwnProperty.call(config.members ?? {}, alias) ? config.members![alias] : undefined;
  if (typeof value === 'string') return value;
  return value?.source ?? '';
}

/**
 * Each directly declared contained project member, pointed at the source's
 * member folder, or, under hosted records, at `hosted:<its member record id>`;
 * a member with no record there is named in withoutRecord.
 */
function leftOutMemberRelocations(
  source: CloneSource,
  config: ProjectConfig,
  leftOutRoots: string[],
  hostedRecords: CloneHostedRecords | undefined,
): { relocations: CloneRelocation[]; withoutRecord: string[] } {
  const relocations: CloneRelocation[] = [];
  const withoutRecord: string[] = [];
  for (const member of declaredMembers(config)) {
    if (member.storage !== 'contained' || member.path === undefined || member.problem) continue;
    const rel = path.relative(source.root, path.resolve(source.root, member.path)).split(path.sep).join('/');
    if (!leftOutRoots.includes(rel)) continue;
    if (hostedRecords === undefined) {
      relocations.push({ alias: member.alias, from: member.path, to: fromDestination(source.destination, path.resolve(source.root, member.path)) });
      continue;
    }
    const record = Object.prototype.hasOwnProperty.call(hostedRecords.members, rel) ? hostedRecords.members[rel] : undefined;
    if (record === undefined) withoutRecord.push(`members "${member.alias}" (${member.path}) has no hosted record`);
    else relocations.push({ alias: member.alias, from: member.path, to: `hosted:${record}` });
  }
  return { relocations, withoutRecord };
}

/** Each non-contained part (sibling or git) as a copy into `<alias>`. */
function partCopies(parts: ScannedPart[]): ClonePartCopy[] {
  return parts
    .filter((part) => part.storage === 'path' || part.storage === 'git')
    .map((part) => ({ alias: part.alias, from: part.directory ?? '', to: part.alias }));
}

/**
 * A project-relative path as the file system compares names: case folded
 * where the volume folds case (Windows and macOS by default), as written elsewhere.
 */
function nameKey(rel: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? rel.toLowerCase() : rel;
}

/** Each reason a part cannot be brought into the copy. */
function partRefusals(
  parts: ScannedPart[],
  partsWithoutTree: string[],
  partSpecsDirs: Record<string, string>,
  inspection: ChainedRootsInspection,
  copiedParts: ClonePartCopy[],
): string[] {
  const reasons: string[] = [];
  const copied = new Set(copiedParts.map((copy) => copy.alias));
  const taken = ['.', ...inspection.roots, ...inspection.parts].map(nameKey);
  for (const part of parts) {
    if (copied.has(part.alias) && (part.availability === 'unavailable' || part.directory === undefined)) {
      reasons.push(`part-unavailable: "${part.alias}" (${part.reason ?? 'its folder cannot be read'}); the clone fetches nothing over the network`);
      continue;
    }
    if (copied.has(part.alias) && partsWithoutTree.includes(part.alias)) {
      reasons.push(`part-without-tree: "${part.alias}" — its folder ${part.directory} holds no .wai`);
      continue;
    }
    const specsDir = Object.prototype.hasOwnProperty.call(partSpecsDirs, part.alias) ? partSpecsDirs[part.alias] : undefined;
    if (part.directory !== undefined && specsDir !== undefined && !inside(specsDir, path.join(part.directory, '.wai'))) {
      reasons.push(`part-specs-outside: "${part.alias}" — its specs folder ${specsDir} lies outside its .wai, and the copy carries a part only through its .wai`);
      continue;
    }
    const alias = nameKey(part.alias);
    if (copied.has(part.alias) && taken.some((root) => root === alias || root.startsWith(`${alias}/`))) {
      reasons.push(`part-path-taken: "${part.alias}" — a root of the copy already takes the path "${part.alias}"`);
    }
  }
  return reasons;
}

// ── step 19: relocations ────────────────────────────────────────────────────

/**
 * Every .wai the copy carries at the same relative path: the project's own and
 * each contained part's — never a part beneath a contained project member the
 * copy leaves out, since that member's folder is not in the copy.
 */
function carriedWaiDirs(root: string, containedParts: string[], leftOutRoots: string[]): string[] {
  const leftOut = (rel: string): boolean => leftOutRoots.some((member) => rel === member || rel.startsWith(`${member}/`));
  return ['.', ...containedParts.filter((rel) => !leftOut(rel))].map((rel) => path.join(path.resolve(root, rel), '.wai'));
}

/** Whether a location resolved against the source root lands inside a carried .wai, outside its uncarried folders. */
function landsInCarried(location: string, carried: string[]): boolean {
  return carried.some((wai) => inside(location, wai)
    && !UNCARRIED_WAI_FOLDERS.some((folder) => inside(location, path.join(wai, folder))));
}

/** Whether a configuration location string is a relative path (not absolute). */
function isRelativeLocation(location: string): boolean {
  return location !== '' && !path.isAbsolute(location) && !/^[A-Za-z]:/.test(location);
}

/** Whether a legacy `extensions.packs` string entry is read as a path rather than a module name. */
function isPackPath(entry: string): boolean {
  return entry.startsWith('.') || /\.ya?ml$/i.test(entry);
}

interface Relocated {
  members: CloneRelocation[];
  externals: CloneRelocation[];
  catalogue: string | null;
  packPaths: CloneRelocation[];
  unreachable: string[];
  /** Under hosted records: each location the rule would rewrite as a path, named as written. */
  hostedPaths: string[];
}

/** The configuration's relocations by field, and each location no relative path from the destination reaches. */
function relocate(
  source: CloneSource,
  config: ProjectConfig,
  carried: string[],
  copiedParts: ClonePartCopy[],
  memberRelocations: CloneRelocation[],
  hosted: boolean,
): Relocated {
  const out: Relocated = { members: [], externals: [], catalogue: null, packPaths: [], unreachable: [], hostedPaths: [] };
  // The rule every relative location follows: kept inside a carried .wai, else rewritten from the destination.
  const rewrite = (from: string): string | null => {
    const target = path.resolve(source.root, from);
    if (landsInCarried(target, carried)) return null;
    return fromDestination(source.destination, target);
  };
  const record = (field: string, list: CloneRelocation[], alias: string, from: string, to: string): void => {
    if (hosted && !to.startsWith('hosted:') && !copiedParts.some((copy) => copy.alias === alias && copy.to === to)) out.hostedPaths.push(`${field} "${alias}" (${from}) would be recorded as a path`);
    else if (path.isAbsolute(to) || /^[A-Za-z]:/.test(to)) out.unreachable.push(`${field} "${alias}" (${from}) cannot be expressed relative to the destination (another drive or root)`);
    else if (to === '' || to === '.') out.unreachable.push(`${field} "${alias}" (${from}) resolves to the destination itself`);
    else if (to !== from) list.push({ alias, from, to });
  };
  for (const relocation of memberRelocations) record('members', out.members, relocation.alias, relocation.from, relocation.to);
  const handled = new Set([...memberRelocations.map((r) => r.alias), ...copiedParts.map((c) => c.alias)]);
  for (const member of declaredMembers(config)) {
    if (handled.has(member.alias) || member.storage !== 'path' || member.problem || member.source.path === undefined) continue;
    const to = rewrite(member.source.path);
    if (to !== null) record('members', out.members, member.alias, member.source.path, to);
  }
  for (const external of declaredExternals(config)) {
    if (external.sourcePath === undefined || !isRelativeLocation(external.sourcePath)) continue;
    const to = rewrite(external.sourcePath);
    if (to !== null) record('externals', out.externals, external.alias, external.sourcePath, to);
  }
  for (const entry of config.extensions?.packs ?? []) {
    if (typeof entry !== 'string' || !isRelativeLocation(entry) || !isPackPath(entry)) continue;
    const to = rewrite(entry);
    if (to !== null) record('extensions.packs', out.packPaths, entry, entry, to);
  }
  if (config.catalogue !== undefined && isRelativeLocation(config.catalogue)) {
    const to = rewrite(config.catalogue);
    if (to !== null) {
      const caught: CloneRelocation[] = [];
      record('catalogue', caught, 'catalogue', config.catalogue, to);
      if (caught.length > 0) out.catalogue = caught[0].to;
    }
  }
  return out;
}
