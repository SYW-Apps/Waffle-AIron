import { http } from '../../io/index.js';
import type { LockRecord } from '../../core/lockfile.js';
import { WaironError } from '../../utils/errors.js';
import type { TreeExportResult, TreeImportResult } from '../../core/treetransfer.js';
import { CommitFailure } from '../../core/commit-failure.js';
import { resetApprovalLines, specChangeLines, type Checkpoint, type CheckpointAnswer, type ResetOutcome } from '../../models/history.js';

// ---------------------------------------------------------------------------
// cli_remote_adapter — sdd_cli's client hop onto a REMOTE sdd_host instance.
//
// The transport is the hosted data plane exactly as an agent's MCP client uses
// it: one authenticated JSON-RPC `tools/call` per operation, the bearer in the
// Authorization header and the project in the selector — plus the one call the
// data plane cannot answer (creating the project it would bind), which goes to
// the web plane's project route with the same credential. The migration
// workflows and `wairon remote` itself stay in ../remote.ts.
// ---------------------------------------------------------------------------

/** Everything needed to act on ONE project of ONE hosted instance. */
/** What chose the hosted project a command acts on (remote_target_source). */
export type RemoteTargetSource = 'flags' | 'binding' | 'project-mcp';

export interface RemoteTarget {
  url: string;
  projectId: string;
  token: string;
  /** What chose it; absent on a target its caller built. */
  via?: RemoteTargetSource;
}

// ── cli_remote_adapter: the HTTP edge onto a remote data plane ──────────────

/** The MCP tool-result envelope the hosted data plane answers with. */
interface RpcEnvelope {
  error?: { message?: string } | string;
  result?: ToolResult;
}

/** One tool's result: its content blocks, whether it is an error, and any structured content. */
interface ToolResult {
  content?: { type: string; text?: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/**
 * One authenticated `tools/call` against the hosted data plane. Returns the
 * tool's payload — parsed as JSON when it is JSON, else the raw text.
 *
 * A hosted REFUSAL arrives as HTTP 200 carrying `isError`, so unwrapping the
 * envelope is not a nicety: without it a Forbidden would read as a successful
 * migration that moved nothing.
 */
async function callTool(target: RemoteTarget, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await requestTool(target, name, args);
  const raw = toolText(result);
  if (result.isError) {
    throw new WaironError(raw || `${name} was refused by ${target.url}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** The first text block of a tool result, or ''. */
function toolText(result: ToolResult): string {
  const first = result.content?.[0];
  return first && first.type === 'text' ? first.text ?? '' : '';
}

/**
 * The transport half of a `tools/call`: the tool's result envelope, a tool
 * error (isError) included, or a CLI error for an unreachable instance, an
 * HTTP failure or a JSON-RPC protocol error.
 */
async function requestTool(target: RemoteTarget, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const endpoint = `${target.url.replace(/\/+$/, '')}/mcp?project=${encodeURIComponent(target.projectId)}`;
  let res: Response;
  try {
    res = await http.request(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.token}`,
        'content-type': 'application/json',
        // The streamable transport requires BOTH advertised; the host answers JSON.
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
  } catch (e) {
    throw new WaironError(
      `Could not reach the hosted instance at ${target.url} — ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  const text = await res.text();
  let payload: RpcEnvelope;
  try {
    payload = text ? (JSON.parse(text) as RpcEnvelope) : {};
  } catch {
    throw new WaironError(`${name}: unexpected non-JSON response from ${target.url} (HTTP ${res.status})`);
  }

  if (!res.ok) {
    const e = payload.error;
    const msg = typeof e === 'string' ? e : e?.message;
    if (res.status === 401) {
      throw new WaironError(
        `Unauthorized at ${target.url} — the token was rejected. Mint one in the hosted UI (Tokens) and pass it with --token or WAIRON_REMOTE_TOKEN.`,
      );
    }
    if (res.status === 403) {
      throw new WaironError(
        `Forbidden at ${target.url} — the token is not authorized for project "${target.projectId}"${msg ? ` (${msg})` : ''}.`,
      );
    }
    throw new WaironError(msg ?? `${name} failed against ${target.url} (HTTP ${res.status})`);
  }
  if (payload.error !== undefined && payload.error !== null) {
    const e = payload.error;
    throw new WaironError(typeof e === 'string' ? e : e.message ?? `${name} failed`);
  }
  return payload.result ?? {};
}

/** cli_remote_adapter.exportRemoteTree — sdd_host_export_tree, decoded. */
export async function exportRemoteTree(target: RemoteTarget, allowPartial?: boolean): Promise<TreeExportResult> {
  // Step 1: call the hosted export tool and decode the base64 archive.
  const payload = (await callTool(target, 'sdd_host_export_tree', { allowPartial: allowPartial === true, delivery: 'inline' })) as {
    projectName?: string;
    roots?: string[];
    fileCount?: number;
    stateId?: string;
    suggestedFileName?: string;
    archiveBase64?: string;
    skipped?: { mount: string; projectPath: string; reason: string }[];
  };
  if (!payload || typeof payload.archiveBase64 !== 'string' || !payload.archiveBase64) {
    throw new WaironError(`The hosted export returned no archive for project "${target.projectId}".`);
  }
  const result: TreeExportResult = {
    archive: Buffer.from(payload.archiveBase64, 'base64'),
    suggestedFileName: payload.suggestedFileName ?? `${target.projectId}.waitree`,
    projectName: payload.projectName ?? target.projectId,
    roots: payload.roots ?? ['.'],
    fileCount: payload.fileCount ?? 0,
    skipped: (payload.skipped ?? []) as TreeExportResult['skipped'],
  };
  if (payload.stateId) result.stateId = payload.stateId;
  return result;
}

/** cli_remote_adapter.importRemoteTree — sdd_host_import_tree. */
export async function importRemoteTree(
  target: RemoteTarget,
  archive: Uint8Array,
  replaceExisting: boolean,
): Promise<TreeImportResult> {
  // Step 1: call the hosted import tool with the base64-encoded archive and the replace choice.
  const result = await requestTool(target, 'sdd_host_import_tree', {
    archiveBase64: Buffer.from(archive).toString('base64'),
    replaceExisting,
  });
  const structured = result.structuredContent;
  // Step 2: is the answer the hosted commit failure?
  if (result.isError && structured?.code === 'COMMIT_FAILED') {
    // Step 3: the CommitFailure built from exactly that content (leftovers are paths on the instance).
    const leftovers = Array.isArray(structured.leftovers) ? structured.leftovers.map(String) : [];
    throw new CommitFailure(structured.cause, leftovers);
  }
  // Step 4: any other hosted refusal?
  if (result.isError) {
    // Step 5: surface it as a CLI error, as before.
    throw new WaironError(toolText(result) || `sdd_host_import_tree was refused by ${target.url}`);
  }
  // Step 6: answer the import result.
  try {
    return JSON.parse(toolText(result)) as TreeImportResult;
  } catch {
    throw new WaironError(`sdd_host_import_tree answered no import result from ${target.url}`);
  }
}

/** cli_remote_adapter.validateRemoteTree — sdd_validate_tree on the bound project; `family` asks for the family run. */
export async function validateRemoteTree(target: RemoteTarget, subsystem?: string, family?: boolean): Promise<unknown> {
  // Step 1: call the hosted validator over the bound tree. The family run is
  // the instance's, within the credential's reach: asking never widens it.
  return callTool(target, 'sdd_validate_tree', { ...(subsystem ? { subsystem } : {}), ...(family ? { family: true } : {}), all: true });
}

/** cli_remote_adapter.getRemoteStatus — sdd_get_status on the bound project. */
export async function getRemoteStatus(target: RemoteTarget, subsystem?: string): Promise<string> {
  // Step 1: call the hosted status tool; it answers rendered text, not JSON.
  const result = await callTool(target, 'sdd_get_status', subsystem ? { subsystem } : {});
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

/**
 * cli_remote_adapter.lockRemoteProject — sdd_host_lock_project on the bound tree, the human's
 * lock; with an agent, the data plane's sdd_lock carrying its label, an agent's lock.
 */
export async function lockRemoteProject(target: RemoteTarget, agent?: string): Promise<RemoteLockAnswer> {
  // Step 1: call the hosted lock. A design not approved on its review page yet is
  // refused, naming what is missing — surfaced verbatim, never reshaped into a success.
  const outcome = (await (agent !== undefined ? callTool(target, 'sdd_lock', { agent }) : callTool(target, 'sdd_host_lock_project', {}))) as
    | { status?: string; summary?: string; lock?: LockRecord; kept?: boolean; nothingToApprove?: boolean }
    | string;
  if (typeof outcome === 'string') return { text: outcome };
  // The instance's own answer: the record it holds now, and whether it kept the one already on file.
  return {
    text: `${outcome.status ?? 'completed'}: ${outcome.summary ?? 'locked'}`.trim(),
    ...(outcome.lock ? { lock: outcome.lock } : {}),
    ...(outcome.kept === true ? { kept: true } : {}),
    ...(outcome.nothingToApprove === true ? { nothingToApprove: true } : {}),
  };
}

/** remote_lock_answer — what a hosted lock answered: its text, the record the instance holds now, and whether it kept the one on file. */
export interface RemoteLockAnswer {
  text: string;
  lock?: LockRecord;
  kept?: boolean;
  /** The instance found nothing to approve (the L0 alone): nothing was written. */
  nothingToApprove?: boolean;
}

/** A tool's payload as the text the CLI prints: a string as it is, anything else as indented JSON. */
function asText(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

/**
 * cli_remote_adapter.promoteRemoteStage — sdd_promote_stage naming the agent
 * when one runs it (the instance counts it as an agent's promotion, never a
 * human's), else sdd_host_promote_stage, the human's tool.
 */
export async function promoteRemoteStage(
  target: RemoteTarget,
  stage: string,
  version?: number,
  dryRun?: boolean,
  reason?: string,
  agent?: string,
): Promise<string> {
  // Step 1: call the hosted promotion; its outcome, a refusal included, comes back verbatim.
  const args = {
    stage,
    ...(version !== undefined ? { version } : {}),
    ...(dryRun === true ? { dryRun: true } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
  if (agent !== undefined) return asText(await callTool(target, 'sdd_promote_stage', { ...args, agent }));
  return asText(await callTool(target, 'sdd_host_promote_stage', args));
}

/** cli_remote_adapter.remoteStageVersions — sdd_stage_versions on the bound project, rendered. */
export async function remoteStageVersions(target: RemoteTarget): Promise<string> {
  // Step 1: call the hosted stages read.
  return asText(await callTool(target, 'sdd_stage_versions', {}));
}

/** cli_remote_adapter.pruneRemoteStage — sdd_host_stage_prune; a refusal is returned verbatim. */
export async function pruneRemoteStage(target: RemoteTarget, stage: string, numbers: number[]): Promise<string> {
  // Step 1: call the hosted prune with the stage and the numbers.
  return asText(await callTool(target, 'sdd_host_stage_prune', { stage, numbers }));
}

/** cli_remote_adapter.exportRemoteStage — sdd_host_stage_export inline, the bundle file's text decoded; a refusal is raised verbatim. */
export async function exportRemoteStage(target: RemoteTarget, stage: string, number: number): Promise<string> {
  // Step 1: call the hosted stage export, inline (the CLI is bounded by the body cap, not a tool result), and decode it.
  const payload = (await callTool(target, 'sdd_host_stage_export', { stage, number, delivery: 'inline' })) as { bundleBase64?: string } | string;
  if (typeof payload !== 'object' || payload === null || typeof payload.bundleBase64 !== 'string' || !payload.bundleBase64) {
    throw new WaironError(`The hosted stage export returned no bundle for version ${number} of stage ${stage} of project "${target.projectId}".`);
  }
  return Buffer.from(payload.bundleBase64, 'base64').toString('utf8');
}

/** cli_remote_adapter.importRemoteStage — sdd_host_stage_import with the bundle inline; the instance's record of it; a refusal is raised verbatim. */
export async function importRemoteStage(target: RemoteTarget, bundle: string): Promise<string> {
  // Step 1: call the hosted stage import with the bundle as bundleBase64.
  return asText(await callTool(target, 'sdd_host_stage_import', { bundleBase64: Buffer.from(bundle, 'utf8').toString('base64') }));
}

/** One checkpoint as the instance holds it, rendered: name, kept, when, by whom (and via), its projects. */
function renderCheckpoint(checkpoint: Checkpoint): string {
  const via = checkpoint.via !== undefined ? ` via ${checkpoint.via}` : '';
  const kept = checkpoint.kept ? ' [kept]' : '';
  const projects = checkpoint.projects.map((p) => (p.alias !== undefined ? `${p.alias} (${p.projectId})` : p.projectId)).join(', ');
  return `${checkpoint.name}${kept} — taken ${checkpoint.takenAt} by ${checkpoint.takenBy}${via}; holds ${projects}`;
}

/** A tool's checkpoint answer, or the payload as text when it is none. */
function checkpointAnswerOf(payload: unknown): CheckpointAnswer | null {
  return typeof payload === 'object' && payload !== null && typeof (payload as { action?: unknown }).action === 'string'
    ? payload as CheckpointAnswer
    : null;
}

/**
 * cli_remote_adapter.takeRemoteCheckpoint — sdd_checkpoint (action take) on the
 * bound hosted project with the name and keep; the answer rendered, a refusal
 * raised verbatim.
 */
export async function takeRemoteCheckpoint(target: RemoteTarget, name: string | undefined = undefined, keep: boolean, agent?: string): Promise<string> {
  // Step 1: call the hosted checkpoint tool, naming the agent when one runs it; a refusal rises as the instance worded it.
  const payload = await callTool(target, 'sdd_checkpoint', { action: 'take', ...(name !== undefined ? { name } : {}), keep, ...(agent !== undefined ? { agent } : {}) });
  const taken = checkpointAnswerOf(payload)?.taken;
  if (taken === undefined) return asText(payload);
  const lines = [`Took checkpoint ${taken.checkpoint.name}${taken.checkpoint.kept ? ' (kept until removed)' : ''} on ${target.url}, by ${taken.checkpoint.takenBy}${taken.checkpoint.via !== undefined ? ` via ${taken.checkpoint.via}` : ''}.`];
  for (const project of taken.checkpoint.projects) {
    lines.push(`  ${project.alias !== undefined ? `${project.alias} (${project.projectId})` : project.projectId}: ${project.designDigest}`);
  }
  if (taken.dropped.length > 0) lines.push(`The cap removed the oldest unkept checkpoint(s): ${taken.dropped.join(', ')}.`);
  return lines.join('\n');
}

/** cli_remote_adapter.remoteCheckpoints — sdd_checkpoint (action list) on the bound hosted project, rendered newest first. */
export async function remoteCheckpoints(target: RemoteTarget): Promise<string> {
  // Step 1: call the hosted checkpoint tool and render the checkpoints.
  const payload = await callTool(target, 'sdd_checkpoint', { action: 'list' });
  const checkpoints = checkpointAnswerOf(payload)?.checkpoints;
  if (checkpoints === undefined) return asText(payload);
  if (checkpoints.length === 0) return 'No checkpoints on the instance. Take one with `wairon checkpoint [name]`.';
  return checkpoints.map(renderCheckpoint).join('\n');
}

/** cli_remote_adapter.removeRemoteCheckpoint — sdd_checkpoint (action remove) on the bound hosted project; a refusal raised verbatim. */
export async function removeRemoteCheckpoint(target: RemoteTarget, name: string, agent?: string): Promise<string> {
  // Step 1: call the hosted checkpoint tool with the name, and the agent when one runs it.
  const payload = await callTool(target, 'sdd_checkpoint', { action: 'remove', name, ...(agent !== undefined ? { agent } : {}) });
  const removed = checkpointAnswerOf(payload)?.removed;
  if (removed === undefined) return asText(payload);
  return `Removed checkpoint ${removed.name}${removed.kept ? ' (it was kept)' : ''} on ${target.url}.`;
}

/**
 * cli_remote_adapter.resetRemoteDev — sdd_reset_dev on the bound hosted
 * project with the source, discard and dryRun; the answer rendered, a refusal
 * raised verbatim.
 */
export async function resetRemoteDev(target: RemoteTarget, source: string, discard: boolean, dryRun: boolean, agent?: string): Promise<string> {
  // Step 1: call the hosted reset, naming the agent when one runs it; a refusal rises as the instance worded it.
  const payload = await callTool(target, 'sdd_reset_dev', { source, ...(discard ? { discard: true } : {}), ...(dryRun ? { dryRun: true } : {}), ...(agent !== undefined ? { agent } : {}) });
  if (typeof payload !== 'object' || payload === null || !Array.isArray((payload as ResetOutcome).projects)) return asText(payload);
  const outcome = payload as ResetOutcome;
  const lines = [outcome.wrote
    ? `Reset dev to ${outcome.source} on ${target.url}.`
    : `Dry run: dev would be reset to ${outcome.source} on ${target.url}. Nothing was written.`];
  for (const project of outcome.projects) {
    const who = project.alias !== undefined ? `${project.alias} (${project.projectId})` : project.projectId;
    lines.push(`  ${who}: ${project.from}${project.key !== undefined ? ` (release key ${project.key.slice(0, 12)})` : ''}`);
    // A dry run: what the reset would change in its design (+ added, ~ changed, - removed, > moved).
    if (project.changes !== undefined) lines.push(...specChangeLines(project.changes));
  }
  if (outcome.discarded) {
    lines.push(outcome.wrote
      ? 'Dev held changes no checkpoint held: they were discarded (--discard).'
      : 'Dev holds changes no checkpoint holds: the reset would discard them (--discard).');
  }
  // What the instance answers each project's approval is, never a promise of the CLI's.
  if (outcome.wrote) lines.push(...(outcome.approvalLines ?? resetApprovalLines(outcome)).map((l) => l.text));
  return lines.join('\n');
}

/**
 * cli_remote_adapter.initializeRemoteProject — create the destination project.
 *
 * Deliberately NOT the data plane: /mcp binds ONE project and resolves that
 * binding BEFORE dispatching any tool, so a project that does not exist yet can
 * never be addressed there — sdd_host_initialize_project is reachable only from
 * a session already bound to some OTHER project. The web plane's project route
 * is instance-scoped, accepts the same bearer credential (its auth bridge takes
 * a bearer in place of a session cookie), and resolves project:create over the
 * owner unit through the same permission rules. Same credential, same gate,
 * the one endpoint that can answer before the project exists.
 */
export async function initializeRemoteProject(target: RemoteTarget, ownerUnitId: string): Promise<string> {
  // Step 1: POST the create to the hosted web plane with the bearer credential.
  const endpoint = `${target.url.replace(/\/+$/, '')}/web/projects`;
  let res: Response;
  try {
    res = await http.request(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.token}`,
        'content-type': 'application/json',
        'X-Wairon-Web': '1',
      },
      body: JSON.stringify({ id: topProjectId(target.projectId), unitId: ownerUnitId }),
    });
  } catch (e) {
    throw new WaironError(
      `Could not reach the hosted instance at ${target.url} — ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const text = await res.text();
  if (res.status === 404) {
    throw new WaironError(
      `${target.url} does not expose the project route (its web plane is disabled), so --unit cannot create ` +
        `"${topProjectId(target.projectId)}" from here. Create the project on the instance first, then push without --unit.`,
    );
  }
  if (!res.ok) {
    let message = `Creating project "${topProjectId(target.projectId)}" failed (HTTP ${res.status})`;
    try {
      const parsed = text ? (JSON.parse(text) as { error?: string }) : null;
      if (parsed?.error) message = parsed.error;
    } catch {
      /* keep the default */
    }
    throw new WaironError(message);
  }
  // Step 2: report what the instance did — an approval-gated instance answers
  // that a request was created, which is NOT a completed project.
  const record = text ? (JSON.parse(text) as { id?: string; status?: string; summary?: string }) : {};
  return record.summary ?? `created project "${record.id ?? topProjectId(target.projectId)}"`;
}

/** The TOP project id of a possibly subproject-qualified selector. */
function topProjectId(selector: string): string {
  return selector.split('::')[0];
}
