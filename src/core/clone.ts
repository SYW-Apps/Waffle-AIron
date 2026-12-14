import * as path from 'path';
import { files } from '../io/index.js';
import { WaironError } from '../utils/errors.js';
import { getProjectRoot, runWithProjectRoot } from '../utils/fs.js';
import { effectiveProjectId, type DesignDepth } from '../models/project.js';
import {
  componentWithoutLinkage,
  implementationWithoutLinkage,
  interfaceWithoutLinkage,
  subsystemWithoutLinkage,
  typeWithoutLinkage,
} from '../models/linkage.js';
import { projectConfigRepository, projectConfigRepositoryAt } from '../config/project-config.js';
import type { CloneRepository } from '../config/project-clone-config.js';
import {
  getComponentPath,
  getImplementationPath,
  getInterfacePath,
  getSubsystemPath,
  getTypePath,
  inspectChainedRoots,
  listProjectRoots,
  loadComponentSpecs,
  loadImplementationSpecs,
  loadInterfaceSpecs,
  loadSubsystemSpecs,
  loadSystemSpec,
  saveSystemSpec,
  loadTypeSpecs,
  rewriteInPlace,
  type ScannedPart,
} from './specs.js';
import { loadProjectExtensions } from './extensions.js';
import { read as readCatalogue } from './external-catalogue.js';
import { readReach } from '../models/external-systems.js';
import { computeStateId } from './statehash.js';
import { hasAuthoredSpecs } from './treetransfer.js';
import { exportSpecTree } from './tree-transfer-orchestrator.js';
import {
  addStagedPart,
  commitStagedSpecTree,
  discardStagedSpecTree,
  stageSpecTree,
  type StagedSpecTree,
} from './staged-tree.js';
import { CommitFailure } from './commit-failure.js';
import type { SpecRef } from '../models/specs.js';
import type { SpecWrite } from '../models/spec-write.js';
import { derive, type ClonePlan, type CloneReport, type CloneRequest, type CloneSource } from './clone-plan.js';
import { designDigests } from './approval.js';
import { write as writeOrigin } from './origin-store.js';
import type { OriginRecord, OriginSpec, SpecDigest } from '../models/clone-origin.js';

// ---------------------------------------------------------------------------
// Project Clone Orchestrator (project_clone_orchestrator_impl) — src/core/clone.ts
//
// The clone workflow: prepare the plan from the source, then (unless dryRun)
// export, stage, leave project members out, copy non-contained parts in,
// rewrite the staged copy and commit. Holds no state; the staged copy lives in
// the destination's staging directory for the length of one call.
// ---------------------------------------------------------------------------

/**
 * project_clone_orchestrator.copyInto — make a new project at destination from
 * the bound project's design, or under dryRun answer the plan and write
 * nothing. Any failure leaves the destination as it was, naming what remains.
 */
export function copyInto(destination: string, request: CloneRequest): CloneReport {
  // Step 1: prepare the plan from the source alone; every refusal before staging raises here.
  const plan = prepare(destination, request);
  const destDir = path.resolve(destination);
  // Step 2: asked only for the plan?
  if (request.dryRun === true) {
    // Step 3: answer the plan; nothing was exported, staged or written.
    return { destination: destDir, plan, roots: [], approvalsDropped: [], dryRun: true, backupPath: null };
  }
  // The source root, read while the source is still bound: the origin record names it.
  const sourceRoot = path.resolve(getProjectRoot());
  // Step 4: export the source tree without derived outputs or machine-local state.
  const exported = exportSpecTree(false, false);
  let staged: StagedSpecTree | undefined;
  // Step 5: everything from the stage through the commit is undone on failure.
  try {
    // Step 6: stage the archive inside the destination, its locks left out, no replacing.
    staged = stageSpecTree(exported.archive, { destDir, dropApprovals: true });
    // Step 7: take the contained project members, and every root beneath one, out of the commit.
    staged = withoutLeftOutRoots(staged, plan.leftOutRoots);
    // Step 8: for each non-contained part the plan brings in
    for (const copy of plan.copiedParts) {
      // Step 9: copy its .wai into the staged copy at `<alias>`, without its lock or parent pin.
      staged = addStagedPart(staged, copy.from, copy.to);
    }
    // Step 10: bind the staging directory for the reads and writes that follow.
    const bound = staged;
    runWithProjectRoot(bound.stagingDir, () => {
      // Step 11: apply the plan; it answers the staged specs as they were copied (the source side).
      const copied = rewriteStaged(plan);
      // Step 12: the staged copy's own specs as the clone wrote them (the start side).
      const started = designDigests();
      // Step 13: the clone's origin record, written into the staged .wai, replacing any the source carried.
      writeOrigin(originRecordOf(copied, started, originSourceOf(request, sourceRoot, destDir), plan), bound.stagingDir);
      // Step 14: remove the tree write-lock files the rewrite left in each staged .wai.
      removeStagedWriteLocks(bound);
    });
    // Step 15: the source binding is restored — the staged copy is complete.
    // Step 16: swap the staged copy into the destination, all or nothing within the process.
    const result = commitStagedSpecTree(bound);
    // Step 17: assemble the report.
    const report: CloneReport = {
      destination: destDir,
      plan,
      roots: result.roots,
      approvalsDropped: result.approvalsDropped ?? [],
      dryRun: false,
      backupPath: result.backupPath ?? null,
    };
    if (result.stagingLeftBehind !== undefined) report.stagingLeftBehind = result.stagingLeftBehind;
    // Step 18: return the report.
    return report;
  } catch (failure) {
    // Steps 19-24: discard, remove a created destination, re-raise naming what remains.
    throw cloneFailure(failure, staged, plan, destDir);
  }
}

/**
 * Step 13: the source's location the origin record names: `hosted:<sourceId>`
 * for a hosted clone, else the source root relative to the destination
 * (absolute only when no relative form exists).
 */
function originSourceOf(request: CloneRequest, sourceRoot: string, destDir: string): string {
  if (request.hostedRecords !== undefined) return `hosted:${request.hostedRecords.sourceId}`;
  const relative = path.relative(destDir, sourceRoot);
  const source = path.isAbsolute(relative) ? sourceRoot : relative.split(path.sep).join('/');
  return source === '' ? '.' : source;
}

/**
 * Step 13: the clone's origin record: the source's location, every source
 * spec with its kind, id and source digest and, when the clone kept it, its
 * start digest, and the plan's implementationsToReview.
 */
function originRecordOf(copied: Record<string, SpecDigest>, started: Record<string, SpecDigest>, source: string, plan: ClonePlan): OriginRecord {
  const specs: Record<string, OriginSpec> = {};
  for (const [key, spec] of Object.entries(copied)) {
    const start = Object.prototype.hasOwnProperty.call(started, key) ? started[key].digest : undefined;
    specs[key] = { kind: spec.kind, id: spec.id, source: spec.digest, ...(start !== undefined ? { start } : {}) };
  }
  return { source, specs, toReview: plan.implementationsToReview };
}

/** The prefix of the tree write-lock entries a spec write leaves in a .wai (`.spec-write.lock`, its generations and holder files). */
const SPEC_WRITE_LOCK = '.spec-write.lock';

/**
 * Step 14: remove the tree write-lock entries (`.spec-write.lock*`) the
 * rewrite left in each staged root's .wai: machine-local state, which no
 * archive carries and the clone must not carry either.
 */
function removeStagedWriteLocks(staged: StagedSpecTree): void {
  for (const rel of staged.roots) {
    const wai = path.join(staged.stagingDir, rel === '.' ? '' : rel, '.wai');
    if (!files.exists(wai)) continue;
    for (const name of files.list(wai)) {
      if (name.startsWith(SPEC_WRITE_LOCK)) files.remove(path.join(wai, name));
    }
  }
}

/** Step 7: the staged tree without every left-out root and every root nested beneath one. */
function withoutLeftOutRoots(staged: StagedSpecTree, leftOutRoots: string[]): StagedSpecTree {
  const leftOut = (rel: string): boolean => leftOutRoots.some((root) => rel === root || rel.startsWith(`${root}/`));
  return {
    ...staged,
    roots: staged.roots.filter((rel) => !leftOut(rel)),
    parts: staged.parts.filter((rel) => !leftOut(rel)),
    approvalsDropped: staged.approvalsDropped.filter((rel) => !leftOut(rel)),
  };
}

/** Steps 19-24: undo what the clone wrote and answer the original failure, naming only what remains. */
function cloneFailure(failure: unknown, staged: StagedSpecTree | undefined, plan: ClonePlan, destDir: string): unknown {
  // Step 19 (discard): the staged copy discarded, best effort (a failed stage removed its own).
  const stagingLeft = staged !== undefined && !discardStagedSpecTree(staged) ? [staged.stagingDir] : [];
  let removed = false;
  // Step 20: did the clone create the destination folder?
  if (plan.createsDestination) {
    // Step 21: remove it, best effort.
    try {
      files.remove(destDir);
      // Step 22: removed — nothing inside it is named any more.
      removed = !files.exists(destDir);
    } catch {
      // Step 23 (destinationLeft): not removed — the folder itself is named.
      removed = false;
    }
  }
  // Step 24 (reraise): the original failure, naming only what remains — a
  // staging directory a failed stage named in its message is taken back out
  // when the destination it lay in is gone.
  const original = removed ? withoutStagingInside(failure, destDir) : failure;
  const leftovers = [...(original instanceof CommitFailure ? original.leftovers : []), ...stagingLeft]
    .filter((p) => !removed || !isWithin(p, destDir));
  if (plan.createsDestination && !removed) leftovers.push(destDir);
  return withLeftovers(original, leftovers);
}

/** What a failed stage records beside its message naming a staging directory it left behind (staged-tree.ts): the directory and the exact text appended. */
type StagingLeftNote = { stagingLeftBehind?: string; stagingLeftNote?: string };

/** The failure with a failed stage's "staging directory left behind" note taken out of its message, when that directory lay inside the removed destination. */
function withoutStagingInside(failure: unknown, destDir: string): unknown {
  if (!(failure instanceof Error)) return failure;
  const noted = failure as Error & StagingLeftNote;
  if (noted.stagingLeftBehind === undefined || noted.stagingLeftNote === undefined || !isWithin(noted.stagingLeftBehind, destDir)) return failure;
  failure.message = failure.message.replace(noted.stagingLeftNote, '');
  delete noted.stagingLeftBehind;
  delete noted.stagingLeftNote;
  return failure;
}

/** Whether `inner` is `outer` or lies beneath it. */
function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(path.resolve(outer), path.resolve(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The original failure, carrying what remains: a CommitFailure keeps its cause, anything else names it in its message. */
function withLeftovers(failure: unknown, leftovers: string[]): unknown {
  const unique = [...new Set(leftovers)];
  if (failure instanceof CommitFailure) return new CommitFailure(failure.cause, unique);
  if (unique.length > 0 && failure instanceof Error) failure.message += ` (left behind: ${unique.join(', ')})`;
  return failure;
}

/**
 * project_clone_orchestrator.prepare — a clone's plan from the bound source
 * alone, writing nothing; every refusal a real clone would make is made here.
 */
export function prepare(destination: string, request: CloneRequest): ClonePlan {
  // Step 1: the source's configuration.
  const config = projectConfigRepository.load();
  // Step 2: the source's L0.
  const system = loadSystemSpec();
  const projectId = config ? effectiveProjectId(config) : null;
  // Step 3: no project to clone?
  if (!config || !projectId || !system) {
    // Step 4: refuse — nothing here to clone.
    throw new WaironError('Refusing the clone: no-project — the bound root holds no project with an id and an L0 to clone from (no spec tree to export).');
  }
  // Step 5: the destination as an absolute folder, the source root and the clone's time.
  const destDir = path.resolve(destination);
  const root = path.resolve(getProjectRoot());
  const at = new Date().toISOString();
  // Step 6: do the destination and its parent exist? Reads only.
  const destinationExists = files.exists(destDir);
  const destinationParentExists = files.exists(path.dirname(destDir));
  // Step 7: native real paths of the source root and the destination.
  const realRoot = files.realPathNative(root);
  const realDestination = realDestinationOf(destDir);
  // Step 8: the source's chained roots.
  const inspection = inspectChainedRoots();
  // Step 9: for each inspected root
  const rootsWithoutTree: string[] = [];
  for (const rel of inspection.roots) {
    // Step 10: does it hold a .wai?
    if (!files.exists(path.join(root, rel, '.wai'))) rootsWithoutTree.push(rel);
  }
  // Step 11: the bound root's parts as the scan read them.
  const parts = boundRootParts();
  const partsWithoutTree: string[] = [];
  const partSpecsDirs: Record<string, string> = {};
  // Step 12: for each part the copy carries
  for (const part of parts) {
    if (part.directory === undefined) continue;
    // Step 13: does its folder hold a .wai?
    if (!files.exists(path.join(part.directory, '.wai')) && part.storage !== 'contained') partsWithoutTree.push(part.alias);
    // Step 14: the configuration bound to the part's folder, a read only.
    const partConfig = projectConfigRepositoryAt(part.directory);
    // Step 15: the part's specs folder.
    partSpecsDirs[part.alias] = partConfig.specsDir();
  }
  // Step 16: for each root of the copy
  const occupied: string[] = [];
  for (const rel of rootsOfTheCopy(inspection.roots, inspection.parts, parts)) {
    // Step 17: does that root's destination hold authored design?
    if (hasAuthoredSpecs(rel === '.' ? destDir : path.join(destDir, rel))) occupied.push(rel);
  }
  // Step 18: is any root of the copy occupied by a design?
  if (occupied.length > 0) {
    // Step 19: refuse, naming each such root.
    throw new WaironError(`Refusing the clone into ${destDir}: the destination already holds an authored spec tree at these roots: ${occupied.join(', ')}. A clone never replaces a design.`);
  }
  // Step 20: the project's own L1s, its parts' included.
  const subsystems = loadSubsystemSpecs().filter((s) => !s.id.includes('::'));
  // Step 21: each loaded profile's design depth.
  const profileDepths = profileDepthsOf(loadProjectExtensions().profiles);
  // Step 22: the implementations the project owns, its parts' included, each with the entries its reaches name (no version).
  const ownImplementations = loadImplementationSpecs().filter((impl) => !impl.id.includes('::'));
  const implementationIds = ownImplementations.map((impl) => impl.id);
  const implementationReaches: Record<string, string[]> = {};
  for (const impl of ownImplementations) {
    if (impl.reaches && impl.reaches.length > 0) implementationReaches[impl.id] = impl.reaches.map((reach) => readReach(reach).system);
  }
  // Step 23: the catalogue's libraries; a part has no catalogue of its own, so the project's root answers for it.
  const libraries = new Set(readCatalogue(root).entries.filter((entry) => entry.kind === 'library').map((entry) => entry.id));
  // Step 24: the source tree's content state, as the export stamps it.
  const stateId = computeStateId().digest;
  // Step 25: derive the plan; whatever it cannot take raises here.
  const source: CloneSource = {
    projectId, stateId, root, destination: destDir, at,
    destinationExists, destinationParentExists, realRoot, realDestination,
  };
  const plan = derive(request, source, config, inspection, rootsWithoutTree, parts, partsWithoutTree, subsystems, profileDepths, implementationIds, partSpecsDirs, implementationReaches, libraries, system.targetLanguage ?? null);
  // Step 26: return the plan.
  return plan;
}

/** Step 7: the destination's nearest existing ancestor resolved natively, the remaining segments appended. */
function realDestinationOf(destDir: string): string {
  const rest: string[] = [];
  let probe = destDir;
  while (!files.exists(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return destDir;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
  return path.join(files.realPathNative(probe), ...rest);
}

/** Step 11: the bound root's parts, from the scan's roots (bound root first). */
function boundRootParts(): ScannedPart[] {
  const bound = listProjectRoots().find((r) => r.namespace === '');
  return bound?.parts ?? [];
}

/** Step 16: '.', every inspected root and contained part, and each non-contained part's `<alias>`. */
function rootsOfTheCopy(roots: string[], containedParts: string[], parts: ScannedPart[]): string[] {
  const copied = parts.filter((p) => p.storage === 'path' || p.storage === 'git').map((p) => p.alias);
  return [...new Set(['.', ...roots, ...containedParts, ...copied])];
}

/** Step 21: each loaded profile's rules.designDepth, by profile name, for the profiles that set one. */
function profileDepthsOf(profiles: Record<string, { rules?: { designDepth?: DesignDepth } }>): Record<string, DesignDepth> {
  const depths: Record<string, DesignDepth> = {};
  for (const [name, profile] of Object.entries(profiles)) {
    const depth = profile.rules?.designDepth;
    if (depth !== undefined) depths[name] = depth;
  }
  return depths;
}

/**
 * project_clone_orchestrator.rewriteStaged — apply a clone plan to the staged
 * copy the project binding names, touching only the bound root's own keys,
 * and answer the staged copy's own specs as they were copied, read before any
 * spec changed: the source side of the origin record.
 */
export function rewriteStaged(plan: ClonePlan): Record<string, SpecDigest> {
  // Step 1: make the staged project.yaml the clone's in one write (the facade's clone write, declared beside its realization).
  const configuration: CloneRepository = projectConfigRepository;
  configuration.recordClone(plan.config);
  // Step 2: for each part copied in
  for (const copy of plan.copiedParts) {
    // Step 3: the configuration bound to the copied part's folder.
    const partConfig = projectConfigRepositoryAt(path.join(getProjectRoot(), copy.to));
    // Step 4: its partOf removed: it is contained now.
    partConfig.setPartOf(null);
  }
  // Step 5: the staged copy's own specs as they were copied — the configuration is the clone's
  // now, so a copied-in part is found at `<alias>` and keyed `members/<alias>/` — before any
  // spec is deleted or rewritten. Read under a fresh binding of the same root, so the scan
  // reads the configuration the steps above wrote.
  const copied = designDigests(getProjectRoot());
  // Step 6: for each implementation the plan leaves out — the bound root's own keys only
  const deletes: SpecRef[] = [];
  for (const id of plan.droppedImplementations.filter((implId) => !implId.includes('::'))) {
    // Step 7: note it for deletion from the staged copy, its narratives with it.
    deletes.push({ kind: 'implementation', id });
  }
  const writes: SpecWrite[] = [];
  // Step 8: does the plan change the language?
  if (plan.language !== null) {
    // Step 9: the staged L0.
    const staged = loadSystemSpec();
    // Step 10: written back with the new targetLanguage, everything else as it was.
    if (staged) saveSystemSpec({ ...staged, targetLanguage: plan.language });
  }
  // Step 11: is there nothing else to rewrite?
  if (plan.dropLinkage || Object.keys(plan.subsystemDepths).length > 0 || Object.keys(plan.subsystemLanguagesCleared).length > 0) {
    // Steps 12-16: read the staged specs; the ones noted for deletion are still read here (nothing is deleted before step 20) and skipped below.
    const subsystems = loadSubsystemSpecs();
    const components = loadComponentSpecs();
    const interfaces = loadInterfaceSpecs();
    const implementations = loadImplementationSpecs();
    const types = loadTypeSpecs();
    const deleted = new Set(deletes.map((ref) => `${ref.kind}|${ref.id}`));
    // Step 17: for each spec keyed as the bound root's own whose file lies inside the staging directory, not noted for deletion
    for (const spec of ownStagedSpecs(subsystems, components, interfaces, implementations, types)) {
      if (deleted.has(`${spec.kind}|${spec.value.id}`)) continue;
      // Step 18: its clone form.
      const cloned = cloneFormOf(spec, plan);
      // Step 19: noted for writing back when it differs.
      if (JSON.stringify(cloned.value) !== JSON.stringify(spec.value)) writes.push({ kind: cloned.kind, spec: cloned.value });
    }
  }
  // Step 20 (apply): every noted delete and write in one in-place rewrite of the staged copy, under one scan of the tree.
  if (deletes.length > 0 || writes.length > 0) rewriteInPlace(writes, deletes);
  // Step 21 (done): the staged copy is the clone; answer the specs as copied.
  return copied;
}

/** One staged spec with its kind. */
type StagedSpec =
  | { kind: 'subsystem'; value: ReturnType<typeof loadSubsystemSpecs>[number] }
  | { kind: 'component'; value: ReturnType<typeof loadComponentSpecs>[number] }
  | { kind: 'interface'; value: ReturnType<typeof loadInterfaceSpecs>[number] }
  | { kind: 'implementation'; value: ReturnType<typeof loadImplementationSpecs>[number] }
  | { kind: 'type'; value: ReturnType<typeof loadTypeSpecs>[number] };

/** Step 17: the bound root's own specs whose file lies inside the staged copy; a member's or an external's key is skipped. */
function ownStagedSpecs(
  subsystems: ReturnType<typeof loadSubsystemSpecs>,
  components: ReturnType<typeof loadComponentSpecs>,
  interfaces: ReturnType<typeof loadInterfaceSpecs>,
  implementations: ReturnType<typeof loadImplementationSpecs>,
  types: ReturnType<typeof loadTypeSpecs>,
): StagedSpec[] {
  const all: StagedSpec[] = [
    ...subsystems.map((value) => ({ kind: 'subsystem' as const, value })),
    ...components.map((value) => ({ kind: 'component' as const, value })),
    ...interfaces.map((value) => ({ kind: 'interface' as const, value })),
    ...implementations.map((value) => ({ kind: 'implementation' as const, value })),
    ...types.map((value) => ({ kind: 'type' as const, value })),
  ];
  const stagingDir = getProjectRoot();
  return all.filter((spec) => !spec.value.id.includes('::') && isWithin(stagedFileOf(spec), stagingDir));
}

/** The file a staged spec is stored in, as the loader places it. */
function stagedFileOf(spec: StagedSpec): string {
  switch (spec.kind) {
    case 'subsystem': return getSubsystemPath(spec.value.id);
    case 'component': return getComponentPath(spec.value.id, spec.value.subsystem);
    case 'interface': return getInterfacePath(spec.value.id, spec.value.component);
    case 'implementation': return getImplementationPath(spec.value.id, spec.value.contract);
    case 'type': return getTypePath(spec.value.id, spec.value.subsystem, spec.value.group);
  }
}

/**
 * Step 18: a staged spec's clone form: its L1 depth and language override, and when the plan drops
 * linkage, without its linkage and without every allow whose code
 * plan.droppedAllowCodes names.
 */
function cloneFormOf(spec: StagedSpec, plan: ClonePlan): StagedSpec {
  const codes = plan.droppedAllowCodes;
  switch (spec.kind) {
    case 'subsystem': {
      const depth = Object.prototype.hasOwnProperty.call(plan.subsystemDepths, spec.value.id) ? plan.subsystemDepths[spec.value.id] : undefined;
      const deepened = depth !== undefined ? { ...spec.value, designDepth: depth } : spec.value;
      let pinned = deepened;
      if (Object.prototype.hasOwnProperty.call(plan.subsystemLanguagesCleared, spec.value.id)) {
        const { targetLanguage: _cleared, ...withoutLanguage } = deepened;
        pinned = withoutLanguage as typeof deepened;
      }
      return { kind: 'subsystem', value: plan.dropLinkage ? withoutAllowsOf(subsystemWithoutLinkage(pinned), codes) : pinned };
    }
    case 'component': return plan.dropLinkage ? { kind: 'component', value: withoutAllowsOf(componentWithoutLinkage(spec.value), codes) } : spec;
    case 'interface': return plan.dropLinkage ? { kind: 'interface', value: withoutAllowsOf(interfaceWithoutLinkage(spec.value), codes) } : spec;
    case 'implementation': return plan.dropLinkage ? { kind: 'implementation', value: withoutAllowsOf(implementationWithoutLinkage(spec.value), codes) } : spec;
    case 'type': return plan.dropLinkage ? { kind: 'type', value: withoutAllowsOf(typeWithoutLinkage(spec.value), codes) } : spec;
  }
}

/**
 * Step 18: a spec without every lint allow whose code the set names. Allows of
 * other codes stay; a spec left with no allow and nothing else in its lint
 * block loses the block. Anything malformed passes through.
 */
function withoutAllowsOf<T>(spec: T, codes: ReadonlySet<string>): T {
  if (codes.size === 0) return spec;
  const lint = (spec as { lint?: unknown }).lint;
  if (!lint || typeof lint !== 'object' || Array.isArray(lint)) return spec;
  const allow = (lint as { allow?: unknown }).allow;
  if (!Array.isArray(allow)) return spec;
  const kept = allow.filter((entry) => !(entry && typeof entry === 'object' && codes.has((entry as { code?: unknown }).code as string)));
  if (kept.length === allow.length) return spec;
  const rest = { ...(lint as Record<string, unknown>), allow: kept };
  if (kept.length === 0 && Object.keys(rest).length === 1) {
    const { lint: _dropped, ...withoutLint } = spec as Record<string, unknown>;
    return withoutLint as T;
  }
  return { ...spec, lint: rest };
}
