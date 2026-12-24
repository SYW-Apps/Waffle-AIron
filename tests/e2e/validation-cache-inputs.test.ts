import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { DIST_CLI, assertDistBuilt, rmrfWithRetry } from './helpers';

// ---------------------------------------------------------------------------
// The validation memo's result file, across separate CLI processes.
//
// The memo answers a gate run from an earlier one while what the run read is
// unchanged. It once fingerprinted only the .wai/ folders of the project and
// its members, so a specs folder configured outside .wai (paths.specsDir) or a
// shared catalogue (`catalogue: ../catalogue`) could change under a warm cache:
// `validate --ci` and `lock --yes` then answered the earlier pass for an
// invalid design (and the lock recorded it), and a repaired design kept its
// earlier failure. Each step here is its own process sharing one cache folder,
// valid -> invalid -> repaired, and every warm answer must equal a cold one.
// ---------------------------------------------------------------------------

interface CliResult {
  code: number;
  out: string;
}

const scratch: string[] = [];

afterAll(async () => {
  for (const dir of scratch) await rmrfWithRetry(dir);
});

/**
 * An empty Claude configuration folder beside the cache: the CLI never reads the
 * user's global configuration, so no run here can route to a hosted project.
 */
function claudeConfig(cache: string): string {
  const dir = path.join(path.dirname(cache), 'claude-config');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cli(cwd: string, cache: string, args: string[]): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [DIST_CLI, ...args],
      { cwd, timeout: 180_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, WAIRON_CACHE_DIR: cache, CLAUDE_CONFIG_DIR: claudeConfig(cache), NO_COLOR: '1' } },
      (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as unknown as { code: number }).code : error ? 1 : 0;
        resolve({ code, out: `${stdout}\n${stderr}` });
      },
    );
  });
}

/** A fresh project from `init --yes` with one draft subsystem, `billing`, and its own cache folder. */
async function tinyProject(): Promise<{ root: string; dir: string; cache: string }> {
  assertDistBuilt();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-inputs-'));
  scratch.push(root);
  const dir = path.join(root, 'tiny');
  fs.mkdirSync(dir);
  const cache = path.join(root, 'cache');
  const init = await cli(dir, cache, ['init', '--yes']);
  expect(init.code, init.out).toBe(0);
  const system = fs.readFileSync(path.join(dir, '.wai', 'specs', '.index.yaml'), 'utf8');
  const name = /^name:\s*(.+)$/m.exec(system)![1].trim();
  const stamp = /^createdAt:\s*(.+)$/m.exec(system)![1].trim();
  fs.mkdirSync(path.join(dir, '.wai', 'specs', 'billing'));
  fs.writeFileSync(path.join(dir, '.wai', 'specs', 'billing', '.index.yaml'), subsystem('billing', name, stamp));
  return { root, dir, cache };
}

function subsystem(id: string, parent: string, stamp: string, extra = ''): string {
  return [
    `id: ${id}`, `name: ${id}`, `description: Manages the ${id} records within the application.`,
    `parentSystem: ${parent}`, 'publicInterfaces: []', 'trustedLinks: []', 'status: draft',
    `createdAt: ${stamp}`, `updatedAt: ${stamp}`, extra, '',
  ].join('\n');
}

function edit(file: string, change: (text: string) => string): void {
  fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}

/** validate --ci with the shared cache, then with a cold one: both codes, which must agree. */
async function validateWarmAndCold(dir: string, cache: string, cold: string): Promise<{ warm: CliResult; cold: CliResult }> {
  const warm = await cli(dir, cache, ['validate', '--ci']);
  const fresh = await cli(dir, path.join(cold, `${Date.now()}-${Math.random().toString(36).slice(2)}`), ['validate', '--ci']);
  return { warm, cold: fresh };
}

describe('validation memo inputs across processes', () => {
  it('a specs folder outside .wai: valid, invalid, repaired — warm agrees with cold, and the lock refuses the invalid design', async () => {
    const { root, dir, cache } = await tinyProject();
    fs.renameSync(path.join(dir, '.wai', 'specs'), path.join(dir, 'blueprints'));
    edit(path.join(dir, '.wai', 'project.yaml'), (t) => t.replace(/specsDir: .*/, 'specsDir: blueprints'));
    const billing = path.join(dir, 'blueprints', 'billing', '.index.yaml');

    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);
    expect((await cli(dir, cache, ['lock', '--yes'])).code).toBe(0);
    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);
    expect(fs.readdirSync(path.join(cache, 'validation-results')).length).toBeGreaterThan(0);

    edit(billing, (t) => `${t}group: missing_group\n`);
    const invalid = await validateWarmAndCold(dir, cache, root);
    expect(invalid.cold.code).toBe(1);
    expect(invalid.warm.code, invalid.warm.out).toBe(1);
    expect(invalid.warm.out).toContain('GROUP_UNKNOWN');
    const lock = await cli(dir, cache, ['lock', '--yes']);
    expect(lock.code, lock.out).not.toBe(0);
    expect((await cli(dir, cache, ['lock-check', '--strict'])).code).toBe(1);

    edit(billing, (t) => t.replace('group: missing_group\n', ''));
    const repaired = await validateWarmAndCold(dir, cache, root);
    expect(repaired.cold.code).toBe(0);
    expect(repaired.warm.code, repaired.warm.out).toBe(0);
  }, 600_000);

  it('a shared catalogue outside the project: valid, invalid, repaired — warm agrees with cold', async () => {
    const { root, dir, cache } = await tinyProject();
    const catalogue = path.join(root, 'catalogue');
    fs.mkdirSync(catalogue);
    const alpha = path.join(catalogue, 'alpha.yaml');
    fs.writeFileSync(alpha, 'id: alpha\nname: Alpha\nkind: api\n');
    edit(path.join(dir, '.wai', 'project.yaml'), (t) => `${t.trimEnd()}\ncatalogue: ../catalogue\n`);

    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);
    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);

    fs.writeFileSync(alpha, 'id: alpha\nname: Alpha\nkind: misspelt\n');
    const invalid = await validateWarmAndCold(dir, cache, root);
    expect(invalid.cold.code).toBe(1);
    expect(invalid.warm.code, invalid.warm.out).toBe(1);
    expect(invalid.warm.out).toContain('EXTERNAL_CATALOGUE_INVALID');

    fs.writeFileSync(alpha, 'id: alpha\nname: Alpha\nkind: api\n');
    const repaired = await validateWarmAndCold(dir, cache, root);
    expect(repaired.cold.code).toBe(0);
    expect(repaired.warm.code, repaired.warm.out).toBe(0);

    // A catalogue entry added, then removed: directory membership is an input too.
    const beta = path.join(catalogue, 'beta.yaml');
    fs.writeFileSync(beta, 'id: beta\nname: Beta\nkind: misspelt\n');
    const added = await validateWarmAndCold(dir, cache, root);
    expect(added.cold.code).toBe(1);
    expect(added.warm.code, added.warm.out).toBe(1);
    fs.rmSync(beta);
    const removed = await validateWarmAndCold(dir, cache, root);
    expect(removed.cold.code).toBe(0);
    expect(removed.warm.code, removed.warm.out).toBe(0);
  }, 600_000);

  it("a part's spec file added and removed, and its folder gone and back — warm agrees with cold", async () => {
    const { root, dir, cache } = await tinyProject();
    const add = await cli(dir, cache, ['member', 'add', 'shop', 'services/shop']);
    expect(add.code, add.out).toBe(0);
    const system = fs.readFileSync(path.join(dir, '.wai', 'specs', '.index.yaml'), 'utf8');
    const name = /^name:\s*(.+)$/m.exec(system)![1].trim();
    const stamp = /^createdAt:\s*(.+)$/m.exec(system)![1].trim();

    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);
    expect((await cli(dir, cache, ['validate', '--ci'])).code).toBe(0);

    const orders = path.join(dir, 'services', 'shop', '.wai', 'specs', 'orders');
    fs.mkdirSync(orders, { recursive: true });
    fs.writeFileSync(path.join(orders, '.index.yaml'), subsystem('orders', name, stamp, 'group: missing_group'));
    const added = await validateWarmAndCold(dir, cache, root);
    expect(added.cold.code).toBe(1);
    expect(added.warm.code, added.warm.out).toBe(1);

    fs.rmSync(orders, { recursive: true, force: true });
    const removed = await validateWarmAndCold(dir, cache, root);
    expect(removed.cold.code).toBe(0);
    expect(removed.warm.code, removed.warm.out).toBe(0);

    // The part's folder moved away, then back.
    const shop = path.join(dir, 'services', 'shop');
    const aside = path.join(root, 'shop-aside');
    fs.renameSync(shop, aside);
    const gone = await validateWarmAndCold(dir, cache, root);
    expect(gone.warm.code, gone.warm.out).toBe(gone.cold.code);
    fs.renameSync(aside, shop);
    const back = await validateWarmAndCold(dir, cache, root);
    expect(back.cold.code).toBe(0);
    expect(back.warm.code, back.warm.out).toBe(0);
  }, 600_000);
});
