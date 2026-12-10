// ---------------------------------------------------------------------------
// Local Admin Portal (sdd_host) — the in-process administration front door,
// published only to sdd_cli beside the HTTP admin portal (src/server/http.ts),
// which stays the remote surface.
//
// Every method is the owning workflow itself, republished by identity: the
// workflows authenticate and authorize the credential the caller presents, so
// this module adds no gate and holds no logic. The admin plane's failure
// classes are republished too — an in-process caller catches the class where an
// HTTP caller reads the status code it maps to.
// ---------------------------------------------------------------------------


// Project, key, producer, secret, git-backing and lock workflows, and the dev
// server's project registration (admin_orchestrator).
export {
  createProject,
  destroyProject,
  listProjects,
  lockProject,
  mintKey,
  revokeKey,
  listKeys,
  setSecret,
  listSecrets,
  enableGit,
  disableGit,
  syncGit,
  commitProject,
  getGitBinding,
  configureGitSync,
} from './admin.js';

// The dev server's project registration (local_dev_registration).
export { registerLocalDevProject } from './local-dev-registration.js';

// Producer targets (hosted_producers), republished under this portal's contract names.
export {
  configure as configureProducer,
  produce as produceProducer,
  remove as removeProducer,
  list as listProducers,
} from './hosted-producers.js';

// Instance-wide and project extension packs (pack_orchestrator).
export {
  listGlobalPacks,
  installGlobalPack,
  removeGlobalPack,
  listProjectPacks,
  installProjectPack,
  removeProjectPack,
  previewProjectPack,
  previewProjectPackRemoval,
} from './packs.js';

// Permission assignments (permission_admin_orchestrator).
export { setAssignment, removeAssignment, listAssignments, explain } from './permissionadmin.js';

// Owner-bound API tokens and hosted user administration (identity_orchestrator).
export { mintToken, listUsers, upsertUser, setUserStatus } from './identity.js';

// Boot-time seeding of the default identity provider from the server's own
// environment (identity_provider_bootstrap).
export { seedDefaultProvider } from './identity-provider-bootstrap.js';

// Organization units (landscape_orchestrator).
export { upsertUnit } from './landscape.js';

// Starting the hosting server's listeners (host_server).
export { startHostServer } from './http.js';

// Whether a project id is registered — a read through the project repository.
export { existingProjectRoot } from './projects.js';

// The admin plane's authorization refusal, and the refusal of a lock whose tree
// does not validate as-complete.
export { AdminAuthError, LockValidationError } from './errors.js';
