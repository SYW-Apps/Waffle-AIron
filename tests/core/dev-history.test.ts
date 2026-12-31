import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';

// Dev history over real git-less projects in temporary folders: the history
// log, checkpoints (taken, listed, removed, capped, for a whole family) and
// resets (refused, dry run, written, all or nothing across a family). The one
// stand-in: the design swap can be made to fail for one root, to prove a
// family reset puts back every project already swapped.

const fixture = vi.hoisted(() => ({ failCommitAt: undefined as string | undefined }));

vi.mock('../../src/core/staged-tree.js', async (importActual) => {
  const actual = await importActual<typeof import('../../src/core/staged-tree.js')>();
  return {
    ...actual,
    commitStagedDesign: (staged: Parameters<typeof actual.commitStagedDesign>[0]) => {
      if (fixture.failCommitAt !== undefined && path.resolve(staged.destDir) === path.resolve(fixture.failCommitAt)) {
        throw new Error('the disk said no');
      }
      return actual.commitStagedDesign(staged);
    },
  };
});

import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, loadSystemSpec, saveSystemSpec, saveTypeSpec, lockTree, unlockTree } from '../../src/core/specs.js';
import { devHistory, checkpointNameProblem } from '../../src/core/dev-history.js';
import { checkpointStore } from '../../src/core/checkpoint-store.js';
import { historyLogStore } from '../../src/core/history-log-store.js';
import { stageStore } from '../../src/core/stage-store.js';
import { exportSpecTree } from '../../src/core/tree-transfer-orchestrator.js';
import { touchTree } from '../../src/core/spec-files.js';
import { StageVersionSchema, type StageVersion } from '../../src/models/stages.js';
import { writeLockRecord } from '../../src/core/lockfile.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { computeApprovalId } from '../../src/core/validation.js';

const now = '2026-12-20T00:00:00.000Z';
const cleanups: string[] = [];

function mkTmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-dev-history-')));
  cleanups.push(dir);
  return dir;
}

/** A git-less project at dir: its project.yaml (with `extra` YAML lines) and an L0 with the vision given. */
function initProject(dir: string, id: string, vision: string, extra = ''): void {
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n${extra}`);
  setVision(dir, vision);
}

function setVision(dir: string, vision: string): void {
  runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    saveSystemSpec({ schemaVersion: '1.0.0', name: path.basename(dir), vision, boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    invalidateSpecCache();
  });
}

function visionOf(dir: string): string | undefined {
  return runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    return loadSystemSpec()?.vision;
  });
}

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

function logLines(dir: string): Array<Record<string, unknown>> {
  const file = path.join(dir, '.wai', '.local', 'history.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
}

function take(name?: string, keep = false) {
  return devHistory.takeCheckpoint({ ...(name !== undefined ? { name } : {}), keep, by: 'robbe' });
}

function reset(source: string, extra: { discard?: boolean; dryRun?: boolean } = {}) {
  return devHistory.reset({ source, discard: extra.discard ?? false, dryRun: extra.dryRun ?? false, by: 'robbe', identity: () => { invalidateSpecCache(); return computeApprovalId(); } });
}

function stagingLeft(dir: string): string[] {
  return fs.readdirSync(dir).filter((n) => n.startsWith('.wai-staging-'));
}

beforeEach(() => {
  fixture.failCommitAt = undefined;
});

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  }
});

describe('the history log', () => {
  it('appends each entry as one JSON line and keeps history.logEntries entries', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'history:\n  logEntries: 2\n');
    bind(root);
    for (const n of [1, 2, 3]) devHistory.log({ kind: 'lock', at: now, by: 'robbe', stateId: `s${n}` });
    expect(logLines(root).map((l) => l.stateId)).toEqual(['s2', 's3']);
  });

  it('keeps a line it cannot parse, counted as an entry', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    fs.mkdirSync(path.join(root, '.wai', '.local'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', '.local', 'history.jsonl'), 'not json\n');
    historyLogStore.append({ kind: 'lock', at: now, by: 'robbe' }, 2);
    const text = fs.readFileSync(path.join(root, '.wai', '.local', 'history.jsonl'), 'utf8');
    expect(text.split('\n').filter(Boolean)).toEqual(['not json', JSON.stringify({ kind: 'lock', at: now, by: 'robbe' })]);
  });

  it('writes nothing with history.log false, and nothing in a git repository', () => {
    const off = mkTmp();
    initProject(off, 'shop', 'v1', 'history:\n  log: false\n');
    bind(off);
    devHistory.log({ kind: 'lock', at: now, by: 'robbe' });
    expect(fs.existsSync(path.join(off, '.wai', '.local', 'history.jsonl'))).toBe(false);

    const git = mkTmp();
    initProject(git, 'shop', 'v1');
    fs.mkdirSync(path.join(git, '.git'));
    bind(git);
    devHistory.log({ kind: 'lock', at: now, by: 'robbe' });
    expect(fs.existsSync(path.join(git, '.wai', '.local', 'history.jsonl'))).toBe(false);
  });
});

describe('checkpoints', () => {
  it('takes, lists newest first and removes a checkpoint, logging each', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    const first = take('before-refactor');
    expect(first.checkpoint).toMatchObject({ name: 'before-refactor', kept: false, takenBy: 'robbe' });
    expect(first.checkpoint.projects).toEqual([expect.objectContaining({ projectId: 'shop', archive: '0.waitree' })]);
    expect(first.checkpoint.projects[0].designDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fs.existsSync(path.join(root, '.wai', '.local', 'checkpoints', 'before-refactor', '0.waitree'))).toBe(true);
    take('second');
    expect(devHistory.checkpoints().map((c) => c.name)[0]).toBe('second');
    expect(devHistory.removeCheckpoint('before-refactor', 'robbe').name).toBe('before-refactor');
    expect(devHistory.checkpoints().map((c) => c.name)).toEqual(['second']);
    expect(() => devHistory.removeCheckpoint('nope', 'robbe')).toThrow(/no checkpoint is named "nope"; there are: second/);
    expect(logLines(root).map((l) => [l.kind, l.checkpoint])).toEqual([
      ['checkpoint_taken', 'before-refactor'], ['checkpoint_taken', 'second'], ['checkpoint_removed', 'before-refactor'],
    ]);
  });

  it('names a checkpoint by the UTC time by default, suffixed while taken', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    const a = take().checkpoint.name;
    expect(a).toMatch(/^\d{8}-\d{6}(-\d+)?$/);
    const b = take().checkpoint.name;
    expect(b).not.toBe(a);
    expect(b).toMatch(/^\d{8}-\d{6}(-\d+)?$/);
  });

  it('refuses a name outside the grammar, a subcommand word, a device name and a name taken', () => {
    for (const bad of ['Upper', 'a@b', 'list', 'remove', 'con', 'COM1', 'nul.tar.gz', 'lpt9.x', 'a.', '-x', 'x'.repeat(65), 'a b', 'a/b']) {
      expect(checkpointNameProblem(bad), bad).toBeDefined();
    }
    for (const good of ['a', 'v1.2_rc-3', 'x'.repeat(64), 'console']) expect(checkpointNameProblem(good), good).toBeUndefined();
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    expect(() => take('Bad@Name')).toThrow(/not a checkpoint name/);
    take('one');
    expect(() => take('one')).toThrow(/a checkpoint named "one" exists/);
    expect(devHistory.checkpoints()).toHaveLength(1);
  });

  it('drops the oldest unkept checkpoints beyond history.checkpoints; a kept one never counts', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'history:\n  checkpoints: 2\n');
    bind(root);
    take('kept-one', true);
    take('a');
    take('b');
    const third = take('c');
    expect(third.dropped).toEqual(['a']);
    expect(devHistory.checkpoints().map((c) => c.name).sort()).toEqual(['b', 'c', 'kept-one']);
    expect(logLines(root).at(-1)).toMatchObject({ kind: 'checkpoint_taken', checkpoint: 'c', dropped: ['a'] });
  });

  it('prunes best effort: a removal that fails leaves the checkpoint taken and the name not dropped', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'history:\n  checkpoints: 1\n');
    bind(root);
    take('a');
    const remove = vi.spyOn(checkpointStore, 'remove').mockImplementation(() => { throw new Error('EBUSY: the folder is in use'); });
    try {
      const second = take('b');
      expect(remove).toHaveBeenCalledWith('a');
      expect(second.dropped).toEqual([]);
      expect(second.checkpoint.name).toBe('b');
    } finally {
      remove.mockRestore();
    }
    expect(devHistory.checkpoints().map((c) => c.name).sort()).toEqual(['a', 'b']);
    expect(logLines(root).at(-1)).toMatchObject({ kind: 'checkpoint_taken', checkpoint: 'b', dropped: [] });
  });

  it('refuses a family where two projects share a project id, naming both, writing nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n  web: services/web\n');
    initProject(path.join(root, 'services', 'api'), 'twin', 'api v1');
    initProject(path.join(root, 'services', 'web'), 'twin', 'web v1');
    bind(root);
    expect(() => take('x')).toThrow(/the family cannot be checkpointed or reset here: .*the member api and the member web share the project id "twin".*give each its own id/);
    expect(devHistory.checkpoints()).toEqual([]);
  });

  it('refuses a member sharing the bound project\'s id, naming this project as itself', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n');
    initProject(path.join(root, 'services', 'api'), 'shop', 'api v1');
    bind(root);
    expect(() => take('x')).toThrow(/this project \(shop\) and the member api share the project id "shop"/);
    expect(devHistory.checkpoints()).toEqual([]);
  });

  it('holds every project of a family, its members with their alias', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n');
    initProject(path.join(root, 'services', 'api'), 'api', 'api v1');
    bind(root);
    const taken = take('family');
    expect(taken.checkpoint.projects.map((p) => [p.projectId, p.alias, p.archive])).toEqual([
      ['shop', undefined, '0.waitree'], ['api', 'api', '1.waitree'],
    ]);
  });

  it('refuses with git, naming that a checkpoint is a commit', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    fs.mkdirSync(path.join(root, '.git'));
    bind(root);
    expect(() => take('x')).toThrow(/a checkpoint is a commit/);
    expect(devHistory.checkpoints()).toEqual([]);
  });

  it('refuses at a contained project member: checkpoint the root', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n');
    const api = path.join(root, 'services', 'api');
    initProject(api, 'api', 'api v1');
    bind(api);
    expect(() => take('x')).toThrow(/contained member moves with its root/);
  });
});

describe('reset', () => {
  it('refuses while dev holds changes no checkpoint holds, unless --discard', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    setVision(root, 'v2');
    bind(root);
    expect(() => reset('one')).toThrow(/dev holds changes no checkpoint holds/);
    expect(() => reset('one')).toThrow(/or reset with discard to drop those changes/);
    expect(visionOf(root)).toBe('v2');
    const outcome = reset('one', { discard: true });
    expect(outcome).toMatchObject({ source: 'one', projects: [{ projectId: 'shop', from: 'one', approval: 'absent' }], discarded: true, wrote: true });
    // The reset words its approval once, for every client to print (R6.9).
    expect(outcome.approvalLines).toEqual([{ owed: true, text: 'Never approved: shop came back with no lock record. Approve and lock the design before code follows it.' }]);
    expect(visionOf(root)).toBe('v1');
    expect(stagingLeft(root)).toEqual([]);
    expect(logLines(root).at(-1)).toMatchObject({ kind: 'reset', source: 'one', discarded: true, by: 'robbe' });
  });

  it('answers a dry run without --discard on unsaved dev, saying the reset would discard them, and writes nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    setVision(root, 'v2');
    bind(root);
    const logged = logLines(root).length;
    const outcome = reset('one', { dryRun: true });
    expect(outcome).toEqual({
      source: 'one',
      projects: [{ projectId: 'shop', from: 'one', changes: { added: [], changed: ['.wai/specs/.index.yaml'], removed: [], moved: [] } }],
      discarded: true,
      wrote: false,
    });
    expect(visionOf(root)).toBe('v2');
    expect(stagingLeft(root)).toEqual([]);
    expect(logLines(root).length).toBe(logged);
    // A real reset without --discard is still refused.
    bind(root);
    expect(() => reset('one')).toThrow(/dev holds changes no checkpoint holds/);
    expect(visionOf(root)).toBe('v2');
  });

  it('names what a dry run would change, dev as the baseline: added, changed, removed and moved by kind and id', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    // Each type written where the tree keeps it; its file answered relative to the root.
    const addType = (id: string): string => runWithProjectRoot(root, () => {
      invalidateSpecCache();
      saveTypeSpec({ kind: 'value-object', id, name: id, description: id, fields: [], methods: [], createdAt: now, updatedAt: now } as never);
      invalidateSpecCache();
      const specs = path.join(root, '.wai', 'specs');
      const file = (fs.readdirSync(specs, { recursive: true }) as string[])
        .find((f) => fs.statSync(path.join(specs, f)).isFile() && new RegExp(`^id: ${id}$`, 'm').test(fs.readFileSync(path.join(specs, f), 'utf8')));
      return path.relative(root, path.join(specs, file!)).split(path.sep).join('/');
    });
    const alpha = addType('alpha');
    const beta = addType('beta');
    bind(root);
    take('one');
    // After the checkpoint: the L0 changes, alpha moves to another file, beta goes, gamma comes.
    setVision(root, 'v2');
    const alphaMoved = alpha.replace(/alpha(?=[^/]*$)/, 'alpha-moved');
    fs.renameSync(path.join(root, alpha), path.join(root, alphaMoved));
    fs.rmSync(path.join(root, beta));
    const gamma = addType('gamma');
    bind(root);
    const outcome = reset('one', { dryRun: true });
    expect(outcome.projects[0]!.changes).toEqual({
      added: [beta],
      changed: ['.wai/specs/.index.yaml'],
      removed: [gamma],
      moved: [`${alphaMoved} -> ${alpha}`],
    });
    // Nothing of the staging is compared or left behind.
    expect(JSON.stringify(outcome)).not.toContain('.wai-staging-');
    expect(stagingLeft(root)).toEqual([]);
    expect(visionOf(root)).toBe('v2');
  });

  it('compares a contained part\'s specs too, under members/<alias>/', () => {
    const root = mkTmp();
    const part = path.join(root, 'parts', 'core');
    initProject(root, 'shop', 'v1', 'members:\n  core: parts/core\n');
    // A part holds subsystems: one, written into the part's own specs folder.
    const subsystem = path.join(part, '.wai', 'specs', 'core', '.index.yaml');
    fs.mkdirSync(path.dirname(subsystem), { recursive: true });
    const subsystemYaml = (note: string) => `id: core\nname: core\ndescription: ${note}\nparentSystem: ${path.basename(root)}\npublicInterfaces: []\ntrustedLinks: []\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`;
    fs.writeFileSync(subsystem, subsystemYaml('first'));
    bind(root);
    take('one');
    fs.writeFileSync(subsystem, subsystemYaml('moved on'));
    bind(root);
    const changes = reset('one', { dryRun: true }).projects[0]!.changes!;
    expect(changes.changed.filter((key) => key.startsWith('members/core/'))).toHaveLength(1);
    expect(stagingLeft(root)).toEqual([]);
  });

  it('a dry run of an unchanged dev names no change; a real reset carries no changes', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    const dry = reset('one', { dryRun: true });
    expect(dry.projects[0]!.changes).toEqual({ added: [], changed: [], removed: [], moved: [] });
    bind(root);
    expect(reset('one').projects[0]).not.toHaveProperty('changes');
  });

  it('resets without --discard when one checkpoint holds dev as it stands', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    setVision(root, 'v2');
    bind(root);
    take('two');
    const outcome = reset('one');
    expect(outcome.discarded).toBe(false);
    expect(visionOf(root)).toBe('v1');
    // dev now equals 'one' again: held, so another reset needs no --discard.
    bind(root);
    expect(reset('two').wrote).toBe(true);
    expect(visionOf(root)).toBe('v2');
  });

  it('answers a dry run and writes nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    setVision(root, 'v2');
    bind(root);
    const before = logLines(root).length;
    const outcome = reset('one', { discard: true, dryRun: true });
    expect(outcome).toMatchObject({ wrote: false, discarded: true, projects: [{ projectId: 'shop', from: 'one' }] });
    expect(visionOf(root)).toBe('v2');
    expect(stagingLeft(root)).toEqual([]);
    expect(logLines(root)).toHaveLength(before);
  });

  it('keeps dev\'s own settings and the rest of .wai, and restores the policy and the lock record', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'projectType: backend\n');
    fs.writeFileSync(path.join(root, '.wai', 'lock.json'), '{"recorded":"at one"}\n');
    bind(root);
    take('one');
    // After the checkpoint: a non-policy setting, a policy field, the lock and a file outside the design set move.
    const yaml = fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')
      .replace('name: shop', 'name: Renamed Shop').replace('projectType: backend', 'projectType: frontend-reactive');
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), `${yaml}stages:\n  - name: dev\n  - name: prod\n`);
    fs.writeFileSync(path.join(root, '.wai', 'lock.json'), '{"recorded":"later"}\n');
    fs.mkdirSync(path.join(root, '.wai', 'context'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'context', 'note.md'), 'kept');
    bind(root);
    reset('one', { discard: true });
    const after = fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8');
    expect(after).toMatch(/name: Renamed Shop/);
    expect(after).toMatch(/projectType: backend/);
    expect(after).toMatch(/- name: prod/);
    expect(fs.readFileSync(path.join(root, '.wai', 'lock.json'), 'utf8')).toBe('{"recorded":"at one"}\n');
    // A lock record that cannot be read certifies nothing.
    expect(reset('one', { discard: true }).projects[0]?.approval).toBe('stale');
    expect(fs.readFileSync(path.join(root, '.wai', 'context', 'note.md'), 'utf8')).toBe('kept');
    expect(devHistory.checkpoints().map((c) => c.name)).toEqual(['one']);
  });

  it('refuses a source that declares other parts, naming each, writing nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    // A contained part (no id, no L0, no lock) dev declares after the checkpoint.
    fs.mkdirSync(path.join(root, 'parts', 'core', '.wai', 'specs'), { recursive: true });
    fs.appendFileSync(path.join(root, '.wai', 'project.yaml'), 'members:\n  core: parts/core\n');
    setVision(root, 'v2');
    bind(root);
    expect(() => reset('one', { discard: true })).toThrow(/the reset is refused.*dev declares the part "core"/);
    expect(visionOf(root)).toBe('v2');
    expect(stagingLeft(root)).toEqual([]);
  });

  it('refuses a checkpoint of another family, and an unknown checkpoint naming the ones there are', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'root v1');
    bind(root);
    take('alone');
    initProject(path.join(root, 'services', 'api'), 'api', 'api v1');
    fs.appendFileSync(path.join(root, '.wai', 'project.yaml'), 'members:\n  api: services/api\n');
    bind(root);
    expect(() => reset('alone', { discard: true })).toThrow(/another family.*api is in dev's family only/);
    expect(() => reset('missing', { discard: true })).toThrow(/no checkpoint is named "missing"; there are: alone/);
  });

  it('resets every project of a family, members first', () => {
    const root = mkTmp();
    const api = path.join(root, 'services', 'api');
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n');
    initProject(api, 'api', 'api v1');
    bind(root);
    take('family');
    setVision(root, 'root v2');
    setVision(api, 'api v2');
    bind(root);
    const outcome = reset('family', { discard: true });
    expect(outcome.projects).toEqual([{ projectId: 'shop', from: 'family', approval: 'absent' }, { projectId: 'api', alias: 'api', from: 'family', approval: 'absent' }]);
    expect(visionOf(root)).toBe('root v1');
    expect(visionOf(api)).toBe('api v1');
    expect(logLines(api).at(-1)).toMatchObject({ kind: 'reset', source: 'family' });
  });

  it('is all or nothing across a family: a failed swap puts back every project already swapped', () => {
    const root = mkTmp();
    const api = path.join(root, 'services', 'api');
    initProject(root, 'shop', 'root v1', 'members:\n  api: services/api\n');
    initProject(api, 'api', 'api v1');
    bind(root);
    take('family');
    setVision(root, 'root v2');
    setVision(api, 'api v2');
    bind(root);
    // The member is swapped first (deepest first), then the bound root's swap fails.
    fixture.failCommitAt = root;
    expect(() => reset('family', { discard: true })).toThrow(/the reset failed while swapping this project \(shop\): the disk said no\. Every project was put back/);
    expect(visionOf(api)).toBe('api v2');
    expect(visionOf(root)).toBe('root v2');
    expect(stagingLeft(root)).toEqual([]);
    expect(stagingLeft(api)).toEqual([]);
  });

  it('refuses with git, naming the hotfix-branch flow', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    fs.mkdirSync(path.join(root, '.git'));
    expect(() => reset('one', { discard: true })).toThrow(/hotfix branch/);
  });

  it('resets to a released version the stage released, and refuses dev, an unknown stage and a missing number', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'stages:\n  - name: dev\n  - name: prod\n');
    bind(root);
    const archive = exportSpecTree().archive;
    const version: StageVersion = {
      number: 1, stage: 'prod', key: { stateId: 'sha256:aaa', inputs: 'inp' }, from: 'dev', promotedAt: now, promotedBy: 'robbe',
      surface: { projectName: 'shop', projectId: 'shop', origin: 'generated', generatedAt: now, interfaces: [], types: [] } as never,
      surfaceDigest: 'd',
    };
    stageStore.writeVersion(version, archive);
    const sorted = (v: unknown): unknown => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v);
    const recordDigest = createHash('sha256').update(JSON.stringify(sorted(JSON.parse(JSON.stringify(StageVersionSchema.parse(version)))))).digest('hex');
    stageStore.writeRecord({
      stage: 'prod', holds: version,
      entries: [{ kind: 'promoted', number: 1, at: now, by: 'robbe', key: version.key, archiveDigest: createHash('sha256').update(archive).digest('hex'), recordDigest }],
    });
    setVision(root, 'v2');
    bind(root);
    expect(() => reset('dev@1', { discard: true })).toThrow(/dev holds no versions/);
    expect(() => reset('qa@1', { discard: true })).toThrow(/the ladder has no stage "qa"/);
    expect(() => reset('prod@9', { discard: true })).toThrow(/holds no version 9 \(it holds 1\)/);
    const outcome = reset('prod@1', { discard: true });
    expect(outcome.projects[0]).toMatchObject({ projectId: 'shop', from: 'prod@1' });
    expect(outcome.projects[0].key).toMatch(/^[0-9a-f]{64}$/);
    expect(visionOf(root)).toBe('v1');
  });
});

describe('the family\'s locks', () => {
  it('renews a held tree lock and leaves one this process does not hold', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    expect(touchTree(root)).toBe(false);
    bind(root);
    lockTree();
    try {
      expect(touchTree(root)).toBe(true);
    } finally {
      unlockTree();
    }
    expect(touchTree(root)).toBe(false);
  });

  it('releases every lock after a checkpoint or a refused reset', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    expect(touchTree(root)).toBe(false);
    setVision(root, 'v2');
    bind(root);
    expect(() => reset('one')).toThrow();
    expect(touchTree(root)).toBe(false);
  });
});

describe('the checkpoint store', () => {
  it('fails closed on a checkpoint.yaml that does not parse, naming its folder', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    fs.writeFileSync(path.join(root, '.wai', '.local', 'checkpoints', 'one', 'checkpoint.yaml'), 'name: [unclosed\n');
    expect(() => checkpointStore.list()).toThrow(/checkpoints[\\/]one/);
  });

  it('clears a half-removed checkpoint and a stale temporary folder on the next write of that name', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    take('one');
    const dir = path.join(root, '.wai', '.local', 'checkpoints');
    // A remove cut short after its record went: the folder stays, without checkpoint.yaml.
    fs.rmSync(path.join(dir, 'one', 'checkpoint.yaml'));
    // A write cut short before its rename.
    fs.mkdirSync(path.join(dir, '.writing-one-1-stale'));
    fs.writeFileSync(path.join(dir, '.writing-one-1-stale', '0.waitree'), 'partial');
    expect(devHistory.checkpoints()).toEqual([]);
    const again = take('one');
    expect(again.checkpoint.name).toBe('one');
    expect(fs.readdirSync(dir).sort()).toEqual(['one']);
    expect(fs.existsSync(path.join(dir, 'one', 'checkpoint.yaml'))).toBe(true);
    expect(devHistory.checkpoints().map((c) => c.name)).toEqual(['one']);
  });

  it('still refuses a name whose folder holds a checkpoint.yaml, writing nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    const first = take('one').checkpoint;
    const dir = path.join(root, '.wai', '.local', 'checkpoints');
    fs.mkdirSync(path.join(dir, '.writing-other-1-stale'));
    expect(() => checkpointStore.write({ ...first }, [new Uint8Array([1])])).toThrow(/a checkpoint named "one" exists/);
    // Refused before any clean-up: the stale temporary folder is still there.
    expect(fs.readdirSync(dir).sort()).toEqual(['.writing-other-1-stale', 'one']);
  });
});

/** A lock record at dir certifying its design as it stands. */
function lockNow(dir: string): void {
  runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    writeLockRecord({
      stateId: computeApprovalId(), lockedAt: now, lockedBy: { id: 'robbe <r@example.com>', source: 'git' },
      validatorVersion: 'test', validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready',
      specs: captureApprovedSpecs(dir), format: 4, parts: {},
    });
    invalidateSpecCache();
  });
}

describe('a reset restores what it promises (R5)', () => {
  it('refuses a checkpoint, a reset and an export of a project keeping its specs outside .wai, writing nothing', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1', 'paths:\n  specsDir: blueprints\n');
    bind(root);
    expect(fs.existsSync(path.join(root, 'blueprints', '.index.yaml'))).toBe(true);
    expect(() => take('original')).toThrow(/keeps its specs in blueprints \(paths\.specsDir\), outside its \.wai/);
    expect(checkpointStore.list()).toEqual([]);
    expect(() => exportSpecTree()).toThrow(/this project keeps its specs in blueprints \(paths\.specsDir\), outside \.wai/);
    // A checkpoint taken before (by an earlier build) is never restored over specs it does not hold.
    expect(() => reset('original', { discard: true })).toThrow(/keeps its specs in blueprints/);
    expect(() => reset('original', { dryRun: true })).toThrow(/keeps its specs in blueprints/);
    expect(visionOf(root)).toBe('v1');
  });

  it('reports the approval each project holds after a written reset: current, stale or absent, never assumed', () => {
    const root = mkTmp();
    initProject(root, 'shop', 'v1');
    bind(root);
    // A draft never approved.
    take('draft');
    // A design locked as it stands.
    lockNow(root);
    bind(root);
    take('locked');
    // The same lock, the design edited after it.
    setVision(root, 'v2');
    bind(root);
    take('edited');
    expect(reset('draft').projects[0]?.approval).toBe('absent');
    bind(root);
    expect(reset('locked').projects[0]?.approval).toBe('current');
    bind(root);
    expect(reset('edited').projects[0]?.approval).toBe('stale');
    // A policy that moved after the lock (rule tuning) leaves the record certifying an earlier identity: stale (R1.5).
    bind(root);
    reset('locked');
    bind(root);
    fs.appendFileSync(path.join(root, '.wai', 'project.yaml'), 'rules:\n  sddRuleSeverity:\n    UNUSED_COMPONENT: error\n');
    bind(root);
    take('policy-moved');
    expect(reset('policy-moved').projects[0]?.approval).toBe('stale');
    // A dry run answers no approval: nothing was restored.
    bind(root);
    expect(reset('locked', { dryRun: true }).projects[0]?.approval).toBeUndefined();
  });
});
