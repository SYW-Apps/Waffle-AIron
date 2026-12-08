import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, saveGroupSpec, updateSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { diffAgainstApproval, diffSize, approvalVerdict } from '../../src/core/approval.js';
import { runLock, describeMovedAndChanged } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { logger } from '../../src/utils/logger.js';
import type { ComponentSpec, SubsystemSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// A regroup reads as ONE change: the component's `group` is edited and its
// folder moves, while its contract moves with its content unchanged. The
// comparison pairs what is added with what is removed by kind and id, from the
// approved view kept under the removed path's digest.
// ---------------------------------------------------------------------------

vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));

const now = '2026-10-07T10:00:00.000Z';
const REASON = { intent: 'These members belong apart from the rest because they change together.', responsibility: 'Holds exactly the members that serve that one purpose, and nothing else.' };
let rootDir: string;

function project(): void {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-moved-changed-'));
  fs.mkdirSync(path.join(rootDir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', id: 'regroup', name: 'regroup-system', targets: [], rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(rootDir);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'regroup-system', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'core-sub', name: 'core-sub', description: 'd', parentSystem: 'regroup-system', publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  for (const id of ['alpha', 'beta']) {
    saveGroupSpec({ kind: 'group', id, name: id, holds: 'components', subsystem: 'core-sub', ...REASON, createdAt: now, updatedAt: now } as never);
  }
  saveComponentSpec({
    id: 'worker', name: 'worker', description: 'component under test', subsystem: 'core-sub', componentType: 'Orchestrator',
    group: 'alpha', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  saveInterfaceSpec({
    id: 'iworker', name: 'iworker', description: 'contract', component: 'worker', status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'work', description: 'Does the work.', signature: 'work(): void', returns: 'void', params: [] }],
  });
  invalidateSpecCache();
  setProjectRoot(rootDir);
}

function capture(): { lines: string[] } {
  const lines: string[] = [];
  for (const level of ['info', 'warn', 'success'] as const) {
    vi.spyOn(logger, level).mockImplementation((m: string) => { lines.push(m); });
  }
  return { lines };
}

async function lock(): Promise<void> {
  invalidateSpecCache();
  await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
  invalidateSpecCache();
}

function regroup(): void {
  updateSpec('component', 'worker', { group: 'beta' });
  invalidateSpecCache();
}

/** Forget every kept approved view, as a reviewer in another clone would have none. */
function dropKeptViews(): void {
  fs.rmSync(path.join(rootDir, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win locks */ }
});

describe('a regrouped component is one moved-and-changed spec', () => {
  it('pairs the component by kind and id and names both groups; its contract does not appear', async () => {
    project();
    await lock();
    regroup();
    const diff = diffAgainstApproval()!;
    expect(diff.movedAndChanged).toHaveLength(1);
    expect(diff.movedAndChanged[0]).toMatch(/alpha\/worker\/\.index\.yaml -> .*beta\/worker\/\.index\.yaml \(group alpha -> beta\)$/);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
    expect(diff.movedAndChanged.join('\n')).not.toMatch(/iworker/);
    expect(diffSize(diff)).toBe(1);
  });

  it('falls back to added plus removed when no approved view is kept', async () => {
    project();
    await lock();
    dropKeptViews();
    regroup();
    const diff = diffAgainstApproval()!;
    expect(diff.movedAndChanged).toEqual([]);
    expect(diff.added.some((p) => /worker/.test(p))).toBe(true);
    expect(diff.removed.some((p) => /worker/.test(p))).toBe(true);
    expect(diffSize(diff)).toBe(2);
  });

  it('shows one line in the verdict, counted once', async () => {
    project();
    await lock();
    regroup();
    const verdict = approvalVerdict().text;
    expect(verdict).toMatch(/1 spec moved and changed since approval/);
    const lines = verdict.split('\n').filter((l) => /worker/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ {2}~ .*beta\/worker\/\.index\.yaml \(moved from .*alpha\/worker\/\.index\.yaml\) \(group alpha -> beta\)$/);
  });

  it('shows one line in the lock listing, counted once', async () => {
    project();
    await lock();
    regroup();
    const out = capture();
    await lock();
    const text = out.lines.join('\n');
    expect(text).toMatch(/1 spec\(s\) changed since the last approval:/);
    const listed = out.lines.filter((l) => /worker/.test(l) && /^ {2}[~+-] /.test(l));
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatch(/^ {2}~ .*\(moved from .*\) \(group alpha -> beta\)$/);
    expect(text).not.toMatch(/ {2}\+ .*worker/);
  });

  it('describes an entry without a group change plainly', () => {
    expect(describeMovedAndChanged('a/x.yaml -> b/x.yaml')).toBe('b/x.yaml (moved from a/x.yaml)');
  });
});
