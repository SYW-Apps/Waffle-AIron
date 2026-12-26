// ---------------------------------------------------------------------------
// validator_core_adapter — sdd_validator's client hop into sdd_core.
//
// Identity re-exports of the core portals, under the adapter's contract names.
// The validator imports THIS module, so every call it makes into core lands
// here and resolves to the portal's function, not to a wrapper in the
// validator's own file.
//
// The owner's gate never walks up to a parent; only the derived networking's
// member view reads one (resolveChainingParent), to compose its family.
// ---------------------------------------------------------------------------
export {
  loadSystemSpec,
  loadSubsystemSpecs,
  holdsDesign,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  // The type group tree the type-groups rule judges.
  loadGroupSpecs,
  dryRunSerializeSpecs,
  loadProjectExtensions,
  loadProjectConfig,
  // The bound project's OWN design identity — the design half of the
  // approval identity.
  computeOwnDesignId,
  // The own spec files that moved since the approval.
  diffAgainstApproval,
  settledSpecPaths,
  readLockRecord,
  getLoaderIssues,
  clearLoaderIssues,
  scanAllSpecs,
  // What the last scan read: the validation memo fingerprints it.
  scanInputs,
  // The workspaces and kept parses a validation thread holds only for a closed session.
  releaseSession,
  loadProjectVariants,
  // The catalogue of external systems per project, which the rule context answers catalogueOf from.
  readCatalogue,
  // The resolved export tables the export-tables rule judges.
  resolveSubsystemExports,
  resolveProjectExports,
  // The project graph and the export usages the family rules judge.
  projectFamily,
  // The bound root's chaining parent: read by the derived networking alone,
  // to compose a member's view from its enclosing family (the owner's gate
  // itself never climbs).
  resolveChainingParent,
  exportUsage,
  // What the scan's signature resolution recorded, and the resolution itself
  // for specs read outside the scan (a part's pinned parent excerpt).
  signatureFacts,
  resolveSignatures,
  // What the scan's type canonicalisation recorded: the stored aliases and
  // the positions that are not canonical.
  typeSpellingFacts,
  // The pack loader over a candidate configuration, and one entry's manifest:
  // what the pack impact's dry run and the family's adoption checks read.
  loadExtensionsFor,
  packManifest,
  // The design digests of spec texts read from a commit: what the stage gate
  // compares a commit's lock record with.
  designDigestsOf,
  // A git-less stage's record and its folder's versions, through the stage portal.
  holding as stageHolding,
  versions as stageVersions,
  // Where each staged external's producer keeps its stages, for the stage gate.
  stagedSources,
  // Where a `../`, git or contained project member keeps its stages, for the promotion gate.
  memberSource,
  // The promotion gate's one write into a stage store (stage_portal.promote), or its dry run.
  promote as promoteStage,
  // A failed family promotion's undo: a stage's record put back as it was (stage_portal.restore).
  restore as restoreStage,
} from '../index.js';
// The one reference resolver, through sdd_core's published inputs portal: the
// bound project's reference sources gathered once, one reference answered over
// every source, and the pure resolver over sources already gathered (the rule
// context's registered resolver, which reads nothing).
export { referenceSources, resolveReference, resolveWith } from '../inputs-portal.js';
// The bound project's inputs lock (inputs_portal.readLock): with its lock
// record it gives the project's release key.
export { readLock as readInputsLock } from '../inputs-portal.js';
