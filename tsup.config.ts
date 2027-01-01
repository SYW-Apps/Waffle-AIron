import { defineConfig } from 'tsup';

export default defineConfig({
  // The `wairon` bin is a thin dispatcher (cli/index): it loads the relay's small bundle
  // (cli/relay) for exactly `wairon mcp serve`, and the full CLI (cli/main) for anything
  // else, each by a require of a path computed at run time, which the bundler leaves alone.
  // The entry of a project's worker thread in the shared wairon (cli/project-thread) is a
  // few lines that require the full CLI the same way.
  entry: {
    'cli/index': 'src/cli/index.ts',
    'cli/main': 'src/cli/main.ts',
    'cli/relay': 'src/mcp/shared/serve-stdio.ts',
    'cli/project-thread': 'src/mcp/shared/project-thread-entry.ts',
    index: 'src/index.ts',
    'core/validation-runner': 'src/core/validation-runner.ts',
  },
  format: ['cjs'],
  target: 'node22',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // TypeScript declarations for the LIBRARY entry only (package.json `types`):
  // the CLI entry is an executable, never imported. One rolled-up dist/index.d.ts.
  dts: { entry: { index: 'src/index.ts' } },
  splitting: false,
  bundle: true,
  // swagger-ui-dist ships ~1.5 MB of prebuilt browser assets we read from disk at
  // runtime (never import) — keep it external so it isn't inlined into the bundle.
  external: ['swagger-ui-dist'],
  // @wairon/sdk is an UNPUBLISHED workspace sibling (source under sdk/). tsup
  // externalizes package.json dependencies by default, but the distributed CLI /
  // hosting image has no node_modules/@wairon/sdk to resolve at runtime — so bundle
  // it (and its pure-JS zip dep fflate) INTO dist. js-yaml stays external (a real
  // root dependency present in the runtime node_modules).
  noExternal: ['@wairon/sdk', 'fflate', 'chalk', 'commander', 'inquirer'],
  // Copy non-TS assets (YAML templates, bundles) into dist
  // These are referenced at runtime by the CLI
  loader: {
    '.yaml': 'copy',
    '.yml': 'copy',
    '.md': 'copy',
  },
});
