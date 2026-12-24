// ---------------------------------------------------------------------------
// mcp_surfaces_adapter — sdd_mcp's client hop into sdd_surfaces: identity
// re-export of the surface portal.
// ---------------------------------------------------------------------------
import { pinExternals as pinDeclared, getExternalsStatus as statusOfDeclared } from '../../core/surface-portal.js';
import type { ExternalPin, ExternalStatus } from '../../models/index.js';
import type { ProducerStageVersion } from '../../models/stages.js';

/** mcp_surfaces_adapter.pinExternals — pin the declared externals, a staged one from the version its stage holds. */
export function pinExternals(aliases?: string[], versions?: ProducerStageVersion[]): ExternalPin[] {
  return pinDeclared(aliases, versions);
}

/** mcp_surfaces_adapter.getExternalsStatus — each external's pin against its live producer (a staged one's stage version). */
export function getExternalsStatus(versions?: ProducerStageVersion[]): ExternalStatus[] {
  return statusOfDeclared(undefined, versions);
}
// sdd_add_external: declare one external of the bound project.
export { declareExternal } from '../../core/surface-portal.js';
// sdd_remove_external and sdd_update_external: remove one external and its pin; change its `use` imports.
export { removeExternal, updateExternalUse } from '../../core/surface-portal.js';
// sdd_list_consumers and sdd_surface_diff: who consumes this project, and what its public surface changed since the last approval.
export { listConsumers, diffSurface } from '../../core/surface-portal.js';
