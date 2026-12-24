import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as upgrade from '../../src/upgrade/index.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { readLockRecord } from '../../src/core/lockfile.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { parseYaml, writeYamlFile } from '../../src/utils/yaml.js';
import { readLockJson } from '../helpers/v6-project.js';

// ---------------------------------------------------------------------------
// The v6-to-v7 step against lock records written by the released 6.7.4 CLI
// (tests/fixtures/upgrade-v6.7.4-packs, see its GENERATE.md). The step proves
// the pack selection an approval was taken under by re-taking wairon 6's
// `packs` gate part from the packs as they load now: an unchanged selection
// (none, one pack, two packs that add entries to one language table) must
// give the very digest 6.7.4 recorded and carry, and a selection changed
// after the approval must not.
// ---------------------------------------------------------------------------

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'upgrade-v6.7.4-packs');
const roots: string[] = [];
let previous: Record<string, string | undefined> = {};

beforeEach(() => {
  // No user packs, no user cache, no user Claude configuration.
  const isolated = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-v6-env-')));
  roots.push(isolated);
  previous = { WAIRON_PACKS_DIR: process.env.WAIRON_PACKS_DIR, WAIRON_CACHE_DIR: process.env.WAIRON_CACHE_DIR, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.WAIRON_PACKS_DIR = path.join(isolated, 'packs');
  process.env.WAIRON_CACHE_DIR = path.join(isolated, 'cache');
  process.env.CLAUDE_CONFIG_DIR = path.join(isolated, 'claude');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR);
});
afterEach(() => {
  for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A copy of one fixture project in a fresh temp directory. */
function copy(name: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wairon-v6-${name}-`)));
  roots.push(root);
  fs.cpSync(path.join(FIXTURES, name), root, { recursive: true });
  return root;
}

/** The project's pack selections, rewritten. */
function selections(root: string, change: (packs: unknown[]) => unknown[]): void {
  const file = path.join(root, '.wai', 'project.yaml');
  const config = parseYaml(fs.readFileSync(file, 'utf8')) as { extensions: { packs: unknown[] } };
  writeYamlFile(file, { ...config, extensions: { ...config.extensions, packs: change(config.extensions.packs ?? []) } });
}

function upgradeIt(root: string): { reported: string; carried: unknown; compared: unknown } {
  const plan = upgrade.plan(root);
  expect(plan.refusal).toBeUndefined();
  const reported = plan.steps.map((s) => s.reported.join('\n')).join('\n');
  const report = upgrade.apply(plan);
  expect(report.failure).toBeUndefined();
  expect(report.committed).toBe(true);
  const upgraded = readLockJson(root).upgraded as { carried: unknown; compared: unknown };
  return { reported, carried: upgraded.carried, compared: upgraded.compared };
}

const UNPROVEN = 'the pack selection could not be proven unchanged';

describe('pack evidence against records written by wairon 6.7.4', () => {
  for (const name of ['none', 'one', 'two']) {
    it(`${name}: the selection unchanged since the approval — carried, and the v7 identity is the one recorded`, () => {
      const root = copy(name);
      const result = upgradeIt(root);
      expect(result.reported).not.toContain(UNPROVEN);
      expect(result.carried).toBe(true);
      expect(result.compared).toEqual(['specs', 'rules', 'composition', 'network', 'packs']);
      setProjectRoot(root);
      invalidateSpecCache();
      expect(readLockRecord()!.stateId.digest).toBe(computeApprovalId().digest);
    });
  }

  it('none: a pack selected (and bundled) after the approval — not carried, saying why', () => {
    const root = copy('none');
    fs.cpSync(path.join(FIXTURES, 'one', '.wai', 'packs'), path.join(root, '.wai', 'packs'), { recursive: true });
    const one = parseYaml(fs.readFileSync(path.join(FIXTURES, 'one', '.wai', 'project.yaml'), 'utf8')) as { extensions: { packs: unknown[] } };
    selections(root, () => one.extensions.packs);
    const result = upgradeIt(root);
    expect(result.reported).toContain(UNPROVEN);
    expect(result.carried).toBe(false);
    expect(result.compared).toEqual(['packs']);
  });

  it('one: its pack unselected after the approval — not carried', () => {
    const root = copy('one');
    selections(root, () => []);
    const result = upgradeIt(root);
    expect(result.reported).toContain(UNPROVEN);
    expect(result.carried).toBe(false);
  });

  it('two: one of the two packs sharing the language table unselected after the approval — not carried', () => {
    const root = copy('two');
    selections(root, (packs) => packs.filter((p) => (p as { name?: string }).name !== 'beta'));
    const result = upgradeIt(root);
    expect(result.reported).toContain(UNPROVEN);
    expect(result.carried).toBe(false);
  });
});
