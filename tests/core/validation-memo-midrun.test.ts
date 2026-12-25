import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// The validation memo never remembers a run whose inputs moved while it ran.
//
// The gate reads its inputs at the start of a long run; a write that lands
// after the read and before the run ends leaves the result answering for the
// content it read, not the content now on disk. A memo that fingerprinted the
// inputs only after the run stored that result under the NEW content, and the
// next run (in this process or the next) answered it: an invalid design
// written mid-lock was locked by the following `lock --yes`. Here the gate is
// wrapped so a write lands right after it computed its result; the memo must
// answer that result but remember nothing, so the next run sees the write.
// ---------------------------------------------------------------------------

let afterGate: (() => void) | undefined;
/** Fires once, right after the next inputs digest (armed after the gate: the digest the memo stores). */
let afterDigest: (() => void) | undefined;
/** Fires once, at the scan-standing read inside the memo's proof (the second scanInputs after the gate). */
let atProof: (() => void) | undefined;
let scanCalls = 0;

vi.mock('../../src/core/content-fingerprint.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/content-fingerprint.js')>();
  return {
    ...actual,
    digestReads: (...args: Parameters<typeof actual.digestReads>) => {
      const digest = actual.digestReads(...args);
      const hook = afterDigest;
      afterDigest = undefined;
      hook?.();
      return digest;
    },
  };
});

vi.mock('../../src/core/adapters/validator-core.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/adapters/validator-core.js')>();
  return {
    ...actual,
    scanInputs: () => {
      scanCalls += 1;
      if (atProof && scanCalls === 2) {
        const hook = atProof;
        atProof = undefined;
        hook();
      }
      return actual.scanInputs();
    },
  };
});

vi.mock('../../src/core/spec-validator.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/spec-validator.js')>();
  return {
    ...actual,
    validateProjectFresh: (...args: Parameters<typeof actual.validateProjectFresh>) => {
      const result = actual.validateProjectFresh(...args);
      const hook = afterGate;
      afterGate = undefined;
      hook?.();
      return result;
    },
  };
});

const { validateProject } = await import('../../src/core/validation.js');
const { runWithProjectRoot } = await import('../../src/utils/fs.js');
const { invalidateSpecCache } = await import('../../src/core/specs.js');

const now = "'2026-11-07T10:00:00Z'";
let base: string;
let root: string;
let previousCache: string | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A project whose specs live in `blueprints` (outside .wai), reading a shared catalogue in `../catalogue`. */
function makeProject(): void {
  write(path.join(root, '.wai', 'project.yaml'), [
    "schemaVersion: '1.0.0'", 'name: midrun', 'projectType: backend', 'targets: []', 'rules: {}',
    'paths:', '  specsDir: blueprints', 'catalogue: ../catalogue', `createdAt: ${now}`, `updatedAt: ${now}`, '',
  ].join('\n'));
  write(path.join(root, 'blueprints', '.index.yaml'), `schemaVersion: 1.0.0\nname: midrun\nvision: a fixture\ncreatedAt: ${now}\nupdatedAt: ${now}\n`);
  write(path.join(root, 'blueprints', 'billing', '.index.yaml'), billing(''));
  write(path.join(base, 'catalogue', 'alpha.yaml'), 'id: alpha\nname: Alpha\nkind: api\n');
  invalidateSpecCache();
}

function billing(extra: string): string {
  return `id: billing\nname: billing\ndescription: Manages payment records and invoices within the application.\nparentSystem: midrun\npublicInterfaces: []\ntrustedLinks: []\nstatus: draft\ncreatedAt: ${now}\nupdatedAt: ${now}\n${extra}`;
}

const run = () => runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));
const codes = (r: ReturnType<typeof run>): string[] => r.issues.filter((i) => i.severity === 'error').map((i) => i.code ?? '');

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-midrun-')));
  root = path.join(base, 'p');
  previousCache = process.env.WAIRON_CACHE_DIR;
  process.env.WAIRON_CACHE_DIR = path.join(base, 'cache');
  makeProject();
});
afterEach(() => {
  afterGate = undefined;
  afterDigest = undefined;
  atProof = undefined;
  if (previousCache === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previousCache;
  invalidateSpecCache();
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

describe('validation memo: a write landing while the gate runs', () => {
  it('a spec outside .wai written mid-run: the run is answered as read, never remembered, and the next run sees the write', () => {
    expect(codes(run())).toEqual([]);
    // The control: an untouched run is remembered (the next answers without running the gate).
    let ran = false;
    afterGate = () => { ran = true; };
    expect(codes(run())).toEqual([]);
    expect(ran).toBe(false);
    // A fresh process's view: drop the memory entry by moving an input, then restore it.
    write(path.join(base, 'catalogue', 'beta.yaml'), 'id: beta\nname: Beta\nkind: api\n');
    afterGate = () => write(path.join(root, 'blueprints', 'billing', '.index.yaml'), billing('group: missing_group\n'));
    expect(codes(run())).toEqual([]);
    // Not remembered: the next run runs the gate over the content now on disk.
    expect(codes(run())).toContain('GROUP_UNKNOWN');
  });

  it('a write landing right after the stored digest, before the proof: the proof sees it, nothing is remembered', () => {
    expect(codes(run())).toEqual([]);
    write(path.join(base, 'catalogue', 'beta.yaml'), 'id: beta\nname: Beta\nkind: api\n');
    afterGate = () => {
      afterDigest = () => write(path.join(root, 'blueprints', 'billing', '.index.yaml'), billing('group: missing_group\n'));
    };
    expect(codes(run())).toEqual([]);
    expect(codes(run())).toContain('GROUP_UNKNOWN');
  });

  it('a write landing inside the proof, after the digest: the stored digest names what the run read, so the next run runs again', () => {
    expect(codes(run())).toEqual([]);
    write(path.join(base, 'catalogue', 'beta.yaml'), 'id: beta\nname: Beta\nkind: api\n');
    afterGate = () => {
      scanCalls = 0;
      atProof = () => write(path.join(root, 'blueprints', 'billing', '.index.yaml'), billing('group: missing_group\n'));
    };
    expect(codes(run())).toEqual([]);
    expect(atProof).toBeUndefined();
    expect(codes(run())).toContain('GROUP_UNKNOWN');
  });

  it('a shared catalogue entry written mid-run: never remembered', () => {
    write(path.join(base, 'catalogue', 'beta.yaml'), 'id: beta\nname: Beta\nkind: api\n');
    afterGate = () => write(path.join(base, 'catalogue', 'alpha.yaml'), 'id: alpha\nname: Alpha\nkind: misspelt\n');
    expect(codes(run())).toEqual([]);
    expect(codes(run())).toContain('EXTERNAL_CATALOGUE_INVALID');
  });

  it('a file under .wai written mid-run: never remembered', () => {
    afterGate = () => {
      const file = path.join(root, '.wai', 'project.yaml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('catalogue: ../catalogue', 'catalogue: ../catalogue-gone'));
    };
    const first = run();
    const second = run();
    expect(JSON.stringify(second.issues)).not.toBe(JSON.stringify(first.issues));
  });
});
