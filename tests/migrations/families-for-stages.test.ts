import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { readLockRecordAt } from '../../src/core/lockfile.js';
import { stageStore } from '../../src/core/stage-store.js';
import type { LockRecord } from '../../src/models/lock.js';
import type { StageRecord, StageVersion } from '../../src/models/stages.js';
import * as migrations from '../../src/migrations/index.js';
import { buildContractFamily, type ContractFamily } from '../helpers/reference-family.js';
import { migrate, pinAt, plan, put, widen } from '../helpers/family-verbs.js';

// ---------------------------------------------------------------------------
// 2c.3a families for stages — what the family migrations do with stages and
// with the release keys a root's lock keeps beside its approval (`members`):
// a demote or an internalize refused while a member's stages above dev hold a
// version (stages-held); a detach drops the member's entry; a project rename
// re-keys it; an alias rename leaves it; an attach names a differing ladder.
// Real temp directories on the contract family (house ⊃ ledger, billing).
// ---------------------------------------------------------------------------

const STAMP = '2026-12-19T00:00:00.000Z';

/** git, quietly, in a folder. */
function gitIn(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A format-4 record carrying `members` evidence, as a root's lock writes one. */
function writeRootLock(dir: string, members: Record<string, string>): LockRecord {
  const record: LockRecord = {
    format: 4, stateId: { algorithm: 'sha256+design+policy', digest: '0'.repeat(64) }, lockedAt: STAMP,
    lockedBy: { id: 'robbe', source: 'git' }, validatorVersion: '7.0.0', validationResult: { valid: true, errors: 0, warnings: 0, notices: 0 },
    status: 'ready', specs: {}, parts: {}, projectId: 'house', members,
  };
  put(path.join(dir, '.wai', 'lock.json'), JSON.stringify(record, null, 2) + '\n');
  return record;
}

/** Declare a ladder in a project's configuration. */
function ladder(dir: string, stages: string[]): void {
  const file = path.join(dir, '.wai', 'project.yaml');
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
  fs.writeFileSync(file, `${text}\nstages:\n${stages.map((s) => `  - name: ${s}`).join('\n')}\n`);
}

/** A stage record holding version 1 in the project's stage store. */
function holdVersion(dir: string, stage: string): void {
  const version: StageVersion = {
    number: 1, stage, key: { stateId: 'sha256+design+policy:1', inputs: 'i' }, from: 'dev', promotedAt: STAMP, promotedBy: 'robbe',
    surface: { projectName: 'Ledger', origin: 'generated', generatedAt: STAMP, interfaces: [], types: [] } as never, surfaceDigest: 'sha256:x',
  };
  const record: StageRecord = {
    stage, holds: version, entries: [{ kind: 'promoted', number: 1, at: STAMP, by: 'robbe', key: version.key, archiveDigest: 'a', recordDigest: 'r' }],
  };
  runWithProjectRoot(dir, () => {
    stageStore.writeVersion(version, new Uint8Array([1]));
    stageStore.writeRecord(record);
  });
}

describe('2c.3a — family migrations and stages', () => {
  const made: ContractFamily[] = [];
  const family = (): ContractFamily => {
    const f = buildContractFamily();
    made.push(f);
    widen(f.ledger);
    pinAt(f.billing);
    return f;
  };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    setProjectRoot(null);
    invalidateSpecCache();
    for (const f of made.splice(0)) {
      try { f.cleanup(); } catch { /* windows locks */ }
    }
  });

  it('demote and internalize are refused (stages-held) while a member\'s stages above dev hold a version, naming each stage', () => {
    const f = family();
    ladder(f.ledger, ['dev', 'staging', 'prod']);
    // No stage holds anything yet: no stages-held.
    const clear = plan(f.top, { verb: 'internalize', alias: 'ledger', destination: { home: '' } });
    expect(clear.refusals.map((r) => r.code)).not.toContain('stages-held');
    migrations.discard(clear);

    holdVersion(f.ledger, 'staging');
    holdVersion(f.ledger, 'prod');
    for (const verb of ['demote', 'internalize'] as const) {
      const refused = plan(f.top, { verb, alias: 'ledger', ...(verb === 'internalize' ? { destination: { home: '' } } : {}) });
      const held = refused.refusals.filter((r) => r.code === 'stages-held');
      expect(held, verb).toHaveLength(1);
      expect(held[0].project).toBe('ledger');
      expect(held[0].detail).toMatch(/staging, prod hold released versions/);
      expect(held[0].detail).toMatch(/the member keeps its boundary while any stage holds a version/);
      expect(refused.changes).toEqual([]);
      migrations.discard(refused);
    }
  });

  it('detach drops the member\'s entry from the release keys the parent\'s lock keeps, every other field kept', () => {
    const f = family();
    const before = writeRootLock(f.top, { ledger: 'a'.repeat(64), billing: 'b'.repeat(64) });
    const report = migrate(f.top, { verb: 'detach', alias: 'ledger' });
    expect(report.applied).toBe(true);
    expect(report.plan.edits.some((e) => e.write?.call === 'dropLockMember')).toBe(true);
    const after = readLockRecordAt(f.top)!;
    expect(after.members).toEqual({ billing: 'b'.repeat(64) });
    const { members: _a, ...restAfter } = after;
    const { members: _b, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);
  });

  it('detach finds the member\'s lock entry by its effective project id (one derived from its name, no `id` declared)', () => {
    const f = family();
    const file = path.join(f.ledger, '.wai', 'project.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^id: ledger\r?\n/m, '').replace(/^name: Ledger$/m, 'name: Books Ledger'));
    expect(fs.readFileSync(file, 'utf8')).not.toMatch(/^id:/m);
    writeRootLock(f.top, { 'books-ledger': 'a'.repeat(64), billing: 'b'.repeat(64) });
    const report = migrate(f.top, { verb: 'detach', alias: 'ledger' });
    expect(report.applied).toBe(true);
    expect(report.plan.edits.find((e) => e.write?.call === 'dropLockMember')?.write?.args).toEqual(['books-ledger']);
    expect(readLockRecordAt(f.top)!.members).toEqual({ billing: 'b'.repeat(64) });
  });

  it('detach of the only recorded member leaves no `members`; with no entry for it, nothing is planned', () => {
    const f = family();
    writeRootLock(f.top, { ledger: 'a'.repeat(64) });
    migrate(f.top, { verb: 'detach', alias: 'ledger' });
    expect(readLockRecordAt(f.top)!.members).toBeUndefined();

    const g = family();
    writeRootLock(g.top, { billing: 'b'.repeat(64) });
    const planned = plan(g.top, { verb: 'detach', alias: 'ledger' });
    expect(planned.edits.some((e) => e.write?.call === 'dropLockMember')).toBe(false);
    migrations.discard(planned);
  });

  it('a project rename re-keys the parent\'s lock entry, its release key kept', () => {
    const f = family();
    writeRootLock(f.top, { ledger: 'a'.repeat(64), billing: 'b'.repeat(64) });
    const report = migrate(f.top, { verb: 'rename', project: 'ledger', newId: 'books-ledger' });
    expect(report.applied).toBe(true);
    expect(readLockRecordAt(f.top)!.members).toEqual({ 'books-ledger': 'a'.repeat(64), billing: 'b'.repeat(64) });
  });

  it('an alias rename leaves the lock\'s `members` as they are (keyed by project id)', () => {
    const f = family();
    writeRootLock(f.top, { ledger: 'a'.repeat(64), billing: 'b'.repeat(64) });
    const report = migrate(f.top, { verb: 'rename-alias', alias: 'ledger', newAlias: 'books' });
    expect(report.applied).toBe(true);
    expect(report.plan.edits.some((e) => e.write?.call === 'rekeyLockMember')).toBe(false);
    expect(readLockRecordAt(f.top)!.members).toEqual({ ledger: 'a'.repeat(64), billing: 'b'.repeat(64) });
  });

  it('attach notes an attached project whose stage ladder differs from the root\'s, naming both; none when they agree', () => {
    const f = family();
    ladder(f.top, ['dev', 'staging', 'prod']);
    const standalone = (dir: string, stages?: string[]): void => {
      put(path.join(dir, '.wai', 'project.yaml'), [
        'schemaVersion: 1.0.0', `id: ${path.basename(dir)}`, `name: ${path.basename(dir)}`, 'targets: []',
        ...(stages ? ['stages:', ...stages.map((s) => `  - name: ${s}`)] : []), `createdAt: '${STAMP}'`, `updatedAt: '${STAMP}'`, '',
      ].join('\n'));
      put(path.join(dir, '.wai', 'specs', '.index.yaml'), [
        'schemaVersion: 1.0.0', `name: ${path.basename(dir)}`, 'vision: v', 'boundaries: []', 'globalRequirements: []', `createdAt: '${STAMP}'`, `updatedAt: '${STAMP}'`, '',
      ].join('\n'));
    };
    standalone(path.join(f.top, 'tools'), ['dev', 'prod']);
    const differing = plan(f.top, { verb: 'attach', alias: 'tools', path: 'tools' });
    expect(differing.refusals).toEqual([]);
    const note = differing.notes.find((n) => /stage ladder/.test(n));
    expect(note).toContain('dev → prod');
    expect(note).toContain('dev → staging → prod');
    expect(note).toMatch(/refuses for a member whose ladder lacks one/);
    migrations.discard(differing);

    standalone(path.join(f.top, 'kit'), ['dev', 'staging', 'prod']);
    const same = plan(f.top, { verb: 'attach', alias: 'kit', path: 'kit' });
    expect(same.notes.some((n) => /stage ladder/.test(n))).toBe(false);
    migrations.discard(same);
  });

  it('demote is refused stages-unread when the member\'s stages are git branches that cannot be fetched, naming the branch', () => {
    const f = family();
    const file = path.join(f.ledger, '.wai', 'project.yaml');
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n$/, '');
    fs.writeFileSync(file, `${text}\nstages:\n  - name: dev\n    branch: main\n  - name: prod\n    branch: release\n`);
    gitIn(f.ledger, 'init', '-q', '-b', 'main');
    const refused = plan(f.top, { verb: 'demote', alias: 'ledger' });
    const unread = refused.refusals.filter((r) => r.code === 'stages-unread');
    expect(unread).toHaveLength(1);
    expect(unread[0].detail).toMatch(/could not read the stage branch "release"/);
    expect(unread[0].detail).toMatch(/its boundary is kept/);
    expect(refused.changes).toEqual([]);
    migrations.discard(refused);
  });

  it('a project rename lists the parent whose only change is its re-keyed lock evidence to re-lock, with the reason in the notes', () => {
    const f = family();
    // The member's alias differs from its id, so the parent's only change is its lock evidence.
    expect(migrate(f.top, { verb: 'rename-alias', alias: 'ledger', newAlias: 'books' }).applied).toBe(true);
    writeRootLock(f.top, { ledger: 'a'.repeat(64), billing: 'b'.repeat(64) });
    const planned = plan(f.top, { verb: 'rename', project: 'books', newId: 'books-ledger' });
    expect(planned.refusals).toEqual([]);
    const topEdits = planned.edits.filter((e) => e.project === '');
    expect(topEdits.map((e) => e.write?.call)).toEqual(['rekeyLockMember']);
    expect(planned.relock.map((r) => path.resolve(r))).toContain(path.resolve(f.top));
    expect(planned.notes.find((n) => /listed to re-lock although its approval is unchanged/.test(n))).toMatch(/ledger → books-ledger.*release key changes/);
    migrations.discard(planned);
  });
});
