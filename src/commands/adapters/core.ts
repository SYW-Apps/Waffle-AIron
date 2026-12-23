// ---------------------------------------------------------------------------
// cli_core_adapter — sdd_cli's client hop into sdd_core.
//
// Identity re-exports of the core portals under the adapter's contract names.
// The commands import THIS module, so every call they make into core lands
// here and resolves to the portal's function — not to a forwarding wrapper in
// a command file, which is what this used to be (src/commands/subsystem.ts).
// ---------------------------------------------------------------------------
export {
  // `wairon dev` tells the project where its page is shown, so an agent's review (sdd_review) can say.
  announceDevServer,
  withdrawDevServer,
  // `wairon review` / `wairon approval` (approval_portal).
  approvalSettings,
  configureApproval,
  approveDesign,
  lockReadiness,
  changedSinceReview,
  // `wairon review ignore` (approval_portal ruleFindings): the human's rulings on findings of the agent review.
  ruleFindings,
  fieldLines,
  // review_report.blocking: the type's own method, as fieldLines travels with its type.
  blockingFindings,
  loadSystemSpec,
  createMember,
  moveMember,
  // `wairon member update` (stage 8): a git member's pinned commit moved.
  advanceMember,
  // `wairon member update --description`: a member's description set or cleared.
  describeMember,
  composeAgentBrief,
  exportSpecTree,
  importSpecTree,
  // `wairon clone` (spec_maintenance_portal cloneProject).
  cloneProject,
  // `wairon origin diff` (approval_portal diffOrigin).
  diffOrigin,
  // `wairon stage prune|export|import` (stage_portal): a git-less project's released versions.
  // `wairon promote` writes through the promotion gate (cli_validator_adapter.stagePromote).
  prune as pruneStage,
  exportVersion as exportStageVersion,
  importVersion as importStageVersion,
  // Who a promotion on this machine is recorded as made by (approval_portal localApprover).
  localApprover,
  // `wairon host demo` (spec_maintenance_portal seedDemoTree).
  seedDemoTree,
  // `wairon host demo` counts what it seeded (spec_tree_portal buildCanvasDataModel).
  buildCanvasDataModel,
  loadProjectConfig,
  createProjectConfig,
  setExecutionTier,
  setNetwork,
  projectConfigExists,
  resolveAgentTopology,
  ensureProjectInitialized,
  listDirectChainedSubprojects,
  defaultPackSelections,
  readLockState,
  // `wairon type rename-field` (spec_maintenance_portal renameField).
  renameField,
  // `wairon method rename-param` (spec_maintenance_portal renameParam).
  renameParam,
  // `wairon method rename` (spec_maintenance_portal renameMethod).
  renameMethod,
  repairForeignStepFields,
  repairSignatures,
  repairTypeSpellings,
  // `wairon doctor` (spec_maintenance_portal retireTechnologies): wairon 6's technologies into reaches and catalogue entries.
  retireTechnologies,
  // `wairon doctor` (spec_maintenance_portal retireNarrativeDetail): the narrative detail dial retired from the tree.
  retireNarrativeDetail,
  // `wairon doctor` (spec_maintenance_portal foldWriteRegistries): each write-path Registry folded into its Store.
  foldWriteRegistries,
  // `wairon doctor --fix` (spec_maintenance_portal relocateAllows).
  relocateAllows,
  renderDiagram,
  // `wairon diagram --types | --group <id>` (spec_tree_portal renderTypeDiagrams).
  renderTypeDiagrams,
  generateAll,
  resolveExpectedOutputPaths,
  resolveDomains,
  addDomain,
  removeDomain,
  detectDomainCandidates,
  deriveExecutionProfile,
  resolveBudget,
  globalGuideFilePath,
  localGuideFilePath,
  injectGuide,
  writeRootGuideDelegator,
  reinjectLocalGuides,
  readStampVersion,
  syncContextFiles,
  hasContext,
  derivedDocPaths,
  // `wairon doctor`: the derived documents a regenerate would change in content.
  staleDerivedDocs,
  getStatusReport,
  approvalVerdict,
  // `wairon doctor`: the bound tree's write lock as its file stands.
  inspectLock,
  diagnoseProjectPacks,
  // The upgrade report's reads.
  projectFamily,
  loadTypeSpecs,
  // `wairon doctor --fix` moves a misplaced group folder or grouped member file (TYPE_GROUP_MISPLACED, GROUP_MISPLACED).
  loadGroupSpecs,
  loadComponentSpecs,
  scanAllSpecs,
  // `wairon diagram --subsystem`, `--sequence` and `--all`: the scoped diagrams,
  // the whole set and its index, DiagramFile's page, and the subsystems a scope
  // must name one of.
  generateComponentDiagram,
  generateSequenceDiagram,
  generateDiagramSet,
  diagramSetIndex,
  toMarkdown,
  loadSubsystemSpecs,
} from '../../core/index.js';
// `wairon checkpoint [name] | list | remove` and `wairon reset`: dev_history_portal,
// sdd_core's published face for dev's history (its own module, as the surface portal's).
export {
  takeCheckpoint,
  checkpoints as listCheckpoints,
  removeCheckpoint,
  reset as resetDev,
} from '../../core/dev-history-portal.js';
