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
// `wairon doctor` and `doctor --fix` (cli_runner_impl.runDoctor steps 14 and 60):
// the retired narrative `detail` dial is planned in the report and, with --fix,
// removed before the gate runs.
// ---------------------------------------------------------------------------

const now = '2026-12-07T00:00:00.000Z';
const originalCwd = process.cwd();
let packs = '';
const roots: string[] = [];

beforeEach(() => {
  packs = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-detail-packs-'));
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

/** A project whose implementation stores wairon 6's `detail` on a method. */
function projectWithDetail(detail?: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-detail-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  setProjectRoot(root);
  provisionProject('Shop');
  saveSpec('subsystem', { id: 'orders', name: 'orders', description: 'orders', parentSystem: 'Shop', publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('component', { id: 'pg_c', name: 'pg', description: 'pg', subsystem: 'orders', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('interface', { id: 'ipg', name: 'pg', description: 'pg', component: 'pg_c', methods: [{ name: 'run', description: 'runs', params: [], returns: 'void' }], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('implementation', { id: 'pg', name: 'pg', description: 'pg', contract: 'ipg', methods: [{ name: 'run', narrative: [{ stepNumber: 1, description: 'does it', type: 'local' }] }], status: 'complete', createdAt: now, updatedAt: now } as never);
  if (detail) {
    const file = getImplementationPath('pg', 'ipg');
    const doc = parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    doc.methods = (doc.methods as Array<Record<string, unknown>>).map((m) => ({ ...m, detail }));
    fs.writeFileSync(file, serializeYaml(doc));
  }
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

describe('wairon doctor and the narrative detail dial', () => {
  it('plans the retirement in the report without writing, naming the implementation and the fix', async () => {
    projectWithDetail('intent');
    const out = await doctor({});
    expect(out).toMatch(/Narrative detail/);
    expect(out).toMatch(/pg: still declares the retired "detail" dial/);
    expect(out).toMatch(/pg\.run: its written steps would become binding/);
    expect(out).toMatch(/wairon doctor --fix/);
    // Removing `detail` moves no approved digest, and the report says so.
    expect(out).toMatch(/no approval re-opens for it/);
    expect((stored().methods as Array<Record<string, unknown>>)[0].detail).toBe('intent');
  });

  it('--fix removes the dial and names the methods now binding', async () => {
    projectWithDetail('intent');
    const out = await doctor({ fix: true });
    expect(out).toMatch(/Retired the narrative detail dial from 1 implementation\(s\)/);
    expect(out).toMatch(/pg\.run: its written steps are now binding/);
    invalidateSpecCache();
    expect((stored().methods as Array<Record<string, unknown>>)[0].detail).toBeUndefined();
  });

  it('is silent once the tree declares no detail', async () => {
    projectWithDetail();
    const check = await doctor({});
    expect(check).not.toMatch(/Narrative detail/);
    const fix = await doctor({ fix: true });
    expect(fix).not.toMatch(/Retired the narrative detail/);
    expect(fix).not.toMatch(/Narrative detail retirement failed/);
  });
});
