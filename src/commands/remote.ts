import { files } from '../io/index.js';
import * as path from 'path';
import { logger } from '../utils/logger.js';
import { exportSpecTree, importSpecTree, loadProjectConfig } from './adapters/core.js';
import { effectiveProjectId } from '../models/project.js';
import { getProjectRoot, runWithProjectRoot } from '../utils/fs.js';
import { CommitFailure } from '../core/commit-failure.js';
import type { TreeImportResult } from '../core/treetransfer.js';
import { detectHostedMcpSource, type DetectedMcpSource } from './mcp.js';
import { aiPathsAt } from '../config/paths.js';
import {
  readBinding,
  writeBinding,
  clearBinding,
  readCredential,
  writeCredential,
  clearCredential,
  listCredentialUrls,
} from './remotebinding.js';
import type { RemoteBinding } from './remotebinding.js';
// cli_remote_adapter — the HTTP edge onto a remote instance, in a module of its own.
import {
  exportRemoteTree,
  importRemoteTree,
  validateRemoteTree,
  getRemoteStatus,
  lockRemoteProject,
  promoteRemoteStage,
  remoteStageVersions,
  pruneRemoteStage,
  exportRemoteStage,
  importRemoteStage,
  takeRemoteCheckpoint,
  remoteCheckpoints,
  removeRemoteCheckpoint,
  resetRemoteDev,
  initializeRemoteProject,
  type RemoteTarget,
  type RemoteLockAnswer,
} from './adapters/remote.js';
export type { RemoteTarget } from './adapters/remote.js';

// ---------------------------------------------------------------------------
// Remote Migration Orchestrator + `wairon remote`
// (sdd_cli → a REMOTE sdd_host instance)
//
// push — export the local spec tree and import it into a hosted project
// pull — export a hosted project's spec tree and import it into this checkout
//
// The transport is the hosted data plane exactly as an agent's MCP client uses
// it: one authenticated JSON-RPC `tools/call` per operation, the bearer in the
// Authorization header and the project in the selector. That is deliberate —
// the CLI is then authenticated, permission-gated and audited by the machinery
// that already exists, with no second auth surface to build or secure.
// ---------------------------------------------------------------------------

/** The choices one migration makes; nothing here defaults permissively. */
export interface RemoteTransferOptions {
  createUnitId?: string;
  replaceExisting?: boolean;
  includeDerived?: boolean;
  /** Build the archive even when some chained mounts cannot be packed. */
  allowPartial?: boolean;
  archivePath?: string;
  destDir?: string;
}

/** Which way a remote transfer moves a tree: local to hosted, or hosted to local. */
export type TransferDirection = 'push' | 'pull';

/** What one migration actually moved. */
export interface RemoteTransferOutcome {
  direction: TransferDirection;
  url: string;
  projectId: string;
  projectName: string;
  roots: string[];
  fileCount: number;
  backupPath?: string;
  createdProject?: boolean;
  archivePath?: string;
  /** Pull only: where the tree landed — a pull may target another directory. */
  destDir?: string;
  /** Mounts the export left out — present only when allowPartial let a partial export through. */
  skipped?: { mount: string; projectPath: string; reason: string }[];
  /** Roots whose approval record was left out: on push because the caller may not approve there or the hosted record's id replaced the top root's; on pull the top root's, when the hosted copy's id was replaced by the local one. */
  approvalsDropped?: string[];
  /** The id the moved tree answered to before the destination's own id replaced it (push: the local id the hosted record's id replaced; pull: the hosted id the local id replaced). */
  renamedFrom?: string;
  /** The staging directory the destination's import could not remove after it succeeded: a local folder on pull, a project-relative folder of the hosted project on push; absent when it was removed. */
  stagingLeftBehind?: string;
}

// ── remote_orchestrator: the two migration workflows ────────────────────────

/** Migrate the LOCAL spec tree into a hosted project. */
export async function pushTree(
  target: RemoteTarget,
  options: RemoteTransferOptions,
): Promise<RemoteTransferOutcome> {
  // Step 1: export the local tree FIRST — nothing is created or changed on the
  // instance until there is something complete to send.
  const exported = exportSpecTree(options.includeDerived, options.allowPartial);
  // Steps 2–3: optionally write the archive to a file as well.
  const archivePath = writeArchiveIfAsked(exported.archive, options.archivePath, exported.suggestedFileName);
  // Steps 4–5: optionally initialize the destination project first.
  let createdProject = false;
  if (options.createUnitId) {
    const outcome = await initializeRemoteProject(target, options.createUnitId);
    logger.info(`Hosted project initialization: ${outcome}`);
    createdProject = true;
  }
  // Step 6 (send): import the archive into the hosted project; a failed import
  // comes back as the instance's CommitFailure.
  let imported: TreeImportResult;
  try {
    imported = await importRemoteTree(target, exported.archive, options.replaceExisting === true);
  } catch (failure) {
    // Steps 9-10 (pushFailed): print its cause and leftovers (on the instance), re-raise unchanged.
    if (failure instanceof CommitFailure) reportCommitFailure(failure, 'on the instance');
    throw failure;
  }
  // Steps 7–8: assemble and return what moved.
  const result: RemoteTransferOutcome = {
    direction: 'push',
    url: target.url,
    projectId: target.projectId,
    projectName: imported.projectName ?? exported.projectName,
    roots: imported.roots ?? exported.roots,
    fileCount: imported.fileCount ?? exported.fileCount,
    createdProject,
  };
  if (imported.backupPath) result.backupPath = imported.backupPath;
  if (archivePath) result.archivePath = archivePath;
  if (exported.skipped.length > 0) result.skipped = exported.skipped;
  if (imported.approvalsDropped && imported.approvalsDropped.length > 0) result.approvalsDropped = imported.approvalsDropped;
  if (imported.renamedFrom) result.renamedFrom = imported.renamedFrom;
  if (imported.stagingLeftBehind) result.stagingLeftBehind = imported.stagingLeftBehind;
  return result;
}

/** Migrate a hosted project's spec tree into the local root. */
export async function pullTree(
  target: RemoteTarget,
  options: RemoteTransferOptions,
): Promise<RemoteTransferOutcome> {
  // Step 1: export the hosted tree FIRST — the local root is not touched until
  // a complete archive is in hand.
  const exported = await exportRemoteTree(target, options.allowPartial);
  // Steps 2–3: optionally write the archive to a file as well.
  const archivePath = writeArchiveIfAsked(exported.archive, options.archivePath, exported.suggestedFileName);
  // Step 4: the destination root's own configuration: a project already there keeps its effective id.
  const destRoot = options.destDir ?? getProjectRoot();
  // A configuration that fails to load is no project to keep an id from: a forced pull can still repair it.
  let localConfig: ReturnType<typeof loadProjectConfig> = null;
  try {
    localConfig = runWithProjectRoot(destRoot, () => loadProjectConfig());
  } catch {
    localConfig = null;
  }
  const localId = localConfig ? effectiveProjectId(localConfig) : null;
  // Step 5 (land): import it locally. The executable-entry guard is deliberately
  // NOT set — this is the trusted-filesystem tier, the same one `wairon packs
  // add` installs code packs through.
  let imported: TreeImportResult;
  try {
    imported = importSpecTree(exported.archive, {
      replaceExisting: options.replaceExisting === true,
      ...(options.destDir ? { destDir: options.destDir } : {}),
      ...(localId ? { projectId: localId } : {}),
    });
  } catch (failure) {
    // Steps 7-8 (pullFailed): print its cause and leftovers, re-raise unchanged.
    if (failure instanceof CommitFailure) reportCommitFailure(failure, 'in the local root');
    throw failure;
  }
  // Steps 5–6: assemble and return what moved.
  const result: RemoteTransferOutcome = {
    direction: 'pull',
    url: target.url,
    projectId: target.projectId,
    projectName: imported.projectName,
    roots: imported.roots,
    fileCount: imported.fileCount,
    destDir: imported.destDir,
  };
  if (imported.backupPath) result.backupPath = imported.backupPath;
  if (archivePath) result.archivePath = archivePath;
  if (exported.skipped.length > 0) result.skipped = exported.skipped;
  if (imported.renamedFrom) result.renamedFrom = imported.renamedFrom;
  if (imported.approvalsDropped && imported.approvalsDropped.length > 0) result.approvalsDropped = imported.approvalsDropped;
  if (imported.stagingLeftBehind) result.stagingLeftBehind = imported.stagingLeftBehind;
  return result;
}

/** Print a failed import's cause and each path its undo left behind (where), so the operator sees what remains. */
function reportCommitFailure(failure: CommitFailure, where: string): void {
  const cause = failure.cause instanceof Error ? failure.cause.message : String(failure.cause);
  logger.error(`The import failed and was undone: ${cause}`);
  if (failure.leftovers.length === 0) {
    logger.error(`Nothing was left behind ${where}.`);
    return;
  }
  logger.error(`Not undone ${where}:`);
  for (const leftover of failure.leftovers) logger.error(`  ${leftover}`);
}

// ── remote_orchestrator: attachment ─────────────────────────────────────────

/** Whether the root holds a spec tree of its own (an L0): such a project is acted on locally unless it chose a host explicitly. */
function holdsOwnTree(root: string): boolean {
  return files.exists(aiPathsAt(root).specsSystem());
}

/**
 * The hosted MCP entry a checkout with no tree of its own may fall back to: one
 * read from the project's OWN configuration (its .mcp.json or .gemini/settings.json).
 * A machine-wide agent configuration (~/.claude.json, CLAUDE_CONFIG_DIR, the global
 * Gemini/Antigravity file) never selects a target: nothing in the project chose it.
 */
function projectHostedSource(root: string): DetectedMcpSource | null {
  if (holdsOwnTree(root)) return null;
  const detected = detectHostedMcpSource(root);
  if (!detected || detected.kind !== 'hosted' || !detected.url) return null;
  const rel = path.relative(path.resolve(root), path.resolve(detected.configPath));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return detected;
}

/** What chose a target, in words. */
const VIA_WORDS: Record<NonNullable<RemoteTarget['via']>, string> = {
  flags: 'the --url/--project flags or WAIRON_REMOTE_URL and WAIRON_REMOTE_PROJECT',
  binding: 'the binding `wairon remote attach` recorded',
  'project-mcp': "this checkout's own MCP configuration",
};

/**
 * Which hosted project THIS command addresses, and with which credential.
 *
 * Precedence: explicit flags, then the recorded binding, then — only for a
 * checkout with no spec tree of its own — the project's own MCP configuration, so
 * a developer whose agent already works against a hosted project never types the
 * connection twice. A root holding its own tree stays local unless it chose a host
 * explicitly, and a machine-wide agent configuration never chooses one. A resolved
 * target is announced on stderr (instance, project, what chose it) before the caller
 * acts. Returns null when nothing resolves: an unattached checkout is a normal
 * state, and the caller decides whether that is an error.
 */
export function resolveTarget(root: string, overrides: RemoteCommandOptions): RemoteTarget | null {
  const flagUrl = (overrides.url ?? process.env['WAIRON_REMOTE_URL'] ?? '').trim();
  const flagProject = (overrides.project ?? process.env['WAIRON_REMOTE_PROJECT'] ?? '').trim();
  const flagToken = (overrides.token ?? process.env['WAIRON_REMOTE_TOKEN'] ?? '').trim();

  let url = '';
  let projectId = '';
  let token = flagToken;
  let via: NonNullable<RemoteTarget['via']>;

  // Step 1–2: an explicit flag always wins over any recorded or derived binding.
  if (flagUrl && flagProject) {
    url = flagUrl;
    projectId = flagProject;
    via = 'flags';
  } else {
    // Step 3–4: the recorded binding for this checkout.
    const binding = readBinding(root);
    if (binding) {
      url = flagUrl || binding.url;
      projectId = flagProject || binding.projectId;
      via = 'binding';
    } else {
      // Steps 5–7: a root with its own tree stays local; otherwise only the project's own MCP configuration counts.
      const detected = projectHostedSource(root);
      if (!detected) return null;
      url = flagUrl || (detected.url as string);
      projectId = flagProject || detected.projectId || '';
      if (!token && detected.token) token = detected.token;
      via = 'project-mcp';
    }
  }
  if (!url || !projectId) return null;
  // Step 8–9: fall back to the machine's stored credential for that instance.
  if (!token) token = readCredential(url) ?? '';
  // An instance with no usable credential is not a resolved target.
  if (!token) return null;
  // Step 10: said before the caller acts, on stderr so a command's own output stays clean.
  logger.warn(`Acting on the hosted project "${projectId}" at ${url}, chosen by ${VIA_WORDS[via]} — not on a local tree.`);
  // Step 11.
  return { url, projectId, token, via };
}

/** Record this checkout's standing binding — after proving it actually works. */
export async function attach(root: string, target: RemoteTarget): Promise<RemoteBinding> {
  // Step 1: verify BEFORE recording. An attach that cannot reach or is refused
  // by the instance must fail here, not leave every later command mysterious.
  await getRemoteStatus(target);
  // Step 2: the credential belongs to the machine...
  writeCredential(target.url, target.token);
  // Step 3: ...the binding belongs to the project.
  const binding: RemoteBinding = {
    url: target.url,
    projectId: target.projectId,
    source: 'binding-file',
    attachedAt: new Date().toISOString(),
  };
  writeBinding(root, binding);
  // Step 4: return the recorded binding.
  return binding;
}

/** Remove this checkout's binding; the stored credential is left alone. */
export function detach(root: string): void {
  // Step 1: the credential belongs to the machine, and other checkouts may use it.
  clearBinding(root);
}

/** What this checkout is attached to and how it resolved — never the credential. */
export function describeAttachment(root: string): RemoteBinding | null {
  // Step 1–2: an explicit binding wins.
  const binding = readBinding(root);
  if (binding) return binding;
  // Steps 3–5: otherwise, for a checkout with no tree of its own, report what its own
  // MCP configuration points at; a machine-wide configuration never attaches a project.
  const detected = projectHostedSource(root);
  if (!detected) return null;
  return { url: detected.url as string, projectId: detected.projectId ?? '(unset)', source: 'mcp-config' };
}

/** Store a credential for an instance on this machine, after verifying it. */
export async function storeCredential(url: string, token: string, probeProjectId?: string): Promise<void> {
  // Step 1–2: verify before storing — a stored credential that does not work
  // turns every later failure into a permission mystery.
  if (probeProjectId) {
    await getRemoteStatus({ url, projectId: probeProjectId, token });
  }
  // Step 3: store it for this instance.
  writeCredential(url, token);
}

/** Forget a credential LOCALLY (nothing is revoked on the instance). */
export function forgetCredential(url: string): void {
  // Step 1: local only.
  clearCredential(url);
}

/** The instances this machine holds a credential for — URLs only. */
export function listStoredInstances(): string[] {
  // Step 1: URLs only, never tokens.
  return listCredentialUrls();
}

/**
 * The stored credential for an instance, for the one caller that must WRITE it
 * somewhere else: registering a hosted MCP entry the agent will present. The
 * config adapter is deliberately not allowed to read the credential store
 * itself, so the resolution happens here and the token is handed over.
 */
export function storedCredentialFor(url: string): string | null {
  return readCredential(url);
}

// ── remote_orchestrator: the attached counterparts of local commands ────────

/** Validate the ATTACHED project's tree on the instance. */
export async function validateAttached(target: RemoteTarget, subsystem?: string, family?: boolean): Promise<unknown> {
  // Step 1: forward to the remote adapter — `--family` included; the instance
  // composes within the credential's reach and never beyond it.
  return validateRemoteTree(target, subsystem, family);
}

/** Read the ATTACHED project's completeness dashboard. */
export async function statusAttached(target: RemoteTarget, subsystem?: string): Promise<string> {
  // Step 1: forward to the remote adapter.
  return getRemoteStatus(target, subsystem);
}

/** Freeze the ATTACHED project's tree, carrying an approval outcome back as such. */
export async function lockAttached(target: RemoteTarget, agent?: string): Promise<RemoteLockAnswer> {
  // Step 1: forward to the remote adapter.
  return lockRemoteProject(target, agent);
}

/** remote_orchestrator.promoteAttached — promote the ATTACHED project's stage on the instance, as the agent when one runs it. */
export async function promoteAttached(
  target: RemoteTarget,
  stage: string,
  version?: number,
  dryRun?: boolean,
  reason?: string,
  agent?: string,
): Promise<string> {
  // Step 1: forward to the remote adapter; a refusal surfaces as the adapter's error.
  return promoteRemoteStage(target, stage, version, dryRun, reason, agent);
}

/** remote_orchestrator.stageVersionsAttached — the ATTACHED project's stages with their versions. */
export async function stageVersionsAttached(target: RemoteTarget): Promise<string> {
  // Step 1: forward to the remote adapter.
  return remoteStageVersions(target);
}

/** remote_orchestrator.pruneAttached — prune versions of a stage of the ATTACHED project. */
export async function pruneAttached(target: RemoteTarget, stage: string, numbers: number[]): Promise<string> {
  // Step 1: forward to the remote adapter; a refusal surfaces as the adapter's error.
  return pruneRemoteStage(target, stage, numbers);
}

/** remote_orchestrator.exportAttached — write one version of a stage of the ATTACHED project to a file, as `wairon stage export` writes it locally. */
export async function exportAttached(target: RemoteTarget, stage: string, number: number, file: string): Promise<void> {
  // Step 1: export on the instance, inline; a refusal rises.
  const bundle = await exportRemoteStage(target, stage, number);
  // Step 2: write the bundle file's text.
  files.writeText(file, bundle);
}

/** remote_orchestrator.importAttached — put a version exported to a file back into the ATTACHED project's stage store; the instance's record of it. */
export async function importAttached(target: RemoteTarget, file: string): Promise<string> {
  // Step 1: read the exported file.
  const bundle = files.readText(file);
  // Step 2: import it on the instance; a refusal rises.
  const imported = await importRemoteStage(target, bundle);
  // Step 3: the instance's record of the version.
  return imported;
}

/** remote_orchestrator.checkpointAttached — take a checkpoint of the ATTACHED project's dev on the instance. */
export async function checkpointAttached(target: RemoteTarget, name: string | undefined = undefined, keep: boolean, agent?: string): Promise<string> {
  // Step 1: forward to the remote adapter; a refusal surfaces as the adapter's error.
  return takeRemoteCheckpoint(target, name, keep, agent);
}

/** remote_orchestrator.checkpointsAttached — the ATTACHED project's checkpoints, newest first. */
export async function checkpointsAttached(target: RemoteTarget): Promise<string> {
  // Step 1: forward to the remote adapter.
  return remoteCheckpoints(target);
}

/** remote_orchestrator.removeCheckpointAttached — remove a checkpoint of the ATTACHED project. */
export async function removeCheckpointAttached(target: RemoteTarget, name: string, agent?: string): Promise<string> {
  // Step 1: forward to the remote adapter; a refusal surfaces as the adapter's error.
  return removeRemoteCheckpoint(target, name, agent);
}

/** remote_orchestrator.resetAttached — reset the ATTACHED project's dev on the instance. */
export async function resetAttached(target: RemoteTarget, source: string, discard: boolean, dryRun: boolean, agent?: string): Promise<string> {
  // Step 1: forward to the remote adapter; a refusal surfaces as the adapter's error.
  return resetRemoteDev(target, source, discard, dryRun, agent);
}

// ── `wairon remote <action>` ────────────────────────────────────────────────

export interface RemoteCommandOptions {
  url?: string;
  project?: string;
  token?: string;
  unit?: string;
  force?: boolean;
  includeDerived?: boolean;
  allowPartial?: boolean;
  archive?: string;
  dir?: string;
}

// --- helpers ---------------------------------------------------------------

/** Write the archive when the caller asked for a file copy; returns where. */
function writeArchiveIfAsked(
  archive: Uint8Array,
  archivePath: string | undefined,
  suggestedFileName: string,
): string | undefined {
  if (!archivePath) return undefined;
  const resolved = path.resolve(archivePath);
  // A directory target keeps the archive's own suggested name.
  const target = files.exists(resolved) && files.stat(resolved).isDirectory()
    ? path.join(resolved, suggestedFileName)
    : resolved;
  files.ensureDir(path.dirname(target));
  files.writeBytes(target, Buffer.from(archive));
  return target;
}
