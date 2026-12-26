import * as spec from '../../core/index.js';
import * as gate from '../../core/validation.js';
import type { StateId } from '../../core/index.js';
import type { ExternalDeclaration, ProjectChange } from '../../models/project.js';
import type { ProducerStageVersion } from '../../models/stages.js';
import { runWithOlderConfigReading } from '../../utils/fs.js';

// ---------------------------------------------------------------------------
// upgrade_core_adapter — sdd_upgrade's client hop into sdd_core (and the
// approval identity, the gate and the packs from sdd_validator).
//
// Forwards, each at whatever root the caller bound: a project's rehearsal copy,
// or its live root. Every one runs under a reading of the wairon 6
// configuration, bound for the call: the one value of a project's
// configuration wairon 6 accepted and wairon 7's schema refuses is read in the
// form wairon 7 knows. So an older root's configuration, its family's members
// and its packs are read, not taken for absent, before the step has moved the
// value.
// ---------------------------------------------------------------------------

/** A value as a mapping, or null for anything else. */
function mapping(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The reading of a wairon 6 configuration: a rules.designDepth of `narratives`
 * reads as `implementations`, which now means the same. The project's own
 * configuration only: a pack's profile is its author's to change. It answers a
 * new document and never changes the given one, which the file store may keep.
 * One constant value: the spec index keeps a scan with the reading it was made
 * under, by identity.
 */
const readWairon6Config = (document: unknown): unknown => {
  const config = mapping(document);
  const rules = mapping(config?.rules);
  if (config === null || rules?.designDepth !== 'narratives') return document;
  return { ...config, rules: { ...rules, designDepth: 'implementations' } };
};

/** Run a forward with that reading bound over the caller's binding. */
function older<T>(forward: () => T): T {
  return runWithOlderConfigReading(readWairon6Config, forward);
}

/** iupgrade_core_adapter.findLegacySpecFiles — the spec files still under their wairon 5 names. */
export function findLegacySpecFiles(): ReturnType<typeof spec.findLegacySpecFiles> {
  return older(() => spec.findLegacySpecFiles());
}

/** iupgrade_core_adapter.writeLockRecord — write the format-4 lock record at the bound root. */
export function writeLockRecord(record: spec.LockRecord): void {
  older(() => spec.writeLockRecord(record));
}

/** iupgrade_core_adapter.computeApprovalId — the approval identity of the bound root now, with its parts. */
export function computeApprovalId(): StateId {
  return older(() => gate.computeApprovalId());
}

/** iupgrade_core_adapter.projectFamily — the project graph under the bound root. */
export function projectFamily(): ReturnType<typeof spec.projectFamily> {
  return older(() => spec.projectFamily());
}

/**
 * iupgrade_core_adapter.getLoaderIssues — the loader's diagnostics for the
 * bound tree. The loader records them as it reads, so the tree is read first:
 * a rehearsal copy nothing has loaded yet would answer none.
 */
export function getLoaderIssues(): gate.ValidationIssue[] {
  return older(() => {
    spec.scanAllSpecs();
    return spec.getLoaderIssues();
  });
}

/** iupgrade_core_adapter.captureApprovedSpecs — one design digest per own spec of a root, the bound one by default. */
export function captureApprovedSpecs(root?: string): Record<string, string> {
  return older(() => spec.captureApprovedSpecs(root));
}

/** iupgrade_core_adapter.resolvedPacks — the selected packs as they resolve now at the bound root, a project's live root. */
export function resolvedPacks(): ReturnType<typeof gate.resolvedPacks> {
  return older(() => gate.resolvedPacks());
}

/** iupgrade_core_adapter.loadProjectConfig — the bound root's configuration, in the form wairon 7 knows. */
export function loadProjectConfig(): ReturnType<typeof spec.loadProjectConfig> {
  return older(() => spec.loadProjectConfig());
}

/** iupgrade_core_adapter.validateProject — the bound root judged by the running major's rules. */
export function validateProject(options?: gate.ValidationOptions, projectType?: string): gate.ValidationResult {
  return older(() => gate.validateProject(options, projectType));
}

/** iupgrade_core_adapter.listRules — the rules the validator runs at the bound root, its packs' among them. */
export function listRules(): ReturnType<typeof gate.listRules> {
  return older(() => gate.listRules());
}

/** iupgrade_core_adapter.resolveExternals — the bound root's declared externals bound to their producers. */
export function resolveExternals(offline?: boolean, versions?: ProducerStageVersion[]): ReturnType<typeof spec.resolveExternals> {
  return older(() => spec.resolveExternals(offline, versions));
}

/** iupgrade_core_adapter.removeExternal — take a declaration out of the bound root's configuration. */
export function removeExternal(alias: string): boolean {
  return older(() => spec.removeExternal(alias));
}

/** iupgrade_core_adapter.declareExternal — write a declaration into the bound root's configuration. */
export function declareExternal(alias: string, declaration: ExternalDeclaration): boolean {
  return older(() => spec.declareExternal(alias, declaration));
}

/** iupgrade_core_adapter.retireTechnologies — wairon 6's `technologies` retired into reaches and catalogue entries, planned or written. */
export function retireTechnologies(apply: boolean): ReturnType<typeof spec.retireTechnologies> {
  return older(() => spec.retireTechnologies(apply));
}

/** iupgrade_core_adapter.reviseProject — one change to the bound root's own settings: the practice the upgrade selects. */
export function reviseProject(change: ProjectChange, dryRun: boolean): ReturnType<typeof spec.reviseProject> {
  return older(() => spec.reviseProject(change, dryRun));
}

/** iupgrade_core_adapter.findChainingParent — the project above that declares a root as its member: a root with none is its family's top. */
export function findChainingParent(childRoot: string, ceiling?: string): ReturnType<typeof spec.findChainingParent> {
  return older(() => spec.findChainingParent(childRoot, ceiling));
}

/** iupgrade_core_adapter.retireNarrativeDetail — the `detail` dial and the `narratives` design depth retired, planned or written. */
export function retireNarrativeDetail(apply: boolean): spec.DetailRetirement {
  return older(() => spec.retireNarrativeDetail(apply));
}

/** iupgrade_core_adapter.foldWriteRegistries — each write-path Registry folded into its Store, planned or written. */
export function foldWriteRegistries(apply: boolean): spec.RegistryFold {
  return older(() => spec.foldWriteRegistries(apply));
}

/** iupgrade_core_adapter.loadProjectExtensions — the packs as they load at the bound root, a project's live root: the rehearsal copy may lack them. */
export function loadProjectExtensions(): spec.LoadedExtensions {
  return older(() => spec.loadProjectExtensions());
}
