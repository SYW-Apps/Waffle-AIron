import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as yaml from 'js-yaml';

// ---------------------------------------------------------------------------
// `wairon init` — the written project config must default component-implementer
// FILE generation OFF: per-subsystem owners are the file granularity, and
// component-level delegation is served as live MCP briefs. This pins the
// written config to the schema default (src/models/project.ts) and subproject
// provisioning (src/core/provision.ts), which init used to contradict.
// ---------------------------------------------------------------------------

const execFileP = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

describe('cli_runner.runInit: written project config (real CLI)', () => {
  let rootDir: string;

  afterEach(() => {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  it('writes no agent files and no retired generateComponentImplementers (owners + live briefs are the model)', async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-'));

    await execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'init', '--yes'], {
      cwd: rootDir, timeout: 180_000,
    });

    const configPath = path.join(rootDir, '.wai', 'project.yaml');
    expect(fs.existsSync(configPath)).toBe(true);
    const config = yaml.load(fs.readFileSync(configPath, 'utf8')) as {
      rules: { generateComponentImplementers?: boolean; materializeAgentFiles: boolean };
      practices?: { use?: string[] };
    };
    expect(config.rules.generateComponentImplementers).toBeUndefined();
    expect(config.rules.materializeAgentFiles).toBe(false);
    // The built-in practice is selected for the whole project as visible configuration.
    expect(config.practices).toEqual({ use: ['yagni-by-phase'] });
  }, 180_000);
});

// ---------------------------------------------------------------------------
// `wairon init` completes only what is missing. Its early return looks for the
// spec tree, so a half-finished init — a configuration but no tree — reaches
// the configuration step. That configuration is kept exactly as it is.
// ---------------------------------------------------------------------------

describe('cli_runner.runInit: completes only what is missing (real CLI)', () => {
  let rootDir: string;

  afterEach(() => {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  // execFile rejects on a non-zero exit, so a resolved call is the exit-0 check.
  const init = (cwd: string) =>
    execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'init', '--yes'], { cwd, timeout: 180_000 });

  // The closing summary's two ways of naming the configuration.
  const LISTED_AS_CREATED = /\.wai\/project\.yaml\s+— project config/;
  const LISTED_AS_KEPT = 'Kept .wai/project.yaml as it was (not recreated).';

  it('keeps an existing project.yaml byte-identical and bootstraps the missing tree', async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-keep-'));
    const configPath = path.join(rootDir, '.wai', 'project.yaml');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, [
      "schemaVersion: '1.0.0'",
      'name: kept-project',
      'projectType: game-ecs',
      'targets:',
      '  - type: claude',
      '    outputDir: .claude/agents',
      '    enabled: true',
      'rules: {}',
      'futureSetting: keep-me',
      "createdAt: '2026-01-01T00:00:00Z'",
      "updatedAt: '2026-01-01T00:00:00Z'",
      '',
    ].join('\n'));
    const before = fs.readFileSync(configPath);

    const { stdout } = await init(rootDir);

    expect(fs.readFileSync(configPath).equals(before)).toBe(true);
    expect(stdout).toContain('Kept the existing .wai/project.yaml');
    expect(stdout).toContain(LISTED_AS_KEPT);
    expect(stdout).not.toMatch(LISTED_AS_CREATED);
    expect(fs.existsSync(path.join(rootDir, '.wai', 'specs', '.index.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '.claude', 'skills', 'sdd-architect', 'SKILL.md'))).toBe(true);
  }, 180_000);

  it('still creates the configuration in a fresh folder', async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-fresh-'));

    const { stdout } = await init(rootDir);

    const config = yaml.load(fs.readFileSync(path.join(rootDir, '.wai', 'project.yaml'), 'utf8')) as {
      execution: { tier: string };
      id?: string;
    };
    expect(config.execution.tier).toBe('off');
    // The project's id is declared from the start: the folder name slugified
    // (the temp folder's random suffix is mixed-case, the id is not).
    expect(config.id).toBe(path.basename(rootDir).toLowerCase());
    expect(stdout).not.toContain('Kept the existing .wai/project.yaml');
    expect(stdout).toMatch(LISTED_AS_CREATED);
    expect(stdout).not.toContain(LISTED_AS_KEPT);
    expect(fs.existsSync(path.join(rootDir, '.wai', 'specs', '.index.yaml'))).toBe(true);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// `wairon init` writes no agent file: agents are live briefs resolved from the
// spec tree, and agent files are the opt-in view `wairon generate` writes when
// rules.materializeAgentFiles is on. Its L0 is the bootstrap core gives every
// project, and its starter topology notes say so without naming an agent file.
// ---------------------------------------------------------------------------

describe('cli_runner.runInit: no agent file, and the L0 core bootstraps (real CLI)', () => {
  let rootDir: string;

  afterEach(() => {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  it('writes no architect agent file into any target, bootstraps the L0, and describes agents as live briefs', async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-noagent-'));

    await execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'init', '--yes'], { cwd: rootDir, timeout: 180_000 });

    // --yes selects claude and agy: neither target gets an agent file.
    for (const dir of [path.join('.claude', 'agents'), path.join('.gemini', 'agents')]) {
      const full = path.join(rootDir, dir);
      expect.soft(fs.existsSync(full) ? fs.readdirSync(full) : [], dir).toEqual([]);
    }

    // The L0 core bootstraps for every project.
    const name = path.basename(rootDir);
    const l0 = yaml.load(fs.readFileSync(path.join(rootDir, '.wai', 'specs', '.index.yaml'), 'utf8'));
    expect.soft(l0).toMatchObject({
      schemaVersion: '1.0.0',
      name,
      vision: `Core vision for ${name}`,
      boundaries: [],
      globalRequirements: [],
    });

    // The starter topology notes: live briefs, files only when opted in, no agent file named.
    const notes = fs.readFileSync(path.join(rootDir, '.wai', 'docs', 'topology.md'), 'utf8');
    expect.soft(notes).not.toContain('agent-architect');
    expect.soft(notes).toContain('live briefs');
    expect.soft(notes).toContain('materializeAgentFiles');
  }, 180_000);
});

// ---------------------------------------------------------------------------
// `wairon init` without --yes on a stdin that is not a terminal (CI, a pipe):
// it used to die inside inquirer with an ERR_USE_AFTER_CLOSE stack trace. It
// must refuse plainly, name --yes, and write nothing.
// ---------------------------------------------------------------------------

describe('cli_runner.runInit: a non-interactive shell without --yes (real CLI)', () => {
  let rootDir: string;

  afterEach(() => {
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  it('refuses with a clear message naming --yes, no stack trace, and writes nothing', async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-notty-'));

    const outcome = await execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'init'], {
      cwd: rootDir, timeout: 180_000,
    }).then(
      (r) => ({ code: 0, out: r.stdout + r.stderr }),
      (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }),
    );

    expect(outcome.code).not.toBe(0);
    expect(outcome.out).toContain('Non-interactive shell');
    expect(outcome.out).toContain('--yes');
    expect(outcome.out).not.toContain('ERR_USE_AFTER_CLOSE');
    expect(outcome.out).not.toMatch(/\n\s+at /);
    expect(fs.existsSync(path.join(rootDir, '.wai'))).toBe(false);
  }, 180_000);
});
// ---------------------------------------------------------------------------
// Antigravity (agy) reads MCP servers only from its machine-wide
// mcp_config.json, which init never writes. init used to register the Gemini
// CLI's project file for an agy target and then warn that agy ignores it; it
// now registers only what a selected tool reads, and doctor reports a machine
// without Antigravity as nothing to register.
// ---------------------------------------------------------------------------

describe('cli_runner.runInit: registers only what a selected tool reads (real CLI)', () => {
  let base: string;

  afterEach(() => {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  it('--yes configures claude only — no Gemini/Antigravity files or hint; doctor calls a missing Antigravity nothing to fix', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-init-agy-'));
    const rootDir = path.join(base, 'proj');
    const home = path.join(base, 'home');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      WAIRON_CACHE_DIR: path.join(base, 'cache'),
    };
    delete (env as Record<string, string | undefined>).GEMINI_CONFIG_DIR;

    const init = await execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'init', '--yes'], { cwd: rootDir, env, timeout: 180_000 });
    expect(fs.existsSync(path.join(rootDir, '.mcp.json'))).toBe(true);
    // The committed registration is portable: nothing of this machine's paths in it.
    expect(JSON.parse(fs.readFileSync(path.join(rootDir, '.mcp.json'), 'utf8')).mcpServers.wairon)
      .toEqual({ command: 'wairon', args: ['mcp', 'serve'] });
    expect(fs.existsSync(path.join(rootDir, '.gemini', 'settings.json'))).toBe(false);
    // --yes configures claude only: a tool nobody chose gets no files and no hint.
    expect(fs.existsSync(path.join(rootDir, '.gemini'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'GEMINI.md'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '.agents'))).toBe(false);
    expect((yaml.load(fs.readFileSync(path.join(rootDir, '.wai', 'project.yaml'), 'utf8')) as { targets: { type: string }[] }).targets.map((t) => t.type)).toEqual(['claude']);
    expect(init.stdout).not.toContain('wairon mcp install --backend gemini --global');
    expect(`${init.stdout}${init.stderr}`).not.toContain('not this project file');

    const doctor = await execFileP(process.execPath, [TSX_CLI, WAIRON_CLI, 'doctor'], { cwd: rootDir, env, timeout: 180_000 })
      .catch((e: { stdout: string; stderr: string }) => e);
    // No agy target: doctor does not ask for an Antigravity registration nobody chose.
    expect(doctor.stdout).not.toContain('Antigravity (global mcp_config.json): not registered');
  }, 360_000);
});
