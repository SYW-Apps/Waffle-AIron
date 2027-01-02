import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// The validation memo and what the TypeScript compiler reads itself: here the
// base configuration a tsconfig.json `extends`, which holds the `paths` mapping
// a narrated call resolves through. The compiler reads it through its file
// system, which wairon routes through the files adapter, so the read is traced
// with its identity and the remembered answer moves with it. Only the base is
// edited; the warm answer must equal a cold one, in both directions, in one
// process and in a new one on the same cache.
// ---------------------------------------------------------------------------

const now = "'2026-12-25T06:38:38.707Z'";
const TO_STORE = '{ "compilerOptions": { "baseUrl": ".", "paths": { "@store": ["./src/store.ts"] } } }\n';
const TO_OTHER = '{ "compilerOptions": { "baseUrl": ".", "paths": { "@store": ["./src/other.ts"] } } }\n';
let base: string;
let root: string;
let previousCache: string | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** invoicing.issue narrates a call to invoice_store.put; src/user.ts imports `put` from '@store', which the base config maps. */
function makeProject(): void {
  const spec = (rel: string, lines: string[]) => write(path.join(root, '.wai', 'specs', ...rel.split('/')), `${lines.join('\n')}\n`);
  write(path.join(root, '.wai', 'project.yaml'), ["schemaVersion: '1.0.0'", 'id: tiny', 'name: tiny', 'projectType: backend', 'targets: []', 'rules: {}', `createdAt: ${now}`, `updatedAt: ${now}`, ''].join('\n'));
  spec('.index.yaml', ['schemaVersion: 1.0.0', 'name: tiny', 'vision: Core vision for tiny', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/.index.yaml', ['id: billing', 'name: billing', 'description: Manages payment records and invoices within the application.', 'parentSystem: tiny', 'publicInterfaces: []', 'trustedLinks: []', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.index.yaml', ['id: invoice_store', 'name: Invoice Store', 'description: Holds the invoices of the billing subsystem in memory and answers them by id.', 'subsystem: billing', 'componentType: Store', 'owns: []', 'dependsOn: []', 'durability: ram-projection', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.interface.yaml', ['id: iinvoice_store', 'name: Invoice Store Contract', 'description: Keeps an invoice and answers it back.', 'component: invoice_store', 'methods:', '  - name: put', '    description: Keep one invoice under its text.', "    signature: 'put(invoice: string): void'", '    returns: void', '    params:', '      - name: invoice', '        type: string', '        description: The invoice text', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.implementation.yaml', ['id: invoice_store_impl', 'name: Invoice Store Implementation', 'description: An in-memory list of invoices.', 'contract: iinvoice_store', 'sourcePath: src/store.ts', 'methods:', '  - name: put', '    narrative:', '      - stepNumber: 1', '        description: Append the invoice to the held list', '        type: local', '      - stepNumber: 2', '        description: Done', '        type: return', '        outcome: kept', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoicing/.index.yaml', ['id: invoicing', 'name: Invoicing', 'description: Issues an invoice by keeping it in the invoice store.', 'subsystem: billing', 'componentType: Orchestrator', 'owns: []', 'dependsOn:', '  - invoice_store', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoicing/.interface.yaml', ['id: iinvoicing', 'name: Invoicing Contract', 'description: Issues invoices.', 'component: invoicing', 'methods:', '  - name: issue', '    description: Issue one invoice.', "    signature: 'issue(invoice: string): void'", '    returns: void', '    params:', '      - name: invoice', '        type: string', '        description: The invoice text', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoicing/.implementation.yaml', ['id: invoicing_impl', 'name: Invoicing Implementation', 'description: Keeps the invoice.', 'contract: iinvoicing', 'sourcePath: src/user.ts', 'methods:', '  - name: issue', '    narrative:', '      - stepNumber: 1', '        description: Keep the invoice', '        type: call', '        targetComponent: invoice_store', '        targetMethod: put', '      - stepNumber: 2', '        description: Done', '        type: return', '        outcome: issued', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  write(path.join(root, 'src', 'store.ts'), 'const held: string[] = [];\nexport function put(invoice: string): void { held.push(invoice); }\n');
  write(path.join(root, 'src', 'other.ts'), 'const elsewhere: string[] = [];\nexport function put(invoice: string): void { elsewhere.push(invoice); }\n');
  write(path.join(root, 'src', 'user.ts'), "import { put } from '@store';\nexport function issue(invoice: string): void { put(invoice); }\n");
  write(path.join(root, 'tsconfig.json'), '{ "extends": "./tsconfig.base.json" }\n');
}

/** The owner's gate in the current module graph: its findings' codes, sorted, as a comparable answer. */
async function answer(): Promise<string> {
  const { validateProject } = await import('../../src/core/validation.js');
  const { runWithProjectRoot } = await import('../../src/utils/fs.js');
  const result = runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));
  return result.issues.map((i) => `${i.severity}:${i.code}`).sort().join(',');
}

/** What a cold process on a cold cache answers for the tree as it stands. */
async function cold(): Promise<string> {
  const kept = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = path.join(base, `cold-${Math.random().toString(36).slice(2)}`);
  vi.resetModules();
  try {
    return await answer();
  } finally {
    process.env.WAIRON_CACHE_DIR = kept;
    vi.resetModules();
  }
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-tsx-')));
  root = path.join(base, 'tiny');
  previousCache = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = path.join(base, 'cache');
  makeProject();
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previousCache;
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

describe('validation memo: an edit of only the config a tsconfig.json extends', () => {
  for (const [name, a, b] of [['store -> other', TO_STORE, TO_OTHER], ['other -> store', TO_OTHER, TO_STORE]] as const) {
    it(`${name}: warm equals cold after the edit and after it is undone, in one process and in a new one`, async () => {
      const baseConfig = path.join(root, 'tsconfig.base.json');
      write(baseConfig, a);
      const forA = await cold();
      write(baseConfig, b);
      const forB = await cold();
      // The mapping changes what the narrated call resolves to: the two trees answer differently.
      expect(forB).not.toBe(forA);
      write(baseConfig, a);
      // One process (a long-lived server): remember A, edit only the base, then undo it.
      vi.resetModules();
      expect(await answer()).toBe(forA);
      expect(await answer()).toBe(forA);
      write(baseConfig, b);
      expect(await answer()).toBe(forB);
      expect(await answer()).toBe(forB);
      write(baseConfig, a);
      expect(await answer()).toBe(forA);
      // A new process on the same cache, after each direction.
      vi.resetModules();
      expect(await answer()).toBe(forA);
      write(baseConfig, b);
      vi.resetModules();
      expect(await answer()).toBe(forB);
    }, 300_000);
  }
});
