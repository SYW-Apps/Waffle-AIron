// ---------------------------------------------------------------------------
// mcp_hosting_portal.serveStdio — the entry of the relay's own bundle
// (dist/cli/relay.js), which the thin dispatcher loads for every
// `wairon mcp serve`. The relay decides first; the full bundle is loaded only
// when the session is served here, by a require of main resolved in the
// dispatcher's folder with the extension this module was loaded with.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as path from 'path';
import { serve } from './relay.js';
import type { SharedSessionHello } from './types.js';
import type * as hostingPortal from '../server.js';

/**
 * The full bundle's run-time entry the relay reaches when a session is served here: the hosting
 * portal's serveHere, which src/cli/main.ts exports under that name. A type-only import: the relay's
 * bundle holds none of the MCP server.
 */
type FullBundle = Pick<typeof hostingPortal, 'serveHere'>;

/** The full CLI bundle: dist/cli/main.js beside the built relay, src/cli/main.ts run from source. */
function loadFullBundle(): FullBundle {
  const fromSource = path.extname(__filename) === '.ts';
  const main = fromSource ? path.resolve(__dirname, '..', '..', 'cli', 'main.ts') : path.join(__dirname, 'main.js');
  // A require of a computed path: the bundler leaves it to run time, so the relay's bundle holds none of it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(main) as FullBundle;
}

/**
 * mcp_hosting_portal.serveStdio — serve this process's stdio session until the transport closes:
 * relayed to the shared wairon when shared mode is on, else served here through serveHere.
 */
export async function startMcpServer(): Promise<void> {
  // Step 1: the session's hello, its id minted now for the life of this process.
  const pinned = process.env['WAIRON_PROJECT_DIR'];
  const hello: SharedSessionHello = {
    launchFolder: path.resolve(process.cwd()),
    ...(pinned ? { projectDir: pinned } : {}),
    sessionId: crypto.randomUUID(),
    practices: [],
  };
  // Step 2: the relay decides first.
  const result = await serve(hello);
  // Steps 3-4: the AI tool ended the relayed session.
  if (result.outcome === 'relayed') return;
  // Step 5: the full bundle, loaded only now, serves the session here.
  await loadFullBundle().serveHere({ ...hello, practices: result.journal.practices }, result.journal, result.buildStamp);
  // Step 6: the session runs until its transport closes.
}
