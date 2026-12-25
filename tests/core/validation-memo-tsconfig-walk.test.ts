import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// The tsconfig include walk the compiler makes, as an input of the validation
// memo. Only what the compiler's include/exclude matcher looked at is traced:
// a file appearing in an excluded folder (a build output in dist), a write to
// the local-state folder (.wai/.local, where `wairon review approve` writes)
// and a change inside a nested checkout (an agent worktree) keep the remembered
// entry; a new source file in an included folder still runs the gate again.
// ---------------------------------------------------------------------------

const gateRuns = { owner: 0 };
vi.mock('../../src/core/spec-validator.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/spec-validator.js')>();
  return {
    ...actual,
    validateProjectFresh: (...args: Parameters<typeof actual.validateProjectFresh>) => {
      gateRuns.owner += 1;
      return actual.validateProjectFresh(...args);
    },
  };
});

const { validateProject } = await import('../../src/core/validation.js');
const { runWithProjectRoot } = await import('../../src/utils/fs.js');
const { invalidateSpecCache } = await import('../../src/core/specs.js');

const now = "'2026-12-25T06:38:38.707Z'";
let base: string;
let root: string;
let cache: string;
let previousCache: string | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeProject(): void {
  const spec = (rel: string, lines: string[]) => write(path.join(root, '.wai', 'specs', ...rel.split('/')), `${lines.join('\n')}\n`);
  write(path.join(root, '.wai', 'project.yaml'), ["schemaVersion: '1.0.0'", 'id: walk', 'name: walk', 'projectType: backend', 'targets: []', 'rules: {}', `createdAt: ${now}`, `updatedAt: ${now}`, ''].join('\n'));
  spec('.index.yaml', ['schemaVersion: 1.0.0', 'name: walk', 'vision: a walk fixture', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/.index.yaml', ['id: billing', 'name: billing', 'description: Manages payment records and invoices within the application.', 'parentSystem: walk', 'publicInterfaces: []', 'trustedLinks: []', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.index.yaml', ['id: invoice_store', 'name: Invoice Store', 'description: Holds the invoices of the billing subsystem in memory and answers them by id.', 'subsystem: billing', 'componentType: Store', 'owns: []', 'dependsOn: []', 'durability: ram-projection', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.interface.yaml', ['id: iinvoice_store', 'name: Invoice Store Contract', 'description: Keeps an invoice and answers it back.', 'component: invoice_store', 'methods:', '  - name: put', '    description: Keep one invoice under its text.', "    signature: 'put(invoice: string): void'", '    returns: void', '    params:', '      - name: invoice', '        type: string', '        description: The invoice text', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  spec('billing/invoice_store/.implementation.yaml', ['id: invoice_store_impl', 'name: Invoice Store Implementation', 'description: An in-memory list of invoices.', 'contract: iinvoice_store', 'sourcePath: src/store.ts', 'methods:', '  - name: put', '    narrative:', '      - stepNumber: 1', '        description: Append the invoice to the held list', '        type: local', '      - stepNumber: 2', '        description: Done', '        type: return', '        outcome: kept', 'status: draft', `createdAt: ${now}`, `updatedAt: ${now}`]);
  write(path.join(root, 'src', 'store.ts'), 'const held: string[] = [];\nexport function put(invoice: string): void { held.push(invoice); }\n');
  write(path.join(root, 'tsconfig.json'), '{ "compilerOptions": { "outDir": "dist" }, "include": ["**/*"], "exclude": ["dist", "notes"] }\n');
  // A nested checkout below the project (an agent worktree): a folder with a `.git` of its own.
  write(path.join(root, '.claude', 'worktrees', 'agent-1', '.git'), 'gitdir: ../../../.git/worktrees/agent-1\n');
  write(path.join(root, '.claude', 'worktrees', 'agent-1', 'src', 'copy.ts'), 'export const copy = 1;\n');
  write(path.join(root, '.wai', '.local', 'approved', 'view.json'), '{}\n');
  // The build output folder, there already (as after a first build).
  write(path.join(root, 'dist', 'index.js'), 'exports.ok = 1;\n');
  invalidateSpecCache();
}

const run = () => runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));

/** The folders the result file's remembered entry lists as inputs. */
function listedInputs(): string[] {
  const folder = path.join(cache, 'validation-results');
  const entries = fs.readdirSync(folder).flatMap((f) => JSON.parse(fs.readFileSync(path.join(folder, f), 'utf8')) as { inputs: { listed: string[] } }[]);
  return entries.flatMap((e) => e.inputs.listed);
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-walk-')));
  root = path.join(base, 'walk');
  cache = path.join(base, 'cache');
  previousCache = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = cache;
  gateRuns.owner = 0;
  makeProject();
});
afterEach(() => {
  if (previousCache === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previousCache;
  invalidateSpecCache();
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

describe('validation memo: the tsconfig include walk', () => {
  it('lists as inputs only the folders the matcher visits: never dist (excluded), .wai/.local or a nested checkout', () => {
    run();
    const listed = listedInputs().map((p) => path.relative(root, p).split(path.sep).join('/'));
    expect(listed).toContain('src');
    expect(listed.some((p) => p === 'dist' || p.startsWith('dist/'))).toBe(false);
    expect(listed.some((p) => p.startsWith('.wai/.local'))).toBe(false);
    expect(listed.some((p) => p.startsWith('.claude/worktrees/agent-1'))).toBe(false);
  });

  it('keeps the remembered entry across a build output in dist, a write to .wai/.local and a change in a nested checkout', () => {
    run();
    run();
    expect(gateRuns.owner).toBe(1);
    write(path.join(root, 'dist', 'store.js'), 'exports.put = () => {};\n');
    run();
    expect(gateRuns.owner, 'a build output in dist').toBe(1);
    write(path.join(root, '.wai', '.local', 'approved', 'other.json'), '{ "approved": true }\n');
    run();
    expect(gateRuns.owner, 'a write to .wai/.local').toBe(1);
    write(path.join(root, '.claude', 'worktrees', 'agent-1', 'src', 'copy.ts'), 'export const copy = 2;\n');
    run();
    expect(gateRuns.owner, 'a change in a nested checkout').toBe(1);
  });

  it('runs the gate again for a new source file in an included folder', () => {
    run();
    write(path.join(root, 'src', 'ledger.ts'), 'export const ledger: string[] = [];\n');
    run();
    expect(gateRuns.owner).toBe(2);
  });
});
