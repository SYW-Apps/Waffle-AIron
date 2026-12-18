import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { assertDevBranch } from '../../src/commands/lock.js';
import { lockCommand } from '../../src/cli/runner.js';
import { readLockRecordAt } from '../../src/core/lockfile.js';
import type { SubsystemSpec } from '../../src/models/index.js';

// `wairon lock` is refused on a branch a stage above dev is: locking happens only
// in dev, and higher stages only receive promotions. A detached HEAD, a branch no
// stage names, dev's branch and a folder that is no git checkout pass.

const now = '2026-12-18T10:00:00Z';
let root: string;

function project(head: string | null, stages: { name: string; branch?: string }[] | undefined): void {
  invalidateSpecCache();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lockguard-')));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', id: 'shop', name: 'shop', targets: [], rules: {}, createdAt: now, updatedAt: now,
    ...(stages ? { stages } : {}),
  }));
  if (head !== null) {
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), head);
  }
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'shop', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
  invalidateSpecCache();
  setProjectRoot(root);
}

const LADDER = [{ name: 'dev', branch: 'main' }, { name: 'prod', branch: 'release' }];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('cli_lock_adapter.assertDevBranch', () => {
  it('refuses a branch a stage above dev is, naming the branch, the stage and the flow', () => {
    project('ref: refs/heads/release\n', LADDER);
    expect(() => assertDevBranch()).toThrow(/Locking happens only in dev[\s\S]*"release"[\s\S]*prod stage[\s\S]*hotfix[\s\S]*stage check prod/);
  });

  it('passes dev\'s branch, a branch no stage names, a detached HEAD and a folder with no git checkout', () => {
    project('ref: refs/heads/main\n', LADDER);
    expect(() => assertDevBranch()).not.toThrow();
    project('ref: refs/heads/feat/x\n', LADDER);
    expect(() => assertDevBranch()).not.toThrow();
    project('0123456789abcdef0123456789abcdef01234567\n', LADDER);
    expect(() => assertDevBranch()).not.toThrow();
    project(null, LADDER);
    expect(() => assertDevBranch()).not.toThrow();
  });

  it('passes a project with no ladder', () => {
    project('ref: refs/heads/release\n', undefined);
    expect(() => assertDevBranch()).not.toThrow();
  });
});

describe('wairon lock on a stage branch', () => {
  it('is refused before anything is written, inputs included', async () => {
    project('ref: refs/heads/release\n', LADDER);
    await expect(lockCommand({ yes: true })).rejects.toThrow(/Locking happens only in dev/);
    expect(readLockRecordAt(root)).toBeNull();
    expect(fs.existsSync(path.join(root, '.wai', 'inputs.lock.yaml'))).toBe(false);
  });
});
