// ---------------------------------------------------------------------------
// validator_surfaces_adapter — sdd_validator's client hop into sdd_surfaces.
//
// Identity re-exports of the surface portal: the bound root's pinned externals
// and the externals status a family run composes from. The owner's gate reads
// its foreign surface snapshots with the reference sources (validator_core_adapter).
// ---------------------------------------------------------------------------
export { listPinnedExternals, getExternalsStatus, pinnedParent, unrecordedUses, memberApprovedSurfaces, memberStatuses, lockedPacks, stageConsumers } from '../surface-portal.js';
