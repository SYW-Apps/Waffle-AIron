// ---------------------------------------------------------------------------
// validator_surfaces_adapter — sdd_validator's client hop into sdd_surfaces.
//
// Identity re-exports of the surface portal: the bound root's pinned externals
// and the externals status a family run composes from. The owner's gate reads
// its foreign surface snapshots with the reference sources (validator_core_adapter).
// ---------------------------------------------------------------------------
// exportSurface: dev's surface snapshot at project audience, which the promotion gate's new version releases.
export { listPinnedExternals, getExternalsStatus, pinnedParent, unrecordedUses, memberApprovedSurfaces, memberStatuses, lockedPacks, stageConsumers, exportSurface } from '../surface-portal.js';
