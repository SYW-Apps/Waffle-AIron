// ---------------------------------------------------------------------------
// surfaces_core_adapter — sdd_surfaces' client hop into sdd_core.
//
// Identity re-exports of the core portals: the spec reads a surface is
// projected from, the configuration whose externals the pins are read for,
// and the tree's content identity a snapshot is stamped with.
// ---------------------------------------------------------------------------
export {
  loadSystemSpec,
  // The bound project's catalogue of external systems, which the design export carries as externalSystems.
  readCatalogue,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadTypeSpecs,
  // The group tree, of every kind, the design export carries as groups.
  loadGroupSpecs,
  computeStateId,
  // The resolved export table the projector flattens, and the configuration
  // whose effective id a snapshot records beside its name.
  resolveProjectExports,
  loadProjectConfig,
  // The bound project's declared externals, each bound to its producer: the
  // surfaces plane never walks the family itself.
  resolveExternals,
  // A part's excerpt of its parent, for `wairon externals pin` at a part (stage 8).
  excerptParent,
  // The design export's reads (stage 4-5): every subsystem and implementation,
  // and each subsystem's resolved L1 export table.
  loadSubsystemSpecs,
  loadImplementationSpecs,
  resolveSubsystemExports,
  // The project graph, whose direct project members the design export lists
  // as dependencies (their L0 tables read through resolveProjectExports).
  projectFamily,
  // The family's top root, for naming the ids its projects answer to.
  resolveChainingParent,
  // `wairon externals add` / sdd_add_external: one external declaration
  // written into the bound project's configuration, and taken back out when
  // the producer contradicts it.
  declareExternal,
  removeExternal,
  // `wairon externals add` checks a declaration against its producer before it
  // writes it; `wairon externals use` appends `use` imports; `wairon externals
  // consumers` lists the family projects in reach that consume this one.
  resolveExternalCandidate,
  importNames,
  listExternalConsumers,
  // A producer whose files fail to parse is unreadable, never a producer that removed names.
  getLoaderIssues,
  // `wairon surface diff`: the project's tree at its last committed approval.
  approvedRevision,
  // A live member's tree at the approval it is judged against: what its consumer's relation and binding compare with.
  memberRevisions,
  // What differs between a project's tree and its own approval on record: read with a
  // producer's root, whether its design is approved as it stands (a pin requires it).
  diffAgainstApproval,
} from '../index.js';
// The project's inputs, read and written through sdd_core's published inputs
// portal: the inputs lock, the pinned snapshots, a part's parent excerpt and
// the imported foreign surfaces — and the lock-gated pinned inputs, the one
// answer to which pin counts.
export {
  readLock,
  saveLock,
  readPin,
  savePin,
  removePin,
  readExcerpt,
  saveExcerpt,
  saveForeignSurface,
  readForeignSurface,
  listForeignSurfaces,
  removeForeignSurface,
  pinnedInputs,
} from '../inputs-portal.js';
