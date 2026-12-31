import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { refreshInputs, runLock, checkApproval } from '../../src/commands/lock.js';
import { familyApprovals, computeApprovalId, resolvedPacks } from '../../src/core/validation.js';
import { loadProjectExtensions } from '../../src/core/extensions.js';
import { syncPacks } from '../../src/commands/packs.js';

// ---------------------------------------------------------------------------
// A pack answers to the name its own manifest gives, which neither a
// selection's name, a path's file name nor a module's name has to equal. Every
// judge of the loaded packs reads which entry loaded which pack from the
// loader (loaded_extensions.entries), and a load that fails as a whole is never
// read as a project without packs.
// ---------------------------------------------------------------------------

const broken = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/core/pack-sources.js', async (original) => {
  const real = await original<typeof import('../../src/core/pack-sources.js')>();
  return { ...real, builtinPacksDir: () => { if (broken.on) throw new Error('the disk went away'); return real.builtinPacksDir(); } };
});

const pack = (name: string) => `name: ${name}\nversion: 1.0.0\n`;

let tempDir: string;
afterEach(() => {
  broken.on = false;
  invalidateSpecCache();
  vi.restoreAllMocks();
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
});

function write(rel: string, content: string): void {
  const file = path.join(tempDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function project(packs: unknown[]): void {
  invalidateSpecCache();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-own-name-'));
  const stamp = "createdAt: '2026-07-03T10:00:00Z'\nupdatedAt: '2026-07-03T10:00:00Z'";
  write('.wai/specs/.index.yaml', `schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\n${stamp}\n`);
  write('.wai/specs/subsystems/sub-a.yaml', `schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem\n${stamp}\n`);
  write('.wai/project.yaml', JSON.stringify({
    schemaVersion: '1.0.0', name: 'test-project', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }], rules: {},
    extensions: { useGlobalPacks: false, packs },
    createdAt: '2026-07-03T10:00:00Z', updatedAt: '2026-07-03T10:00:00Z',
  }));
  vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
}

/** A path pack, a module pack and a bundled selection, each pack named otherwise than its entry. */
function renamedPacks(): void {
  project(['.wai/packs/house-file.yaml', './tools/mod.cjs', { name: 'chosen' }]);
  write('.wai/packs/house-file.yaml', pack('house-rules'));
  write('tools/mod.cjs', "module.exports = { name: 'module-rules', version: '2.0.0' };\n");
  write('.wai/packs/chosen/pack.yaml', pack('other-name'));
}

const own = () => familyApprovals(0).find((a) => a.key === '')!;

describe('a pack named otherwise than its entry', () => {
  it('is recorded and judged by its own name, so lock-check passes, plain and strict', async () => {
    renamedPacks();
    expect(own().inputs.map((d) => d.subject)).toEqual(['house-rules', 'module-rules', 'other-name']);
    refreshInputs();
    expect(Object.keys(resolvedPacks()).sort()).toEqual(['house-rules', 'module-rules', 'other-name']);
    expect(own().inputs).toEqual([]);
    await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
    expect(checkApproval(false).approved).toBe(true);
    expect(checkApproval(true).approved).toBe(true);
  });

  it('a load that fails as a whole fails every entry, and lock-check refuses', async () => {
    renamedPacks();
    refreshInputs();
    await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
    broken.on = true;
    const loaded = loadProjectExtensions();
    expect(loaded.packs).toEqual([]);
    expect(loaded.errors).toEqual(['Extension packs failed to load: the disk went away']);
    expect(loaded.entries.map((e) => e.failure)).toEqual(Array(3).fill(loaded.errors[0]));
    for (const strict of [false, true]) {
      const verdict = checkApproval(strict);
      expect(verdict.approved).toBe(false);
      expect(verdict.message).toContain('the disk went away');
    }
  });

  it('a load that fails as a whole keeps the recorded packs, and a pack sync fails', async () => {
    renamedPacks();
    refreshInputs();
    const record = () => fs.readFileSync(path.join(tempDir, '.wai', 'inputs.lock.yaml'), 'utf8');
    const before = record();
    broken.on = true;
    expect(() => resolvedPacks()).toThrow('the disk went away');
    refreshInputs();
    expect(record()).toBe(before);
    await syncPacks();
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    expect(record()).toBe(before);
  });

  it('names a machine-wide pack that does not load, and fails none for a repeated practice id', () => {
    const practice = (name: string) => `name: ${name}\nversion: 1.0.0\npractices:\n  - id: twice\n    description: d\n    guidance: g\n`;
    project(['.wai/packs/a.yaml', '.wai/packs/b.yaml', './tools/gone.cjs', { name: 'absent' }]);
    write('.wai/packs/a.yaml', practice('a'));
    write('.wai/packs/b.yaml', practice('b'));
    const loaded = loadProjectExtensions();
    expect(loaded.errors.some((e) => e.includes('twice'))).toBe(true);
    expect(loaded.failures.map((f) => [f.pack, f.scope])).toEqual([['./tools/gone.cjs', 'project'], ['absent', 'project']]);
  });

  it('a manifest the schema refuses is reported by field path and reason, on one line', () => {
    project(['.wai/packs/bad.yaml']);
    write('.wai/packs/bad.yaml', `name: bad\nprofiles:\n  mine:\n    family: neutral\n    rules:\n      designDepth: narratives\n`);
    const [{ failure }] = loadProjectExtensions().entries;
    expect(failure).toContain('profiles.mine.rules.designDepth: ');
    expect(failure).not.toContain('\n');
    expect(failure).not.toContain('"code"');
  });
});
