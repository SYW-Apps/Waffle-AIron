import type { IncomingMessage, ServerResponse } from 'http';
import type { DiagramFormat } from '../core/diagram.js';
import * as path from 'path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { runWithProjectRoot, runWithProjectBinding, type HostedRecordLookup, type WriteReach } from '../utils/fs.js';
import { authenticate, authenticateSession, verifyViewToken } from './auth.js';
import { commitFailureContent, ForbiddenError } from './errors.js';
import { authorize, resolveFamilyReach, narrowingNote } from './authorization.js';
import { WEB_SESSION_PREFIX, describeDecision } from './types.js';
import { seriesStoppedOnChanges } from '../models/lock.js';
import {
  resolveProjectBinding,
  existingProjectRoot,
  listFamilyRecords,
  isRetiredPart,
} from './projects.js';
import type { ProjectBinding } from './projects.js';
import { recoverUnfinishedMigrations } from './members.js';
import * as memberRegistration from './members.js';
import type { MemberAdoption, MemberDetachment, MembershipScreen, ReachComparison } from './types.js';
import { createScopedServer } from './adapters/mcp.js';
import * as hostCore from './adapters/core.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import {
  initializeProject,
  cloneProject,
  lockProject,
  getApprovalStatus,
  awaitApproval,
  withdrawRequest,
  recordAgentReview,
  readiness,
  promoteStage,
  checkpoint,
  resetDev,
  stageVersions,
  pruneStage,
  importStageVersion,
} from './projectlifecycle.js';
import type { CheckpointAction } from '../models/history.js';
import type { LockReadiness } from '../core/index.js';
import * as projectops from './projectops.js';
import {
  listReachableProjectsForMcp,
  listReachableProjectInterfacesForMcp,
  listVisibleSurfaces,
  getProjectSurfaceForMcp,
} from './surface-exchange.js';
import type {
  AuditEvent,
  AuditOutcome,
  FamilyReach,
  HostConfig,
  Principal,
  PrincipalSubject,
  ProjectCloneRequest,
  ProjectInitRequest,
} from './types.js';

// ---------------------------------------------------------------------------
// Host Request Orchestrator (sdd_host)
//
// The per-request data-plane workflow: authenticate the bearer token, resolve
// and bind the authorized hosted RECORD's root, then dispatch the sdd_* tool
// call into a fresh, reused MCP server within that scope. Because the whole
// dispatch runs inside runWithProjectRoot, every sdd_* handler resolves to the
// bound project's .wai/ tree with no other changes. Since stage 7 a member is a
// record of its own: it is bound by its own id, its permissions resolve over
// its own chain (its scope, its parents', its family root's units), and audit
// names it. A member-qualified selector ('projectId::alias') names no record and
// is answered 400 before any lookup.
// ---------------------------------------------------------------------------

import { bearerToken, sendJson } from './httpio.js';
import { publishChange } from './realtime.js';

function projectSelector(req: IncomingMessage): string | null {
  const h = req.headers['x-wairon-project'];
  if (h) return Array.isArray(h) ? h[0] : h;
  try {
    return new URL(req.url ?? '', 'http://localhost').searchParams.get('project');
  } catch {
    return null;
  }
}

// ── Data-plane audit (steps 12–17 of handleRequest) ─────────────────────────

/** Whether a JSON-RPC body, one message or a batch, calls this tool. */
function callsTool(body: unknown, tool: string): boolean {
  return (Array.isArray(body) ? body : [body]).some((msg) => (msg as { method?: unknown } | null)?.method === 'tools/call'
    && (msg as { params?: { name?: unknown } }).params?.name === tool);
}

/**
 * The redacted audit target of a handled JSON-RPC message: the tool name for a
 * `tools/call`, otherwise the bare JSON-RPC method. Returns undefined when the
 * body carries no dispatchable method (there is nothing to audit).
 */
export function mcpToolTarget(body: unknown): string | undefined {
  const msg = Array.isArray(body)
    ? body.find((m) => m && typeof m === 'object' && 'method' in m)
    : body;
  if (!msg || typeof msg !== 'object') return undefined;
  const method = (msg as { method?: unknown }).method;
  if (typeof method !== 'string') return undefined;
  if (method === 'tools/call') {
    const name = (msg as { params?: { name?: unknown } }).params?.name;
    return typeof name === 'string' && name.length > 0 ? name : method;
  }
  return method;
}

/**
 * Derive the audit outcome from the JSON-RPC response the scoped server emitted:
 * 'failed' for a protocol error or an `isError` tool result, else 'success'. A
 * missing/uncaptured response is treated as a (non-error) success.
 */
export function deriveMcpOutcome(response: unknown): 'success' | 'failed' {
  if (!response || typeof response !== 'object') return 'success';
  const r = response as { error?: unknown; result?: { isError?: unknown } };
  if (r.error !== undefined && r.error !== null) return 'failed';
  if (r.result && typeof r.result === 'object' && r.result.isError) return 'failed';
  return 'success';
}

/**
 * Steps 12–17: build the redacted `mcp.tool.call` audit event for a handled
 * data-plane request and append it under the effective retention policy. An append
 * failure is recorded as a server diagnostic and never propagates — auditing must
 * never fail the request. A legacy principal with no resolved subject gets a
 * synthesized service actor so the (required) actor is always present.
 *
 * The event names the bound record as `projectId` — the member's own id when
 * a member was bound.
 */
export function auditToolCall(
  cfg: HostConfig,
  principal: Principal,
  binding: Pick<ProjectBinding, 'projectId'>,
  body: unknown,
  outcome: AuditOutcome,
): void {
  const projectId = binding.projectId;
  const target = mcpToolTarget(body);
  if (!target) return; // no dispatchable tool/method → nothing to audit
  const actor: PrincipalSubject = principal.subject ?? {
    userId: `token:${principal.tokenId}`,
    kind: 'service',
    issuer: 'local',
  };
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level: 'info',
    category: 'mcp',
    action: 'mcp.tool.call',
    outcome,
    actor,
    tokenId: principal.tokenId,
    projectId,
    target,
  };
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (e) {
    console.error(
      `[sdd_host] audit append failed for ${event.action} (target=${target}): ` +
        (e instanceof Error ? e.message : String(e)),
    );
  }
}

// ── Data-plane project-lifecycle + surface-exchange dispatch (steps 10–28) ───

/** The six execute-primary project-lifecycle tools (initialize, clone, lock, approval status, await approval, withdraw request) the data plane handles
 *  directly, bypassing the scoped sdd_* MCP server. Every other tool falls
 *  through to it. */
const PROJECT_LIFECYCLE_TOOLS = new Set<string>([
  'sdd_host_initialize_project',
  'sdd_host_clone_project',
  'sdd_host_lock_project',
  'sdd_host_get_approval_status',
  'sdd_host_await_approval',
  'sdd_host_withdraw_request',
]);

/** The three approval tools: on the hosted data plane an agent's sdd_lock is the hosted lock (an action,
 *  refused until the design is approved on its review page), its sdd_await_review waits until the lock may
 *  run and its sdd_review records an agent reviewer's verdict, so an agent uses the same tools everywhere. */
const REVIEW_TOOLS = new Set<string>([
  'sdd_lock',
  'sdd_review',
  'sdd_await_review',
]);

/** The four hosted landscape tools the data plane handles directly, routing
 *  them to the surface exchange orchestrator with currentProjectId = the BOUND
 *  project (never a project id taken from the tool arguments). */
const LANDSCAPE_DISCOVERY_TOOLS = new Set<string>([
  'sdd_landscape_list_reachable_projects',
  'sdd_landscape_list_reachable_project_interfaces',
  'sdd_landscape_list_visible_surfaces',
  'sdd_landscape_get_project_surface',
]);

/** The seven hosted project-ops tools the data plane handles directly, routing
 *  them to the project ops orchestrator — ALWAYS bound to THE one authorized
 *  project (instance-level operations are deliberately absent from the data
 *  plane). Each is permission-rules-gated upstream by its owning orchestrator:
 *  sdd_host_pack_impact is a READ there (project:read — it measures and writes
 *  nothing), so it is absent from MUTATING_HOST_TOOLS and wakes no channel. */
const PROJECT_OPS_TOOLS = new Set<string>([
  'sdd_host_pack_list',
  'sdd_host_pack_install',
  'sdd_host_pack_impact',
  'sdd_host_policy_evaluate',
  'sdd_host_policy_reconcile',
  'sdd_host_produce',
  'sdd_host_commit_project',
]);

/** The two spec-tree transfer tools, dispatched like the project-ops tools on
 *  the BOUND record's tree (a member's own tree when a member is bound). */
const TREE_TRANSFER_TOOLS = new Set<string>([
  'sdd_host_export_tree',
  'sdd_host_import_tree',
]);

/** The six stage tools the hosting data plane serves on the BOUND record's stage store: the
 *  agent's sdd_promote_stage and the human's sdd_host_promote_stage (one arm), the listing, the
 *  prune, and the export and import of one version's bundle file. On the local development server
 *  they fall through to the scoped server, which runs them as the local CLI does. */
const STAGE_TOOLS = new Set<string>([
  'sdd_promote_stage',
  'sdd_host_promote_stage',
  'sdd_stage_versions',
  'sdd_host_stage_prune',
  'sdd_host_stage_export',
  'sdd_host_stage_import',
]);

/** The two dev history tools the hosting data plane serves on the BOUND record: sdd_checkpoint
 *  (take, list or remove a checkpoint in the record's checkpoint store, outside its tree) and
 *  sdd_reset_dev (dev, and its family's, reset to a checkpoint or a released version). Each is
 *  gated by the project lifecycle (project:read to list, project:write to take, remove or reset,
 *  and the family's members by the naming rule). On the local development server they fall
 *  through to the scoped server, which runs them as the local CLI does. */
const DEV_HISTORY_TOOLS = new Set<string>([
  'sdd_checkpoint',
  'sdd_reset_dev',
]);

/** The RECORD-level hosted tools: they act on the hosted project RECORD (or its
 *  repository), or answer for that project's relations to other projects. Since
 *  stage 7 a credential bound to a member reaches the member's OWN record-level
 *  tools — within the member only, never its parent's. */
const PROJECT_RECORD_TOOLS = new Set<string>([
  'sdd_host_initialize_project',
  'sdd_host_clone_project',
  'sdd_host_get_approval_status',
  'sdd_host_await_approval',
  'sdd_host_withdraw_request',
  'sdd_await_review',
  // The stage store is the record's, outside its tree.
  ...STAGE_TOOLS,
  // The checkpoint store is the record's too, and a checkpoint and a reset act on the record's family, as a promotion does.
  ...DEV_HISTORY_TOOLS,
  ...PROJECT_OPS_TOOLS,
  ...LANDSCAPE_DISCOVERY_TOOLS,
]);

/** The MCP tool-result envelope — the exact shape the scoped sdd_* server returns:
 *  text content, optionally flagged as an error. */
interface McpToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

/** The fields the data plane reads off a JSON-RPC request to route a `tools/call`. */
interface JsonRpcRequest {
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
}

/** Every dispatchable JSON-RPC request (an object carrying a `method`) in a body,
 *  unwrapping a batch array. */
function jsonRpcRequests(body: unknown): JsonRpcRequest[] {
  const arr = Array.isArray(body) ? body : [body];
  return arr.filter((m): m is JsonRpcRequest => !!m && typeof m === 'object' && 'method' in m);
}

/** The single dispatchable JSON-RPC request in a body (unwrapping a batch array),
 *  or undefined when the body carries none. Callers that gate/audit on this MUST
 *  first reject multi-request batches (see handleMcpRequest) — the transport
 *  dispatches EVERY message, so a second request would ride past a gate that
 *  inspected only this one. */
/** sdd_host_clone_project's arguments as a ProjectCloneRequest: sourceProjectId, id, ownerUnitId, depth and language, nothing else. */
function cloneRequestOf(args: Record<string, unknown>): ProjectCloneRequest {
  const request: ProjectCloneRequest = {
    sourceProjectId: String(args.sourceProjectId ?? ''),
    id: String(args.id ?? ''),
    ownerUnitId: String(args.ownerUnitId ?? ''),
  };
  if (typeof args.depth === 'string') request.depth = args.depth as ProjectCloneRequest['depth'] & string;
  if (typeof args.language === 'string') request.language = args.language;
  return request;
}

function jsonRpcRequest(body: unknown): JsonRpcRequest | undefined {
  return jsonRpcRequests(body)[0];
}

/** Shape a caught error into an `isError` MCP tool result carrying a clear message
 *  (UnauthenticatedError / ForbiddenError / not-found all read clearly) — never a
 *  stack trace. */
function toolErrorResult(err: unknown): McpToolResult {
  const result: McpToolResult = {
    content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
    isError: true,
  };
  // A failed import's CommitFailure carries its cause and leftovers as data
  // beside the text, so a client reads them without parsing the message.
  const commitFailure = commitFailureContent(err);
  if (commitFailure) result.structuredContent = commitFailure;
  return result;
}

// ── Granular data-plane permission gate (step 25–27 of handleRequest) ────────
//
// On the ordinary sdd_* dispatch path (the project-lifecycle / landscape branch is
// already gated by its orchestrator), classify the tool and require the
// principal's grant FOR THE BOUND PROJECT to carry the matching data-plane
// permission before it reaches the scoped MCP server.

/** Write tools mutate the spec tree; their names carry one of these prefixes.
 *  A rename tool added later is a write by this prefix, not by a hand-kept
 *  name list — see step 48 of handleRequest. */
const WRITE_TOOL_PREFIXES = [
  'sdd_add_',
  'sdd_update_',
  'sdd_delete_',
  'sdd_write_',
  'sdd_define_',
  'sdd_set_',
  // The project configuration tools: rules, the debt register and the project's own settings.
  'sdd_carry_',
  'sdd_configure_',
  'sdd_initialize_',
  'sdd_externalize_',
  'sdd_internalize_',
  'sdd_move_',
  'sdd_rename_',
  // sdd_derive_params writes contracts across subsystems when asked to adopt: a project-wide write.
  'sdd_derive_',
  // sdd_pin_externals writes the inputs lock and snapshots of the bound tree.
  'sdd_pin_',
  // sdd_remove_external takes an external's declaration and its pin out.
  'sdd_remove_',
  // The stage-6 family migrations (sdd_attach_member, sdd_detach_member,
  // sdd_adopt_member; the sdd_rename_ and sdd_internalize_/sdd_externalize_
  // prefixes cover the rest). A dryRun call is still a write: a tool's class
  // is its name's, never its arguments'.
  'sdd_attach_',
  'sdd_detach_',
  'sdd_adopt_',
  // Stage 8: a part made a project in place, and back.
  'sdd_promote_',
  'sdd_demote_',
];

/**
 * The SUBSYSTEM-SCOPED writes, listed one by one: every file each changes is a
 * spec written through the core's spec writers, which judge each spec against
 * the request's write reach. Such a write is admitted with write on some
 * subsystem of the bound project even without project-wide write; every other
 * write needs the project rung (fail closed).
 */
const SUBSYSTEM_SCOPED_WRITE_TOOLS = new Set<string>([
  'sdd_add_subsystem',
  'sdd_add_component',
  'sdd_add_type',
  'sdd_define_interface',
  'sdd_write_narrative',
  'sdd_set_endpoints',
  'sdd_set_public_interfaces',
  'sdd_update_spec',
  'sdd_delete_spec',
  'sdd_rename_component',
  'sdd_rename_method',
  'sdd_rename_type',
  'sdd_rename_field',
  'sdd_rename_spec',
  'sdd_move_spec',
  'sdd_move_methods',
]);

/** Whether a write tool is subsystem-scoped (see SUBSYSTEM_SCOPED_WRITE_TOOLS). */
function isSubsystemScopedWrite(toolName: string): boolean {
  return SUBSYSTEM_SCOPED_WRITE_TOOLS.has(toolName);
}

/** Read tools only inspect the tree; their names carry one of these prefixes
 *  (sdd_get_status is a read). */
const READ_TOOL_PREFIXES = ['sdd_get_', 'sdd_validate_'];

/** Read tools whose names carry no read prefix, listed one by one so the
 *  fail-closed default stays in force for every other name. */
const READ_TOOL_NAMES = new Set<string>([
  'listAgents',
  'getAgent',
  'listDomains',
  'validateTopology',
  'getProjectConfig',
  // The flow explanation: a read of the derived networking (sdd_get_network_flows reads by prefix).
  'sdd_explain_flow',
  // Who consumes this project, and its public-surface changelog: reads of the bound tree (a hosted request may not search folders).
  'sdd_list_consumers',
  // Where an element is designed and who uses it: reads of the bound tree and its code.
  'sdd_search_specs',
  'sdd_find_references',
  'sdd_surface_diff',
  // Lists the declared practices and picks this session's own: it writes no spec
  // and no configuration, only the per-server session store.
  'sdd_use_practices',
  // The origin diff: a read of the bound clone; its source is reached only through the
  // request's hosted record lookup, which gates that record's own project:read.
  'sdd_origin_diff',
  // Every stage with the version it holds: a read of the bound record's stage store.
  'sdd_stage_versions',
]);

/**
 * The data-plane capability a tool requires: `project:read` for a read tool (a
 * name starting with sdd_get_ / sdd_validate_, or one of READ_TOOL_NAMES),
 * otherwise `project:write`.
 *
 * FAIL CLOSED: a read is ONLY an explicit read prefix or name. Every write —
 * whether it carries one of the known write prefixes or is unrecognized or
 * newly added — is treated as a write, so a novel tool (including a future
 * rename tool, covered by the sdd_rename_ prefix) can never slip past on
 * read-level permission by name alone.
 */
export function requiredDataPlaneCapability(toolName: string): 'project:read' | 'project:write' {
  if (READ_TOOL_NAMES.has(toolName) || READ_TOOL_PREFIXES.some((p) => toolName.startsWith(p))) return 'project:read';
  return 'project:write';
}

/** Where a hosted tool acts: on the bound spec TREE, or on the hosted project
 *  RECORD, its repository, or its relations to other projects. */
export type ToolScope = 'tree' | 'record';

/** The TREE-scoped hosted tools the data plane dispatches itself. */
const TREE_SCOPED_HOST_TOOLS = new Set<string>([
  'sdd_host_lock_project',
  'sdd_lock',
  'sdd_review', // records an agent review on the bound record's design
  ...TREE_TRANSFER_TOOLS,
]);

/**
 * The scope a tool declares, or undefined when it declares none. Every ordinary
 * sdd_* tool the scoped server serves — each explicit read (by prefix or by
 * name) and each explicit write (by prefix — the sdd_rename_ tools among
 * them) — acts on the bound tree; the hosted tools are declared one by one.
 */
export function toolScope(toolName: string): ToolScope | undefined {
  if (PROJECT_RECORD_TOOLS.has(toolName)) return 'record';
  if (TREE_SCOPED_HOST_TOOLS.has(toolName)) return 'tree';
  if (
    READ_TOOL_NAMES.has(toolName) ||
    READ_TOOL_PREFIXES.some((p) => toolName.startsWith(p)) ||
    WRITE_TOOL_PREFIXES.some((p) => toolName.startsWith(p))
  ) {
    return 'tree';
  }
  return undefined;
}

/**
 * Whether a tool is classified on purpose — it declares its scope, which also
 * makes it an explicit read, an explicit write, or a hosted tool the data plane
 * dispatches itself — rather than leaning on a fail-closed default. The
 * defaults are safety nets, not classifications: a tool the server advertises
 * must never depend on them.
 */
export function isExplicitlyClassifiedTool(toolName: string): boolean {
  return toolScope(toolName) !== undefined;
}

/** Lifecycle/ops tools whose SUCCESS changes state other live views are
 *  showing (project status, placements, packs) — not the read-shaped ones
 *  (get_approval_status, landscape discovery) and not the external-side-effect
 *  ones (produce, commit — the spec tree itself is unchanged). */
const MUTATING_HOST_TOOLS = new Set([
  'sdd_host_initialize_project',
  'sdd_host_clone_project', // a new project, or a pending request
  'sdd_host_lock_project',
  'sdd_lock', // a lock executes or requests the hosted lock
  'sdd_await_review',
  'sdd_host_await_approval', // a decided approval may have executed the action
  'sdd_host_withdraw_request', // a withdrawn request leaves the pending lists
  'sdd_host_policy_reconcile',
  'sdd_host_import_tree', // replaces the whole spec tree — every open view is stale
  'sdd_host_promote_stage', // a stage holds a new version
  'sdd_host_stage_prune',
  'sdd_host_stage_import', // a version is back in the stage store
  'sdd_reset_dev', // dev's design replaced, the family's with it — every open view is stale
]);

/**
 * The realtime channels a SUCCESSFUL data-plane tool call invalidates: a spec-
 * mutating sdd_* write wakes the bound project's channel (open canvases refetch
 * through their own scoped REST reads — the event carries no data, so
 * authorization stays at the read); a mutating lifecycle tool also wakes the
 * projects list. Publishing is an OPTIMIZATION, so unlike the permission gate
 * (which fails closed to write) an unknown tool publishes nothing.
 */
export function mcpChangeChannels(body: unknown, projectId: string, response: unknown): string[] {
  if (deriveMcpOutcome(response) !== 'success') return [];
  const msg = jsonRpcRequest(body);
  if (!msg || msg.method !== 'tools/call') return [];
  const name = msg.params?.name;
  if (typeof name !== 'string') return [];
  if (WRITE_TOOL_PREFIXES.some((p) => name.startsWith(p))) return [`project:${projectId}`];
  if (MUTATING_HOST_TOOLS.has(name)) return [`project:${projectId}`, 'projects'];
  // A checkpoint taken or removed changes what an open Stages tab lists; the projects list is unchanged and a list reads only.
  if (name === 'sdd_checkpoint') {
    const action = (msg.params?.arguments as { action?: unknown } | undefined)?.action;
    return action === 'take' || action === 'remove' ? [`project:${projectId}`] : [];
  }
  return [];
}

/**
 * Enforce the granular data-plane permission for an ordinary sdd_* `tools/call`.
 * Returns an `isError` tool-result response to send (and NOT dispatch) when the
 * caller lacks the needed capability over the BOUND project, or undefined to let
 * the call proceed. A non-`tools/call` message (initialize, tools/list) or a call
 * with no tool name is never gated — those do not mutate project state.
 *
 * This resolves through permission rules over the bound project, so a
 * token always acts as its owner's LIVE permission: the token's `projects`
 * narrowing (enforced separately at resolveProjectRoot) bounds WHICH projects it
 * may name, and this gate decides what it may DO there.
 */
function dataPlanePermissionError(
  cfg: HostConfig,
  principal: Principal,
  projectId: string,
  body: unknown,
  reach: FamilyReach,
): { jsonrpc: '2.0'; id: unknown; result: McpToolResult } | undefined {
  const msg = jsonRpcRequest(body);
  if (!msg || msg.method !== 'tools/call') return undefined;
  const name = msg.params?.name;
  if (typeof name !== 'string' || name.length === 0) return undefined;

  // Step 17: the project rung.
  const needed = requiredDataPlaneCapability(name);
  const decided = authorize(cfg.dataDir, principal, needed, 'project', projectId);
  // Step 18: the project rung's yes admits; a subsystem-scoped write is also
  // admitted when the principal may write some subsystem of the bound record —
  // where its specs land is then judged spec by spec by the core's writers.
  if (decided.value === 'yes') return undefined;
  if (needed === 'project:write' && isSubsystemScopedWrite(name)
    && reach.subsystems.some((s) => s.projectId === projectId && s.permission.value === 'yes')) {
    return undefined;
  }

  // Step 19. A write held only as `approval` is not a refusal of the person but of
  // the write: say that it is no yes, and what lets them write (and run the lock).
  const text = decided.value === 'approval' && needed === 'project:write'
    ? `Forbidden — permission ${needed} required for ${name}: you hold \`approval\` here, which is no yes: it neither writes nor runs the lock `
      + `(sdd_host_lock_project); \`project:write = yes\` lets you write (decided at ${describeDecision(decided)})`
    : `Forbidden — permission ${needed} required for ${name}, decided at ${describeDecision(decided)}`;
  return {
    jsonrpc: '2.0',
    id: msg.id ?? null,
    result: {
      content: [{ type: 'text', text }],
      isError: true,
    },
  };
}

/**
 * Steps 10–24: when the message is a `tools/call` for one of the five execute-primary
 * project-lifecycle tools or one of the hosted landscape discovery tools, dispatch it to
 * the matching orchestrator — re-authenticating the RAW bearer credential (the
 * orchestrators are the single auth authority) — and shape the outcome into the standard
 * JSON-RPC tool-result envelope. Returns the full JSON-RPC response to send, or undefined
 * when the call is neither (the caller then falls through to the scoped sdd_* MCP server —
 * step 25).
 *
 * Project lock and promotion, and BOTH landscape discovery workflows, are ALWAYS scoped to
 * the already-bound project id as their current project; a project id supplied in the tool
 * arguments is deliberately IGNORED for those, so a caller can never act as, or read the
 * neighbourhood of, a project it is not scoped to. Initialization carries the (new) project
 * as its decoded ProjectInitRequest arguments, and interface discovery reads its TARGET
 * project (the neighbour to inspect, still gated by reachability) from arguments.projectId.
 *
 * Every one of them acts on the bound RECORD — a member's own record when a
 * member is bound (the documented widening within the member only).
 */
export async function dispatchProjectLifecycleTool(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  body: unknown,
): Promise<{ jsonrpc: '2.0'; id: unknown; result: McpToolResult } | undefined> {
  const msg = jsonRpcRequest(body);
  if (!msg || msg.method !== 'tools/call') return undefined;
  const name = msg.params?.name;
  if (
    typeof name !== 'string' ||
    !(
      PROJECT_LIFECYCLE_TOOLS.has(name) ||
      REVIEW_TOOLS.has(name) ||
      LANDSCAPE_DISCOVERY_TOOLS.has(name) ||
      PROJECT_OPS_TOOLS.has(name) ||
      TREE_TRANSFER_TOOLS.has(name) ||
      // On the local development server the stage and dev history tools fall through to the scoped server.
      ((STAGE_TOOLS.has(name) || DEV_HISTORY_TOOLS.has(name)) && cfg.devMode !== true)
    )
  ) {
    return undefined;
  }

  const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
  const id = msg.id ?? null;
  let result: McpToolResult;
  try {
    let value: unknown;
    switch (name) {
      case 'sdd_host_initialize_project':
        value = initializeProject(cfg, credential, args as unknown as ProjectInitRequest);
        break;
      case 'sdd_host_clone_project':
        // Step 43: the SOURCE record from arguments, gated by the caller's own
        // project:read over it; the bound record plays no part.
        value = cloneProject(cfg, credential, cloneRequestOf(args));
        break;
      case 'sdd_host_lock_project':
        // The BOUND record (args ignored): a member's own lock, review page
        // and status when a member is bound. It is the remote CLI's human lock, which approves
        // the design as it stands: refused on the local development server (its /mcp serves AI
        // tools; the human locks through the page's review-bound Lock or the CLI) and for a web
        // page session anywhere (a page locks through its review page, bound to the review shown).
        if (cfg.devMode === true) {
          throw new ForbiddenError('sdd_host_lock_project is the remote CLI\'s lock and is not served by the local development server: lock with the dev page\'s Lock, which locks the design its review shows, or run `wairon lock` in the project folder');
        }
        if (credential !== null && credential.startsWith(WEB_SESSION_PREFIX)) {
          throw new ForbiddenError('a web page session does not lock through sdd_host_lock_project: lock from the project\'s review page, which binds the lock to the review it shows');
        }
        value = lockProject(cfg, credential, projectId);
        break;
      case 'sdd_lock':
        // The agent's lock on the BOUND record: its label (the one it names, else agent token
        // <id>, or agent without a token) runs it, and it is refused naming what is missing until the design is approved
        // as the project's settings require. sdd_host_lock_project above is the human CLI's
        // remote `wairon lock`: a credential holding approval:decide approves as it locks.
        value = lockProject(cfg, credential, projectId, typeof args.agent === 'string' ? args.agent : '');
        break;
      case 'sdd_review':
        // An agent reviewer's report on the BOUND record's design as it stands: no verdict (the core
        // derives it against the review gate), no label and no session, so the lifecycle takes both
        // from the caller's token (the hosted data plane carries no MCP client name); refused
        // with AGENT_REVIEW_NOT_ENABLED when the hosted settings ask for no agent review.
        // Step 44: the report read through ReviewReport.fromInput (a malformed one refused, naming the
        // field; a finding carrying a ruling refused with REVIEW_RULING_SENT).
        // Step 68: answered as the review's summary, without the per-spec digests the store keeps,
        // with the gate it was judged against and the 1-based numbers of the findings that block.
        {
          const recorded = recordAgentReview(
            cfg,
            credential,
            projectId,
            hostCore.reviewReportFromInput(args.report),
            '',
            '',
          );
          value = {
            ...hostCore.summarizeReview(recorded.review),
            gate: recorded.gate,
            blocking: (recorded.review.report ? hostCore.blockingFindings(recorded.review.report, recorded.gate) : []).map((i) => i + 1),
          };
        }
        break;
      case 'sdd_await_review':
        // Waits until the lock may run for the BOUND record's design as it stands, or the timeout
        // elapses; the readiness names what is still missing. A wait that ran out unready answers the
        // readiness with the next step beside it, as the local tool does. Each review is its summary,
        // without the per-spec digests the store keeps.
        {
          const waited = Number(args.timeoutSeconds ?? 300);
          const ready = await readiness(cfg, credential, projectId, undefined, waited);
          const { approval, agentReview, lastAgentReview, ...rest } = ready;
          value = {
            ...rest,
            approval: approval && hostCore.summarizeReview(approval),
            agentReview: agentReview && hostCore.summarizeReview(agentReview),
            ...(lastAgentReview ? { lastAgentReview: hostCore.summarizeReview(lastAgentReview) } : {}),
            ...(waitEndedUnready(ready, waited) ? { message: cfg.devMode === true ? DEV_WAIT_ENDED : HOSTED_WAIT_ENDED } : {}),
          };
        }
        break;
      case 'sdd_host_await_approval':
        // Long-poll for a decision on the caller's own approval request.
        value = await awaitApproval(
          cfg,
          credential,
          String(args.requestId ?? ''),
          Number(args.timeoutSeconds ?? 0),
        );
        break;
      case 'sdd_host_withdraw_request':
        // The requester withdraws their own pending request; the orchestrator
        // refuses anyone else. The reason is optional.
        value = withdrawRequest(
          cfg,
          credential,
          String(args.requestId ?? ''),
          typeof args.reason === 'string' && args.reason ? args.reason : undefined,
        );
        break;
      case 'sdd_landscape_list_reachable_projects':
        // currentProjectId = the BOUND project; never taken from arguments.
        value = listReachableProjectsForMcp(cfg, credential, projectId);
        break;
      case 'sdd_landscape_list_reachable_project_interfaces':
        // currentProjectId = the BOUND project; targetProjectId from arguments.projectId.
        value = listReachableProjectInterfacesForMcp(
          cfg,
          credential,
          projectId,
          String(args.projectId ?? ''),
        );
        break;
      case 'sdd_landscape_list_visible_surfaces':
        // The visibility-resolved discovery catalog for the BOUND project.
        value = listVisibleSurfaces(cfg, credential, projectId);
        break;
      case 'sdd_landscape_get_project_surface':
        // Contract-grade surface fetch: currentProjectId = the BOUND project;
        // targetProjectId from arguments.projectId. Visibility-gated.
        value = getProjectSurfaceForMcp(cfg, credential, projectId, String(args.projectId ?? ''));
        break;
      // ── Hosted project ops — always the BOUND project (no project argument
      // exists on the data plane); permission-rules-gated by the owning orchestrators.
      case 'sdd_host_pack_list':
        value = projectops.listProjectPacks(cfg, credential, projectId);
        break;
      case 'sdd_host_pack_install':
        value = projectops.installProjectPack(
          cfg,
          credential,
          projectId,
          String(args.name ?? ''),
          String(args.content ?? ''),
        );
        break;
      case 'sdd_host_pack_impact':
        // The per-project pack impact preview: name, and the declarative content
        // when installing, from arguments; writes nothing (project:read upstream).
        // sdd_host_pack_install itself stays an unattended write that says it applied.
        value = projectops.previewProjectPack(
          cfg,
          credential,
          projectId,
          String(args.name ?? ''),
          typeof args.content === 'string' ? args.content : undefined,
        );
        break;
      case 'sdd_host_policy_evaluate':
        value = projectops.evaluateProjectPolicy(cfg, credential, projectId);
        break;
      case 'sdd_host_policy_reconcile':
        value = projectops.reconcileProjectPolicy(cfg, credential, projectId);
        break;
      case 'sdd_host_produce':
        await projectops.produceProducer(cfg, credential, projectId, String(args.target ?? ''));
        value = { ok: true };
        break;
      case 'sdd_host_commit_project':
        value = projectops.commitProject(
          cfg,
          credential,
          projectId,
          typeof args.subsystem === 'string' && args.subsystem ? args.subsystem : undefined,
          typeof args.message === 'string' && args.message ? args.message : undefined,
        );
        break;
      case 'sdd_host_export_tree':
        // Step 35: the BOUND record's tree, delivered as the `delivery` argument
        // asks: inline as base64, or a single-use download link; unset, inline up
        // to the inline limit and a link above it, the answer naming which and why.
        value = projectops.deliverProjectTree(
          cfg,
          credential,
          projectId,
          args.allowPartial === true,
          args.delivery === 'inline' || args.delivery === 'link' ? args.delivery : undefined,
        );
        break;
      case 'sdd_host_import_tree':
        // Step 37: does the call carry the archive inline? An archiveBase64 that
        // is present but no string is a malformed call, never a request for a link.
        if (args.archiveBase64 !== undefined && typeof args.archiveBase64 !== 'string') {
          throw new Error('archiveBase64 must be a base64 string — omit it to be handed an upload link instead');
        }
        if (typeof args.archiveBase64 === 'string') {
          // Step 38: TREE-scoped like export. The base64 argument is decoded here
          // (a transport concern); the orchestrator takes bytes and always refuses
          // executable entries.
          value = projectops.importProjectTree(
            cfg,
            credential,
            projectId,
            Buffer.from(args.archiveBase64, 'base64'),
            args.replaceExisting === true,
          );
        } else {
          // Step 40: no archive in the call — a single-use upload link for the BOUND record instead.
          value = projectops.openTreeUpload(cfg, credential, projectId, args.replaceExisting === true);
        }
        break;
      case 'sdd_promote_stage':
      case 'sdd_host_promote_stage':
        // Step 48: the BOUND record's stage. sdd_promote_stage is the agent's tool: its label is the
        // one the call names, else the caller's token, and it always counts as an agent's.
        // sdd_host_promote_stage is the human CLI's attached `wairon promote` (and a CI job's) and
        // passes no agent, so a credential holding approval:decide promotes as the human approver.
        value = promoteStage(
          cfg,
          credential,
          projectId,
          String(args.stage ?? ''),
          typeof args.version === 'number' ? args.version : undefined,
          args.dryRun === true,
          typeof args.reason === 'string' && args.reason ? args.reason : undefined,
          name === 'sdd_promote_stage' ? (typeof args.agent === 'string' ? args.agent : '') : undefined,
        );
        break;
      case 'sdd_stage_versions':
        // Step 50: every stage of the BOUND record with what its stage store holds.
        value = { stages: stageVersions(cfg, credential, projectId) };
        break;
      case 'sdd_host_stage_prune':
        // Step 52: the BOUND record's stage folder, the stage and the numbers from arguments.
        value = { removed: pruneStage(cfg, credential, projectId, String(args.stage ?? ''), numbersOf(args.numbers)) };
        break;
      case 'sdd_host_stage_export':
        // Step 54: one version of the BOUND record's stage as its bundle file, delivered as the
        // `delivery` argument and its size decide (project:read resolved there).
        value = projectops.deliverStageVersion(
          cfg,
          credential,
          projectId,
          String(args.stage ?? ''),
          numberOf(args.number),
          args.delivery === 'inline' || args.delivery === 'link' ? args.delivery : undefined,
        );
        break;
      case 'sdd_host_stage_import':
        // Step 56: does the call carry the bundle inline? A bundleBase64 that is present but no
        // string is a malformed call, never a request for a link.
        if (args.bundleBase64 !== undefined && typeof args.bundleBase64 !== 'string') {
          throw new Error('bundleBase64 must be a base64 string — omit it to be handed an upload link instead');
        }
        if (typeof args.bundleBase64 === 'string') {
          // Step 57: the decoded bundle into the BOUND record's stage store (stage:promote resolved there).
          value = importStageVersion(cfg, credential, projectId, new Uint8Array(Buffer.from(args.bundleBase64, 'base64')));
        } else {
          // Step 59: no bundle in the call — a single-use stage upload link for the BOUND record instead.
          value = projectops.openStageUpload(cfg, credential, projectId);
        }
        break;
      case 'sdd_checkpoint':
        // Step 61: take, list or remove a checkpoint of the BOUND record's dev; the permissions (project:read
        // to list, project:write to take or remove, project:read over each family member to take) are
        // resolved there.
        value = checkpoint(
          cfg,
          credential,
          projectId,
          checkpointActionOf(args.action),
          typeof args.name === 'string' && args.name !== '' ? args.name : undefined,
          args.keep === true,
          typeof args.agent === 'string' ? args.agent : undefined,
        );
        break;
      case 'sdd_reset_dev':
        // Step 63: reset the BOUND record's dev, and its family's, or answer the dry run; project:write over
        // the record and each family member is resolved there.
        value = resetDev(
          cfg,
          credential,
          projectId,
          String(args.source ?? ''),
          args.discard === true,
          args.dryRun === true,
          typeof args.agent === 'string' ? args.agent : undefined,
        );
        break;
      default: // 'sdd_host_get_approval_status'
        value = getApprovalStatus(cfg, credential, String(args.requestId ?? ''));
        break;
    }
    result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
  } catch (err) {
    result = toolErrorResult(err);
  }
  return { jsonrpc: '2.0', id, result };
}

/**
 * What a hosted sdd_await_review that ran out unready tells the agent, as the local timeout answer
 * does (mcp_orchestrator awaitReview), worded for the hosted server: the wait is bounded so a session
 * nobody watches is never stuck, and the next step is the human's.
 */
const HOSTED_WAIT_ENDED = 'Not approved yet: the wait ended unapproved, which is a normal outcome — it is bounded (at most 300 seconds on a hosted project) so this session is never stuck. '
  + "Now make sure the human has your summary — what changed and what to look at — and that an approver approves it on the project's review page (`missing` names each piece still owed), then end your turn. "
  + 'When they say it is approved, call sdd_lock. To keep waiting while they review, call sdd_await_review again.';

/** The same answer on the local development server, in its local wording: the human approves on the dev page or with `wairon review approve`. */
const DEV_WAIT_ENDED = 'Not approved yet: the wait ended unapproved, which is a normal outcome — it is bounded (at most 300 seconds) so this session is never stuck. '
  + 'Now make sure the human has your summary — what changed and what to look at — and that they approve it on the dev page or with `wairon review approve` (`missing` names each piece still owed), then end your turn. '
  + 'When they say it is approved, call sdd_lock. To keep waiting while they review, call sdd_await_review again.';

/** Whether a hosted wait ran (a timeout above 0) and ended unready, other than on a stopped review series (answered at once: the human decides). */
function waitEndedUnready(readiness: LockReadiness, waited: number): boolean {
  return !readiness.ready && waited > 0 && !seriesStoppedOnChanges(readiness);
}

/** The action sdd_checkpoint names: take, list or remove; anything else, or none, is a malformed call. */
function checkpointActionOf(value: unknown): CheckpointAction {
  if (value === 'take' || value === 'list' || value === 'remove') return value;
  throw new Error('action must be take, list or remove');
}

/** The version number an export names: a whole number (anything else is a malformed call). */
function numberOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error('number must be a whole version number');
  return value;
}

/** The version numbers a prune names: whole numbers only (anything else is a malformed call). */
function numbersOf(value: unknown): number[] {
  if (!Array.isArray(value) || value.some((n) => typeof n !== 'number' || !Number.isInteger(n))) {
    throw new Error('numbers must be a list of whole version numbers');
  }
  return value as number[];
}

/** Authenticate → resolve+bind project scope → dispatch the sdd_* call.
 *
 * The `credential` argument is the auth bridge: http.ts passes
 * `bearerToken(req) ?? sessionCookieValue(req)` so a browser web session drives
 * /mcp (spec authoring) with no bearer. When omitted, the credential is the bearer
 * token exactly as before (unchanged for every existing caller). A ws_-prefixed
 * session id resolves through the session bridge; anything else resolves as a
 * stored bearer token (the master credential is deliberately NOT accepted here). */
export async function handleMcpRequest(
  cfg: HostConfig,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  credential?: string | null,
): Promise<void> {
  const cred = credential !== undefined ? credential : bearerToken(req);
  let principal: Principal;
  if (cfg.authEnabled) {
    principal =
      cred && cred.startsWith(WEB_SESSION_PREFIX)
        ? authenticateSession(cfg.dataDir, cred)
        : authenticate(cfg.dataDir, cred);
    if (!principal.authenticated) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
  } else {
    // Trusted-network mode (auth disabled): no credential required, but a project
    // must still be named. The anonymous principal is an instance-admin, so it
    // holds the permission-rules bypass — satisfying the data-plane gate below exactly as
    // the master credential does.
    principal = {
      tokenId: 'anonymous',
      role: 'admin',
      projects: ['*'],
      authenticated: true,
      permissionSubject: { subjectId: 'anonymous', roleBindings: [], instanceAdmin: true },
    };
  }

  // Steps 6-8: a member-qualified selector ('projectId::alias') names no record: refuse it
  // before any lookup, so nothing leaks.
  const selector = projectSelector(req);
  if (selector && selector.includes('::')) {
    sendJson(res, 400, { error: 'a member is a record of its own - name it by its project record id' });
    return;
  }
  // Step 9: resolve the authorized binding to a hosted RECORD — a member is a
  // record of its own; a narrowing entry naming a project covers its members.
  const binding = resolveProjectBinding(cfg.dataDir, principal, selector);
  if (!binding) {
    // A narrowed key naming a project outside its narrowing is told so; the sentence reads the same whether or not that project exists.
    const note = selector ? narrowingNote(cfg.dataDir, principal, selector) : undefined;
    sendJson(res, 403, { error: note ? `project not authorized, unknown, or not specified. ${note}` : 'project not authorized, unknown, or not specified' });
    return;
  }

  // A JSON-RPC BATCH would let a second, unchecked request ride past the gates
  // below: the permission gate, project-lifecycle dispatch, and audit each inspect a
  // SINGLE message, but the transport dispatches every message in a batch array.
  // A read-only (mcp:read) token could smuggle a write tool as the second element
  // — unauthorized AND unaudited. The hosted data plane authorizes and audits
  // exactly one tool call per request, so refuse multi-request bodies outright.
  if (jsonRpcRequests(body).length > 1) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32600,
        message: 'Batched JSON-RPC requests are not supported on the data plane; send one tool call per request.',
      },
    });
    return;
  }

  // Steps 9-12: bind the root together with the request's reach into its family.
  const reach = familyReachOf(cfg, principal, binding);

  await runWithProjectBinding(binding.rootPath, reach, async () => {
    // The bound record — permissions, audit and record-level tools anchor here.
    const projectId = binding.projectId;

    // Step 13: family upkeep before the tool — a family migration a crash left
    // unfinished is rolled back and audited (never fails the request).
    recoverBoundFamily(cfg, principal, binding);

    // Steps 14–15: the execute-primary project-lifecycle tools, the hosted
    // landscape discovery tools and the project-ops tools are handled here,
    // bypassing the scoped sdd_* MCP server, on the BOUND record. The response
    // still flows through the SAME best-effort audit path (auditToolCall).
    const dispatchedResponse = await dispatchProjectLifecycleTool(cfg, cred, projectId, body);
    if (dispatchedResponse !== undefined) {
      sendJson(res, 200, dispatchedResponse);
      auditToolCall(cfg, principal, binding, body, deriveMcpOutcome(dispatchedResponse));
      // Realtime: nudge the channels a successful lifecycle mutation touched.
      for (const ch of mcpChangeChannels(body, projectId, dispatchedResponse)) publishChange(ch);
      return;
    }

    // Steps 16–19: enforce the granular data-plane permission BEFORE dispatching
    // an ordinary sdd_* tool. A read tool needs project:read, every other tool
    // project:write (fail closed), resolved LIVE through hierarchical
    // permission rules over the BOUND record's own chain. Capabilities match
    // EXACTLY — there is no wildcard capability, and the '*'@instance
    // instance-admin marker is reserved (setAssignment rejects it); only the
    // env-anchored instance-admin subjects bypass the walk. A refusal is an
    // isError tool result (HTTP still 200) and the tool is never dispatched; it
    // still flows through the SAME best-effort audit path.
    const permissionError = dataPlanePermissionError(cfg, principal, projectId, body, reach.family);
    if (permissionError !== undefined) {
      sendJson(res, 200, permissionError);
      auditToolCall(cfg, principal, binding, body, deriveMcpOutcome(permissionError));
      return;
    }

    // Steps 20–30: a membership-changing tool is handled first — on hosted,
    // membership decides reach, and a detach or an adopt moves storage between
    // isolated roots: member registration serves those whole; attach and a
    // project rename are screened.
    const membership = serveMembershipTool(cfg, principal, binding, body);
    if (membership.response !== undefined) {
      sendJson(res, 200, membership.response);
      auditToolCall(cfg, principal, binding, body, deriveMcpOutcome(membership.response));
      for (const ch of mcpChangeChannels(body, projectId, membership.response)) publishChange(ch);
      if (deriveMcpOutcome(membership.response) === 'success') publishChange('projects');
      return;
    }

    // Steps 35-36: the status shows the lock readiness, judged under the settings this instance holds for
    // the project (the local development server's are the checkout's own, which the status reads itself).
    // A readiness that cannot be read is the status' own to explain.
    let settings: LockReadiness['settings'] | undefined;
    if (cfg.devMode !== true && callsTool(body, 'sdd_get_status')) {
      try { settings = (await readiness(cfg, cred, projectId)).settings; } catch { /* said by the status itself */ }
    }
    // Steps 37-38: every other tool dispatches into a fresh scoped MCP server.
    const server = createScopedServer(cfg.devMode === true, settings);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    // Observe the JSON-RPC response the scoped server emits so the audit outcome
    // can be derived from it, without altering what the client receives.
    let response: unknown;
    const forward = transport.send.bind(transport);
    transport.send = (message, options) => {
      const m = message as { result?: unknown; error?: unknown };
      if (m.result !== undefined || m.error !== undefined) {
        // Step 32: a screened dry run carries who gains access beside the plan.
        withReachListing(m.result, membership.screen, body);
        response = message;
      }
      return forward(message, options);
    };

    await server.connect(transport);
    await transport.handleRequest(req, res, body);

    // Steps 33–34: an applied family-shape tool that succeeded — the family's
    // member records follow the family on disk.
    reconcileAfter(cfg, principal, binding, body, response);

    // Step 35: audit the handled data-plane tool call (best-effort).
    auditToolCall(cfg, principal, binding, body, deriveMcpOutcome(response));
    // Realtime: a successful sdd_* WRITE changed the spec tree — nudge the
    // project channel so open canvases/views refetch (spec-tree change → live).
    for (const ch of mcpChangeChannels(body, projectId, response)) publishChange(ch);
  });
}

// ── Membership changes on hosted (steps 19–33 of handleRequest) ─────────────

/** The membership-changing tools: on hosted, membership decides reach. */
const MEMBERSHIP_TOOLS = new Set(['sdd_attach_member', 'sdd_adopt_member', 'sdd_detach_member', 'sdd_rename_project', 'sdd_promote_member', 'sdd_demote_member', 'sdd_add_member', 'sdd_externalize_subsystem']);

/** Whether a call is membership-changing: an externalize only when it makes a project (as a part it stays in this record). */
function isMembershipCall(call: { name: string; args: Record<string, unknown> }): boolean {
  if (call.name === 'sdd_externalize_subsystem') return call.args.as === 'project';
  return MEMBERSHIP_TOOLS.has(call.name);
}

/** The family-shape tools the scoped server runs whose applied success the hosted records must follow. */
const FAMILY_SHAPE_TOOLS = new Set([
  'sdd_add_member',
  'sdd_move_member',
  'sdd_attach_member',
  'sdd_rename_project',
  'sdd_rename_member_alias',
  'sdd_internalize_member',
  'sdd_externalize_subsystem',
  'sdd_promote_member',
  'sdd_demote_member',
]);

/** A tools/call's name and arguments, or null for any other message. */
function toolCall(body: unknown): { id: unknown; name: string; args: Record<string, unknown> } | null {
  const msg = jsonRpcRequest(body);
  if (!msg || msg.method !== 'tools/call' || typeof msg.params?.name !== 'string') return null;
  return { id: msg.id ?? null, name: msg.params.name, args: (msg.params.arguments ?? {}) as Record<string, unknown> };
}

/** Who gains or loses what, one line per principal, capability and project. */
function reachLines(rows: ReachComparison[]): string[] {
  return rows.map((r) => `${r.memberId}: ${r.subjectId} ${r.capability} ${r.before.value} -> ${r.after.value}`);
}

/**
 * Steps 20–30: serve a hosted detach or adopt whole through member
 * registration (each relocates the project between its family's tree and an
 * isolated root of its own), or screen an attach or a project rename. Answers
 * the response to send for a tool served or refused here, else the screen the
 * scoped server's dry run carries (or nothing at all).
 */
function serveMembershipTool(
  cfg: HostConfig,
  principal: Principal,
  binding: ProjectBinding,
  body: unknown,
): { response?: { jsonrpc: '2.0'; id: unknown; result: McpToolResult }; screen?: MembershipScreen } {
  const call = toolCall(body);
  // Step 20.
  if (!call || !isMembershipCall(call)) return {};
  const apply = call.args.dryRun !== true;
  const answer = (result: McpToolResult): { response: { jsonrpc: '2.0'; id: unknown; result: McpToolResult } } => ({ response: { jsonrpc: '2.0', id: call.id, result } });
  try {
    switch (call.name) {
      case 'sdd_detach_member':
        // Steps 21–23.
        return answer(relocationResult('detach', memberRegistration.detach(cfg, principal, binding, String(call.args.alias ?? ''), apply), apply));
      case 'sdd_adopt_member':
        // Steps 24–26.
        return answer(relocationResult('adopt', memberRegistration.adopt(cfg, principal, binding, String(call.args.alias ?? ''), String(call.args.path ?? ''), apply), apply));
      default: {
        // Steps 27–30: attach, promote, demote, an externalize as a project, a
        // member's source and a project rename are screened.
        const named = call.name === 'sdd_rename_project' ? String(call.args.project ?? '')
          : call.name === 'sdd_externalize_subsystem' ? String(call.args.subsystem ?? '') : String(call.args.alias ?? '');
        const located = typeof call.args.source === 'string' ? call.args.source : typeof call.args.path === 'string' ? call.args.path : undefined;
        const newId = call.name === 'sdd_promote_member' && typeof call.args.id === 'string' && call.args.id ? call.args.id : undefined;
        const screened = memberRegistration.screen(cfg.dataDir, binding, call.name, named, located, newId);
        if (screened.refusal !== undefined) return answer({ content: [{ type: 'text', text: screened.refusal }], isError: true });
        return { screen: screened };
      }
    }
  } catch (err) {
    return answer(toolErrorResult(err));
  }
}

/** A hosted detach or adopt as its tool answers it: refused or failed is an error, with the whole report. */
function relocationResult(verb: 'detach' | 'adopt', report: MemberDetachment | MemberAdoption, apply: boolean): McpToolResult {
  const plan = report.plan;
  const reach = 'reachLost' in report ? report.reachLost : report.reachChanges;
  const view = {
    dryRun: !apply,
    applied: report.applied,
    memberId: report.memberId,
    ...('newRoot' in report ? { newRoot: report.newRoot } : { memberPath: report.memberPath }),
    reach: reachLines(reach),
    relock: plan.relock,
    ...(report.outcome ? { outcome: { committed: report.outcome.committed, restored: report.outcome.restored, unrestored: report.outcome.unrestored, ...(report.outcome.failure ? { failure: report.outcome.failure } : {}) } } : {}),
    ...(report.commit ? { commit: report.commit } : {}),
    plan: {
      verb: plan.request.verb,
      edits: plan.edits.map((e) => ({ project: e.project, kind: e.kind, detail: e.detail })),
      refusals: plan.refusals,
      changes: plan.changes.map((c) => ({ project: c.project, path: c.path, action: c.action })),
      notes: plan.notes,
    },
  };
  const text = JSON.stringify(view, null, 2);
  if (plan.refusals.length > 0) return { content: [{ type: 'text', text: `the hosted ${verb} is refused; nothing was written.\n${text}` }], isError: true };
  if (apply && !report.applied) return { content: [{ type: 'text', text: `the hosted ${verb} failed and ${report.outcome?.restored ? 'everything was restored exactly as before' : 'some files could not be restored: an operator must restart the server so it rolls the unfinished migration back'}.\n${text}` }], isError: true };
  return { content: [{ type: 'text', text }] };
}

/**
 * Step 32: a screened DRY RUN of attach carries who gains access through the
 * new parent beside the plan, so a person approves the membership change with
 * its access consequences in view.
 */
function withReachListing(result: unknown, screened: MembershipScreen | undefined, body: unknown): void {
  const call = toolCall(body);
  if (!screened || !call || call.args.dryRun !== true || !result || typeof result !== 'object') return;
  const r = result as { content?: { type: string; text: string }[]; isError?: boolean };
  if (r.isError || !Array.isArray(r.content)) return;
  const lines = reachLines(screened.reachChanges);
  r.content.push({ type: 'text', text: lines.length > 0 ? `Reach changes — who gains access through the new parent:\n${lines.join('\n')}` : 'Reach changes: none — nobody gains or loses access.' });
  if (!screened.carried) return;
  const carried = screened.carried.map((c) => `${c.from.join(', ')} -> project ${c.to}: ${c.subject} `
    + (c.kind === 'role' ? `role ${c.value} — ${c.note}` : `project:write ${c.value} (${c.note})`));
  r.content.push({ type: 'text', text: carried.length > 0 ? `Subsystem rules carried onto the new project:\n${carried.join('\n')}` : 'Subsystem rules carried onto the new project: none.' });
}

/**
 * Steps 33–34: after an APPLIED family-shape tool succeeded, reconcile the
 * family's member records (touched = the owners the tool's report names as
 * written, the bound record when it names none). A failure is logged and
 * audited, never turns the tool's success into a failure.
 */
function reconcileAfter(cfg: HostConfig, principal: Principal, binding: ProjectBinding, body: unknown, response: unknown): void {
  const call = toolCall(body);
  if (!call || !FAMILY_SHAPE_TOOLS.has(call.name) || call.args.dryRun === true || deriveMcpOutcome(response) !== 'success') return;
  try {
    memberRegistration.reconcile(cfg, principal, binding.projectId, writtenOwners(cfg, binding, response));
    publishChange('projects');
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error(`[sdd_host] member reconciliation failed after ${call.name} at ${binding.projectId}: ${detail}`);
    try {
      appendAuditEvent(cfg.dataDir, {
        id: '', timestamp: '', level: 'warning', category: 'project', action: 'member.reconcile', outcome: 'failed',
        actor: principal.subject ?? { userId: `token:${principal.tokenId}`, kind: 'service', issuer: 'local' },
        tokenId: principal.tokenId, projectId: binding.projectId, target: call.name, metadata: JSON.stringify({ failure: detail }),
      }, effectiveAuditPolicy(cfg));
    } catch { /* best-effort */ }
  }
}

/** The family record ids whose roots the tool's report names as written; the bound record when it names none. */
function writtenOwners(cfg: HostConfig, binding: ProjectBinding, response: unknown): string[] {
  const changes = (response as { result?: { structuredContent?: { plan?: { changes?: { project?: string }[] } } } } | undefined)
    ?.result?.structuredContent?.plan?.changes ?? [];
  const key = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const roots = new Set(changes.map((c) => c.project ?? '').filter(Boolean).map(key));
  const ids = listFamilyRecords(cfg.dataDir, binding.projectId).filter((r) => r.rootPath && roots.has(key(r.rootPath))).map((r) => r.id);
  return ids.length > 0 ? ids : [binding.projectId];
}

/**
 * Steps 9–12: the request's reach into the bound record's hosted family, each
 * record judged through its own chain AND the credential's narrowing: the
 * family root's root as the ceiling, whether the family root is readable (a
 * family run may compose the whole family only then), and the roots of family
 * records the request may not write (a family migration that must write one
 * refuses family-partial). The caller must gate on reach itself.
 */
function familyReachOf(
  cfg: HostConfig,
  principal: Principal,
  binding: ProjectBinding,
): { topRoot: string; parentReach: boolean; unwritableRoots: string[]; hostedLookup: HostedRecordLookup; writeReach: WriteReach; family: FamilyReach } {
  // Step 9: the bound project's hosted family, family root first.
  const family = listFamilyRecords(cfg.dataDir, binding.projectId);
  // Step 10: which family records the principal may read and write.
  const reach = resolveFamilyReach(cfg.dataDir, principal, family.map((r) => r.id));
  // The credential's narrowing covers a record iff it binds it (a token for a project reaches its members).
  const covered = (id: string): boolean => resolveProjectBinding(cfg.dataDir, principal, id) !== null;
  // Step 12.
  const topRoot = existingProjectRoot(cfg.dataDir, binding.familyRootId) ?? binding.rootPath;
  const parentReach = reach.readable.includes(binding.familyRootId) && covered(binding.familyRootId);
  // Step 11: a record retired as a part (stage 8) holds no project any more: its
  // folder is its parent's record's now, written under the parent's reach.
  const unwritableRoots = family
    .filter((r) => r.rootPath && !isRetiredPart(r) && !(reach.writable.includes(r.id) && covered(r.id)))
    .map((r) => r.rootPath);
  // Step 12: the WRITE REACH — those roots, and each subsystem rung met in a
  // family record as its root, subsystem, writable or not, and the rung that
  // decided it. A retired part's subsystems are its parent's, under the
  // parent's rules, so its own record contributes none.
  const roots = new Map(family.filter((r) => r.rootPath && !isRetiredPart(r)).map((r) => [r.id, r.rootPath]));
  const subsystems = reach.subsystems.flatMap((s) => {
    const root = roots.get(s.projectId);
    if (!root) return [];
    return [{ root, subsystemId: s.subsystemId, writable: s.permission.value === 'yes' && covered(s.projectId), decidedBy: describeDecision(s.permission) }];
  });
  const writeReach: WriteReach = { unwritableRoots, subsystems };
  // Step 16: the lookup answering each readable record's root. Where a root's stages live is
  // no part of the request: the hosting server's stage placement (set at its start) places
  // them; the local development server places nothing.
  const hostedLookup = hostedRecordLookup(cfg, principal);
  return { topRoot, parentReach, unwritableRoots, hostedLookup, writeReach, family: reach };
}

/**
 * The record lookup an external's source.hosted resolves through (stage 7):
 * the root of a hosted record the credential's narrowing covers AND whose own
 * chain grants project:read; null for anything else, unknown and unreadable
 * alike, so it never says whether a record exists. The caller must gate on
 * reach itself, and this is where a hosted producer is gated.
 */
function hostedRecordLookup(cfg: HostConfig, principal: Principal): HostedRecordLookup {
  return (recordId: string): string | null => {
    const bound = resolveProjectBinding(cfg.dataDir, principal, recordId);
    if (!bound) return null;
    return authorize(cfg.dataDir, principal, 'project:read', 'project', bound.projectId).value === 'yes' ? bound.rootPath : null;
  };
}

/** Step 13: roll back a crashed family migration under the bound family before the tool runs; never fails the request. */
function recoverBoundFamily(cfg: HostConfig, principal: Principal, binding: ProjectBinding): void {
  try {
    recoverUnfinishedMigrations(cfg, principal, binding);
  } catch (e) {
    console.error(`[sdd_host] family upkeep failed for project ${binding.projectId}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Serve a project's canvas HTML to a browser, authorized by a signed view token
 * in the URL (no bearer — the signature is the capability). Verifies signature +
 * expiry, binds the granted project's scope, and renders in scope.
 */
export function handleViewDiagram(cfg: HostConfig, req: IncomingMessage, res: ServerResponse): void {
  const token = new URL(req.url ?? '', 'http://localhost').searchParams.get('token');
  let grant;
  try {
    grant = verifyViewToken(token ?? '');
  } catch (e) {
    sendJson(res, 403, { error: e instanceof Error ? e.message : String(e) });
    return;
  }
  const root = existingProjectRoot(cfg.dataDir, grant.project);
  if (!root) {
    sendJson(res, 404, { error: 'project not found' });
    return;
  }
  // renderDiagram refuses a format outside the set, so the granted string is handed on as is.
  const html = runWithProjectRoot(root, () => hostCore.renderDiagram(grant.format as DiagramFormat));
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}
