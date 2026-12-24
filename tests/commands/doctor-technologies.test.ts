import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { getImplementationPath, invalidateSpecCache, saveSpec } from '../../src/core/specs.js';
import { provisionProject } from '../../src/core/provision.js';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';
import { runDoctor } from '../../src/commands/doctor.js';

// ---------------------------------------------------------------------------
// `wairon doctor` and `doctor --fix` (cli_runner_impl.runDoctor steps 13 and 57):
// wairon 6's `technologies` are planned in the report and, with --fix, retired
// into reaches and catalogue entries before the gate runs.
// ---------------------------------------------------------------------------

const now = '2026-12-02T00:00:00.000Z';
const originalCwd = process.cwd();
let packs = '';
const roots: string[] = [];

beforeEach(() => {
  packs = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-tech-packs-'));
  process.env.WAIRON_PACKS_DIR = packs;
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  delete process.env.WAIRON_PACKS_DIR;
  for (const r of [...roots.splice(0), packs]) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* win file locks */ } }
});

/** A project whose Adapter implementation declares wairon 6's `technologies`. */
function projectWithTechnologies(technologies: unknown[]): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-tech-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  setProjectRoot(root);
  provisionProject('Shop');
  saveSpec('subsystem', { id: 'orders', name: 'orders', description: 'orders', parentSystem: 'Shop', publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('component', { id: 'pg_c', name: 'pg', description: 'pg', subsystem: 'orders', componentType: 'Adapter', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('interface', { id: 'ipg', name: 'pg', description: 'pg', component: 'pg_c', methods: [{ name: 'run', description: 'runs', params: [], returns: 'void' }], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('implementation', { id: 'pg', name: 'pg', description: 'pg', contract: 'ipg', methods: [{ name: 'run', narrative: [] }], status: 'complete', createdAt: now, updatedAt: now } as never);
  const file = getImplementationPath('pg', 'ipg');
  fs.writeFileSync(file, serializeYaml({ ...(parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>), technologies }));
  invalidateSpecCache();
  process.chdir(root);
  return root;
}

const stored = (): Record<string, unknown> => parseYaml(fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8')) as Record<string, unknown>;

async function doctor(options: { fix?: boolean }): Promise<string> {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  await runDoctor({ ...options, yes: true });
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n');
}

describe('wairon doctor and the technologies', () => {
  it('plans the retirement in the report without writing, naming each technology and the fix', async () => {
    const root = projectWithTechnologies(['PostgreSQL', 'TypeScript']);
    const out = await doctor({});
    expect(out).toMatch(/Technologies/);
    expect(out).toMatch(/PostgreSQL \(pg\):.*postgresql/);
    expect(out).toMatch(/TypeScript \(pg\):.*programming language/);
    expect(out).toMatch(/wairon doctor --fix/);
    expect(stored().technologies).toEqual(['PostgreSQL', 'TypeScript']);
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue'))).toBe(false);
  });

  it('--fix retires them into reaches and a catalogue entry, printing each outcome', async () => {
    const root = projectWithTechnologies(['PostgreSQL', 'TypeScript']);
    const out = await doctor({ fix: true });
    expect(out).toMatch(/Retired 2 technologies from 1 implementation\(s\)/);
    expect(out).toMatch(/PostgreSQL: .*postgresql/);
    expect(out).toMatch(/kind is "library": confirm it/);
    invalidateSpecCache();
    expect(stored().technologies).toBeUndefined();
    expect(stored().reaches).toEqual(['postgresql']);
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue', 'postgresql.yaml'))).toBe(true);
  });

  it('is silent about technologies once none is declared', async () => {
    projectWithTechnologies([]);
    const out = await doctor({ fix: true });
    expect(out).not.toMatch(/Retired/);
    expect(out).not.toMatch(/Technologies retirement failed/);
  });
});
