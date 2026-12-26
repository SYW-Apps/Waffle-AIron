import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { routeData } from '../../src/server/http.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec } from '../../src/core/specs.js';
import { execFileSync } from 'node:child_process';
import { lockDesign } from '../../src/mcp/orchestrator.js';
import * as corePortal from '../../src/core/index.js';
import type { SubsystemSpec } from '../../src/models/index.js';
import { stampedProjectYaml } from '../helpers/stamped-config.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  attach,
  detach,
  describeAttachment,
  resolveTarget,
  storeCredential,
  forgetCredential,
  listStoredInstances,
  storedCredentialFor,
  validateAttached,
  statusAttached,
  lockAttached,
} from '../../src/commands/remote.js';
import { runRemote, runLogin, runLogout } from '../../src/commands/remote-run.js';
import { readBinding } from '../../src/commands/remotebinding.js';
import { detectHostedMcpSource } from '../../src/commands/mcp.js';
import { allow, mintUserToken, createPlacedProject, seedSubsystem } from '../server/helpers.js';
import { lockCommand } from '../../src/cli/runner.js';
import { approveDesign as hostedApprove } from '../../src/server/projectlifecycle.js';
import { identity as hostedIdentity } from '../../src/server/hosted-lock.js';
import { existingProjectRoot } from '../../src/server/projects.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// `wairon remote attach` — the standing binding that makes ordinary commands
// run against a hosted project, and the credential store behind it.
//
// The claims under test: an attach that cannot reach the instance fails LOUDLY
// rather than recording a broken binding; the binding file never holds a
// credential; resolution falls back to the agent's own MCP configuration (the
// whole point — an already-wired agent means the CLI needs no second setup);
// and logout is honest that it does not revoke anything.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const now = new Date().toISOString();

describe('remote attachment', () => {
  let dataDir: string;
  let home: string;
  let cfg: HostConfig;
  let server: http.Server;
  let url: string;
  let local: string;
  const cleanups: string[] = [];
  const savedEnv = { ...process.env };

  function mkTmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(dir);
    return dir;
  }

  function initLocalProject(dir: string, systemName: string): void {
    fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nname: ${systemName}\n`);
    setProjectRoot(dir);
    invalidateSpecCache();
    saveSystemSpec({
      schemaVersion: '1.0.0',
      name: systemName,
      vision: `vision for ${systemName}`,
      boundaries: [],
      globalRequirements: [],
      createdAt: now,
      updatedAt: now,
    });
  }

  function adminToken(projectId: string, id = 'k-cli'): string {
    allow(dataDir, `u-${id}`, 'project:read', 'project', projectId);
    allow(dataDir, `u-${id}`, 'project:write', 'project', projectId);
    allow(dataDir, `u-${id}`, 'project:admin', 'project', projectId);
    return mintUserToken(dataDir, { id, userId: `u-${id}`, projects: [projectId] });
  }

  beforeEach(async () => {
    dataDir = mkTmp('wairon-attach-host-');
    home = mkTmp('wairon-attach-home-');
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    // The credential store lives in the user's home — redirect it per test.
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.WAIRON_REMOTE_URL;
    delete process.env.WAIRON_REMOTE_PROJECT;
    delete process.env.WAIRON_REMOTE_TOKEN;
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    local = mkTmp('wairon-attach-local-');
    initLocalProject(local, 'Local System');
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    setProjectRoot(null);
    invalidateSpecCache();
    for (const dir of cleanups.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* windows file locks */
      }
    }
  });

  it('attaches, records a binding WITHOUT the credential, and resolves it back', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');

    const binding = await attach(local, { url, projectId: 'demo', token });
    expect(binding.projectId).toBe('demo');
    expect(binding.source).toBe('binding-file');

    // The binding file is committable: it holds the instance and project, never a secret.
    const raw = fs.readFileSync(path.join(local, '.wai', 'remote.json'), 'utf8');
    expect(raw).toContain('demo');
    expect(raw).not.toContain(token);
    // The credential went to the user's store instead.
    expect(storedCredentialFor(url)).toBe(token);
    expect(listStoredInstances()).toContain(url.toLowerCase());

    // A later command resolves the whole target with no flags at all.
    const resolved = resolveTarget(local, {});
    expect(resolved).toEqual({ url, projectId: 'demo', token, via: 'binding' });
  });

  it('REFUSES to record a binding it cannot verify', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    // A token with no grants: the probe is refused, so the attach must fail.
    const stranger = mintUserToken(dataDir, { id: 'k-none', userId: 'u-none', projects: ['demo'] });

    await expect(attach(local, { url, projectId: 'demo', token: stranger })).rejects.toThrow();
    // Nothing was recorded — a broken binding would make every later command a mystery.
    expect(readBinding(local)).toBeNull();
    expect(storedCredentialFor(url)).toBeNull();
  });

  it('detach removes the binding but keeps the machine credential', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    await attach(local, { url, projectId: 'demo', token: adminToken('demo') });

    detach(local);
    expect(readBinding(local)).toBeNull();
    expect(resolveTarget(local, {})).toBeNull();
    // The credential belongs to the machine — other checkouts may still use it.
    expect(storedCredentialFor(url)).toBeTruthy();
  });

  it("falls back to the checkout's own MCP configuration only when it holds no tree of its own", async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    const checkout = mkTmp('wairon-attach-treeless-');
    // Exactly what `wairon mcp install --hosted` writes.
    for (const dir of [local, checkout]) fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({
        mcpServers: {
          wairon: {
            type: 'http',
            url: `${url}/mcp`,
            headers: { Authorization: `Bearer ${token}`, 'X-Wairon-Project': 'demo' },
          },
        },
      }));

    const detected = detectHostedMcpSource(checkout);
    expect(detected?.kind).toBe('hosted');
    expect(detected?.url).toBe(url);
    expect(detected?.projectId).toBe('demo');

    // A checkout with no tree: no attach, no flags, no env — the CLI addresses the same project the agent does.
    expect(resolveTarget(checkout, {})).toEqual({ url, projectId: 'demo', token, via: 'project-mcp' });
    // ...and reports it as DERIVED, not as an explicit attachment.
    expect(describeAttachment(checkout)?.source).toBe('mcp-config');
    // A project holding its own tree is acted on locally: an MCP entry is no binding.
    expect(resolveTarget(local, {})).toBeNull();
    expect(describeAttachment(local)).toBeNull();
  });

  it('never lets a machine-wide agent configuration route a project to a hosted server', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    const configDir = mkTmp('wairon-attach-claude-config-');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    fs.writeFileSync(path.join(configDir, '.claude.json'), JSON.stringify({
        mcpServers: {
          wairon: {
            type: 'http',
            url: `${url}/mcp`,
            headers: { Authorization: `Bearer ${token}`, 'X-Wairon-Project': 'demo' },
          },
        },
      }));
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
        mcpServers: {
          wairon: {
            type: 'http',
            url: `${url}/mcp`,
            headers: { Authorization: `Bearer ${token}`, 'X-Wairon-Project': 'demo' },
          },
        },
      }));
    const checkout = mkTmp('wairon-attach-treeless-');
    // The global entry is found by detection, yet it selects nothing: not for a project with its own tree, nor for a bare checkout.
    expect(detectHostedMcpSource(local)?.kind).toBe('hosted');
    expect(resolveTarget(local, {})).toBeNull();
    expect(resolveTarget(checkout, {})).toBeNull();
    expect(describeAttachment(local)).toBeNull();
  });

  it("a treeless checkout's own .gemini/settings.json wins over a machine-wide Claude entry", async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    const entry = (project: string) => JSON.stringify({
      mcpServers: { wairon: { type: 'http', url: `${url}/mcp`, headers: { Authorization: `Bearer ${token}`, 'X-Wairon-Project': project } } },
    });
    const configDir = mkTmp('wairon-attach-claude-config-');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    fs.writeFileSync(path.join(configDir, '.claude.json'), entry('elsewhere'));
    const checkout = mkTmp('wairon-attach-treeless-');
    fs.mkdirSync(path.join(checkout, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(checkout, '.gemini', 'settings.json'), entry('demo'));

    const detected = detectHostedMcpSource(checkout);
    expect(path.resolve(detected!.configPath)).toBe(path.resolve(checkout, '.gemini', 'settings.json'));
    expect(resolveTarget(checkout, {})).toEqual({ url, projectId: 'demo', token, via: 'project-mcp' });
  });

  it('refuses a hosted lock only an MCP configuration chose, and locks (on the instance) once attached', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    const checkout = mkTmp('wairon-attach-treeless-');
    fs.writeFileSync(path.join(checkout, '.mcp.json'), JSON.stringify({
        mcpServers: {
          wairon: {
            type: 'http',
            url: `${url}/mcp`,
            headers: { Authorization: `Bearer ${token}`, 'X-Wairon-Project': 'demo' },
          },
        },
      }));
    setProjectRoot(checkout);
    await expect(lockCommand({ yes: true })).rejects.toThrow(/not bound to the hosted project "demo".*wairon remote attach/);
    // Attached, the lock routes to the instance (whose verdict is that nobody approved yet), announced first.
    await attach(local, { url, projectId: 'demo', token });
    setProjectRoot(local);
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => { said.push(args.join(' ')); };
    try {
      await expect(lockCommand({ yes: true })).rejects.toThrow(/not approved for the lock/);
    } finally {
      console.warn = warn;
    }
    expect(said.join('\n')).toContain(`Acting on the hosted project "demo" at ${url}`);
  });

  it('reads a LOCAL stdio MCP entry as not-hosted', () => {
    fs.writeFileSync(
      path.join(local, '.mcp.json'),
      JSON.stringify({ mcpServers: { wairon: { command: 'wairon', args: ['mcp', 'serve'], env: {} } } }),
    );
    expect(detectHostedMcpSource(local)?.kind).toBe('local');
    expect(resolveTarget(local, {})).toBeNull();
  });

  it('survives a corrupt agent config instead of breaking the command', () => {
    fs.writeFileSync(path.join(local, '.mcp.json'), '{ this is not json');
    expect(detectHostedMcpSource(local)).toBeNull();
    expect(resolveTarget(local, {})).toBeNull();
  });

  it('runs validate, status and lock against the ATTACHED project', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    const target = { url, projectId: 'demo', token };

    const report = (await validateAttached(target)) as { errors?: unknown[]; projects?: unknown[] };
    expect(Array.isArray(report.errors)).toBe(true);
    expect(report.projects).toBeUndefined();
    // `validate --family` reaches the instance too: the family run answers one line per project it selected.
    const family = (await validateAttached(target, undefined, true)) as { errors?: unknown[]; projects?: { key: string }[] };
    expect(Array.isArray(family.errors)).toBe(true);
    expect(family.projects?.map((p) => p.key)).toEqual(['']);

    const status = await statusAttached(target);
    expect(status.length).toBeGreaterThan(0);

    // The INSTANCE's verdict, reported verbatim: this admin token holds no approval:decide, so
    // its lock runs only once someone who may approve has approved the design on its review page.
    await expect(lockAttached(target)).rejects.toThrow(/not approved for the lock.*review page/);
  });

  it("an agent's lock (--via) routed to the attached hosted project is recorded there as the agent's, never the human's (R1.3)", async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    allow(dataDir, 'u-k-cli', 'approval:decide', 'project', 'demo');
    await attach(local, { url, projectId: 'demo', token });
    setProjectRoot(local);
    // An agent's lock needs the approval the hosted settings ask for: refused before a human approved.
    await expect(lockCommand({ yes: true, via: 'claude-code', session: 's1' })).rejects.toThrow(/approv/i);
    hostedApprove(cfg, token, 'demo', hostedIdentity(cfg, 'demo'));
    await lockCommand({ yes: true, via: 'claude-code', session: 's1' });
    const record = JSON.parse(fs.readFileSync(path.join(existingProjectRoot(dataDir, 'demo')!, '.wai', 'lock.json'), 'utf8')) as { lockedVia?: string };
    expect(record.lockedVia).toBe('claude-code');
    // --state binds a local lock only: refused on an attached checkout.
    await expect(lockCommand({ yes: true, state: 'sha256:x' })).rejects.toThrow(/--state binds a local lock/);
  });

  describe("sdd_lock judges the CLI's own run, never a rule of its own (R1.3)", () => {
    const DIST = path.resolve(__dirname, '..', '..', 'dist', 'cli', 'index.js');
    /** The built CLI as sdd_lock runs it, in this test's environment (temporary home, config and agent config). */
    const builtCli = (_command: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv): string =>
      execFileSync(process.execPath, [DIST, ...args.slice(args.indexOf('lock'))], { cwd, env: env ?? process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    type Answer = { locked: boolean; outcome: string; approver: { id: string } | null };
    const answerOf = (r: unknown): Answer => (r as { structuredContent: Answer }).structuredContent;

    function lockable(): void {
      // A design to lock, a local server entry, an empty agent configuration and approver agent: an agent may lock locally.
      fs.writeFileSync(path.join(local, '.wai', 'project.yaml'), stampedProjectYaml({
        schemaVersion: '1.0.0', name: 'Local System', projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
      }));
      saveSpec('subsystem', { id: 'billing', name: 'billing', description: 'Manages invoices.', parentSystem: 'Local System', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
      invalidateSpecCache();
      fs.writeFileSync(path.join(local, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon' } } }));
      process.env.CLAUDE_CONFIG_DIR = mkTmp('wairon-attach-claude-');
      process.env.WAIRON_CONFIG_DIR = mkTmp('wairon-attach-wcfg-');
      setProjectRoot(local);
      corePortal.configureApproval('project', { approver: 'agent' });
    }

    it('a binding with no credential for its instance locks locally, and says written', async () => {
      lockable();
      fs.writeFileSync(path.join(local, '.wai', 'remote.json'), JSON.stringify({ url, projectId: 'demo', attachedAt: now }));
      const answer = answerOf(await lockDesign('claude-code', 's1', builtCli));
      expect(answer, JSON.stringify(answer)).toMatchObject({ locked: true, outcome: 'written', approver: { id: 'claude-code' } });
      expect(fs.existsSync(path.join(local, '.wai', 'lock.json'))).toBe(true);
    }, 120_000);

    it('the WAIRON_REMOTE_URL and WAIRON_REMOTE_PROJECT pair alone, with no credential, locks locally', async () => {
      lockable();
      process.env.WAIRON_REMOTE_URL = url;
      process.env.WAIRON_REMOTE_PROJECT = 'demo';
      const answer = answerOf(await lockDesign('claude-code', 's1', builtCli));
      expect(answer).toMatchObject({ locked: true, outcome: 'written' });
      expect(fs.existsSync(path.join(local, '.wai', 'lock.json'))).toBe(true);
    }, 120_000);

    it('an attached checkout with a credential routes to the instance: the run says so, and its answer is the instance\'s', async () => {
      createPlacedProject(cfg, MASTER, 'demo');
      seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
      const token = adminToken('demo');
      lockable();
      // A binding with a credential (here the token flag's environment variable) routes the run. The run is
      // synchronous, so it is pointed at an instance that answers nothing: it routed there all the same (its
      // routing line), and its refusal is the instance's, never a local outcome.
      fs.writeFileSync(path.join(local, '.wai', 'remote.json'), JSON.stringify({ url: 'http://127.0.0.1:1', projectId: 'demo', attachedAt: now }));
      process.env.WAIRON_REMOTE_TOKEN = token;
      const answer = answerOf(await lockDesign('claude-code', 's1', builtCli));
      delete process.env.WAIRON_REMOTE_TOKEN;
      await attach(local, { url, projectId: 'demo', token });
      expect(answer, JSON.stringify(answer)).toMatchObject({ locked: false, outcome: 'refused', routed: true, unreachable: true });
      expect((answer as unknown as { output: string }).output).toContain('Acting on the hosted project "demo"');
      expect(fs.existsSync(path.join(local, '.wai', 'lock.json'))).toBe(false);
      // The instance's own answer to the same routed lock, carried out as the agent's (lockedVia), is hosted.
      allow(dataDir, 'u-k-cli', 'approval:decide', 'project', 'demo');
      hostedApprove(cfg, token, 'demo', hostedIdentity(cfg, 'demo'));
      setProjectRoot(local);
      await lockCommand({ yes: true, via: 'claude-code', session: 's1' });
      const record = JSON.parse(fs.readFileSync(path.join(existingProjectRoot(dataDir, 'demo')!, '.wai', 'lock.json'), 'utf8')) as { lockedVia?: string };
      expect(record.lockedVia).toBe('claude-code');
    }, 120_000);
  });

  it('login stores a credential (verified when a project is named) and logout is honest', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');

    await storeCredential(url, token, 'demo');
    expect(storedCredentialFor(url)).toBe(token);

    forgetCredential(url);
    expect(storedCredentialFor(url)).toBeNull();
    // Assert THIS instance is forgotten rather than the store being empty: the
    // store is per-machine, so other entries are none of this test's business.
    expect(listStoredInstances()).not.toContain(url.toLowerCase());
  });

  it('login refuses a credential the instance rejects', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    await expect(storeCredential(url, 'wk_bogus', 'demo')).rejects.toThrow();
    expect(storedCredentialFor(url)).toBeNull();
  });

  it('drives the whole flow through the command entry points', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedSubsystem(existingProjectRoot(dataDir, 'demo')!, 'core'); // a design below the L0 to lock
    const token = adminToken('demo');
    setProjectRoot(local);

    await runLogin(url, { token, project: 'demo' });
    expect(storedCredentialFor(url)).toBe(token);

    // attach with no --token: the stored credential is found for this instance.
    await runRemote('attach', { url, project: 'demo' });
    expect(readBinding(local)?.projectId).toBe('demo');

    await runRemote('status', {});
    await runRemote('detach', {});
    expect(readBinding(local)).toBeNull();

    await runLogout(url);
    expect(storedCredentialFor(url)).toBeNull();

    await expect(runRemote('teleport', { url, project: 'demo', token })).rejects.toThrow(
      /Unknown remote action/,
    );
  });

  it('status and detach work on an unattached checkout without demanding a target', async () => {
    setProjectRoot(local);
    await expect(runRemote('status', {})).resolves.toBeUndefined();
    await expect(runRemote('detach', {})).resolves.toBeUndefined();
    // ...but push still names exactly what is missing.
    await expect(runRemote('push', {})).rejects.toThrow(/not attached/);
  });
});
