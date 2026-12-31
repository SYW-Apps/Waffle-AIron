import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeSpecFile } from '../../src/core/spec-files.js';
import { ComponentSpecSchema, ImplementationSpecSchema, InterfaceSpecSchema } from '../../src/models/index.js';
import * as admin from '../../src/server/admin.js';
import * as hostedLock from '../../src/server/hosted-lock.js';
import { LockValidationError } from '../../src/server/errors.js';
import { lockProject, approveDesign, readiness, reviewProject } from '../../src/server/projectlifecycle.js';
import * as hostCore from '../../src/server/adapters/core.js';
import { computeApprovalId, validateAsComplete } from '../../src/server/adapters/validator.js';
import { registerProjectRecord } from '../../src/server/projects.js';
import { upgradeMembers as upgradeMemberRecords } from '../../src/server/members.js';
import { createCredential, hashToken } from '../../src/server/credentials.js';
import { setAssignment } from '../../src/server/permissions.js';
import { configureInstance } from '../../src/server/approval-policy.js';
import { listApprovalRequests } from '../../src/server/approvals.js';
import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { readLockRecordAt, type LockRecord } from '../../src/core/lockfile.js';
import { buildApprovalFamily, type ApprovalFamily } from '../helpers/reference-family.js';
import type { ApproverIdentity } from '../../src/models/lock.js';
import type { ApiKeyRecord, Capability, HostConfig, PermissionValue, PrincipalSubject } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// The hosted lock (hosted_lock.execute, which lockProject and the approval
// workflow both reach) runs the same flow as `wairon lock`: refresh the owed
// build inputs, capture the approval identity, validate as complete, gate on
// the design half, honour composition.requireApprovedMembers, re-confirm the
// identity, write a format-4 record (the project's own approval; its direct
// members' release keys beside it as evidence).
// The lock is an action that carries out an approval made on the review page:
// it is refused until the design is approved for its current identity, and the
// record it writes certifies exactly the identity that was approved.
//
// Real temp directories throughout: a real instance data dir, the approval
// family registered as a hosted project, and every machine-global location
// (HOME, USERPROFILE, APPDATA) redirected into a temp home.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const APPROVER: ApproverIdentity = { id: 'u-approver', name: 'Approver', source: 'hosted' };
const STAMP = '2026-09-30T00:00:00.000Z';
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'WAIRON_ADMIN_TOKEN'] as const;

let fam: ApprovalFamily;
let home: string;
let dataDir: string;
let cfg: HostConfig;
let savedEnv: (readonly [string, string | undefined])[];

beforeEach(() => {
  savedEnv = ENV_KEYS.map((k) => [k, process.env[k]] as const);
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-approval-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = home;
  process.env.WAIRON_ADMIN_TOKEN = MASTER;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-approval-data-'));
  cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  fam = buildApprovalFamily();
  // The approval family IS the hosted project "top"; the stage-7 upgrade makes
  // each of its members (mid, mid's leaf, sib) a hosted record of its own.
  registerProjectRecord(dataDir, 'top', fam.top);
  invalidateSpecCache();
  expect(upgradeMemberRecords({ dataDir }, true).applied).toBe(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const dir of [fam.top, dataDir, home]) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  }
});

/** The hosted lock of a project's own record, and the identity a lock of it would certify now. */
const executeApprovedLock = (c: HostConfig, id: string, approver: ApproverIdentity, expected?: string): LockRecord => hostedLock.execute(c, id, approver, expected).record;
const gateIdentity = (c: HostConfig, id: string): string => hostedLock.identity(c, id);

const lockFile = (dir: string): string => path.join(dir, '.wai', 'lock.json');
const pin = (record: LockRecord): string => `${record.stateId.algorithm}:${record.stateId.digest}`;

/** A spec edit at `dir`, then a cold cache — the next read sees the new tree. */
function touch(dir: string, note: string): void {
  fam.touch(dir, note);
  invalidateSpecCache();
}

/** sha256 over every file below a directory (relative path + bytes). */
function dirHash(dir: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      // The tree write lock's generation files stay on disk by design: not content.
      if (e.name.startsWith('.spec-write.lock')) continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else h.update(path.relative(dir, p)).update(fs.readFileSync(p));
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Each member approved at its own root, bottom-up, through its own hosted record's lock. */
function lockMembers(): void {
  executeApprovedLock(cfg, 'leaf', APPROVER);
  executeApprovedLock(cfg, 'mid', APPROVER);
  executeApprovedLock(cfg, 'sib', APPROVER);
  invalidateSpecCache();
}

/**
 * Give `sib` one component whose implementation names a source file that does
 * not exist yet: planned (SOURCE_FILE_PLANNED, a notice) with a design that is
 * otherwise sound.
 */
/** `broken`: the method names a module outside the project root — SOURCE_PATH_ESCAPES_ROOT, a code error. */
function addUnimplementedComponent(broken = false): void {
  const dir = path.join(fam.sib, '.wai', 'specs', 'aside', 'engine');
  writeSpecFile(path.join(dir, '.index.yaml'), ComponentSpecSchema.parse({
    id: 'engine', name: 'engine', description: 'The engine component', subsystem: 'aside',
    componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(path.join(dir, '.interface.yaml'), InterfaceSpecSchema.parse({
    id: 'iengine', name: 'iengine', description: 'The engine contract', component: 'engine',
    methods: [{ name: 'run', description: 'Run once', signature: 'run(): void', returns: 'void', params: [] }],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(path.join(dir, '.implementation.yaml'), ImplementationSpecSchema.parse({
    id: 'engine_impl', name: 'engine_impl', description: 'The engine, not written yet', contract: 'iengine',
    sourcePath: 'src/engine.ts',
    methods: [{ name: 'run', ...(broken ? { sourcePath: '../outside/engine-run.ts' } : {}), narrative: [{ stepNumber: 1, description: 'Do the one thing', type: 'local' }] }],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  invalidateSpecCache();
}

describe('hosted lock — format 4', () => {
  it("records format 4: the four parts, code beside the claim, the design half, the approver, its locked members' keys as evidence", () => {
    executeApprovedLock(cfg, 'leaf', APPROVER);
    executeApprovedLock(cfg, 'mid', APPROVER);
    invalidateSpecCache();

    const record = executeApprovedLock(cfg, 'top', APPROVER);

    expect(record.format).toBe(4);
    expect(record.children).toBeUndefined();
    // Each member's own lock is its approval: the parent keeps only its locked direct members' release keys beside its own (sib holds none).
    expect(Object.keys(record.members ?? {})).toEqual(['mid']);
    expect(record.lockedBy).toEqual(APPROVER);
    expect(Object.keys(record.parts ?? {}).sort()).toEqual(['composition', 'design', 'rules', 'selections']);
    expect(record.code).toBeDefined();
    expect(record.code!.analyzer.doctrineDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(record.code!.codes).toBeUndefined();
    expect(record.validationResult).toMatchObject({ valid: true, errors: 0 });
    expect(record.stateId.algorithm).toBe('sha256+design+policy');
    // What was written is what was returned, and it carries no `children`.
    expect(readLockRecordAt(fam.top)).toMatchObject({ format: 4, parts: record.parts, stateId: record.stateId });
    expect(fs.readFileSync(lockFile(fam.top), 'utf8')).not.toContain('"children"');
    // The record certifies the tree as it stands: the hosted lock state reads locked.
    expect(runWithProjectRoot(fam.top, () => hostCore.readLockState(computeApprovalId())).state).toBe('locked');
  });

  it('a member-scoped lock records the member at its own root and writes nothing at the parent', () => {
    const leaf = executeApprovedLock(cfg, 'leaf', APPROVER);
    expect(leaf.format).toBe(4);
    expect(readLockRecordAt(fam.leaf)).toMatchObject({ stateId: leaf.stateId });
    expect(fs.existsSync(lockFile(fam.mid))).toBe(false);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);
  });
});

describe('hosted lock — what it answers', () => {
  it('answers the persisted record, the pin outcomes of the refresh and the input debts that remain', () => {
    const outcome = hostedLock.execute(cfg, 'leaf', APPROVER);
    expect(outcome.record.format).toBe(4);
    expect(outcome.record.lockedBy).toEqual(APPROVER);
    // Nothing was owed: no pin was taken, and nothing remains owed.
    expect(outcome.pins).toEqual([]);
    expect(outcome.debts).toEqual([]);
  });
});

describe('hosted lock — code findings are recorded beside the claim and never refuse', () => {
  it('a design with no code yet locks with no code errors: its planned file is a notice', () => {
    addUnimplementedComponent();
    const run = runWithProjectRoot(fam.sib, () => validateAsComplete());
    expect(run.issues.filter((i) => i.code === 'SOURCE_FILE_PLANNED').map((i) => i.severity)).toEqual(['notice']);
    const record = executeApprovedLock(cfg, 'sib', APPROVER);
    expect(record.code!.errors).toBe(0);
  });

  it('a design whose code is broken still locks; the code errors are counted under `code`, not in validationResult', () => {
    addUnimplementedComponent(true);
    // The as-complete run does report the code finding, as an error …
    const run = runWithProjectRoot(fam.sib, () => validateAsComplete());
    expect(run.issues.filter((i) => i.code === 'SOURCE_PATH_ESCAPES_ROOT' && i.severity === 'error')).not.toHaveLength(0);

    const record = executeApprovedLock(cfg, 'sib', APPROVER);

    expect(record.code!.errors).toBeGreaterThanOrEqual(1);
    expect(record.validationResult).toMatchObject({ valid: true, errors: 0 });
    expect(readLockRecordAt(fam.sib)).toMatchObject({ stateId: record.stateId });
  });

  it('the lockProject outcome states the code findings beside the claim', () => {
    addUnimplementedComponent(true);
    approveDesign(cfg, MASTER, 'sib', shownIdentity(cfg, 'sib'));
    const outcome = lockProject(cfg, MASTER, 'sib');
    expect(outcome.status).toBe('completed');
    expect(outcome.summary).toMatch(/code: [1-9]\d* errors recorded beside the claim/);
    expect(outcome.lock!.code!.errors).toBeGreaterThanOrEqual(1);
  });

  it('a DESIGN error still refuses, and writes nothing', () => {
    // A component whose contract references a type nobody declares: a design error.
    addUnimplementedComponent();
    const iface = path.join(fam.sib, '.wai', 'specs', 'aside', 'engine', '.interface.yaml');
    fs.writeFileSync(iface, fs.readFileSync(iface, 'utf8').replace("returns: void", 'returns: NoSuchType'));
    invalidateSpecCache();
    expect(() => executeApprovedLock(cfg, 'sib', APPROVER)).toThrow(LockValidationError);
    expect(fs.existsSync(lockFile(fam.sib))).toBe(false);
  });
});

describe('hosted lock — composition.requireApprovedMembers', () => {
  it('refuses, naming each direct member not approved and its state, and writes nothing', () => {
    fam.setComposition(['requireApprovedMembers: true']);
    executeApprovedLock(cfg, 'leaf', APPROVER);
    executeApprovedLock(cfg, 'mid', APPROVER);
    touch(fam.mid, 'edited after its lock');

    expect(() => executeApprovedLock(cfg, 'top', APPROVER))
      .toThrow(/requireApprovedMembers.*mid \(drifted\).*sib \(never\)/);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);

    executeApprovedLock(cfg, 'mid', APPROVER);
    executeApprovedLock(cfg, 'sib', APPROVER);
    invalidateSpecCache();
    const record = executeApprovedLock(cfg, 'top', APPROVER);
    expect(record.format).toBe(4);
  });

  it('without the flag the hosted lock proceeds over members never approved, recording none of them', () => {
    const record = executeApprovedLock(cfg, 'top', APPROVER);
    expect(record.format).toBe(4);
    expect((record as unknown as { members?: unknown }).members).toBeUndefined();
  });
});

describe('hosted lock — inputs captured before validation, confirmed before writing', () => {
  it('a spec written between the capture and the write refuses the lock and writes nothing', () => {
    // The injection point is the last collaborator before the confirmation:
    // the real capture still runs, after a real spec write lands on disk.
    const original = hostCore.captureApprovedSpecs;
    vi.spyOn(hostCore, 'captureApprovedSpecs').mockImplementation((...args: Parameters<typeof original>) => {
      touch(fam.top, 'written while the lock ran');
      return original(...args);
    });

    expect(() => executeApprovedLock(cfg, 'top', APPROVER)).toThrow(/design changed while the lock ran/);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);
  });

  it('a member re-approving between the capture and the write does not move the parent approval', () => {
    const original = hostCore.captureApprovedSpecs;
    let once = false;
    vi.spyOn(hostCore, 'captureApprovedSpecs').mockImplementation((...args: Parameters<typeof original>) => {
      if (!once) {
        once = true;
        // A member lock is its own hosted lock at its own root.
        const bound = original(...args);
        executeApprovedLock(cfg, 'sib', APPROVER);
        invalidateSpecCache();
        return bound;
      }
      return original(...args);
    });

    // A member's own lock is outside the parent's identity: the parent's lock is written.
    const record = executeApprovedLock(cfg, 'top', APPROVER);
    expect(fs.existsSync(lockFile(fam.top))).toBe(true);
    expect(readLockRecordAt(fam.top)).toMatchObject({ stateId: record.stateId });
    expect(fs.existsSync(lockFile(fam.sib))).toBe(true);
  });
});

describe('hosted property: parent-lock-writes-nothing-below', () => {
  it('a parent lock leaves every byte below it as it was', () => {
    lockMembers();
    const before = { mid: dirHash(fam.mid), sib: dirHash(fam.sib) };

    const record = executeApprovedLock(cfg, 'top', APPROVER);

    expect(record.format).toBe(4);
    expect(fs.existsSync(lockFile(fam.top))).toBe(true);
    expect({ mid: dirHash(fam.mid), sib: dirHash(fam.sib) }).toEqual(before);
  });
});

describe('lockProject routes through the hosted lock', () => {
  it('the admin plane@@s lockProject needs no prior approval: it approves the design as it stands as it locks, then writes the same format-4 record, naming the approver', () => {
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);
    const record = admin.lockProject(cfg, MASTER, 'top').lock!;
    expect(record.format).toBe(4);
    expect(record.lockedBy).toMatchObject({ source: 'hosted' });
    expect(readLockRecordAt(fam.top)).toMatchObject({ stateId: record.stateId });
  });

  it('the lifecycle lockProject (yes) completes with a format-4 record and states the code line', () => {
    const outcome = lockProject(cfg, MASTER, 'top');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock!.format).toBe(4);
    expect(outcome.summary).toMatch(/Locked project "top" \(status: ready\)\. code: \d+ errors recorded beside the claim/);
  });
});

describe('the lock carries out the approval it was read for', () => {
  function subject(userId: string): PrincipalSubject {
    return { userId, kind: 'human', issuer: 'local' };
  }

  function mintToken(id: string, userId: string): string {
    const token = 'wk_' + crypto.randomBytes(8).toString('hex');
    const record: ApiKeyRecord = {
      id: `${id}-${crypto.randomBytes(3).toString('hex')}`, keyHash: hashToken(token), projects: ['*'], createdAt: new Date().toISOString(), ownerSubject: subject(userId),
    };
    createCredential(dataDir, record);
    return token;
  }

  function allow(userId: string, capability: Capability, value: PermissionValue): void {
    setAssignment(dataDir, {
      id: '', subjectKind: 'user', subjectId: userId, scopeKind: 'project', scopeId: 'top', capability, value, createdAt: '',
    });
  }

  /** A writer who may run the lock but not approve, and a decider who may approve. */
  function people(): { writer: string; decider: string } {
    const writer = mintToken('wr', 'u-writer');
    allow('u-writer', 'project:write', 'yes');
    const decider = mintToken('dc', 'u-decider');
    allow('u-decider', 'approval:decide', 'yes');
    return { writer, decider };
  }

  it('is refused until the design is approved, naming what is missing, and writes nothing', () => {
    const { writer, decider } = people();
    expect(() => lockProject(cfg, writer, 'top')).toThrow(/not approved for the lock \(approver human, agent review off\): No human has approved this design/);
    // A decider through an agent (an agent label) is gated the same way.
    expect(() => lockProject(cfg, decider, 'top', '')).toThrow(/not approved for the lock/);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('the readiness and the review page name the hosted way to approve, never the local CLI or the dev page', async () => {
    const { writer } = people();
    allow('u-writer', 'project:read', 'yes');
    for (const r of [(await readiness(cfg, writer, 'top')).missing, reviewProject(cfg, writer, 'top').readiness.missing]) {
      const text = r.join(' ');
      expect(text).toContain("No human has approved this design: an approver approves it on the project's review page, or locks it themselves.");
      expect(text).not.toMatch(/wairon review approve|dev page/);
    }
  });

  it('a decider locking with no agent approves as it locks: the unapproved design locks under the decider as approver, with no lockedVia', () => {
    const { decider } = people();
    const outcome = lockProject(cfg, decider, 'top');
    expect(outcome.status).toBe('completed');
    const record = readLockRecordAt(fam.top)!;
    expect(pin(record)).toBe(gateIdentity(cfg, 'top'));
    expect(record.lockedBy).toMatchObject({ id: 'u-decider', source: 'hosted' });
    expect(record.lockedVia).toBeUndefined();
  });

  it('a writer runs the lock once a decider approved: the record certifies exactly the approved identity, under the approver', () => {
    const { writer, decider } = people();
    const review = approveDesign(cfg, decider, 'top', shownIdentity(cfg, 'top'));
    expect(review.stateId).toBe(gateIdentity(cfg, 'top'));

    const outcome = lockProject(cfg, writer, 'top', '');
    expect(outcome.status).toBe('completed');
    const record = readLockRecordAt(fam.top)!;
    expect(pin(record)).toBe(review.stateId);
    expect(record.lockedBy).toMatchObject({ id: 'u-decider', source: 'hosted' });
    expect(record.lockedVia).toContain('wr');
  });

  it('a design that moved after its approval is refused, and approving the new design lets the lock run', () => {
    const { decider } = people();
    approveDesign(cfg, decider, 'top', shownIdentity(cfg, 'top'));
    touch(fam.top, 'edited after the approval');

    expect(() => lockProject(cfg, decider, 'top', '')).toThrow(/design moved since the human's approval/);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);

    approveDesign(cfg, decider, 'top', shownIdentity(cfg, 'top'));
    expect(lockProject(cfg, decider, 'top', '').status).toBe('completed');
    expect(pin(readLockRecordAt(fam.top)!)).toBe(gateIdentity(cfg, 'top'));
  });

  it('a member locking after the approval leaves the parent identity as it was, and the lock runs', () => {
    const { decider } = people();
    const review = approveDesign(cfg, decider, 'top', shownIdentity(cfg, 'top'));
    executeApprovedLock(cfg, 'sib', APPROVER);
    invalidateSpecCache();
    expect(lockProject(cfg, decider, 'top').status).toBe('completed');
    expect(pin(readLockRecordAt(fam.top)!)).toBe(review.stateId);
  });

  it('under an instance default of approver agent the lock needs no human, and the record names the agent, not a human', () => {
    const { writer } = people();
    configureInstance(cfg, MASTER, { approver: 'agent' });

    const outcome = lockProject(cfg, writer, 'top', '');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock!.lockedBy.source).toBe('agent');
    expect(outcome.lock!.lockedVia).toContain('wr');
  });

  it('a direct hosted lock with a stale expected identity says why, writes nothing', () => {
    const expected = gateIdentity(cfg, 'top');
    touch(fam.top, 'edited after the identity was taken');
    expect(() => executeApprovedLock(cfg, 'top', APPROVER, expected))
      .toThrow(/design changed since it was approved \(approved .*, now .*\); approve it again, then lock\. Nothing was written/);
    expect(fs.existsSync(lockFile(fam.top))).toBe(false);
  });
});

describe('hosted lock — the release keys a family root keeps beside its approval', () => {
  it('records each direct project member\'s release key by its project id, on every lock, and never one below', () => {
    lockMembers();
    const top = executeApprovedLock(cfg, 'top', APPROVER);
    expect(Object.keys(top.members ?? {}).sort()).toEqual(['mid', 'sib']);
    for (const key of Object.values(top.members!)) expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(readLockRecordAt(fam.top)!.members).toEqual(top.members);
    // mid's own lock holds leaf's key: the whole family below is in top's key through it.
    expect(Object.keys(readLockRecordAt(fam.mid)!.members ?? {})).toEqual(['leaf']);
    expect(readLockRecordAt(fam.leaf)!.members).toBeUndefined();

    // A member re-locked after an edit moves its key; the root's next lock writes it.
    touch(fam.sib, 'edited after its lock');
    executeApprovedLock(cfg, 'sib', APPROVER);
    invalidateSpecCache();
    const again = executeApprovedLock(cfg, 'top', APPROVER);
    expect(again.members!.mid).toBe(top.members!.mid);
    expect(again.members!.sib).not.toBe(top.members!.sib);
  });
});
