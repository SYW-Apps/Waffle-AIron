import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// `wairon lock` refreshes the owed build inputs BEFORE the design is judged, so a
// refused lock can leave .wai/inputs.lock.yaml changed. The refusal must say so,
// never "Nothing was changed": the approval is untouched, the inputs it recorded
// stay recorded (a resolution result, as a build's lockfile is).

const fixture = vi.hoisted(() => ({ root: '' }));

vi.mock('../../src/commands/lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/lock.js')>();
  return {
    ...actual,
    treeVerdict: () => null,
    assertDevBranch: () => undefined,
    holdsNoDesign: () => false,
    // The refresh records the packs it resolved.
    refreshInputs: () => {
      fs.writeFileSync(path.join(fixture.root, '.wai', 'inputs.lock.yaml'), 'packs:\n  tester: sha256:1\n');
      return { pins: [], packsRecorded: true };
    },
  };
});
vi.mock('../../src/commands/validate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/validate.js')>();
  return {
    ...actual,
    computeApprovalId: () => ({ algorithm: 'sha256', digest: 'abc' }),
    validateAsComplete: () => ({ valid: false, issues: [{ severity: 'error', code: 'UNKNOWN_GROUP', message: 'group missing_group is not defined', specId: 'billing' }] }),
  };
});
vi.mock('../../src/config/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/paths.js')>();
  return { ...actual, assertProjectInitialized: () => undefined };
});
vi.mock('../../src/commands/adapters/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/adapters/core.js')>();
  return { ...actual, loadProjectConfig: () => ({ rules: {}, projectType: 'backend' }) };
});

import { lockCommand } from '../../src/cli/runner.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { logger } from '../../src/utils/logger.js';

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  try { fs.rmSync(fixture.root, { recursive: true, force: true }); } catch { /* windows locks */ }
});

describe('a refused wairon lock and the inputs its refresh recorded', () => {
  it('refuses --state for a design that moved before anything is written, the inputs refresh included (R2.9)', async () => {
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lock-inputs-'));
    fs.mkdirSync(path.join(fixture.root, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon' } } }));
    setProjectRoot(fixture.root);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    for (const level of ['info', 'warn', 'error', 'success', 'header', 'blank'] as const) vi.spyOn(logger, level).mockImplementation((() => undefined) as never);
    await expect(lockCommand({ yes: true, state: 'sha256:0123456789abcdef0123' })).rejects.toThrow(/REVIEW_STATE_MOVED.*shown sha256:0123456789ab…, now sha256:abc…/);
    expect(fs.existsSync(path.join(fixture.root, '.wai', 'inputs.lock.yaml'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.root, '.wai', 'lock.json'))).toBe(false);
  });

  it('says the approval was not changed and names the inputs that stay recorded, never "Nothing was changed"', async () => {
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lock-inputs-'));
    fs.mkdirSync(path.join(fixture.root, '.wai'), { recursive: true });
    // A local server entry, so the lock never follows a hosted entry in the machine's agent configuration.
    fs.writeFileSync(path.join(fixture.root, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon' } } }));
    setProjectRoot(fixture.root);
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'error', 'success', 'header', 'blank'] as const) {
      vi.spyOn(logger, level).mockImplementation(((m?: string) => { lines.push(String(m ?? '')); }) as never);
    }
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);

    await expect(lockCommand({ yes: true })).rejects.toThrow('exit 1');

    const said = lines.join('\n');
    expect(said).not.toContain('Nothing was changed');
    expect(said).toContain('The approval was not changed');
    expect(said).toContain('stay recorded in .wai/inputs.lock.yaml');
    expect(fs.existsSync(path.join(fixture.root, '.wai', 'lock.json'))).toBe(false);
  });
});
