import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { upgradeMembers as upgradeMemberRecords } from '../../src/server/members.js';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { handleMcpRequest } from '../../src/server/request.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { createProjectRecord, existingProjectRoot } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { createCredential, hashToken } from '../../src/server/credentials.js';
import { initializeProject, approveDesign } from '../../src/server/projectlifecycle.js';
import { listApprovalRequests } from '../../src/server/approvals.js';
import { configureProject } from '../../src/server/approval-policy.js';
import { setAssignment } from '../../src/server/permissions.js';
import { createUnit } from '../../src/server/organization.js';
import * as packs from '../../src/server/packs.js';
import { setPackPolicyRecord } from '../../src/server/policy.js';
import { mintUserToken, allow as grant, seedChainedMember, seedSubsystem } from './helpers.js';
import type {
  ApiKeyRecord,
  Capability,
  HostConfig,
  InstancePackPolicy,
  PermissionValue,
  PrincipalSubject,
  ProjectActionOutcome,
  ScopeKind,
} from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Host Request Orchestrator — data-plane project-lifecycle dispatch (sdd_host).
//
// Steps 10–24 of handleRequest: after the project root is resolved and bound, a
// `tools/call` for one of the five execute-primary project-lifecycle tools
// (sdd_host_initialize_project / _lock_project / _promote_project /
// _get_approval_status / _await_approval) is dispatched to the project lifecycle
// orchestrator instead of the scoped sdd_* MCP server, then shaped into the
// standard MCP tool-result envelope and audited through the SAME best-effort
// path. Every other tool (including an unknown sdd_host_* name) falls through to
// the scoped server.
//
// Driven end-to-end over a real HTTP listener (like the shipped demo) with auth
// enabled and real minted credentials, so the whole authenticate → resolve+bind →
// lifecycle dispatch → response wiring is exercised as it runs in production.
// ---------------------------------------------------------------------------

const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

function subject(over: Partial<PrincipalSubject> = {}): PrincipalSubject {
  return { userId: 'u-x', kind: 'human', issuer: 'local', ...over };
}

describe('handleMcpRequest project-lifecycle dispatch (end-to-end)', () => {
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-req-plc-e2e-'));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };

    // A registered, PROVISIONED isolated project every request is scoped to —
    // execute-primary means a yes-valued lock really validates the tree.
    const demo = createProjectRecord(dataDir, 'demo');
    runWithProjectRoot(demo.rootPath, () => hostCore.provisionProject('demo'));
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(demo.rootPath, 'core');

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = undefined;
        }
        void handleMcpRequest(cfg, req, res, body).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          }
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  /** Mint a stored grants-free token owned by `userId`; returns the plaintext
   *  bearer. Permissions come exclusively from the assignment grid. */
  function mintToken(opts: { id: string; projects: string[]; userId: string }): string {
    const token = 'wk_' + crypto.randomBytes(8).toString('hex');
    const record: ApiKeyRecord = {
      id: opts.id,
      keyHash: hashToken(token),
      projects: opts.projects,
      createdAt: new Date().toISOString(),
      ownerSubject: subject({ userId: opts.userId }),
    };
    createCredential(dataDir, record);
    return token;
  }

  /** Seed one assignment in the permission grid. */
  function allow(
    userId: string,
    capability: Capability,
    scopeKind: ScopeKind,
    scopeId: string | undefined,
    value: PermissionValue,
  ): void {
    setAssignment(dataDir, {
      id: '',
      subjectKind: 'user',
      subjectId: userId,
      scopeKind,
      ...(scopeId !== undefined ? { scopeId } : {}),
      capability,
      value,
      createdAt: '',
    });
  }

  /** An editor agent token scoped to `project`: read+write resolve yes there
   *  (may drive ordinary sdd_* tools) and project:write resolves 'approval'
   *  when overridden per test. */
  function agentToken(id: string, project: string, userId: string): string {
    allow(userId, 'project:read', 'project', project, 'yes');
    allow(userId, 'project:write', 'project', project, 'yes');
    return mintToken({ id, projects: [project], userId });
  }

  const post = (bodyObj: unknown, token: string) =>
    fetch(`http://127.0.0.1:${port}/mcp?project=demo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(bodyObj),
    });

  interface RpcResponse {
    result?: { content?: { text?: string }[]; isError?: boolean };
    error?: { code?: number; message?: string };
  }
  const toolText = (r: RpcResponse): string => r.result?.content?.[0]?.text ?? '';

  /** A pending project:init request by a fresh requester whose token reaches the bound project: the vehicle for the approval-request tools. */
  function pendingInit(userId: string, tokenId: string, newId: string): { token: string; request: { id: string } } {
    const unit = createUnit(dataDir, {
      id: '', name: `Unit ${newId}`, slug: newId, kind: 'team', status: 'active', createdAt: '', createdBy: subject(),
    });
    allow(userId, 'project:create', 'unit', unit.id, 'approval');
    allow(userId, 'project:read', 'project', 'demo', 'yes');
    const token = mintToken({ id: tokenId, projects: ['*'], userId });
    const request = initializeProject(cfg, token, { id: newId, ownerUnitId: unit.id }).approval!;
    return { token, request };
  }

  it('initialize with an approval-valued permission → pending-approval outcome + persisted + audited', async () => {
    const unit = createUnit(dataDir, {
      id: '', name: 'Makers', slug: 'makers', kind: 'team', status: 'active', createdAt: '', createdBy: subject(),
    });
    agentToken('agent-init', 'demo', 'u-agent');
    allow('u-agent', 'project:create', 'unit', unit.id, 'approval');
    // Creating a project needs a key that is not narrowed to projects: one narrowed to
    // demo acts as its owner only within demo, so the unit's project:create is refused to it.
    const narrowedRes = await post(
      call('sdd_host_initialize_project', { id: 'brand-new', displayName: 'Brand New', ownerUnitId: unit.id }),
      mintToken({ id: 'agent-init-narrowed', projects: ['demo'], userId: 'u-agent' }),
    );
    expect(((await narrowedRes.json()) as RpcResponse).result?.isError).toBe(true);
    const token = mintToken({ id: 'agent-init-any', projects: ['*'], userId: 'u-agent' });

    const res = await post(
      call('sdd_host_initialize_project', { id: 'brand-new', displayName: 'Brand New', ownerUnitId: unit.id }),
      token,
    );
    const jsonBody = (await res.json()) as RpcResponse;

    // The lifecycle result is shaped into the standard MCP tool-result envelope.
    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBeFalsy();
    const outcome = JSON.parse(toolText(jsonBody)) as ProjectActionOutcome;
    expect(outcome.status).toBe('pending-approval');
    expect(outcome.action).toBe('project:init');
    expect(outcome.approval?.kind).toBe('project:init');
    expect(outcome.approval?.projectId).toBe('brand-new'); // from the decoded init arguments
    expect(outcome.approval?.id).toBeTruthy();

    // The pending request is persisted in approvals.json.
    // Only the unnarrowed key's request: the narrowed attempt queued nothing.
    const pending = listApprovalRequests(dataDir, 'pending');
    expect(pending.map((p) => p.id)).toEqual([outcome.approval!.id]);

    // An mcp.tool.call audit event captures the lifecycle tool by name, for each attempt.
    const events = queryAuditEvents(dataDir, { action: 'mcp.tool.call' });
    expect(events).toHaveLength(2);
    expect(events.find((e) => e.tokenId === 'agent-init-any')).toMatchObject({
      target: 'sdd_host_initialize_project',
      projectId: 'demo',
      outcome: 'success',
    });
    expect(events.find((e) => e.tokenId === 'agent-init-narrowed')?.outcome).not.toBe('success');
  }, 20_000);

  it('initialize with NO project:create reach → isError Forbidden (execute-primary denies, it does not queue)', async () => {
    const unit = createUnit(dataDir, {
      id: '', name: 'Closed', slug: 'closed', kind: 'team', status: 'active', createdAt: '', createdBy: subject(),
    });
    const token = agentToken('agent-denied', 'demo', 'u-denied');

    const res = await post(call('sdd_host_initialize_project', { id: 'nope', ownerUnitId: unit.id }), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBe(true);
    expect(toolText(jsonBody).toLowerCase()).toContain('forbidden');
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);

  it('sdd_lock by a caller whose approval:decide is yes is gated as an agent: refused until the design is approved, naming what is missing, never a request', async () => {
    const token = agentToken('agent-lock-gated', 'demo', 'u-lockg');
    allow('u-lockg', 'approval:decide', 'project', 'demo', 'yes');

    const refused = (await (await post(call('sdd_lock', {}), token)).json()) as RpcResponse;
    expect(refused.result?.isError).toBe(true);
    expect(toolText(refused)).toMatch(/not approved for the lock.*No human has approved/s);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);

    approveDesign(cfg, token, 'demo', shownIdentity(cfg, 'demo'));
    const locked = (await (await post(call('sdd_lock', {}), token)).json()) as RpcResponse;
    expect(locked.result?.isError).toBeFalsy();
    expect((JSON.parse(toolText(locked)) as ProjectActionOutcome).status).toBe('completed');
  }, 20_000);

  it('sdd_host_lock_project by a caller whose approval:decide is yes approves as it locks (no prior approval), EXECUTES on the BOUND project — an argument-supplied project id is ignored', async () => {
    const token = agentToken('agent-lock', 'demo', 'u-lock');
    allow('u-lock', 'approval:decide', 'project', 'demo', 'yes');

    // The caller tries to name a different project in the arguments; it must be ignored.
    const res = await post(call('sdd_host_lock_project', { projectId: 'some-other-project' }), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBeFalsy();
    const outcome = JSON.parse(toolText(jsonBody)) as ProjectActionOutcome;
    expect(outcome.status).toBe('completed'); // executed directly, no approval
    expect(outcome.action).toBe('project:lock');
    expect(outcome.summary).toContain('Locked project "demo"'); // bound project, NOT 'some-other-project'
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);

  it('lock by a writer without approval:decide is refused until someone approved, and never creates a request', async () => {
    const token = agentToken('agent-writer', 'demo', 'u-writer');
    allow('u-writer', 'approval:decide', 'project', 'demo', 'no');

    const res = await post(call('sdd_host_lock_project'), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(jsonBody.result?.isError).toBe(true);
    expect(toolText(jsonBody)).toContain('not approved for the lock');
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);

  it('a lock with an approval-valued project:write is refused: it is no yes', async () => {
    const token = mintToken({ id: 'agent-appr', projects: ['demo'], userId: 'u-appr' });
    allow('u-appr', 'project:write', 'project', 'demo', 'approval');

    const res = await post(call('sdd_host_lock_project'), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(jsonBody.result?.isError).toBe(true);
    expect(toolText(jsonBody).toLowerCase()).toContain('forbidden');
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);

  it('returns the requester’s own approval request via sdd_host_get_approval_status', async () => {
    // A pending request owned by this token, made directly through the orchestrator.
    const { token, request: seeded } = pendingInit('u-status', 'agent-status', 'status-init');

    const res = await post(call('sdd_host_get_approval_status', { requestId: seeded.id }), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBeFalsy();
    const got = JSON.parse(toolText(jsonBody)) as { id: string; status: string };
    expect(got.id).toBe(seeded.id);
    expect(got.status).toBe('pending');
  }, 20_000);

  it('awaits an approval with a zero timeout: returns the still-pending request immediately', async () => {
    const { token, request: seeded } = pendingInit('u-await', 'agent-await', 'await-init');

    const res = await post(call('sdd_host_await_approval', { requestId: seeded.id, timeoutSeconds: 0 }), token);
    const jsonBody = (await res.json()) as RpcResponse;

    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBeFalsy();
    const got = JSON.parse(toolText(jsonBody)) as { id: string; status: string };
    expect(got.id).toBe(seeded.id);
    expect(got.status).toBe('pending');
  }, 20_000);

  it('sdd_review, sdd_await_review and sdd_lock: the review is recorded when the settings ask for one, the wait answers what is missing, the lock runs once approved', async () => {
    const token = agentToken('agent-review', 'demo', 'u-review');
    allow('u-review', 'approval:decide', 'project', 'demo', 'yes');

    // The default settings ask for no agent review: it is refused, nothing recorded.
    const refused = (await (await post(call('sdd_review', { verdict: 'approved', report: { findings: [], checked: [{ ref: 'demo/x', claim: 'x holds', evidence: 'src/x.ts:1' }], unchecked: [] } }), token)).json()) as RpcResponse;
    expect(refused.result?.isError).toBe(true);
    expect(toolText(refused)).toContain('AGENT_REVIEW_NOT_ENABLED');

    // The wait answers the readiness, naming what is still missing; nothing is requested.
    const waiting = (await (await post(call('sdd_await_review', { timeoutSeconds: 0 }), token)).json()) as RpcResponse;
    expect(waiting.result?.isError).toBeFalsy();
    expect(JSON.parse(toolText(waiting))).toMatchObject({ ready: false, settings: { approver: 'human', agentReview: false } });
    expect(JSON.parse(toolText(waiting)).missing[0]).toContain('No human has approved');

    // The lock is refused until the design is approved on its review page …
    const early = (await (await post(call('sdd_lock', {}), token)).json()) as RpcResponse;
    expect(early.result?.isError).toBe(true);
    expect(toolText(early)).toContain('not approved for the lock');

    // … and then runs.
    approveDesign(cfg, token, 'demo', shownIdentity(cfg, 'demo'));
    const ready = (await (await post(call('sdd_await_review', { timeoutSeconds: 0 }), token)).json()) as RpcResponse;
    expect(JSON.parse(toolText(ready))).toMatchObject({ ready: true, missing: [] });
    const res = await post(call('sdd_lock', {}), token);
    const outcome = JSON.parse(toolText((await res.json()) as RpcResponse)) as ProjectActionOutcome;
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedVia).toContain('agent-review');
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 40_000);

  it('sdd_review with agent review on: reads the report through fromInput, records the token as the session, and answers the summary without the digests', async () => {
    const MASTER = 'req-plc-review-master';
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    configureProject(cfg, MASTER, 'demo', { agentReview: true });
    const token = agentToken('agent-reviewer', 'demo', 'u-reviewer');
    const report = { findings: [], checked: [{ ref: 'demo/x', claim: 'x holds', evidence: 'src/x.ts:1' }], unchecked: [] };

    // A malformed report is refused, naming the field; nothing is recorded.
    const malformed = (await (await post(call('sdd_review', { verdict: 'approved', report: { ...report, checked: [{ ref: 'demo/x', claim: 'x holds' }] } }), token)).json()) as RpcResponse;
    expect(malformed.result?.isError).toBe(true);
    expect(toolText(malformed)).toContain('report.checked[0].evidence');

    const res = (await (await post(call('sdd_review', { verdict: 'approved', report }), token)).json()) as RpcResponse;
    expect(res.result?.isError).toBeFalsy();
    const answered = JSON.parse(toolText(res)) as Record<string, unknown>;
    expect(answered).not.toHaveProperty('specs');
    expect(answered).toMatchObject({ by: 'agent', verdict: 'approved', session: 'agent-reviewer', report });
    // The hosted data plane carries no MCP client name: the label is the caller's token.
    expect(answered).toMatchObject({ reviewer: { id: 'agent token agent-reviewer', source: 'agent' } });
    // It names the gate it was judged against, and no finding blocks.
    expect(answered).toMatchObject({ gate: 'error', blocking: [] });

    // A note below the gate blocks nothing; an error at the gate does, numbered from 1.
    const findings = [
      { ref: 'demo/x', text: 'wording', severity: 'note', origin: 'new' },
      { ref: 'demo/y', text: 'too wide', severity: 'error', origin: 'new' },
    ];
    const marked = (await (await post(call('sdd_review', { report: { ...report, findings } }), token)).json()) as RpcResponse;
    expect(marked.result?.isError).toBeFalsy();
    // The numbers index the answer's own report (recorded most severe first): only the error blocks.
    const recorded = JSON.parse(toolText(marked)) as { verdict: string; gate: string; blocking: number[]; report: { findings: { text: string }[] } };
    expect(recorded).toMatchObject({ verdict: 'changes', gate: 'error' });
    expect(recorded.blocking.map((n) => recorded.report.findings[n - 1].text)).toEqual(['too wide']);
  }, 40_000);

  it('sdd_host_withdraw_request: the requester withdraws a pending request; a stranger is refused', async () => {
    const { token, request: seeded } = pendingInit('u-withdraw', 'agent-withdraw', 'withdraw-init');
    const stranger = mintToken({ id: 'stranger-withdraw', projects: ['demo'], userId: 'u-stranger2' });
    allow('u-stranger2', 'project:read', 'project', 'demo', 'yes');

    const refused = (await (await post(call('sdd_host_withdraw_request', { requestId: seeded.id }), stranger)).json()) as RpcResponse;
    expect(refused.result?.isError).toBe(true);
    expect(toolText(refused)).toContain('only the original requester may withdraw');

    const res = await post(call('sdd_host_withdraw_request', { requestId: seeded.id, reason: 'changed my mind' }), token);
    const jsonBody = (await res.json()) as RpcResponse;
    expect(jsonBody.result?.isError).toBeFalsy();
    const got = JSON.parse(toolText(jsonBody)) as { id: string; status: string; executionSummary?: string };
    expect(got).toMatchObject({ id: seeded.id, status: 'cancelled', executionSummary: 'withdrawn by the requester: changed my mind' });
    expect(listApprovalRequests(dataDir).filter((r) => r.status === 'pending')).toHaveLength(0);
  }, 20_000);

  it('denies reading another caller’s approval request → isError tool result, HTTP still 200', async () => {
    const { token: ownerTok, request: owned } = pendingInit('u-owner', 'owner-tok', 'owner-init');
    // A different, unprivileged token (read-only reach, no approval:decide, other subject).
    const stranger = mintToken({ id: 'stranger-tok', projects: ['demo'], userId: 'u-stranger' });
    allow('u-stranger', 'project:read', 'project', 'demo', 'yes');
    void ownerTok;

    const res = await post(call('sdd_host_get_approval_status', { requestId: owned.id }), stranger);
    const jsonBody = (await res.json()) as RpcResponse;

    // A forbidden lifecycle call is an isError tool result, not an HTTP error.
    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBe(true);
    expect(toolText(jsonBody).toLowerCase()).toContain('forbidden');
    // The stranger must not learn anything about the request beyond the denial.
    expect(toolText(jsonBody)).not.toContain(owned.id);
  }, 20_000);

  it('does not intercept an unknown sdd_host_* tool — it falls through to the scoped server', async () => {
    const token = agentToken('agent-unknown', 'demo', 'u-unknown');

    const res = await post(call('sdd_host_not_a_real_tool', { foo: 'bar' }), token);
    const jsonBody = (await res.json()) as RpcResponse;

    // The scoped MCP server rejects the unknown tool with its OWN "Tool ... not
    // found" message — proving the request fell through to it, and that the
    // lifecycle dispatch did NOT intercept a non-whitelisted sdd_host_* name.
    expect(res.status).toBe(200);
    expect(jsonBody.result?.isError).toBe(true);
    expect(toolText(jsonBody)).toContain('sdd_host_not_a_real_tool not found');
    // And nothing approval-shaped was created by the lifecycle path.
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);

  it('leaves a normal sdd_* tool call unaffected (regression)', async () => {
    const token = agentToken('agent-normal', 'demo', 'u-normal');

    const res = await post(call('sdd_get_status'), token);
    const jsonBody = (await res.json()) as RpcResponse;

    // Handled by the scoped server: a standard tool result comes back, and the
    // lifecycle path created no approval request.
    expect(res.status).toBe(200);
    expect(jsonBody.result).toBeDefined();
    expect(jsonBody.result?.content?.[0]?.text).toBeTypeOf('string');
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Host Request Orchestrator — SUBPROJECT CONFINEMENT (steps 10–11 + 16/18).
//
// A hosted token may be narrowed to a chained subproject ('projectId::subsystemId')
// and the data plane then binds the CHILD root for every ordinary sdd_* tool. Two
// families of hosted tools bypass that binding by construction:
//
//   RECORD-level (refused, steps 10–11): initialize / approval status / await
//   approval + the six project-ops tools (pack list/install, policy
//   evaluate/reconcile, produce, commit). They act on the hosted project RECORD
//   with the TOP project id, so serving one to a qualified credential would let a
//   token scoped to one child act on the WHOLE parent — the qualifier would narrow
//   nothing. They are refused as an isError tool result BEFORE any dispatch, and
//   the refusal still flows through the same best-effort audit path.
//
//   TREE-scoped (confined by FORWARDING, steps 16/18): lock + promote. The bound
//   qualifier is passed through, so the freeze / StateId re-check lands on exactly
//   the child tree the credential is scoped to.
//
// Both tokens below are owned by the SAME subject with the SAME grants, so the only
// difference between a refusal and a success is the narrowing — never a permission.
// ---------------------------------------------------------------------------

const CONFINE_PACK = ['name: sneaky-doctrine', 'profiles: {}', 'languages: {}', ''].join('\n');
const SEEDED_PACK = ['name: seeded-doctrine', 'profiles: {}', 'languages: {}', ''].join('\n');
const POLICY_PACK = ['name: policy-doctrine', 'profiles: {}', 'languages: {}', ''].join('\n');

/** A full InstancePackPolicy whose single default pack a reconcile must vendor. */
function policyVendoring(name: string): InstancePackPolicy {
  return {
    id: 'inst-policy',
    requiredGlobalPacks: [],
    defaultProjectPacks: [name],
    allowedProfileIds: [],
    requiredProfileIds: [],
    blockedPackNames: [],
    requireProfileSelection: false,
    enforcementMode: 'warn',
    updatedAt: '',
  };
}

describe('handleMcpRequest member-bound credential (end-to-end, stage 7)', () => {
  const MASTER = 'confine-master-credential-value';
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  let demoRoot: string;
  let childRoot: string;
  let unitId: string;
  /** Narrowed to the member record billing (the confined credential). */
  let qualTok: string;
  /** Narrowed to plain demo — SAME owner, SAME grants (the control). */
  let plainTok: string;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    invalidateSpecCache();
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-confine-'));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    // Isolate BOTH global pack tiers so a populated host never leaks in.
    const packsDir = path.join(base, 'global-packs');
    fs.mkdirSync(packsDir, { recursive: true });
    fs.writeFileSync(path.join(packsDir, 'policy-doctrine.yaml'), POLICY_PACK);
    process.env.WAIRON_PACKS_DIR = packsDir;
    process.env.WAIRON_IMAGE_PACKS_DIR = path.join(base, 'image-packs');
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };

    // demo (provisioned, lockable) ── billing (chained subproject, also lockable)
    demoRoot = createProjectRecord(dataDir, 'demo').rootPath;
    runWithProjectRoot(demoRoot, () => hostCore.provisionProject('demo'));
    childRoot = seedChainedMember(demoRoot, 'billing', 'packages/billing');
    runWithProjectRoot(childRoot, () => hostCore.provisionProject('billing'));
    seedSubsystem(demoRoot, 'core');
    seedSubsystem(childRoot, 'billing-core'); // the member's own design below its L0
    invalidateSpecCache();
    // Stage 7: billing becomes a hosted record of its own.
    expect(upgradeMemberRecords({ dataDir }, true).applied).toBe(true);

    unitId = createUnit(dataDir, {
      id: '', name: 'Confine', slug: 'confine', kind: 'team', status: 'active', createdAt: '', createdBy: subject(),
    }).id;

    // ONE owner holding everything the nine record-level tools could ever need,
    // so a refusal can only come from the confinement guard.
    for (const cap of ['project:read', 'project:write', 'project:admin'] as Capability[]) {
      grant(dataDir, 'u-full', cap, 'project', 'demo');
    }
    grant(dataDir, 'u-full', 'project:create', 'unit', unitId);
    grant(dataDir, 'u-full', 'approval:decide', 'instance', undefined);
    qualTok = mintUserToken(dataDir, { id: 'tok-qual', userId: 'u-full', projects: ['billing'] });
    plainTok = mintUserToken(dataDir, { id: 'tok-plain', userId: 'u-full', projects: ['demo'] });

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = undefined;
        }
        void handleMcpRequest(cfg, req, res, body).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          }
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    invalidateSpecCache();
    process.env = { ...savedEnv };
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  interface RpcResponse {
    result?: { content?: { text?: string }[]; isError?: boolean };
    error?: { code?: number; message?: string };
  }
  const text = (r: RpcResponse): string => r.result?.content?.[0]?.text ?? '';

  /** One tools/call as `token`; single-entry narrowings need no selector, so the
   *  member token binds billing and the plain token binds demo. */
  const send = async (token: string, tool: string, args: Record<string, unknown> = {}): Promise<RpcResponse> => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(call(tool, args)),
    });
    // A confinement refusal is a TOOL RESULT, never an HTTP error.
    expect(res.status).toBe(200);
    return (await res.json()) as RpcResponse;
  };

  // Since stage 7 a member is a record of its own: a credential bound to the
  // member by its record id reaches
  // the member's OWN record-level tools (the documented widening within the
  // member only), and never acts on its parent's record.

  it('record-level tools act on the MEMBER record: a pack install lands in the member, never the parent', async () => {
    const body = await send(qualTok, 'sdd_host_pack_install', { name: 'sneaky', content: CONFINE_PACK });
    expect(body.result?.isError, text(body)).toBeFalsy();
    expect(fs.existsSync(path.join(childRoot, '.wai', 'packs', 'sneaky.yaml'))).toBe(true);
    // DID NOT HAPPEN: nothing landed in the parent's pack set or on its disk.
    expect(packs.listProjectPacks(cfg, MASTER, 'demo').map((p) => p.name)).not.toContain('sneaky-doctrine');
    expect(fs.existsSync(path.join(demoRoot, '.wai', 'packs', 'sneaky.yaml'))).toBe(false);
  }, 20_000);

  it("pack list and policy reconcile answer for the member's own record, never disclosing or touching the parent's", async () => {
    packs.installProjectPack(cfg, MASTER, 'demo', 'seeded', SEEDED_PACK);
    const list = await send(qualTok, 'sdd_host_pack_list', {});
    expect(list.result?.isError, text(list)).toBeFalsy();
    expect(text(list)).not.toContain('seeded-doctrine');

    setPackPolicyRecord(dataDir, policyVendoring('policy-doctrine'));
    const reconciled = await send(qualTok, 'sdd_host_policy_reconcile', {});
    expect(reconciled.result?.isError, text(reconciled)).toBeFalsy();
    expect(packs.listProjectPacks(cfg, MASTER, 'billing').map((p) => p.name)).toContain('policy-doctrine');
    expect(packs.listProjectPacks(cfg, MASTER, 'demo').map((p) => p.name)).not.toContain('policy-doctrine');
  }, 20_000);

  it('a member-bound call is audited naming the member record', async () => {
    await send(qualTok, 'sdd_host_commit_project', { message: 'member commit' });
    const events = queryAuditEvents(dataDir, { action: 'mcp.tool.call' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target: 'sdd_host_commit_project', projectId: 'billing', tokenId: 'tok-qual' });
    expect(events[0].composition).toBeUndefined();
  }, 20_000);

  it('lock on a member-bound credential freezes the MEMBER tree and leaves the PARENT unlocked', async () => {
    // The approval is the member record's own: approved on billing, then locked.
    approveDesign(cfg, qualTok, 'billing', shownIdentity(cfg, 'billing'));
    const body = await send(qualTok, 'sdd_host_lock_project', {});
    expect(body.result?.isError, text(body)).toBeFalsy();
    const outcome = JSON.parse(text(body)) as ProjectActionOutcome;
    expect(outcome.status).toBe('completed');
    expect(outcome.action).toBe('project:lock');
    expect(outcome.summary).toContain('Locked project "billing"');

    const childLockPath = path.join(childRoot, '.wai', 'lock.json');
    expect(fs.existsSync(childLockPath)).toBe(true);
    const childLock = JSON.parse(fs.readFileSync(childLockPath, 'utf8')) as { stateId: { digest: string }; status: string };
    expect(childLock.status).toBe('ready');
    expect(outcome.lock?.stateId.digest).toBe(childLock.stateId.digest);
    // DID NOT HAPPEN: the PARENT tree was never locked.
    expect(fs.existsSync(path.join(demoRoot, '.wai', 'lock.json'))).toBe(false);
  }, 20_000);

  it('a member-qualified selector is refused 400 and a leftover qualified entry binds nothing (403)', async () => {
    const leftover = mintUserToken(dataDir, { id: 'tok-left', userId: 'u-full', projects: ['demo::billing'] });
    const viaEntry = await fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + leftover },
      body: JSON.stringify(call('sdd_host_pack_list', {})),
    });
    await viaEntry.text();
    expect(viaEntry.status).toBe(403);
    const viaSelector = await fetch('http://127.0.0.1:' + port + '/mcp?project=demo::billing', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer ' + plainTok },
      body: JSON.stringify(call('sdd_host_pack_list', {})),
    });
    await viaSelector.text();
    expect(viaSelector.status).toBe(400);
    expect(fs.existsSync(path.join(childRoot, '.wai', 'lock.json'))).toBe(false);
  }, 20_000);

  it('lock WITHOUT a qualifier still locks the project itself (no regression)', async () => {
    approveDesign(cfg, plainTok, 'demo', shownIdentity(cfg, 'demo'));
    const body = await send(plainTok, 'sdd_host_lock_project', {});
    const outcome = JSON.parse(text(body)) as ProjectActionOutcome;
    expect(outcome.status).toBe('completed');
    expect(outcome.summary).toContain('Locked project "demo"');

    expect(fs.existsSync(path.join(demoRoot, '.wai', 'lock.json'))).toBe(true);
    // The child was NOT dragged along by a project-level lock.
    expect(fs.existsSync(path.join(childRoot, '.wai', 'lock.json'))).toBe(false);
  }, 20_000);

});
