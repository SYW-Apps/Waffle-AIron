import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// A long-lived process (the stdio MCP server, the dev server) and an edit to a
// source file undone around the code model's build (A -> B -> A).
//
// The code model loader fingerprints the source files, then the compiler reads
// them. Another process writes B after the fingerprint and before the read, and
// writes A back after the build. The model was built from B under A's
// fingerprint. The run that built it is not remembered; but a loader that held
// the model would hand it to the NEXT run of the same process, which then
// answered for B on a tree holding A — and that run was remembered, so a new
// process on the same cache disagreed with a cold one. Here, in one process: a
// run with the edit landing around the build, then a run with nothing
// touched, which must answer for A; then a fresh module graph on the same
// cache (a new process) and one on a cold cache must agree.
// ---------------------------------------------------------------------------

let aroundBuild: { before: () => void; after: () => void } | undefined;

vi.mock('../../src/core/source-analysis.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/source-analysis.js')>();
  return {
    ...actual,
    buildCodeModel: (...args: Parameters<typeof actual.buildCodeModel>) => {
      const hook = aroundBuild;
      aroundBuild = undefined;
      hook?.before();
      try {
        return actual.buildCodeModel(...args);
      } finally {
        hook?.after();
      }
    },
  };
});

const now = "'2026-12-25T04:36:10.190Z'";
const WITH_PUT = 'const held: string[] = [];\nexport function put(invoice: string): void { held.push(invoice); }\n';
const WITHOUT_PUT = 'const held: string[] = [];\nexport function gone(invoice: string): void { held.push(invoice); }\n';
let base: string;
let root: string;
let previousCache: string | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** One Store whose contract's `put` is realized (or not) in src/store.ts. */
function makeProject(): void {
  const spec = (rel: string, lines: string[]) => write(path.join(root, '.wai', 'specs', ...rel.split('/')), `${lines.join('\n')}\n`);
  write(path.join(root, '.wai', 'project.yaml'), ["schemaVersion: '1.0.0'", 'id: tiny', 'name: tiny', 'projectType: backend', 'targets: []', 'rules: {}', `createdAt: ${now}`, `updatedAt: ${now}`, ''].join('\n'));
  spec('.index.yaml', ['schemaVersion: 1.0.0', 'name: tiny', 'vision: Core vision for tiny', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/.index.yaml', ['id: billing', 'name: billing', 'description: Manages payment records and invoices within the application.', 'parentSystem: tiny', 'publicInterfaces: []', 'trustedLinks: []', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.index.yaml', ['id: invoice_store', 'name: Invoice Store', 'description: Holds the invoices of the billing subsystem in memory and answers them by id.', 'subsystem: billing', 'componentType: Store', 'owns: []', 'dependsOn: []', 'durability: ram-projection', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.interface.yaml', ['id: iinvoice_store', 'name: Invoice Store Contract', 'description: Keeps an invoice and answers it back.', 'component: invoice_store', 'methods:', '  - name: put', '    description: Keep one invoice under its text.', "    signature: 'put(invoice: string): void'", '    returns: void', '    params:', '      - name: invoice', '        type: string', '        description: The invoice text', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.implementation.yaml', ['id: invoice_store_impl', 'name: Invoice Store Implementation', 'description: An in-memory list of invoices.', 'contract: iinvoice_store', 'sourcePath: src/store.ts', 'methods:', '  - name: put', '    narrative:', '      - stepNumber: 1', '        description: Append the invoice to the held list', '        type: local', '      - stepNumber: 2', '        description: Done', '        type: return', '        outcome: kept', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
}

/** A run of the owner's gate in a module graph of its own (a fresh process when the modules were reset): whether it reports put unrealized. */
async function unrealized(): Promise<boolean> {
  const { validateProject } = await import('../../src/core/validation.js');
  const { runWithProjectRoot } = await import('../../src/utils/fs.js');
  const result = runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));
  return result.issues.some((i) => i.code === 'UNREALIZED_METHOD');
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-long-')));
  root = path.join(base, 'tiny');
  previousCache = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = path.join(base, 'cache');
  makeProject();
});
afterEach(() => {
  aroundBuild = undefined;
  if (previousCache === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previousCache;
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

describe('validation memo and the code model cache in a long-lived process (A -> B -> A around the build)', () => {
  for (const [name, a, b] of [['A realizes put, B does not', WITH_PUT, WITHOUT_PUT], ['A does not realize put, B does', WITHOUT_PUT, WITH_PUT]] as const) {
    it(`${name}: the next run of the same process, a new process on the same cache and a cold one all answer for A`, async () => {
      vi.resetModules();
      const file = path.join(root, 'src', 'store.ts');
      write(file, a);
      const forA = a === WITHOUT_PUT;
      aroundBuild = { before: () => write(file, b), after: () => write(file, a) };
      // The run the edit lands in answers for B (what the compiler read)...
      expect(await unrealized()).toBe(!forA);
      expect(fs.readFileSync(file, 'utf8')).toBe(a);
      // ...and the next run of the same process answers for A, twice.
      expect(await unrealized()).toBe(forA);
      expect(await unrealized()).toBe(forA);
      // A new process on the same cache.
      vi.resetModules();
      expect(await unrealized()).toBe(forA);
      // A new process on a cold cache.
      process.env.WAIRON_CACHE_DIR = path.join(base, 'cache-cold');
      vi.resetModules();
      expect(await unrealized()).toBe(forA);
    });
  }
});
