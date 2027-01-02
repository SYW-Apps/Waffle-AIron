// mcp_orchestrator's workflows that live apart from the tool registrations in
// server.ts: the published resources (skills and live agent briefs), and the
// review/lock workflow (awaitReview, reviewDesign, lockDesign).
import * as path from 'path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ProjectNotInitializedError } from '../utils/errors.js';
import { summarize } from '../models/execution.js';
import type { AgentBrief } from '../models/agent.js';
import type {
  FindingRuling, FindingSeverity, LedgerEntry, LockReadiness, ReviewFinding, ReviewReport, ReviewRoundKind, ReviewSummary,
} from '../core/index.js';
import { getProjectRoot } from '../utils/fs.js';
import { notices } from '../io/index.js';
import { loadProjectConfig, recordAgentReview, lockReadiness, composeAgentBrief, resolveAgentTopology, summarizeReview, findingBlocks } from './adapters/core.js';
import { validateFamily, listRules } from './adapters/validator.js';
import { listResources, readResource, buildServerInstructions } from './adapters/skills.js';
import { FULL_BRIEFING_URI } from '../models/pack-instructions.js';
import { mayRouteHosted, runAgentLock, type AgentLockResult, type LockRunner } from './agent-lock.js';
import { SKILL_RESOURCE_MIME, currentSessionId, structured, errText, errMessage, currentApprovalId, type ToolExtra } from './server-shared.js';

/** How a review wait polls and reports; the defaults are the tool's, a test passes shorter ones (and its own notice, or none). */
export interface ReviewWaitTiming {
  /** Milliseconds between two reads of the request. */
  pollMs: number;
  /** Milliseconds between two progress notifications. */
  progressMs: number;
  /** Shows the desktop notification; absent, the wait shows none. */
  notice?: (title: string, message: string, link?: string) => void;
}

const REVIEW_WAIT_TIMING: ReviewWaitTiming = { pollMs: 2000, progressMs: 3 * 60 * 1000, notice: notices.notify };

/**
 * How long sdd_await_review waits when the caller names no timeout, and the most
 * one call waits whatever it names: a headless session (nobody watching) that waits
 * on a human must get its turn back and show its summary, so the wait is bounded;
 * a caller that knows the human is reviewing asks for longer, up to the cap.
 */
export const AWAIT_REVIEW_DEFAULT_SECONDS = 300;
export const AWAIT_REVIEW_MAX_SECONDS = 1800;

/**
 * Whether the human's approval is the one piece missing: not ready, the approver is human and no human
 * approval of this identity is held, and with agent review on, the agent review of this identity approves
 * and counts (its round was not a delta round, or the series stopped: an approving delta round leaves a
 * sweep owed, which the agent starts, not the human).
 */
export function onlyHumanMissing(readiness: LockReadiness): boolean {
  if (readiness.ready || readiness.settings.approver !== 'human' || readiness.approval) return false;
  if (!readiness.settings.agentReview) return true;
  const review = readiness.agentReview;
  return review?.verdict === 'approved' && (review.kind !== 'delta' || readiness.series?.stopped !== undefined);
}

// lock_readiness.stoppedOnChanges: the type's own rule, from its home in the models layer.
import { seriesStoppedOnChanges, shortIdentity } from '../models/lock.js';

/**
 * The desktop notice for the human's next step: a stopped review series (why, and that the agent brings the
 * ledger), else the missing approval (how to approve); title, message and the dev page's link when one runs.
 */
export function approvalNotice(readiness: LockReadiness, projectId: string, root: string): { title: string; message: string; link?: string } {
  if (seriesStoppedOnChanges(readiness)) {
    const where = readiness.devPage ? ' (the dev page shows it: click here)' : '';
    return {
      title: `wairon: ${projectId} review stopped`,
      message: `The review series stopped converging: ${readiness.series?.stopped}. The agent brings you its ledger${where} to decide how to go on, in ${root}.`,
      ...(readiness.devPage ? { link: readiness.devPage } : {}),
    };
  }
  const how = readiness.devPage ? 'Approve it on the dev page (click here) or run `wairon review approve`' : 'Run `wairon review approve` or use Approve on the dev page';
  return {
    title: `wairon: ${projectId} waits for your approval`,
    message: `${how} in ${root}.`,
    ...(readiness.devPage ? { link: readiness.devPage } : {}),
  };
}

/** The readiness as an agent reads it: each review as its summary, never the digest of every spec the review store keeps beside it. */
function readinessAnswer(readiness: LockReadiness): object {
  const { approval, agentReview, lastAgentReview, ...rest } = readiness;
  return {
    ...rest,
    approval: approval && summarizeReview(approval),
    agentReview: agentReview && summarizeReview(agentReview),
    ...(lastAgentReview ? { lastAgentReview: summarizeReview(lastAgentReview) } : {}),
  };
}

/**
 * mcp_orchestrator.awaitReview: wait until the design as it stands may be locked.
 * The identity is recomputed on every poll, so an edit made while waiting makes an
 * earlier approval count for nothing. While not ready, read every `pollMs`; every
 * `progressMs` send a progress notification on the call's progress token (when the
 * client sent one) so a long wait is never cut off as idle. `timeoutSeconds` 0
 * reads the readiness once; the wait is bounded (AWAIT_REVIEW_MAX_SECONDS), so a
 * session with nobody watching is never stuck on it, and a timed-out wait answers
 * what to tell the human and to end the turn.
 */
export async function awaitReview(
  asked: number = AWAIT_REVIEW_DEFAULT_SECONDS,
  session: string = currentSessionId(),
  extra: ToolExtra = {},
  timing: ReviewWaitTiming = REVIEW_WAIT_TIMING,
): Promise<CallToolResult> {
  // Step 1's timeout: the wait asked for, cut to the cap.
  const timeoutSeconds = Math.min(Math.max(0, Number.isFinite(asked) ? asked : AWAIT_REVIEW_DEFAULT_SECONDS), AWAIT_REVIEW_MAX_SECONDS);
  try {
    const started = Date.now();
    let lastProgress = started;
    let readiness = lockReadiness(currentApprovalId(), session);
    let noticeShown = false;
    // Steps 4-6: once per call, when the human holds the next step (only their approval is missing, or the
    // series stopped with the latest agent review asking for changes), show one desktop notification.
    const maybeNotify = (): void => {
      if (noticeShown || timeoutSeconds <= 0 || !timing.notice || readiness.settings.notify !== true) return;
      if (!onlyHumanMissing(readiness) && !seriesStoppedOnChanges(readiness)) return;
      noticeShown = true;
      try {
        const root = getProjectRoot();
        const projectId = loadProjectConfig()?.id ?? path.basename(root);
        const notice = approvalNotice(readiness, projectId, root);
        timing.notice(notice.title, notice.message, notice.link);
      } catch { /* a notice that cannot be shown never ends the wait */ }
    };
    maybeNotify();
    // Step 1: a stopped series answers at once: only the human can say how to go on.
    while (!readiness.ready && !seriesStoppedOnChanges(readiness) && Date.now() - started < timeoutSeconds * 1000 && !extra.signal?.aborted) {
      await new Promise((resolve) => setTimeout(resolve, timing.pollMs));
      readiness = lockReadiness(currentApprovalId(), session);
      maybeNotify();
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
    // Step 8: ready, or what is missing (each blocking finding named by the readiness), with the rulings that hold.
    const ignored = ignoredLines(readiness);
    if (readiness.ready) {
      const next = 'The design as it stands is approved: call sdd_lock now.';
      return structured([next, ...ignored].join('\n'), readinessAnswer(readiness), next);
    }
    if (seriesStoppedOnChanges(readiness)) {
      // The stop sentence leads the readiness: why it stopped, and that the agent brings the ledger instead of starting another reviewer.
      const ledger = readiness.series?.ledger ?? [];
      const next = 'The review series stopped converging, so the wait answers at once: only the human can say how to go on.';
      return structured([
        next,
        ...readiness.missing.map((m) => `- ${m}`),
        ...ignored,
        ...(ledger.length > 0 ? [`The ledger to bring to the human (${ledger.length} finding(s)):`, ...ledger.map(ledgerLine)] : []),
      ].join('\n'), readinessAnswer(readiness), `${next} Bring them the ledger, and start no other reviewer.`);
    }
    if (timeoutSeconds <= 0) {
      return structured(['The design is not ready to lock:', ...readiness.missing.map((m) => `- ${m}`), ...ignored].join('\n'), readinessAnswer(readiness));
    }
    // A timed-out wait is a normal outcome: the session hands the next step to the human and ends its turn.
    const capped = asked > AWAIT_REVIEW_MAX_SECONDS ? ` (${asked} were asked; one call waits at most ${AWAIT_REVIEW_MAX_SECONDS})` : '';
    const next = `end your turn. When they say it is approved, call sdd_lock. To keep waiting while they review, call sdd_await_review again (timeoutSeconds up to ${AWAIT_REVIEW_MAX_SECONDS}).`;
    const lines = [
      `Not approved yet: the design is not ready to lock (waited ${timeoutSeconds} seconds${capped}). A wait that ends unapproved is a normal outcome; it is bounded so this session is never stuck. Still missing:`,
      ...readiness.missing.map((m) => `- ${m}`),
      ...ignored,
      `Now make sure the human has your summary — what changed and what to look at — and how to approve it (above), then ${next}`,
    ];
    return structured(lines.join('\n'), readinessAnswer(readiness), `Not approved yet, which is a normal outcome. Make sure the human has your summary and how to approve it (missing), then ${next}`);
  } catch (e) {
    return errMessage(e);
  }
}

/** A finding's severity as shown: a finding stored before severities existed reads as error. */
function severityOf(finding: ReviewFinding): string {
  return `${finding.severity ?? 'error'}${finding.security ? ', security' : ''}`;
}

/** A human's ruling as shown: who ignored the finding, when, why, and whether the server carried it from an earlier review. */
export function rulingText(ruling: FindingRuling): string {
  return `ignored by ${ruling.by} at ${ruling.at}${ruling.reason ? `: ${ruling.reason}` : ''}${ruling.via === 'carried' ? ' (carried from the earlier review)' : ''}`;
}

/**
 * One finding as the review answers show it: its 1-based stored number (the one the
 * human rules by), severity and security tag, origin, reference, spec, text, and the
 * ruling when the human ignored it.
 */
export function findingLine(finding: ReviewFinding, index: number): string {
  return `${index + 1}.${finding.id ? ` [${finding.id}]` : ''} (${severityOf(finding)}) [${finding.origin}] ${finding.ref}${finding.spec ? ` (spec ${finding.spec})` : ''}: ${finding.text}`
    + `${finding.ruling ? ` — ${rulingText(finding.ruling)}` : ''}`;
}

/** One ledger entry as shown: its id, status, severity, reference, the rounds that reported it and its text. */
export function ledgerLine(entry: LedgerEntry): string {
  const rounds = entry.firstRound === entry.lastRound ? `round ${entry.firstRound}` : `rounds ${entry.firstRound}-${entry.lastRound}`;
  return `- ${entry.id} [${entry.status}] (${entry.severity}${entry.security ? ', security' : ''}) ${entry.ref}${entry.spec ? ` (spec ${entry.spec})` : ''}, ${rounds}: ${entry.text}`;
}

/** What a round of the kind reads, as one phrase. */
export function roundReads(kind: ReviewRoundKind): string {
  if (kind === 'delta') return 'a delta round: the ledger and the specs changed since the latest round';
  if (kind === 'sweep') return 'a sweep round: the whole change cold once more';
  return 'a full round: the whole change';
}

/** The findings of the agent review of this design that a human ignored, one line each; none when there are none. */
function ignoredLines(readiness: LockReadiness): string[] {
  const review = readiness.agentReview;
  const findings = review?.report?.findings ?? [];
  const ignored = findings.map((f, i) => ({ f, i })).filter(({ f }) => f.ruling !== undefined);
  if (!review || ignored.length === 0) return [];
  return [`Findings of the agent review by ${review.reviewer.id} at ${review.at} the human ignored (they block nothing):`, ...ignored.map(({ f, i }) => `- ${findingLine(f, i)}`)];
}

/**
 * mcp_orchestrator.review: validate as the lock will (design half only), then record
 * this session's report as the agent review of the design as it stands. The reviewer
 * sends no verdict: it is derived from the findings against the review gate in force.
 */
export async function reviewDesign(client: string, session: string, report: ReviewReport): Promise<CallToolResult> {
  try {
    // Step 1: the identity of the design as it stands, before it is validated.
    const validated = currentApprovalId();
    // Step 2: validate as the lock will.
    const config = loadProjectConfig();
    if (!config) throw new ProjectNotInitializedError();
    const result = await validateFamily({ rules: config.rules, projectType: config.projectType, treatAllAsComplete: true });
    // Steps 3-5: the design half — a finding of a rule that judges code never refuses a review, as it never refuses the lock.
    const codeCodes = new Set(listRules().filter((r) => r.judges === 'code').flatMap((r) => r.codes.map((c) => c.code)));
    const errors = result.issues.filter((i) => !codeCodes.has(i.code) && i.severity === 'error');
    if (errors.length > 0) {
      const listed = errors.map((i) => `- [${i.code}] ${i.message}`).join('\n');
      return errText(`sdd_review refused: the design has ${errors.length} error(s), so it is not reviewed as lockable. Fix them and review again; nothing was recorded.\n${listed}`);
    }
    // Steps 6-8: the validation ran beside other sessions, which may have written meanwhile.
    if (currentApprovalId() !== validated) {
      return errText('sdd_review refused: the design changed while it was validated, so your report is not about the design as it stands now. Nothing was recorded. Read what changed and review again.');
    }
    // Step 9: the review recorded for it.
    const review = recordAgentReview(validated, client, session, report);
    // Step 10: the review gate in force, the findings are marked against.
    const gate: FindingSeverity = lockReadiness(review.stateId, session).settings.reviewGate;
    // Step 11: the answer, the review's summary: never the per-spec digests the store keeps beside it.
    const summary: ReviewSummary = summarizeReview(review);
    const findings = summary.report?.findings ?? [];
    const round = summary.round !== undefined ? ` It is round ${summary.round} of the review series${summary.kind ? `, a ${summary.kind} round` : ''}.` : '';
    const lines = [
      summary.verdict === 'approved'
        ? `Recorded your review of the design as it stands. Verdict, derived against the review gate in force (${gate}): approved (no open finding at or above the gate).${round}`
        : `Recorded your review of the design as it stands. Verdict, derived against the review gate in force (${gate}): changes (an open finding at or above the gate blocks the lock).${round}`,
    ];
    if (findings.length > 0) {
      lines.push(
        `Findings as stored, each with its series id (security first, then by severity; the human rules by these numbers; BLOCKING marks an open finding at or above the gate ${gate}):`,
        ...findings.map((f, i) => `- ${findingLine(f, i)}${f.ruling === undefined && findingBlocks(f, gate) ? ' [BLOCKING]' : ''}`),
      );
    }
    const blocking = findings.map((f, i) => ({ f, i })).filter(({ f }) => f.ruling === undefined && findingBlocks(f, gate));
    if (blocking.length > 0) {
      lines.push(`Blocking the lock: ${blocking.map(({ i }) => String(i + 1)).join(', ')}. Fix them and start a new reviewer, or a human ignores them; findings below the gate are notes and block nothing.`);
    }
    lines.push('It counts for this design only: a change after it needs a new review. The human sees which session recorded it beside the report.');
    const next = `Judged against the review gate in force (${gate}): ${blocking.length > 0 ? `finding(s) ${blocking.map(({ i }) => String(i + 1)).join(', ')} block the lock. Fix them and start a new reviewer, or a human ignores them` : 'nothing blocks the lock'}. A change of the design after it needs a new review.`;
    return structured(lines.join('\n'), summary, next);
  } catch (e) {
    return errMessage(e);
  }
}

/**
 * mcp_orchestrator.lock: read whether the approval settings are satisfied for the
 * design as it stands, and when they are, run the CLI's own lock unattended.
 */
export async function lockDesign(client: string, session: string, run?: LockRunner): Promise<CallToolResult> {
  try {
    // Step 1: the identity the run is to certify.
    const identity = currentApprovalId();
    // Step 2: the readiness, read only to name what is missing should the run refuse for want of an approval.
    const readiness = lockReadiness(identity, session);
    // Step 3: the CLI's own lock decides where it goes and says so; locally it refuses, writing nothing,
    // an agent's lock the settings do not allow unless the record on file already certifies the design.
    const unapproved = !readiness.ready && readiness.locked === undefined ? readiness.missing : undefined;
    // Steps 3-4: not approved, no record certifies it, and no hosted route possible at all (no binding, no
    // WAIRON_REMOTE pair, a tree of its own): the run could only stay local and refuse, so it is not run.
    if (unapproved && !mayRouteHosted()) {
      const answer: AgentLockResult = { locked: false, outcome: 'not_approved', approver: null, ratified: false, missing: unapproved, output: '', inputsRefreshed: false };
      return structured(['Not locked: the design is not approved yet, and nothing was run or written.', ...unapproved.map((m) => `- ${m}`), ...ignoredLines(readiness)].join('\n'), answer);
    }
    // Steps 5-6: what the run did, judged from the run itself.
    const answer: AgentLockResult = await runAgentLock(client, session, { identity, ...(unapproved ? { unapproved } : {}), ...(run ? { run } : {}) });
    const by = answer.approver ? ` (approver ${answer.approver.id}${answer.ratified ? '' : ', unratified: a human still locks the same design'})` : '';
    const inputs = answer.inputsRefreshed ? ' The owed build inputs were refreshed: commit .wai/inputs.lock.yaml.' : '';
    // A routed run's comparison with this checkout: its own tree as it stands, or none to compare with.
    const compared = answer.matchesLocal === false
      ? ', which is NOT the design of this checkout\'s tree as it stands: pull the hosted tree, or push this one, before you implement against it'
      : answer.matchesLocal === true
        ? ', the design of this checkout\'s tree as it stands'
        : '; this checkout has no spec tree of its own to compare it with';
    const head = answer.outcome === 'written'
      ? `Locked${by}. Commit .wai/lock.json with the change.${inputs}`
      : answer.outcome === 'current'
        ? `Already locked${by}: .wai/lock.json already certified this design and was left as it was.${inputs || ' There is nothing to commit.'}`
        : answer.outcome === 'hosted'
          ? `${answer.kept ? 'Already locked' : 'Locked'} on the hosted project this checkout is attached to${by}: the instance certified ${answer.certified ? shortIdentity(answer.certified) : 'a design'}${compared}. The instance holds the record, so there is nothing to commit here.`
          : answer.outcome === 'nothing_to_approve'
            ? answer.routed
              ? 'Not locked: the hosted project this checkout is attached to has nothing to approve yet (its tree holds the L0 and nothing below it). The instance wrote no record: add the design first.'
              : 'Not locked: there is nothing to approve yet (the tree holds the L0 and nothing below it). No record exists and none was written: add the design first.'
            : answer.outcome === 'not_approved'
              ? ['Not locked: the design is not approved yet, and nothing was written.', ...readiness.missing.map((m) => `- ${m}`), ...ignoredLines(readiness)].join('\n')
              : answer.unreachable
                ? 'Not locked: the hosted instance this checkout is attached to could not be reached, so it answered nothing and nothing was locked, there or here.'
                : answer.routed
                ? 'Not locked: the hosted instance this checkout is attached to refused the lock; its answer follows. Nothing was recorded here.'
                : `Not locked: the lock refused, and no record certifies this design.${inputs}`;
    return structured(answer.output ? `${head}\n${answer.output}` : head, answer, head);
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
 * The full server briefing's resource: the initialize instructions are held to
 * what hosts deliver (about 4,096 characters), and the part the budget leaves
 * out is named there with FULL_BRIEFING_URI, spelled once in
 * models/pack-instructions.ts for the composer and this listing alike.
 */
const FULL_BRIEFING_RESOURCE = {
  uri: FULL_BRIEFING_URI,
  name: 'wairon briefing (full)',
  description: 'The server instructions in full: the practices and pack blocks the initialize instructions leave out for length.',
  mimeType: SKILL_RESOURCE_MIME,
};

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

/** mcp_orchestrator.getAgentBrief step 2: the brief without the variant guidance and the type mapping its instructions carry already. */
export function withoutRepeats(brief: AgentBrief): AgentBrief {
  const { variantGuidance, typeMapping, ...rest } = brief;
  return {
    ...rest,
    ...(variantGuidance && !brief.instructions.includes(variantGuidance.trim()) ? { variantGuidance } : {}),
    ...(typeMapping && !typeMapping.every((line) => brief.instructions.includes(line)) ? { typeMapping } : {}),
  };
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
    FULL_BRIEFING_RESOURCE,
  ];
}

/**
 * Read one published resource by its URI, routing on the scheme: a
 * wairon-agent:// id composes that agent's live brief as markdown; anything
 * else is a skill resource. Either failure surfaces as an MCP InvalidParams
 * error carrying the underlying message (an unknown agent names the known ids).
 */
export function readPublishedResource(resourceId: string): string {
  if (resourceId === FULL_BRIEFING_URI) return buildServerInstructions(true);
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
