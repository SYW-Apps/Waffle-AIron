import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot, runWithProjectRoot, addStagePlacement, removeStagePlacement } from '../../src/utils/fs.js';
import { invalidateSpecCache, reviseProject, saveSystemSpec } from '../../src/core/specs.js';
import { projectConfigRepository } from '../../src/config/project-config.js';
import { exportSpecTree, importSpecTree } from '../../src/core/tree-transfer-orchestrator.js';

// The history settings through sdd_configure_project (core_orchestrator.reviseProject
// steps 7-8 and the registry), the registry's whole-configuration overwrite, and a
// tree import that keeps the history log and the checkpoints the replaced .wai held.

const now = '2026-12-20T00:00:00.000Z';
const cleanups: string[] = [];

function project(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-history-config-')));
  cleanups.push(dir);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nid: shop\nname: shop\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
  setProjectRoot(dir);
  invalidateSpecCache();
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  return dir;
}

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('the history settings', () => {
  it('writes each field stated, keeping the ones left out, and moves nothing the lock approves', () => {
    project();
    reviseProject({ history: { checkpoints: 3 } }, false);
    const revision = reviseProject({ history: { logEntries: 50 } }, false);
    expect(revision.approvalMoves).toEqual([]);
    expect(projectConfigRepository.load()?.history).toEqual({ checkpoints: 3, logEntries: 50 });
  });

  it('refuses a count below 1, writing nothing', () => {
    project();
    expect(() => reviseProject({ history: { checkpoints: 0 } }, false)).toThrow(/history\.checkpoints is at least 1/);
    expect(() => reviseProject({ history: { logEntries: -1 } }, false)).toThrow(/history\.logEntries is at least 1/);
    expect(projectConfigRepository.load()?.history).toBeUndefined();
  });

  it('under a hosting server\'s placement refuses log and logEntries, and takes checkpoints', () => {
    project();
    const placement = addStagePlacement(() => null);
    try {
      expect(() => reviseProject({ history: { log: false } }, false)).toThrow(/only history\.checkpoints applies/);
      expect(() => reviseProject({ history: { logEntries: 5 } }, false)).toThrow(/instance audit/);
      reviseProject({ history: { checkpoints: 4 } }, false);
      expect(projectConfigRepository.load()?.history).toEqual({ checkpoints: 4 });
    } finally {
      removeStagePlacement(placement);
    }
  });
});

describe('project_config_repository.overwrite', () => {
  it('writes the whole configuration as given, and refuses one the schema rejects, writing nothing', () => {
    const dir = project();
    const config = projectConfigRepository.load()!;
    projectConfigRepository.overwrite({ ...config, name: 'Renamed', history: { log: false } });
    expect(projectConfigRepository.load()).toMatchObject({ name: 'Renamed', history: { log: false } });
    const before = fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8');
    expect(() => projectConfigRepository.overwrite({ ...config, history: { log: 'yes' as never } })).toThrow(/invalid \.wai\/project\.yaml/);
    expect(fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8')).toBe(before);
  });
});

describe('a tree import', () => {
  it('keeps the history log and the checkpoints of the .wai it replaces', () => {
    const dir = project();
    const archive = exportSpecTree().archive;
    fs.mkdirSync(path.join(dir, '.wai', '.local', 'checkpoints', 'one'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', '.local', 'checkpoints', 'one', 'checkpoint.yaml'), 'name: one\n');
    fs.writeFileSync(path.join(dir, '.wai', '.local', 'history.jsonl'), '{"kind":"lock"}\n');
    runWithProjectRoot(dir, () => importSpecTree(archive, { replaceExisting: true }));
    expect(fs.readFileSync(path.join(dir, '.wai', '.local', 'history.jsonl'), 'utf8')).toBe('{"kind":"lock"}\n');
    expect(fs.existsSync(path.join(dir, '.wai', '.local', 'checkpoints', 'one', 'checkpoint.yaml'))).toBe(true);
  });
});
