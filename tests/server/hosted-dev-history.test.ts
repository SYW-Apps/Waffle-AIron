import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { createProjectRecord, recordCheckpointFolder, registerMemberRecord } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import * as hostedPromotion from '../../src/server/hosted-promotion.js';
import * as hostedDevHistory from '../../src/server/hosted-dev-history.js';
import { checkpoint, resetDev } from '../../src/server/projectlifecycle.js';
import { dispatchProjectLifecycleTool, mcpChangeChannels, requiredDataPlaneCapability, toolScope } from '../../src/server/request.js';
import { addCheckpointPlacement, removeCheckpointPlacement, runWithProjectBinding, runWithProjectRoot, setProjectRoot, type CheckpointPlacement } from '../../src/utils/fs.js';
import { devHistory } from '../../src/core/dev-history.js';
import { invalidateSpecCache, loadSystemSpec, saveSystemSpec } from '../../src/core/specs.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { mintUserToken, allow, subjectOf } from './helpers.js';
import { createWebSession } from '../../src/server/websessions.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Hosted dev history (3a wave 2): demo ⊃ lib ⊃ core as member records, each
// a git-less hosted project. A checkpoint and a
// reset cover the whole family subtree: the project lifecycle authorizes
// (project:write over the project, and project:read over each member to take
// a checkpoint, project:write over each to reset; named or counted by the
// naming rule), the hosted dev history holds the family's tree write locks in
// record-id order and releases them all, and the checkpoints live in the
// record's own checkpoint folder (<data directory>/checkpoints/<record id>/).
// The tree write locks are recorded by a thin wrapper over the real host core
// adapter.
// ---------------------------------------------------------------------------

const trace = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock('../../src/server/adapters/core.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/adapters/core.js')>();
  const { getProjectRoot: rootNow } = await import('../../src/utils/fs.js');
  return {
    ...real,
    lockTree: () => {
      trace.events.push(`lock ${path.basename(rootNow())}`);
      real.lockTree();
    },
    unlockTree: () => {
      trace.events.push(`unlock ${path.basename(rootNow())}`);
      real.unlockTree();
    },
  };
});

const NOW = '2026-12-20T00:00:00.000Z';

function amendConfig(root: string, extra: Record<string, unknown>): void {
  const file = path.join(root, '.wai', 'project.yaml');
  const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, yaml.dump({ ...config, ...extra }, { noRefs: true, lineWidth: 200 }));
  invalidateSpecCache();
}

function setVision(root: string, vision: string): void {
  runWithProjectRoot(root, () => {
    invalidateSpecCache();
    const system = loadSystemSpec()!;
    saveSystemSpec({ ...system, vision, updatedAt: NOW });
    invalidateSpecCache();
  });
}

function visionOf(root: string): string | undefined {
  return runWithProjectRoot(root, () => {
    invalidateSpecCache();
    return loadSystemSpec()?.vision;
  });
}

describe('hosted dev history of a family', () => {
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let placement: CheckpointPlacement | null = null;
  let roots: Record<string, string>;

  beforeEach(() => {
    trace.events = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-devhistory-')));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    const demo = createProjectRecord(dataDir, 'demo').rootPath;
    const lib = path.join(demo, 'lib');
    const core = path.join(lib, 'core');
    roots = { demo, lib, core };
    for (const [id, root] of Object.entries(roots)) {
      fs.mkdirSync(root, { recursive: true });
      runWithProjectRoot(root, () => hostCore.provisionProject(id));
    }
    amendConfig(demo, { members: { lib: 'lib' } });
    amendConfig(lib, { members: { core: 'core' } });
    registerMemberRecord(dataDir, { id: 'lib', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'demo', memberPath: 'lib' });
    registerMemberRecord(dataDir, { id: 'core', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'lib', memberPath: 'core' });
    // The checkpoint placement the hosting server's start adds (host_server.start step 6).
    placement = addCheckpointPlacement((dir) => recordCheckpointFolder(dataDir, dir));
  });

  afterEach(() => {
    if (placement) removeCheckpointPlacement(placement);
    placement = null;
    vi.restoreAllMocks();
    setProjectRoot(null);
    invalidateSpecCache();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  /** A token for `userId`, with each grant given as [capability, record, value]. */
  function token(userId: string, grants: Array<[string, string, ('yes' | 'no' | 'approval')?]>): string {
    for (const [capability, record, value] of grants) allow(dataDir, userId, capability as never, 'project', record, value ?? 'yes');
    return mintUserToken(dataDir, { id: `tok-${userId}`, userId, projects: ['*'] });
  }

  const checkpointsOf = (id: string): string[] => {
    const dir = path.join(dataDir, 'checkpoints', id);
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };

  it('takes a checkpoint of the whole family into the record\'s own checkpoint folder, holding every lock in record-id order', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    const answer = checkpoint(cfg, writer, 'demo', 'take', 'before-fix', true, 'claude');
    expect(answer.action).toBe('take');
    expect(answer.taken!.checkpoint).toMatchObject({ name: 'before-fix', kept: true, via: 'claude' });
    // Who took it: the subject's approver label, the same line a hosted lock shows, never the bare id.
    expect(answer.taken!.checkpoint.takenBy).toBe('u-w [authenticated]');
    expect(answer.taken!.checkpoint.projects.map((p) => p.projectId).sort()).toEqual(['core', 'demo', 'lib']);
    // Only in <data>/checkpoints/demo/, never in a tree.
    expect(checkpointsOf('demo')).toEqual(['before-fix']);
    for (const root of Object.values(roots)) expect(fs.existsSync(path.join(root, '.wai', '.local', 'checkpoints')), root).toBe(false);
    // Every family lock taken in record-id order and released, the last first.
    expect(trace.events).toEqual(['lock core', 'lock demo', 'lock lib', 'unlock lib', 'unlock demo', 'unlock core']);
    // Audited: the checkpoint, kept, what the cap dropped, and the members by alias and record.
    const [event] = queryAuditEvents(dataDir, { action: 'checkpoint.taken' });
    expect(event).toMatchObject({ level: 'security', projectId: 'demo' });
    expect(JSON.parse(event.metadata!)).toMatchObject({
      checkpoint: 'before-fix', kept: true, dropped: [], via: 'claude',
      members: [{ alias: 'core', record: 'core' }, { alias: 'lib', record: 'lib' }],
    });
    // The list reads it back; a reader may list.
    const reader = token('u-r', [['project:read', 'demo']]);
    expect(checkpoint(cfg, reader, 'demo', 'list').checkpoints!.map((c) => c.name)).toEqual(['before-fix']);
  }, 120_000);

  it('the agent label is the caller\'s token label when the call names none', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    const answer = checkpoint(cfg, writer, 'demo', 'take', 'labelled');
    expect(answer.taken!.checkpoint.via).toBe('agent token tok-u-w');
  }, 120_000);

  it('a web session records no via on a take, a remove or a reset, even when it carries a correlated token id', () => {
    for (const [capability, record] of [['project:write', 'demo'], ['project:read', 'demo'], ['project:read', 'lib'], ['project:read', 'core'], ['project:write', 'lib'], ['project:write', 'core']] as const) {
      allow(dataDir, 'u-web', capability as never, 'project', record, 'yes');
    }
    const session = createWebSession(dataDir, {
      id: '',
      subject: subjectOf('u-web'),
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      tokenId: 'tok-correlated',
    }).id;
    const taken = checkpoint(cfg, session, 'demo', 'take', 'by-hand');
    expect(taken.taken!.checkpoint).not.toHaveProperty('via');
    const [takeEvent] = queryAuditEvents(dataDir, { action: 'checkpoint.taken' });
    expect(JSON.parse(takeEvent.metadata!)).not.toHaveProperty('via');
    const outcome = resetDev(cfg, session, 'demo', 'by-hand');
    expect(outcome.wrote).toBe(true);
    const [resetEvent] = queryAuditEvents(dataDir, { action: 'dev.reset' });
    expect(JSON.parse(resetEvent.metadata!)).not.toHaveProperty('via');
    const removed = checkpoint(cfg, session, 'demo', 'remove', 'by-hand');
    expect(removed.removed).not.toHaveProperty('via');
    const [removeEvent] = queryAuditEvents(dataDir, { action: 'checkpoint.removed' });
    expect(JSON.parse(removeEvent.metadata!)).not.toHaveProperty('via');
    // A web session that names an agent still records it.
    expect(checkpoint(cfg, session, 'demo', 'take', 'named', false, 'claude').taken!.checkpoint.via).toBe('claude');
  }, 180_000);

  it('a take needs project:write over the project and project:read over every member, named or counted, executing nothing', () => {
    const reader = token('u-r', [['project:read', 'demo']]);
    expect(() => checkpoint(cfg, reader, 'demo', 'take', 'x')).toThrow(/may not take this project's checkpoints: it needs project:write over it/);
    // lib is direct (named); with lib unreadable, core below it is counted.
    const partial = token('u-p', [['project:write', 'demo'], ['project:read', 'demo'], ['project:read', 'lib', 'no'], ['project:read', 'core', 'no']]);
    expect(() => checkpoint(cfg, partial, 'demo', 'take', 'x')).toThrow(/may not read the members this checkpoint copies: it needs project:read over each \("lib", and 1 member project\(s\) you cannot read\)/);
    expect(trace.events).toEqual([]);
    expect(checkpointsOf('demo')).toEqual([]);
    expect(queryAuditEvents(dataDir, { action: 'checkpoint.taken' })).toEqual([]);
  });

  it('a member record takes no checkpoint alone, naming its parent only to a caller who may read it', () => {
    const blind = token('u-m', [['project:write', 'lib'], ['project:read', 'demo', 'no'], ['project:write', 'demo', 'no']]);
    let message = '';
    try { checkpoint(cfg, blind, 'lib', 'take'); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/"lib" is a member record: a contained member is checkpointed only with its root — take the checkpoint of the root of its family/);
    expect(message).not.toContain('demo');
    allow(dataDir, 'u-m', 'project:read', 'project', 'demo', 'yes');
    expect(() => checkpoint(cfg, blind, 'lib', 'take')).toThrow(/"lib" is a member record of "demo"[\s\S]*take the checkpoint of "demo"/);
    expect(trace.events).toEqual([]);
  });

  it('removes a checkpoint holding the project\'s own lock, refusing an unknown or missing name, and audits the removal', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    checkpoint(cfg, writer, 'demo', 'take', 'one');
    trace.events = [];
    expect(() => checkpoint(cfg, writer, 'demo', 'remove')).toThrow(/remove needs the checkpoint's name/);
    expect(() => checkpoint(cfg, writer, 'demo', 'remove', 'nope')).toThrow(/one/);
    expect(trace.events).toEqual(['lock demo', 'unlock demo']);
    const reader = token('u-r', [['project:read', 'demo']]);
    expect(() => checkpoint(cfg, reader, 'demo', 'remove', 'one')).toThrow(/may not remove this project's checkpoints: it needs project:write/);
    expect(checkpoint(cfg, writer, 'demo', 'remove', 'one').removed!.name).toBe('one');
    expect(checkpointsOf('demo')).toEqual([]);
    const [event] = queryAuditEvents(dataDir, { action: 'checkpoint.removed' });
    expect(JSON.parse(event.metadata!)).toMatchObject({ checkpoint: 'one' });
  }, 120_000);

  it('a list needs project:read; `approval` refuses as `no` does', () => {
    const appr = token('u-a', [['project:read', 'demo', 'approval']]);
    expect(() => checkpoint(cfg, appr, 'demo', 'list')).toThrow(/may not list this project's checkpoints: it needs project:read/);
  });

  it('leaves out the member entries the caller may not read, counting them on each checkpoint the answer carries, never storing the count', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    // A full taker: every entry named, nothing counted.
    const taken = checkpoint(cfg, writer, 'demo', 'take', 'whole').taken!.checkpoint;
    expect(taken.projects.map((p) => p.projectId).sort()).toEqual(['core', 'demo', 'lib']);
    expect(taken).not.toHaveProperty('hiddenProjects');
    checkpoint(cfg, writer, 'demo', 'take', 'second');
    // A full reader sees every entry.
    const full = token('u-f', [['project:read', 'demo']]);
    for (const c of checkpoint(cfg, full, 'demo', 'list').checkpoints!) {
      expect(c.projects.map((p) => p.projectId).sort()).toEqual(['core', 'demo', 'lib']);
      expect(c).not.toHaveProperty('hiddenProjects');
    }
    // A root reader who may read neither member: its own entry only, the two members counted.
    const rootOnly = token('u-r', [['project:read', 'demo'], ['project:read', 'lib', 'no'], ['project:read', 'core', 'no']]);
    const listed = checkpoint(cfg, rootOnly, 'demo', 'list').checkpoints!;
    expect(listed).toHaveLength(2);
    for (const c of listed) {
      expect(c.projects.map((p) => p.projectId)).toEqual(['demo']);
      expect(c.hiddenProjects).toBe(2);
      expect(JSON.stringify(c)).not.toMatch(/"(lib|core)"/);
    }
    // One member readable: it stays named, the other counted.
    const libReader = token('u-l', [['project:read', 'demo'], ['project:read', 'core', 'no']]);
    const partial = checkpoint(cfg, libReader, 'demo', 'list').checkpoints![0];
    expect(partial.projects.map((p) => p.projectId)).toEqual(['demo', 'lib']);
    expect(partial.hiddenProjects).toBe(1);
    // A remove answers the checkpoint removed redacted the same.
    const remover = token('u-x', [['project:write', 'demo'], ['project:read', 'demo'], ['project:read', 'lib', 'no'], ['project:read', 'core', 'no']]);
    const removed = checkpoint(cfg, remover, 'demo', 'remove', 'second').removed!;
    expect(removed.projects.map((p) => p.projectId)).toEqual(['demo']);
    expect(removed.hiddenProjects).toBe(2);
    // The count is an answer only: the stored record never holds it.
    const stored = fs.readFileSync(path.join(dataDir, 'checkpoints', 'demo', 'whole', 'checkpoint.yaml'), 'utf8');
    expect(stored).not.toContain('hiddenProjects');
    expect(stored).toContain('core');
  }, 180_000);

  it('a member entry whose project id no member record of the family holds now is left out and counted', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    checkpoint(cfg, writer, 'demo', 'take', 'old-family');
    // core leaves the family: lib no longer declares it.
    amendConfig(roots.lib, { members: {} });
    const c = checkpoint(cfg, writer, 'demo', 'list').checkpoints![0];
    expect(c.projects.map((p) => p.projectId)).toEqual(['demo', 'lib']);
    expect(c.hiddenProjects).toBe(1);
  }, 120_000);

  it('resets the whole family to a checkpoint, all of it, under the locks, and audits dev.reset with each member', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    checkpoint(cfg, writer, 'demo', 'take', 'before-fix');
    setVision(roots.lib, 'a change in lib');
    setVision(roots.core, 'a change in core');
    // Dev holds changes no checkpoint holds: refused without --discard, nothing written.
    expect(() => resetDev(cfg, writer, 'demo', 'before-fix')).toThrow(/no checkpoint holds/);
    expect(visionOf(roots.lib)).toBe('a change in lib');
    // A dry run writes nothing and is not audited.
    const dry = resetDev(cfg, writer, 'demo', 'before-fix', true, true);
    expect(dry.wrote).toBe(false);
    expect(visionOf(roots.core)).toBe('a change in core');
    expect(queryAuditEvents(dataDir, { action: 'dev.reset' })).toEqual([]);
    trace.events = [];
    const outcome = resetDev(cfg, writer, 'demo', 'before-fix', true, false, 'claude');
    expect(outcome.wrote).toBe(true);
    expect(outcome.discarded).toBe(true);
    expect(visionOf(roots.lib)).not.toBe('a change in lib');
    expect(visionOf(roots.core)).not.toBe('a change in core');
    expect(trace.events.filter((e) => e.startsWith('lock'))).toEqual(['lock core', 'lock demo', 'lock lib']);
    expect(trace.events.filter((e) => e.startsWith('unlock'))).toEqual(['unlock lib', 'unlock demo', 'unlock core']);
    const [event] = queryAuditEvents(dataDir, { action: 'dev.reset' });
    expect(event).toMatchObject({ level: 'security', projectId: 'demo' });
    const metadata = JSON.parse(event.metadata!) as { source: string; discarded: boolean; via: string; members: Array<{ alias: string; record: string; from: string }> };
    expect(metadata).toMatchObject({ source: 'before-fix', discarded: true, via: 'claude' });
    expect(metadata.members.map((m) => [m.alias, m.record, m.from]).sort()).toEqual([
      ['lib', 'lib', 'before-fix'], ['lib::core', 'core', 'before-fix'],
    ].sort());
  }, 180_000);

  it('a reset needs project:write over the project and every member, named or counted, executing nothing', () => {
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    checkpoint(cfg, writer, 'demo', 'take', 'before-fix');
    setVision(roots.lib, 'kept');
    const partial = token('u-p', [['project:write', 'demo'], ['project:read', 'demo'], ['project:write', 'lib', 'no'], ['project:write', 'core', 'no']]);
    trace.events = [];
    expect(() => resetDev(cfg, partial, 'demo', 'before-fix', true)).toThrow(/may not reset the members this reset replaces: it needs project:write over each \("core", "lib"\); resetting the project resets its whole family subtree with it/);
    const reader = token('u-r', [['project:read', 'demo']]);
    expect(() => resetDev(cfg, reader, 'demo', 'before-fix', true)).toThrow(/may not reset this project's dev: it needs project:write over it/);
    expect(trace.events).toEqual([]);
    expect(visionOf(roots.lib)).toBe('kept');
  }, 120_000);

  it('refuses when the family changed since it was authorized, releasing every lock it took', () => {
    const authorized = hostedPromotion.members(cfg, 'demo').filter((m) => m.recordId !== 'lib');
    expect(() => hostedDevHistory.take(cfg, 'demo', { name: 'x', keep: false, by: 'robbe' }, authorized)).toThrow(/the family changed since the action was authorized/);
    expect(trace.events).toEqual(['lock core', 'lock demo', 'unlock demo', 'unlock core']);
    trace.events = [];
    expect(() => hostedDevHistory.reset(cfg, 'demo', { source: 'x', discard: true, dryRun: false, by: 'robbe' }, authorized)).toThrow(/the family changed/);
    expect(trace.events).toEqual(['lock core', 'lock demo', 'unlock demo', 'unlock core']);
    expect(checkpointsOf('demo')).toEqual([]);
  });

  it('a lock that cannot be taken releases the ones already taken: the caller holds nothing', () => {
    // An authorized member whose record has no root refuses at its lock ("Unknown project").
    const members = [...hostedPromotion.members(cfg, 'demo'), { alias: 'gone', recordId: 'zzz', projectId: 'zzz' }];
    expect(() => hostedDevHistory.lockFamily(cfg, 'demo', members)).toThrow(/Unknown project "zzz"/);
    expect(trace.events).toEqual(['lock core', 'lock demo', 'lock lib', 'unlock lib', 'unlock demo', 'unlock core']);
  });

  /** A `hosted:` member record "ext" of demo, beside lib. */
  function hostedExt(): string {
    const ext = createProjectRecord(dataDir, 'ext').rootPath;
    fs.mkdirSync(ext, { recursive: true });
    runWithProjectRoot(ext, () => hostCore.provisionProject('ext'));
    amendConfig(roots.demo, { members: { lib: 'lib', ext: 'hosted:ext' } });
    return ext;
  }

  it('checkpoints and resets a family with a `hosted:` member: the member record is covered, locked and restored with the rest', () => {
    const ext = hostedExt();
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo'], ['project:read', 'ext'], ['project:write', 'ext']]);
    const answer = checkpoint(cfg, writer, 'demo', 'take', 'before-fix');
    expect(answer.taken!.checkpoint.projects.map((p) => p.projectId).sort()).toEqual(['core', 'demo', 'ext', 'lib']);
    expect(answer.taken!.checkpoint.projects.find((p) => p.projectId === 'ext')!.alias).toBe('ext');
    expect(checkpointsOf('demo')).toEqual(['before-fix']);
    expect(checkpointsOf('ext')).toEqual([]);
    expect(trace.events.filter((e) => e.startsWith('lock'))).toEqual(['lock core', 'lock demo', 'lock ext', 'lock lib']);
    expect(trace.events.filter((e) => e.startsWith('unlock'))).toEqual(['unlock lib', 'unlock ext', 'unlock demo', 'unlock core']);
    const extBefore = visionOf(ext);
    const libBefore = visionOf(roots.lib);
    setVision(ext, 'a change in ext');
    setVision(roots.lib, 'a change in lib');
    trace.events = [];
    const outcome = resetDev(cfg, writer, 'demo', 'before-fix', true, false, 'claude');
    expect(outcome.wrote).toBe(true);
    expect(outcome.projects.map((p) => p.projectId).sort()).toEqual(['core', 'demo', 'ext', 'lib']);
    expect(visionOf(ext)).toBe(extBefore);
    expect(visionOf(roots.lib)).toBe(libBefore);
    expect(trace.events.filter((e) => e.startsWith('unlock'))).toEqual(['unlock lib', 'unlock ext', 'unlock demo', 'unlock core']);
  }, 180_000);

  it('refuses a `hosted:` member the record lookup cannot open, naming its alias only, writing nothing', () => {
    amendConfig(roots.demo, { members: { lib: 'lib', ghost: 'hosted:secret-record' } });
    const writer = token('u-w', [['project:write', 'demo'], ['project:read', 'demo']]);
    let message = '';
    try { checkpoint(cfg, writer, 'demo', 'take', 'x'); } catch (e) { message = (e as Error).message; }
    expect(message).toContain('the hosted member "ghost" of this project (demo) cannot be opened');
    expect(message).not.toContain('secret-record');
    expect(checkpointsOf('demo')).toEqual([]);
    expect(trace.events.filter((e) => e.startsWith('lock')).length).toBe(trace.events.filter((e) => e.startsWith('unlock')).length);
  }, 120_000);

  it('under a record placement a `../` member is refused: a hosting server neither reads nor writes it', () => {
    const aside = path.resolve(roots.demo, '..', 'aside');
    fs.mkdirSync(aside, { recursive: true });
    runWithProjectRoot(aside, () => hostCore.provisionProject('aside'));
    amendConfig(roots.demo, { members: { lib: 'lib', aside: '../aside' } });
    // Followed as a node of the family (no record lookup bound), and refused as what it is.
    expect(() => runWithProjectRoot(roots.demo, () => devHistory.family())).toThrow('the member aside (aside) is a `../` member, which a hosting server neither reads nor writes');
    // On a hosted request (a record lookup bound) the loader does not open it: refused all the same.
    const lookup = (): string | null => null;
    expect(() => runWithProjectBinding(roots.demo, { topRoot: roots.demo, parentReach: true, hostedLookup: lookup }, () => devHistory.family()))
      .toThrow(/the family cannot be checkpointed or reset here: .*aside/);
  }, 120_000);
  it('a failure in the core under the locks releases them all and is re-raised as it was', () => {
    const members = hostedPromotion.members(cfg, 'demo');
    expect(() => hostedDevHistory.reset(cfg, 'demo', { source: 'nothing-here', discard: true, dryRun: false, by: 'robbe' }, members)).toThrow(/nothing-here/);
    expect(trace.events.filter((e) => e.startsWith('unlock'))).toEqual(['unlock lib', 'unlock demo', 'unlock core']);
  });
});

describe('the dev history tools on the hosted data plane', () => {
  const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  let base: string;
  let cfg: HostConfig;
  let placement: CheckpointPlacement;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-devtools-')));
    const dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    const root = createProjectRecord(dataDir, 'solo').rootPath;
    runWithProjectRoot(root, () => hostCore.provisionProject('solo'));
    placement = addCheckpointPlacement((dir) => recordCheckpointFolder(dataDir, dir));
  });

  afterEach(() => {
    removeCheckpointPlacement(placement);
    vi.restoreAllMocks();
    invalidateSpecCache();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  it('are record-scoped hosted tools the data plane dispatches itself; a written reset wakes the project\'s views', () => {
    expect(toolScope('sdd_checkpoint')).toBe('record');
    expect(toolScope('sdd_reset_dev')).toBe('record');
    expect(requiredDataPlaneCapability('sdd_reset_dev')).toBe('project:write');
    const success = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{}' }] } };
    expect(mcpChangeChannels(call('sdd_reset_dev', { source: 'x' }), 'solo', success)).toEqual(['project:solo', 'projects']);
    expect(mcpChangeChannels(call('sdd_checkpoint', { action: 'take' }), 'solo', success)).toEqual(['project:solo']);
    expect(mcpChangeChannels(call('sdd_checkpoint', { action: 'remove', name: 'x' }), 'solo', success)).toEqual(['project:solo']);
    expect(mcpChangeChannels(call('sdd_checkpoint', { action: 'list' }), 'solo', success)).toEqual([]);
  });

  it('route sdd_checkpoint and sdd_reset_dev to the project lifecycle on the BOUND record, a refusal shaped as a tool error', async () => {
    allow(cfg.dataDir, 'u-w', 'project:write', 'project', 'solo');
    allow(cfg.dataDir, 'u-w', 'project:read', 'project', 'solo');
    const writer = mintUserToken(cfg.dataDir, { id: 'tok-w', userId: 'u-w', projects: ['*'] });
    const taken = await dispatchProjectLifecycleTool(cfg, writer, 'solo', call('sdd_checkpoint', { action: 'take', name: 'one', keep: true, agent: 'claude' }));
    expect(taken!.result.isError, taken!.result.content[0]!.text).toBeFalsy();
    expect(JSON.parse(taken!.result.content[0]!.text)).toMatchObject({ action: 'take', taken: { checkpoint: { name: 'one', kept: true, via: 'claude' } } });
    const listed = await dispatchProjectLifecycleTool(cfg, writer, 'solo', call('sdd_checkpoint', { action: 'list' }));
    expect((JSON.parse(listed!.result.content[0]!.text) as { checkpoints: Array<{ name: string }> }).checkpoints.map((c) => c.name)).toEqual(['one']);
    const dry = await dispatchProjectLifecycleTool(cfg, writer, 'solo', call('sdd_reset_dev', { source: 'one', dryRun: true }));
    expect(JSON.parse(dry!.result.content[0]!.text)).toMatchObject({ source: 'one', wrote: false });
    const malformed = await dispatchProjectLifecycleTool(cfg, writer, 'solo', call('sdd_checkpoint', { action: 'rename' }));
    expect(malformed!.result.isError).toBe(true);
    expect(malformed!.result.content[0]!.text).toMatch(/action must be take, list or remove/);
    const anonymous = await dispatchProjectLifecycleTool(cfg, null, 'solo', call('sdd_reset_dev', { source: 'one' }));
    expect(anonymous!.result.isError).toBe(true);
  }, 120_000);

  it('on the local development server fall through to the scoped server', async () => {
    const dev: HostConfig = { ...cfg, devMode: true };
    for (const name of ['sdd_checkpoint', 'sdd_reset_dev']) {
      expect(await dispatchProjectLifecycleTool(dev, null, 'solo', call(name, { action: 'list', source: 'x' })), name).toBeUndefined();
    }
  });
});
