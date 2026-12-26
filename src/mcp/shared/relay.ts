// ---------------------------------------------------------------------------
// shared_relay_orchestrator — how a `wairon mcp serve` session is served, the
// relay's whole policy: through the one shared wairon of this build and
// environment when shared mode is on, else handed back to the caller to serve
// here. The one place WAIRON_MCP_SHARED is read. Part of the relay's own bundle
// (dist/cli/relay.js): it imports nothing of the MCP server, the session
// supervision, the core or the validator. The journal lives in this one call.
// ---------------------------------------------------------------------------

import { captureBuildStamp, isBuildStale } from '../build.js';
import * as server from './server-adapter.js';
import type { RelayJournal, RelayResult, SharedSessionHello } from './types.js';

/** sharedMode: whether a session is relayed to the shared wairon (WAIRON_MCP_SHARED=1) or served in its own process. */
function sharedMode(): boolean {
  return process.env['WAIRON_MCP_SHARED'] === '1';
}

/** retryBound: how long after a start came up (or a first failed proof) the relay keeps reaching the shared wairon. */
const RETRY_BOUND_MS = 15_000;
/** admissionBudget: how long from the relay's start the first admission may take before the session is served here. */
const ADMISSION_BUDGET_MS = 20_000;
/** The longest any connect or handshake read waits. */
const HANDSHAKE_BOUND_MS = 5_000;
/** The pause before reaching the shared wairon again. */
const AGAIN_PAUSE_MS = 200;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An empty journal for a session: its id, nothing else yet. */
function emptyJournal(hello: SharedSessionHello): RelayJournal {
  return {
    sessionId: hello.sessionId, practices: [...hello.practices], initializeRequest: null, initializeAnswered: false,
    initializedNotification: null, inFlight: [], pendingClientBytes: Buffer.alloc(0),
  };
}

/**
 * shared_relay_orchestrator.serve — serve this process's stdio session through the shared wairon
 * when shared mode is on; answers relayed once the AI tool ended it, else serve_here with the journal.
 */
export async function serve(hello: SharedSessionHello): Promise<RelayResult> {
  const startedAt = Date.now();
  // Step 1: the build this relay stands for, stamped at its start.
  const buildStamp = captureBuildStamp(process.argv[1] ?? process.execPath);
  // Steps 2, 23: shared mode off: served here exactly as today.
  if (!sharedMode()) return { outcome: 'serve_here', journal: emptyJournal(hello), buildStamp };
  // Step 3.
  const ep = server.endpoint();
  // Step 4: the session's journal; no start tried yet, no proof failed yet.
  let journal = emptyJournal(hello);
  let admittedOnce = false;
  let startTried = false;
  let cameUpAt: number | null = null;
  let firstUnprovenAt: number | null = null;
  let afterFailedProof = false;
  const budgetLeft = (): number => (admittedOnce ? Infinity : ADMISSION_BUDGET_MS - (Date.now() - startedAt));
  const retryLeft = (): number => {
    const since = cameUpAt ?? firstUnprovenAt;
    return since === null ? Infinity : RETRY_BOUND_MS - (Date.now() - since);
  };
  const fallback = (why: string): RelayResult => {
    // Steps 21-22: said once on stderr; the session is handed back with its journal.
    process.stderr.write(`[wairon mcp] serving this session in its own process: ${why}\n`);
    return { outcome: 'serve_here', journal, buildStamp };
  };
  // Step 5: relay the session until it ends or is handed back.
  for (;;) {
    if (budgetLeft() <= 0) return fallback('the shared wairon did not admit the session within the 20 s admission budget');
    // Step 6: mutual proof first, then the hello, all three waits within one deadline.
    const deadline = Date.now() + Math.max(1, Math.min(HANDSHAKE_BOUND_MS, retryLeft(), budgetLeft()));
    const reached = await server.connect(ep, { ...hello, practices: journal.practices }, afterFailedProof, deadline);
    // Step 7.
    if (reached.outcome === 'impostor' || reached.outcome === 'refused') return fallback(reached.reason ?? reached.outcome);
    if (reached.outcome === 'admitted' && reached.connection) {
      // Step 8: what the admission says, on stderr; a later failed proof is a first one again.
      const admission = reached.admission!;
      process.stderr.write(`[wairon mcp] relayed to the shared wairon (process ${admission.processId}, log ${admission.logFile}): ${admission.announcement ?? ''}\n`);
      admittedOnce = true;
      startTried = false;
      cameUpAt = null;
      firstUnprovenAt = null;
      afterFailedProof = false;
      // Steps 9-10.
      await server.replay(reached.connection, journal);
      const end = await server.pump(reached.connection, journal);
      journal = end.journal;
      // Steps 11-12.
      if (end.kind === 'ended') return { outcome: 'relayed', journal, buildStamp };
      // Step 13: dropped mid-session.
      process.stderr.write('[wairon mcp] the connection to the shared wairon dropped; reaching it again\n');
      journal = server.answerInFlight(journal);
    }
    if (reached.outcome === 'unproven') {
      afterFailedProof = true;
      firstUnprovenAt ??= Date.now();
    } else {
      // Steps 14-15: never start a build that is not this relay's own.
      if (isBuildStale(buildStamp)) return fallback('the build on disk is no longer this relay\'s own, so no shared wairon is started from it');
      // Steps 16-18.
      if (!startTried) {
        startTried = true;
        const why = await server.start(ep, HANDSHAKE_BOUND_MS, admittedOnce ? undefined : budgetLeft());
        if (why !== null) return fallback(why);
        cameUpAt = Date.now();
        await sleep(AGAIN_PAUSE_MS);
        continue;
      }
    }
    // Step 19: retry within the bound (and the budget).
    if (retryLeft() <= 0 || budgetLeft() <= 0) {
      return fallback(afterFailedProof
        ? 'what listens on the shared endpoint kept failing the token proof'
        : 'the shared wairon could not be reached within the bound');
    }
    // Step 20.
    await sleep(AGAIN_PAUSE_MS);
  }
}
