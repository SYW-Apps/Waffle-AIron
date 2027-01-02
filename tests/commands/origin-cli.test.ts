import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { projectYaml, system, subsystem } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// `wairon origin diff` end to end through the real CLI (tsx on the source):
// a clone made by `wairon clone`, a spec changed in it, the diff printed with
// --fields and exit 0; run in the source (not a clone) it is refused, exit 1.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows file locks */ }
  }
});

function run(cwd: string, ...args: string[]): { status: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [TSX_CLI, WAIRON_CLI, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { status: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

describe('wairon origin diff', () => {
  it('lists a spec changed in the clone with its field change, and refuses a project that is not a clone', () => {
    const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-origin-cli-')));
    dirs.push(top);
    const src = path.join(top, 'src');
    projectYaml(src, { id: 'src', name: 'Src' });
    system(src, 'Src');
    subsystem(src, 'Src', 'core', { description: 'the core' });

    const cloned = run(src, 'clone', '../clone', '--id', 'cloned');
    expect(cloned.status, cloned.out).toBe(0);
    const dest = path.join(top, 'clone');
    expect(fs.existsSync(path.join(dest, '.wai', 'origin.json'))).toBe(true);

    const l1 = path.join(dest, '.wai', 'specs', 'core', '.index.yaml');
    fs.writeFileSync(l1, fs.readFileSync(l1, 'utf8').replace('description: the core', 'description: the core, cloned'));
    const diffed = run(dest, 'origin', 'diff', '--fields');
    expect(diffed.status, diffed.out).toBe(0);
    expect(diffed.out).toContain(`source read: ${src}`);
    expect(diffed.out).toContain('diverged here (1):');
    expect(diffed.out).toContain('subsystem core (.wai/specs/core/.index.yaml)');
    expect(diffed.out).toContain('description: set the core -> the core, cloned');

    const refused = run(src, 'origin', 'diff');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('not-a-clone');
  }, 240_000);
});
