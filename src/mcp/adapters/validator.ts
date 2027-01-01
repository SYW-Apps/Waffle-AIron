// ---------------------------------------------------------------------------
// mcp_validator_adapter — sdd_mcp's client hop into sdd_validator: identity
// re-exports of the validator portal.
// ---------------------------------------------------------------------------
// familyApprovals: the bound project's approvals, each project's approval state
// computed at its own root — what sdd_get_status prints beside the report.
export { validateProjectAsync as validateProject, validateRegistry, validateFamily, measurePackImpact, familyApprovals } from '../../core/validation.js';
// adviseExternals: the advisory live comparison of the bound project's
// externals the run did not compose — what sdd_validate_tree and
// sdd_get_status append beside the gate's own findings.
export { adviseExternals } from '../../core/validation.js';
// searchSpecs, findReferences: the lookups behind sdd_search_specs and sdd_find_references.
export { searchSpecs, findReferences } from '../../core/validation.js';
// adviseNetwork: the family root's network findings on a member validated on
// its own, each marked advisory — what sdd_validate_tree appends beside them.
export { adviseNetwork } from '../../core/validation.js';
// listRules: the active rule set, each rule saying whether it judges the design or
// the code — sdd_review keeps the design half, as the lock does.
export { listRules } from '../../core/validation.js';
// computeApprovalId: the identity of the design as it stands, which sdd_review, sdd_lock and sdd_await_review
// judge the approval against.
export { computeApprovalId } from '../../core/validation.js';
// stageVersions: every stage with the version it holds and, with full, all its versions — what sdd_stage_versions
// answers and sdd_get_status's Stages section reads (offline: nothing is fetched).
export { stageVersions } from '../../core/validation.js';
// stageProducerVersions: the version each staged external's producer holds at its stage now, which the externals tools hand to the pin and the status.
export { stageProducerVersions } from '../../core/validation.js';
// releaseRoot, limitValidation: the shared wairon gives back the validator's memory of released roots, and
// sets how its validation threads run (validator_portal).
export { releaseRoot, limitValidation } from '../../core/validation.js';
