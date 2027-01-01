// The full `wairon` CLI (cli_portal): parse argv with the command tree that ./program.ts defines.
// The thin dispatcher (./index.ts) loads it for every command but exactly `wairon mcp serve`; it
// runs nothing when it is loaded. It also re-exports two trampolines into the MCP server: serveHere
// (cli_mcp_adapter.serveMcpHere), which the relay's bundle reaches when a session is served in this
// process, and serveProjectThread (cli_mcp_adapter.serveMcpProjectThread), which the entry of a
// project's thread in the shared wairon reaches.
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { buildProgram } from './program.js';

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

/** The relay's bundle reaches a session served here through this name: the MCP server loads only then. */
export { serveMcpHere as serveHere } from '../commands/mcp.js';

/** The entry of a project's worker thread in the shared wairon reaches the thread's serving through this name. */
export { serveMcpProjectThread as serveProjectThread } from '../commands/mcp.js';
