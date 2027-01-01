// ---------------------------------------------------------------------------
// The entry of a project's worker thread in the shared wairon, built to
// dist/cli/project-thread.js: nothing but a run-time require of the full CLI
// bundle (dist/cli/main.js beside it, src/cli/main.ts run from source) and the
// call of its serveProjectThread trampoline, so no second copy of the MCP server
// is built. The bundler leaves a require of a computed path alone.
// ---------------------------------------------------------------------------

import * as path from 'path';

const main = path.extname(__filename) === '.ts' ? path.resolve(__dirname, '..', '..', 'cli', 'main.ts') : path.join(__dirname, 'main.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bundle = require(main) as { serveProjectThread(): Promise<void> };
// A failure here ends the thread: the shared wairon's main thread hears of it and logs why.
void bundle.serveProjectThread();
