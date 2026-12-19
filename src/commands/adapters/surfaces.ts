// ---------------------------------------------------------------------------
// cli_surfaces_client_adapter — sdd_cli's client hop into sdd_surfaces:
// identity re-exports of the surface portal, backing `wairon surface`.
// ---------------------------------------------------------------------------
export {
  exportSurface,
  // `wairon export`: the whole design, resolved (the design export).
  exportDesign,
  importSurface,
  listSnapshots,
  // `wairon externals`: list of the declared externals (pin and status are below).
  listExternals,
  // `wairon externals add`: declare one external.
  declareExternal,
  // `wairon externals remove | use | consumers`.
  removeExternal,
  updateExternalUse,
  listConsumers,
  // `wairon surface diff`: the public-surface changelog since the last approval.
  diffSurface,
} from '../../core/surface-portal.js';
import { pinExternals as pinDeclared, getExternalsStatus as statusOfDeclared } from '../../core/surface-portal.js';
import type { ExternalPin, ExternalStatus } from '../../models/index.js';
import type { ProducerStageVersion } from '../../models/stages.js';

/** cli_surfaces_client_adapter.pinExternals — pin the declared externals, a staged one from the version its stage holds. */
export function pinExternals(aliases?: string[], versions?: ProducerStageVersion[]): ExternalPin[] {
  return pinDeclared(aliases, versions);
}

/** cli_surfaces_client_adapter.getExternalsStatus — each external's pin against its live producer (a staged one's stage version). */
export function getExternalsStatus(versions?: ProducerStageVersion[]): ExternalStatus[] {
  return statusOfDeclared(undefined, versions);
}
