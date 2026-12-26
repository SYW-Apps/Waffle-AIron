// The full `wairon` CLI (cli_portal): parse argv with the command tree that ./program.ts defines.
// The thin dispatcher (./index.ts) loads it for every command but exactly `wairon mcp serve`; it
// runs nothing when it is loaded. It also exports serveHere, the entry the relay's bundle reaches
// when a session is served in this process.
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { buildProgram } from './program.js';
import type { BuildStamp } from '../mcp/build.js';
import type { RelayJournal, SharedSessionHello } from '../mcp/shared/types.js';

/** Parse argv and run the command; ANY error a command throws becomes one `✖` line and exit 1. */
export async function runCli(): Promise<void> {
  const program = buildProgram();
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    // Whatever a command throws reaches the user as ONE line: a WaironError's
    // message as it is, any other error's message the same way. The stack is a
    // bug report's business, printed only when WAIRON_DEBUG is set.
    if (err instanceof WaironError) {
      logger.error(err.message);
    } else {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(message || String(err));
      if (process.env.WAIRON_DEBUG && err instanceof Error && err.stack) process.stderr.write(`${err.stack}\n`);
    }
    process.exit(1);
  }
}

/** mcp_hosting_portal.serveHere, reached from the relay's bundle: the MCP server module is loaded only now. */
export async function serveHere(hello: SharedSessionHello, journal: RelayJournal, buildStamp: BuildStamp | null): Promise<void> {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { serveHere: serve } = require('../mcp/server.js') as typeof import('../mcp/server.js');
  /* eslint-enable @typescript-eslint/no-require-imports */
  await serve(hello, journal, buildStamp);
}
