import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache } from '../../src/core/specs.js';

import { assertApprovable, runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { logger } from '../../src/utils/logger.js';
import type { SubsystemSpec } from '../../src/models/index.js';

// A lock refuses a family that could not be composed (a declared member whose folder is gone),
// before it prints any summary, and writes nothing.

vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));

const now = '2026-11-10T10:00:00Z';
let root: string;

function project(): void {
  invalidateSpecCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lockcomp-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', id: 'host', name: 'host', targets: [], rules: {}, createdAt: now, updatedAt: now,
    members: { gone: 'parts/gone' },
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'host', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'host', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
  invalidateSpecCache();
  setProjectRoot(root);
}

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('lock refuses a family that could not be composed', () => {
  it('refuses, prints no summary, writes nothing', async () => {
    project();
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'success', 'blank'] as const) {
      vi.spyOn(logger, level).mockImplementation((m?: string) => { lines.push(String(m ?? '')); });
    }
    const lockFile = path.join(root, '.wai', 'lock.json');
    invalidateSpecCache();
    await expect(runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId()))
      .rejects.toThrow(/^the family could not be composed — [\s\S]*gone[\s\S]*No lock record was written./);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(lines.join('\n')).not.toMatch(/would pass/);
    expect(lines).toEqual([]);
    expect(() => assertApprovable([])).toThrow(/family could not be composed/);
  });
});
