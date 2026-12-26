import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { StepRefused } from '../../src/upgrade/types.js';
import * as step from '../../src/upgrade/steps/v6-to-v7/step.js';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { parseYaml, writeYamlFile } from '../../src/utils/yaml.js';

// ---------------------------------------------------------------------------
// The v6-to-v7 step loads the packs at the project's live root: its rehearsal
// copy holds .wai alone, where a pack outside it, or an installed module, would
// not load. Proven against the record wairon 6.7.4 wrote for the fixture "one"
// (tests/fixtures/upgrade-v6.7.4-packs), its pack moved out of .wai.
// ---------------------------------------------------------------------------

const broken = vi.hoisted(() => ({ on: false }));
vi.mock('../../src/core/pack-sources.js', async (original) => {
  const real = await original<typeof import('../../src/core/pack-sources.js')>();
  return { ...real, builtinPacksDir: () => { if (broken.on) throw new Error('the disk went away'); return real.builtinPacksDir(); } };
});

const FIXTURE = path.resolve(__dirname, '..', 'fixtures', 'upgrade-v6.7.4-packs', 'one');
const MANIFEST = "{ name: 'tester', version: '0.1.0' }";
const roots: string[] = [];
let previous: Record<string, string | undefined> = {};

beforeEach(() => {
  const isolated = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-v6live-env-')));
  roots.push(isolated);
  previous = { WAIRON_PACKS_DIR: process.env.WAIRON_PACKS_DIR, WAIRON_CACHE_DIR: process.env.WAIRON_CACHE_DIR };
  process.env.WAIRON_PACKS_DIR = path.join(isolated, 'packs');
  process.env.WAIRON_CACHE_DIR = path.join(isolated, 'cache');
});
afterEach(() => {
  broken.on = false;
  for (const [k, v] of Object.entries(previous)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** The fixture as a live project whose one pack entry is `entry`, and its rehearsal copy holding .wai alone. */
function liveAndRehearsal(entry: string, files: Record<string, string>): { live: string; copy: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-v6live-')));
  roots.push(base);
  const live = path.join(base, 'app');
  fs.cpSync(FIXTURE, live, { recursive: true });
  fs.rmSync(path.join(live, '.wai', 'packs'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(live, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const config = path.join(live, '.wai', 'project.yaml');
  const doc = parseYaml(fs.readFileSync(config, 'utf8')) as { extensions: { packs: unknown[] } };
  writeYamlFile(config, { ...doc, extensions: { ...doc.extensions, packs: [entry] } });
  const copy = path.join(base, 'rehearsal', 'app');
  fs.cpSync(path.join(live, '.wai'), path.join(copy, '.wai'), { recursive: true });
  return { live, copy };
}

const planned = (live: string, copy: string) => {
  const plan = runWithProjectRoot(copy, () => step.plan(copy, live));
  return { plan, changes: plan.changes.map((c) => c.description).join('\n'), reported: plan.reported.join('\n') };
};

describe('the packs of an upgrade are read at the live root', () => {
  const elsewhere: [string, string, Record<string, string>][] = [
    ['a folder beside the project', '../tools/tester.cjs', { '../tools/tester.cjs': `module.exports = ${MANIFEST};\n` }],
    ['an installed module', 'tester-pack', { 'node_modules/tester-pack/index.js': `module.exports = ${MANIFEST};\n` }],
  ];
  for (const [where, entry, files] of elsewhere) {
    it(`a pack in ${where} keeps the approval, is recorded, and is written the same`, () => {
      const { live, copy } = liveAndRehearsal(entry, files);
      const { plan, changes, reported } = planned(live, copy);
      expect(plan.project).toBe(live);
      expect(changes).toContain('the approval carried');
      expect(reported).not.toContain('does not load');
      runWithProjectRoot(copy, () => step.write(plan));
      const lock = JSON.parse(fs.readFileSync(path.join(copy, '.wai', 'lock.json'), 'utf8')) as { upgraded: { carried: boolean } };
      expect(lock.upgraded.carried).toBe(true);
      const inputs = fs.readFileSync(path.join(copy, '.wai', 'inputs.lock.yaml'), 'utf8');
      expect(inputs).toContain('tester');
      expect(inputs).toContain('source: installed');
    });
  }

  it('a pack that does not load is named with its reason, and the approval is not carried', () => {
    const { live, copy } = liveAndRehearsal('../tools/gone.yaml', {});
    const { changes, reported } = planned(live, copy);
    expect(changes).not.toContain('the approval carried');
    expect(reported).toContain('packs: "../tools/gone.yaml" does not load in wairon 7');
    expect(reported).toContain('file not found or empty');
    expect(reported).toContain('a pack does not load in wairon 7 ("../tools/gone.yaml")');
  });

  it('a load that fails as a whole ends the upgrade with its reason', () => {
    const { live, copy } = liveAndRehearsal('../tools/tester.cjs', { '../tools/tester.cjs': `module.exports = ${MANIFEST};\n` });
    broken.on = true;
    expect(() => planned(live, copy)).toThrow(StepRefused);
    expect(() => planned(live, copy)).toThrow('the disk went away');
  });
});
