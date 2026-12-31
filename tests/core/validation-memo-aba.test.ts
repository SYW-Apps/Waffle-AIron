import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// The validation memo and an edit undone while the gate runs (A -> B -> A).
//
// Another process edits an input after the memo took its fingerprints and
// before the gate reads it, then writes the original bytes back after the
// memo's proof. The gate answered for B while the disk, and every fingerprint
// taken from it, say A. The memo must never remember that answer: what it
// remembers must be what the gate answers for A. Here the edit is made right
// before the gate runs, and undone right after the proof (movedSince) looked,
// in both directions: A valid and B invalid, and A invalid and B valid.
// ---------------------------------------------------------------------------

let beforeGate: (() => void) | undefined;
/** Called after each proof look at a trace; answers true once it has acted. */
let afterProof: ((trace: { paths: Map<string, string> }) => boolean) | undefined;

vi.mock('../../src/core/spec-validator.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/spec-validator.js')>();
  return {
    ...actual,
    validateProjectFresh: (...args: Parameters<typeof actual.validateProjectFresh>) => {
      const hook = beforeGate;
      beforeGate = undefined;
      hook?.();
      return actual.validateProjectFresh(...args);
    },
  };
});

vi.mock('../../src/io/files.js', async (orig) => {
  const actual = await orig<typeof import('../../src/io/files.js')>();
  return {
    ...actual,
    movedSince: (...args: Parameters<typeof actual.movedSince>) => {
      const moved = actual.movedSince(...args);
      if (afterProof?.(args[0])) afterProof = undefined;
      return moved;
    },
  };
});

const { validateProject } = await import('../../src/core/validation.js');
const { runWithProjectRoot } = await import('../../src/utils/fs.js');
const { invalidateSpecCache } = await import('../../src/core/specs.js');

const now = "'2026-11-07T10:00:00Z'";
const VALID = 'id: alpha\nname: Alpha\nkind: api\n';
const INVALID = 'id: alpha\nname: Alpha\nkind: misspelt\n';
let base: string;
let root: string;
let previousCache: string | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A project with its specs and its catalogue in .wai (both under the tree fingerprint), and a second catalogue-like input outside it. */
function makeProject(catalogue: string): void {
  write(path.join(root, '.wai', 'project.yaml'), [
    "schemaVersion: '1.0.0'", 'name: aba', 'projectType: backend', 'targets: []', 'rules: {}',
    ...(catalogue === '.wai/catalogue' ? [] : [`catalogue: ${catalogue}`]),
    `createdAt: ${now}`, `updatedAt: ${now}`, '',
  ].join('\n'));
  write(path.join(root, '.wai', 'specs', '.index.yaml'), `schemaVersion: 1.0.0\nname: aba\nvision: a fixture\ncreatedAt: ${now}\nupdatedAt: ${now}\n`);
  write(path.join(root, '.wai', 'specs', 'billing', '.index.yaml'), `id: billing\nname: billing\ndescription: Manages payment records and invoices within the application.\nparentSystem: aba\npublicInterfaces: []\ntrustedLinks: []\nstatus: draft\ncreatedAt: ${now}\nupdatedAt: ${now}\n`);
  invalidateSpecCache();
}

const run = () => runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));
const invalid = (): boolean => run().issues.some((i) => i.code === 'EXTERNAL_CATALOGUE_INVALID');

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-aba-')));
  root = path.join(base, 'p');
  previousCache = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = path.join(base, 'cache');
});
afterEach(() => {
  beforeGate = undefined;
  afterProof = undefined;
  if (previousCache === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previousCache;
  invalidateSpecCache();
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

/** Edit the entry right before the gate reads it, undo the edit right after the proof looked; then judge what the memo remembered. */
function aba(entry: string, a: string, b: string): { during: boolean; next: boolean } {
  write(entry, a);
  beforeGate = () => {
    write(entry, b);
    // Undone right after the proof looked at the trace that read the entry.
    afterProof = (trace) => {
      if (![...trace.paths.keys()].some((p) => p.toLowerCase() === path.resolve(entry).toLowerCase())) return false;
      write(entry, a);
      return true;
    };
  };
  const during = run().issues.some((i) => i.code === 'EXTERNAL_CATALOGUE_INVALID');
  expect(fs.readFileSync(entry, 'utf8')).toBe(a);
  return { during, next: invalid() };
}

describe('validation memo: an edit undone while the gate runs (A -> B -> A)', () => {
  for (const [name, a, b] of [['A valid, B invalid', VALID, INVALID], ['A invalid, B valid', INVALID, VALID]] as const) {
    it(`a catalogue entry under .wai (the tree fingerprint's): ${name} — the next run answers for A`, () => {
      makeProject('.wai/catalogue');
      const r = aba(path.join(root, '.wai', 'catalogue', 'alpha.yaml'), a, b);
      expect(r.during).toBe(b === INVALID);
      // What the gate answers for A (a cold run reports the misspelt kind exactly when A holds it).
      expect(r.next).toBe(a === INVALID);
    });

    it(`a shared catalogue entry outside the project (a traced input): ${name} — the next run answers for A`, () => {
      makeProject('../catalogue');
      const r = aba(path.join(base, 'catalogue', 'alpha.yaml'), a, b);
      expect(r.during).toBe(b === INVALID);
      // What the gate answers for A (a cold run reports the misspelt kind exactly when A holds it).
      expect(r.next).toBe(a === INVALID);
    });
  }
});
