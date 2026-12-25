// ---------------------------------------------------------------------------
// mcp_core_adapter — sdd_mcp's client hop into sdd_core.
//
// Identity re-exports of the core portals under their contract names. The MCP
// server imports this module, so every call it makes into core lands here and
// resolves to the portal's function. Each reads the request-scoped project
// root at CALL time, so a static binding stays correct per bound project.
// ---------------------------------------------------------------------------
export {
  loadSystemSpec,
  loadSubsystemSpec,
  loadComponentSpec,
  loadComponentSpecs,
  loadInterfaceSpec,
  loadInterfaceSpecs,
  loadImplementationSpec,
  loadTypeSpec,
  loadGroupSpecs,
  resolveChainingParent,
  createMember,
  moveMember,
  listDirectChainedSubprojects,
  renameComponent,
  renameSpecId,
  renameMethod,
  renameType,
  renameField,
  renameParam,
  // sdd_derive_params: structured params derived from prose signatures.
  deriveParams,
  // sdd_set_external_system / sdd_remove_external_system, and the catalogue the status tool lists.
  setExternalSystem,
  removeExternalSystem,
  readCatalogue,
  loadProjectConfig,
  practiceSelection,
  loadProjectExtensions,
  setNetwork,
  reviseRules,
  reviseDebt,
  reviseProject,
  // sdd_update_member: a member's description set or cleared.
  describeMember,
  // imcp_core_adapter.ensureProjectInitialized — the bootstrap completed without overwriting: configuration and L0, each only when absent.
  ensureProjectInitialized,
  getStatusReport,
  approvalVerdict,
  composeAgentBrief,
  resolveAgentTopology,
  loadRegistry,
  resolveDomains,
  loadProjectVariants,
  resolveVariantGuidance,
  reinjectLocalGuides,
  registerProjectServer,
  // The tree's write lock around every spec-write tool, and an external's pinned spec read.
  lockTree,
  unlockTree,
  readPinnedSpec,
  getLoaderIssues,
  readProjectSystem,
  // What a removal, or a route move, takes away from consumers: the public names publishing the methods.
  publishedUsesOf,
  // The approval handshake: the agent review sdd_review records, the readiness sdd_lock and sdd_await_review read,
  // and the lock record sdd_lock reads back.
  recordAgentReview,
  lockReadiness,
  // lock_readiness.stoppedOnChanges: whether a wait ended on a stopped review series (the type's own rule).
  seriesStoppedOnChanges,
  // mcp_core_adapter.hostedRoutes: the hosted wording of the status answer on the hosted data plane.
  hostedRoutes,
  changedSinceReview,
  // The Review section's count of allows with evidence and without.
  allowCensus,
  // review_baseline_diff.fieldLines: the Review section's lines under a changed spec.
  fieldLines,
  // design_review.summary: sdd_review answers the review without its per-spec digests.
  summarizeReview,
  // review_report.blocking, one finding at a time: sdd_review marks the open findings at or above the gate.
  findingBlocks,
  approvalRecord,
  // sdd_origin_diff: the bound clone's origin diff (approval_portal diffOrigin).
  diffOrigin,
} from '../../core/index.js';