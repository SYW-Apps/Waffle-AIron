// ---------------------------------------------------------------------------
// wairon public library API
//
// This module exports the core primitives so wairon can be used
// programmatically by other tools or scripts — without going through the CLI.
// This is the foundation for a future MCP server wrapper.
// ---------------------------------------------------------------------------

import { loadProjectConfig as loadProjectConfigFromCore } from './core/index.js';
import { ProjectNotInitializedError } from './utils/errors.js';
import type { ProjectConfig } from './models/project.js';

export * from './models/index.js';
export * from './config/index.js';
export * from './core/index.js';
export * from './exporters/index.js';
export * from './utils/index.js';

/**
 * The public library's `loadProjectConfig` contract, unchanged since before stage
 * 2a-0: throws `ProjectNotInitializedError` when the bound project has no
 * configuration. This local export takes precedence over the core surface's
 * `loadProjectConfig` re-exported above (via `export * from './core/index.js'`),
 * which returns null instead.
 */
export function loadProjectConfig(): ProjectConfig {
  const config = loadProjectConfigFromCore();
  if (!config) throw new ProjectNotInitializedError();
  return config;
}

// The public library's `activeTargetTypes` stays the zero-argument read of the
// bound project's configuration; the models' pure `activeTargetTypes(config)`
// shares the name, so the intended one is chosen explicitly.
//
// Taken from ./core/skills.js rather than the core barrel because the barrel
// now publishes core's seven portal contracts and nothing else, and no contract
// names this function — none of those seven, not `iskills_portal`. Naming the module
// keeps the public library's behaviour byte-identical while making it visible
// that this export rides on code no spec designed.
export { activeTargetTypes } from './core/skills.js';

// ---------------------------------------------------------------------------
// The embedding API, named rather than inherited.
//
// `docs/extending-wairon.md` and `examples/wrapper/wrapper.js` document these
// as the way a wrapper product compiles its own doctrine into a gate binary,
// and `iextension_orchestrator.load` records that contract in the spec tree
// (`invokedBy: external` — "no internal call chain exists by design"). They
// used to arrive here inside `export * from './core/index.js'`, which is the
// wrong reason for a public API to exist: the core barrel publishes core's
// seven portal contracts, and none of these is on them. So the LIBRARY entry
// names its own surface, from the modules that hold it. Removing one from here
// is a deliberate break of a documented API; losing one because a Portal
// stopped starring a module is not.
// ---------------------------------------------------------------------------
export { validateProject, validateFamily } from './core/validation.js';

// The rest of the validator portal's contract (validator_portal), whole: the
// project's L0 export table publishes that portal as the library's validation
// surface (`wairon-library-validation`), so the package publishes every method
// of it — each the portal's own forward, re-exported by name, no logic here.
export {
  validateAsComplete,
  validateRegistry,
  validateProjectConfig,
  validateComponentCandidate,
  listRules,
  computeApprovalId,
  findTestsReferencing,
  searchSpecs,
  findReferences,
  builtinProfileIds,
  builtinProjectKinds,
  measurePackImpact,
  measurePackDoctrine,
  familyApprovals,
  familyRelations,
} from './core/validation.js';
export {
  loadExtensions,
  loadExtensionPacks,
  emptyExtensions,
  globalPacksDir,
  discoverPacks,
} from './core/extensions.js';
export type { LoadedExtensions, DeclarativePack } from './core/extensions.js';

// The surface portal's contract (surface_portal), whole — the project's L0
// export table publishes it as the library's surfaces surface
// (`wairon-library-surfaces`). Among it the design export, exportDesign: the
// bound project's whole design, resolved, as one DesignExport — the library
// twin of `wairon export`. Pass the approval state you decided (for instance
// from `wairon lock-check`); omitted, the export is stamped unjudged. Named
// here because the surfaces portal is not on the core barrel. The family
// migrations' pin maintenance is a separate internal portal and is not here.
export {
  exportDesign,
  exportSurface,
  importSurface,
  listSnapshots,
  getSnapshot,
  removeSnapshot,
  pinExternals,
  getExternalsStatus,
  listExternals,
  listPinnedExternals,
  pinnedParent,
} from './core/surface-portal.js';

// The inputs portal's contract (inputs_portal), whole — sdd_core publishes it
// beside its capability portals, and the L0 core entry re-exports all that
// sdd_core publishes: the project's inputs (the inputs lock, the pins, a
// part's parent excerpt, the foreign surface snapshots) and the one reference
// resolver. Named here because the inputs portal lives in its own module, not
// on the core barrel, which realizes the seven capability portals.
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
  resolveReference,
  pinnedInputs,
  referenceSources,
  resolveWith,
} from './core/inputs-portal.js';

// The running MCP server asks the build ON DISK for its schema fingerprint by
// requiring this entry in a child process (src/mcp/build.ts): a server whose
// schemas differ from the rebuilt ones refuses spec writes rather than drop
// the fields only the new build knows. The export is that question's answer.
export { schemaFingerprint } from './mcp/server.js';
