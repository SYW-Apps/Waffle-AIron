#!/usr/bin/env node

// The `wairon` binary's thin dispatcher (cli_portal): clean up after a self-update, then load the
// relay's small bundle for exactly `wairon mcp serve`, and the full CLI (./main) for anything else.
// It imports nothing else of the CLI, and never reads WAIRON_MCP_SHARED: the relay decides that.
// Built, the entries sit beside this file (dist/cli/relay.js, dist/cli/main.js); run from source
// under tsx, they are the source modules, loaded with the extension this file was loaded with.
import * as path from 'path';
import { cleanStaleBinary } from '../commands/update.js';

// Clean up any .old binary left over from a previous Windows self-update
cleanStaleBinary();

/** Load an entry by a path computed at run time, which the bundler leaves unresolved. */
function load<T>(built: string, source: string): T {
  const fromSource = path.extname(__filename) === '.ts';
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(fromSource ? path.resolve(__dirname, source) : path.join(__dirname, built)) as T;
}

/** Exactly `wairon mcp serve`, with no further argument or flag. */
const relayed = process.argv.length === 4 && process.argv[2] === 'mcp' && process.argv[3] === 'serve';

if (relayed) {
  const relay = load<{ startMcpServer(): Promise<void> }>('relay.js', '../mcp/shared/serve-stdio.ts');
  relay.startMcpServer().catch((err: unknown) => {
    // One line, as the full CLI prints a failure; the stack only when WAIRON_DEBUG is set.
    process.stderr.write(`✖ ${err instanceof Error ? err.message : String(err)}\n`);
    if (process.env.WAIRON_DEBUG && err instanceof Error && err.stack) process.stderr.write(`${err.stack}\n`);
    process.exit(1);
  });
} else {
  load<{ runCli(): Promise<void> }>('main.js', 'main.ts').runCli();
}
