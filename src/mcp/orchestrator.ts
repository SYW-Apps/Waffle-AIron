// mcp_orchestrator's workflows that live apart from the tool registrations in
// server.ts: the published resources (skills and live agent briefs), and the
// review/lock workflow (awaitReview, reviewDesign, lockDesign).
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ProjectNotInitializedError } from '../utils/errors.js';
import { summarize } from '../models/execution.js';
import type { AgentBrief } from '../models/agent.js';
import type { ReviewReport, ReviewSummary } from '../core/index.js';
import { loadProjectConfig, recordAgentReview, lockReadiness, composeAgentBrief, resolveAgentTopology, summarizeReview } from './adapters/core.js';
import { validateFamily, listRules } from './adapters/validator.js';
import { listResources, readResource } from './adapters/skills.js';
import { runAgentLock, type AgentLockResult, type LockRunner } from './agent-lock.js';
import { SKILL_RESOURCE_MIME, SERVER_SESSION_ID, structured, errText, errMessage, currentApprovalId, type ToolExtra } from './server-shared.js';

/** How a review wait polls and reports; the defaults are the tool's, a test passes shorter ones. */
export interface ReviewWaitTiming {
  /** Milliseconds between two reads of the request. */
  pollMs: number;
  /** Milliseconds between two progress notifications. */
  progressMs: number;
}

const REVIEW_WAIT_TIMING: ReviewWaitTiming = { pollMs: 2000, progressMs: 3 * 60 * 1000 };

/**
 * mcp_orchestrator.awaitReview: wait until the design as it stands may be locked.
 * The identity is recomputed on every poll, so an edit made while waiting makes an
 * earlier approval count for nothing. While not ready, read every `pollMs`; every
 * `progressMs` send a progress notification on the call's progress token (when the
 * client sent one) so a long wait is never cut off as idle. `timeoutSeconds` 0
 * reads the readiness once.
 */
export async function awaitReview(
  timeoutSeconds: number,
  session: string = SERVER_SESSION_ID,
  extra: ToolExtra = {},
  timing: ReviewWaitTiming = REVIEW_WAIT_TIMING,
): Promise<CallToolResult> {
  try {
    const started = Date.now();
    let lastProgress = started;
    let readiness = lockReadiness(currentApprovalId(), session);
    while (!readiness.ready && Date.now() - started < timeoutSeconds * 1000 && !extra.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
      readiness = lockReadiness(currentApprovalId(), session);
      const token = extra._meta?.progressToken;
      if (!readiness.ready && token !== undefined && extra.sendNotification && Date.now() - lastProgress >= timing.progressMs) {
        lastProgress = Date.now();
        try {
          await extra.sendNotification({
            method: 'notifications/progress',
            params: { progressToken: token, progress: Math.round((lastProgress - started) / 1000), message: 'Still waiting for the design to be approved' },
          });
        } catch { /* a notification that cannot be sent never ends the wait */ }
      }
    }
    if (readiness.ready) {
      return structured('The design as it stands is approved: call sdd_lock now.', readiness);
    }
    const lines = [`The design is not ready to lock${timeoutSeconds > 0 ? ` (waited ${timeoutSeconds} seconds)` : ''}:`, ...readiness.missing.map((m) => `- ${m}`), 'Call sdd_await_review again to keep waiting.'];
    return structured(lines.join('\n'), readiness);
  } catch (e) {
    return errMessage(e);
  }
}

/**
 * mcp_orchestrator.review: validate as the lock will (design half only), then record
 * this session's verdict and findings as the agent review of the design as it stands.
 */
export function reviewDesign(client: string, session: string, verdict: 'approved' | 'changes', report: ReviewReport): CallToolResult {
  try {
    // Step 1: validate as the lock will.
    const config = loadProjectConfig();
    if (!config) throw new ProjectNotInitializedError();
    const result = validateFamily({ rules: config.rules, projectType: config.projectType, treatAllAsComplete: true });
    // Steps 2-4: the design half — a finding of a rule that judges code never refuses a review, as it never refuses the lock.
    const codeCodes = new Set(listRules().filter((r) => r.judges === 'code').flatMap((r) => r.codes.map((c) => c.code)));
    const errors = result.issues.filter((i) => !codeCodes.has(i.code) && i.severity === 'error');
    if (errors.length > 0) {
      const listed = errors.map((i) => `- [${i.code}] ${i.message}`).join('\n');
      return errText(`sdd_review refused: the design has ${errors.length} error(s), so it is not reviewed as lockable. Fix them and review again; nothing was recorded.\n${listed}`);
    }
    // Steps 5-6: the identity, and the review recorded for it.
    const review = recordAgentReview(currentApprovalId(), client, session, verdict, report);
    // Step 7: the answer, the review's summary: never the per-spec digests the store keeps beside it.
    const summary: ReviewSummary = summarizeReview(review);
    return structured(
      `Recorded your review (${verdict}) of the design as it stands. It counts for this design only: a change after it needs a new review. The human sees which session recorded it beside the report.`,
      summary,
    );
  } catch (e) {
    return errMessage(e);
  }
}

/**
 * mcp_orchestrator.lock: read whether the approval settings are satisfied for the
 * design as it stands, and when they are, run the CLI's own lock unattended.
 */
export function lockDesign(client: string, session: string, run?: LockRunner): CallToolResult {
  try {
    // Steps 1-2.
    const readiness = lockReadiness(currentApprovalId(), session);
    // Steps 3-4: not ready answers what is missing and runs nothing.
    if (!readiness.ready) {
      const answer: AgentLockResult = { locked: false, approver: null, ratified: false, missing: readiness.missing, output: '' };
      return structured(`Not locked: the design is not approved yet.\n${readiness.missing.map((m) => `- ${m}`).join('\n')}`, answer);
    }
    // Steps 5-6.
    const answer = runAgentLock(client, session, run ? { run } : {});
    const head = answer.locked
      ? `Locked${answer.approver ? ` (approver ${answer.approver.id}${answer.ratified ? '' : ', unratified: a human still locks the same design'})` : ''}. Commit .wai/lock.json with the change.`
      : 'Not locked: the lock refused.';
    return structured(answer.output ? `${head}\n${answer.output}` : head, answer);
  } catch (e) {
    return errMessage(e);
  }
}

/** Resolve an MCP resource URI (wairon-skill://<id>) back to its skill id. */
function skillIdFromResourceUri(uri: string): string {
  try {
    const u = new URL(uri);
    return u.host || u.pathname.replace(/^\/+/, '') || uri;
  } catch {
    return uri;
  }
}

// ── Live agent-brief resources (wairon-agent://) ────────────────────────────

const AGENT_BRIEF_SCHEME = 'wairon-agent://';

/**
 * One wairon-agent:// descriptor per record in the CURRENT topology, via the
 * core client adapter (statically imported like the other core hops — it reads
 * the request-scoped project root at call time, and a lazy require does not
 * resolve under the test runner). Recomputed on every list call (live, no
 * cache), so a re-lock is visible on the next list. A root with no resolvable
 * project contributes no entries: the skill surface stays listable regardless.
 */
function listAgentBriefResources(): { uri: string; name: string; description: string; mimeType: string }[] {
  try {
    return resolveAgentTopology().map((a) => ({
      uri: `${AGENT_BRIEF_SCHEME}${a.id}`,
      name: a.name,
      description: a.description,
      mimeType: SKILL_RESOURCE_MIME,
    }));
  } catch {
    return [];
  }
}

/** Render an AgentBrief as the wairon-agent:// resource's markdown content. */
function renderAgentBriefMarkdown(brief: AgentBrief): string {
  const lines = [
    `# Agent brief: ${brief.agentId}`,
    '',
    `- **Name**: ${brief.name}`,
    `- **Template**: ${brief.template}`,
    ...(brief.domainRoot ? [`- **Domain root**: ${brief.domainRoot}`] : []),
    `- **Owned paths**: ${brief.ownedPaths.join(', ')}`,
    ...(brief.codeFence?.length ? [`- **Code write fence**: ${brief.codeFence.join(', ')}`] : []),
    ...(brief.sharedPaths?.length ? [`- **Shared paths**: ${brief.sharedPaths.join(', ')}`] : []),
    ...(brief.readPaths?.length ? [`- **Read paths**: ${brief.readPaths.join(', ')}`] : []),
    '',
    '## Instructions',
    '',
    brief.instructions,
  ];
  // Variant guidance is normally folded into the rendered instructions by the
  // template; carry it as its own section only when the template did not.
  if (brief.variantGuidance && !brief.instructions.includes(brief.variantGuidance)) {
    lines.push('', '## Variant guidance', '', brief.variantGuidance);
  }
  // Present only when the project opted into a budget tier. Advisory: the
  // caller spawning from this brief is what actually applies it.
  if (brief.budget && brief.profile) {
    lines.push(
      '',
      '## Execution budget',
      '',
      ...summarize(brief.budget, brief.profile),
      '',
      'Advisory — apply these when spawning. Map the capability tier onto your host tool\'s models; a tool that cannot express a field should ignore it rather than approximate it.',
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * mcp_orchestrator.listResources — everything the server publishes as a
 * read-only resource: the built-in SDD skills, then one live agent-brief
 * resource per agent in the current topology.
 */
export function listPublishedResources(): { uri: string; name: string; description: string; mimeType: string }[] {
  return [
    ...listResources().map((d) => ({
      uri: d.resourceUri,
      name: d.name,
      description: d.description,
      mimeType: SKILL_RESOURCE_MIME,
    })),
    ...listAgentBriefResources(),
  ];
}

/**
 * Read one published resource by its URI, routing on the scheme: a
 * wairon-agent:// id composes that agent's live brief as markdown; anything
 * else is a skill resource. Either failure surfaces as an MCP InvalidParams
 * error carrying the underlying message (an unknown agent names the known ids).
 */
export function readPublishedResource(resourceId: string): string {
  if (resourceId.startsWith(AGENT_BRIEF_SCHEME)) {
    try {
      return renderAgentBriefMarkdown(composeAgentBrief(resourceId.slice(AGENT_BRIEF_SCHEME.length)));
    } catch (e) {
      // UnknownAgentError names the known ids — surface that message as-is.
      throw new McpError(ErrorCode.InvalidParams, e instanceof Error ? e.message : String(e));
    }
  }
  try {
    return readResource(skillIdFromResourceUri(resourceId));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new McpError(ErrorCode.InvalidParams, message);
  }
}
