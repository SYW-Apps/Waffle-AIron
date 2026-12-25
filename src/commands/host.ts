import { files } from '../io/index.js';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as net from 'net';
import * as util from 'util';
import { processes } from '../io/index.js';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { adminTokenProblem } from '../utils/admin-token.js';
// sdd_host's admin workflows are reached in-process through cli_host_adapter,
// which re-exports the host's local admin portal — never past it into the
// modules that realize the workflows.
import * as localAdmin from './adapters/host.js';
import { runWithProjectRoot, resolveProjectBinding } from '../utils/fs.js';
import { loadProjectConfig, seedDemoTree, buildCanvasDataModel } from './adapters/core.js';
import { announceDevServer, withdrawDevServer } from './adapters/core.js';
import { runGenerate } from './generate.js';
import { runDoctor } from './doctor.js';
import { waironCommand } from './lock.js';
import { effectiveProjectId } from '../models/project.js';
import { captureBuildStamp } from '../mcp/build.js';
// The demo census crosses into sdd_core through cli_core_adapter, like every
// other sdd_core call the CLI makes — `../core/canvas.js` was this file
// reaching past the Portal into another subsystem's module.
import type { DevCommand, DevLockCommand, DevCommands, DevCommandResult, DevFamilyCommand, DevFamilyRunner, DevUpgradeCommand } from '../server/dev-commands.js';
import type { Command } from 'commander';
import type {
  AuditRetentionPolicy,
  Capability,
  DisplayRole,
  HostConfig,
  HostExposurePolicy,
  PermissionValue,
  ResourceQuotaPolicy,
  ScopeKind,
} from '../server/types.js';
import type { PackImpact } from '../models/pack-impact.js';
import { shortIdentity } from '../models/lock.js';

// ---------------------------------------------------------------------------
// CLI Host Client Adapter + host command runners (sdd_cli → sdd_host)
//
// The wairon CLI as an in-process client of the hosting control plane: `wairon
// serve` boots the server; `wairon host project|key …` and `wairon host lock`
// drive the same admin orchestrator functions the HTTP admin API uses. The
// master credential is read from WAIRON_ADMIN_TOKEN, so an operator on the box
// (or via `docker exec`) administers without extra flags.
// ---------------------------------------------------------------------------

export interface HostOptions {
  /** wairon dev: builds a fresh copy of the CLI's command tree, which parses the dev page's family commands. */
  commandTree?: () => Command;
  host?: string;
  port?: string | number;
  adminHost?: string;
  adminPort?: string | number;
  dataDir?: string;
  noAuth?: boolean;
  id?: string;
  unit?: string;
  slug?: string;
  parent?: string;
  kind?: string;
  project?: string;
  role?: string;
  owner?: string;
  label?: string;
  user?: string;
  capability?: string;
  instance?: boolean;
  subsystem?: string;
  message?: string;
  interval?: string | number;
  skipIfClean?: boolean;
  remote?: string;
  branch?: string;
  target?: string;
  page?: string;
  key?: string;
  value?: string;
  name?: string;
  email?: string;
  /** The lifecycle status `host user set-status` sets (active | inactive). */
  userStatus?: string;
  file?: string;
  open?: boolean;
  force?: boolean;
  /** Write without the impact report or the question (scripts). */
  yes?: boolean;
}

function resolveHostConfig(options: HostOptions): HostConfig {
  const dataDir = options.dataDir || process.env['WAIRON_DATA_DIR'] || path.join(os.homedir(), '.wairon', 'data');
  // Server-global packs live on the data volume so installs persist across
  // container recreation — and so the server, `docker exec`, and validation all
  // resolve the same directory. An explicit WAIRON_PACKS_DIR still wins.
  if (!process.env['WAIRON_PACKS_DIR']) {
    process.env['WAIRON_PACKS_DIR'] = path.join(dataDir, 'packs');
  }
  const cfg: HostConfig = {
    host: options.host || '0.0.0.0',
    port: options.port ? Number(options.port) : 8080,
    adminHost: options.adminHost || '127.0.0.1',
    adminPort: options.adminPort ? Number(options.adminPort) : 8081,
    dataDir,
    authEnabled: !options.noAuth,
  };
  // Built-in super-admin WEB login (optional). When either env value is unset,
  // password login is disabled (SSO-only) — the server still starts. The values
  // live only in memory on the resolved config; never persisted or logged.
  const builtinUser = process.env['WAIRON_ADMIN_USER'];
  const builtinPassword = process.env['WAIRON_ADMIN_PASSWORD'];
  if (builtinUser) cfg.builtinAdminUser = builtinUser;
  if (builtinPassword) cfg.builtinAdminPassword = builtinPassword;
  // Durable audit policy (optional): a JSON object of overrides laid over the
  // secure default. Refused at startup when it is not one.
  const auditPolicy = process.env['WAIRON_AUDIT_POLICY'];
  if (auditPolicy !== undefined && auditPolicy.trim() !== '') cfg.auditPolicy = parseAuditPolicyEnv(auditPolicy);
  // Advisory quota policy (optional): a JSON object of overrides laid over the
  // disabled default. Refused at startup when it is not one.
  const quotaPolicy = process.env['WAIRON_QUOTA_POLICY'];
  if (quotaPolicy !== undefined && quotaPolicy.trim() !== '') cfg.quotaPolicy = parseQuotaPolicyEnv(quotaPolicy);
  return cfg;
}

/**
 * Policy values that no longer exist, each with the value to use instead. Each
 * stood for no behaviour of its own: full-redacted persisted exactly what
 * redacted did, and an advisory quota policy never blocked anything. They are
 * refused at start, naming the replacement.
 */
const RETIRED_POLICY_VALUES: Record<string, Record<string, string>> = {
  metadataMode: { 'full-redacted': 'redacted' },
  mode: { block: 'observe' },
};

/** The refusal of a field value that fails its check: what it must be, and the replacement when the value was retired. */
function refuseValue(variable: string, key: string, expects: string, value: unknown): WaironError {
  const replacement = typeof value === 'string' ? RETIRED_POLICY_VALUES[key]?.[value] : undefined;
  const retired = replacement === undefined ? '' : ` ('${String(value)}' was retired: use '${replacement}')`;
  return new WaironError(`${variable} field "${key}" must be ${expects}${retired}.`);
}

/** The fields WAIRON_AUDIT_POLICY may set, each with the check its value must pass. */
const AUDIT_POLICY_FIELDS: Record<keyof AuditRetentionPolicy, { expects: string; accepts: (v: unknown) => boolean }> = {
  enabled: { expects: 'a boolean', accepts: (v) => typeof v === 'boolean' },
  minimumLevel: {
    expects: 'one of "debug", "info", "warning", "error", "security"',
    accepts: (v) => typeof v === 'string' && ['debug', 'info', 'warning', 'error', 'security'].includes(v),
  },
  retentionDays: { expects: 'a non-negative number', accepts: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 },
  securityRetentionDays: {
    expects: 'a non-negative number',
    accepts: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  },
  includeReadEvents: { expects: 'a boolean', accepts: (v) => typeof v === 'boolean' },
  metadataMode: {
    expects: 'one of "none", "redacted"',
    accepts: (v) => typeof v === 'string' && ['none', 'redacted'].includes(v),
  },
};

/**
 * Parse WAIRON_AUDIT_POLICY: a JSON object setting any of the audit policy's
 * fields, each laid over the secure default when the policy is resolved. An
 * unparsable value, an unknown field or a wrong type is refused with a message
 * naming the variable, so a misspelt policy never silently runs as the default.
 * Exported for tests.
 */
export function parseAuditPolicyEnv(raw: string): Partial<AuditRetentionPolicy> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new WaironError(`WAIRON_AUDIT_POLICY is not valid JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WaironError('WAIRON_AUDIT_POLICY must be a JSON object of audit policy fields.');
  }
  const policy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const field = AUDIT_POLICY_FIELDS[key as keyof AuditRetentionPolicy];
    if (!Object.prototype.hasOwnProperty.call(AUDIT_POLICY_FIELDS, key) || !field) {
      throw new WaironError(
        `WAIRON_AUDIT_POLICY sets an unknown field "${key}"; the known fields are ${Object.keys(AUDIT_POLICY_FIELDS).join(', ')}.`,
      );
    }
    if (!field.accepts(value)) {
      throw refuseValue('WAIRON_AUDIT_POLICY', key, field.expects, value);
    }
    policy[key] = value;
  }
  return policy as Partial<AuditRetentionPolicy>;
}

/** A non-negative integer limit. */
const NON_NEGATIVE_INTEGER = {
  expects: 'a non-negative integer',
  accepts: (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0,
};

/** The fields WAIRON_QUOTA_POLICY may set, each with the check its value must pass. */
const QUOTA_POLICY_FIELDS: Record<keyof ResourceQuotaPolicy, { expects: string; accepts: (v: unknown) => boolean }> = {
  enabled: { expects: 'a boolean', accepts: (v) => typeof v === 'boolean' },
  mode: {
    expects: 'one of "observe", "warn"',
    accepts: (v) => typeof v === 'string' && ['observe', 'warn'].includes(v),
  },
  maxProjectsPerUser: NON_NEGATIVE_INTEGER,
  maxMcpRequestsPerMinute: NON_NEGATIVE_INTEGER,
  maxProjectBytes: NON_NEGATIVE_INTEGER,
  maxAuditEventsPerDay: NON_NEGATIVE_INTEGER,
};

/**
 * Parse WAIRON_QUOTA_POLICY: a JSON object setting any of the quota policy's
 * fields, each laid over the disabled default when the policy is resolved
 * (effectiveQuotaPolicy). An unparsable value, an unknown field or a wrong
 * type is refused with a message naming the variable, so a misspelt policy
 * never silently runs as the default. Exported for tests.
 */
export function parseQuotaPolicyEnv(raw: string): Partial<ResourceQuotaPolicy> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new WaironError(`WAIRON_QUOTA_POLICY is not valid JSON: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WaironError('WAIRON_QUOTA_POLICY must be a JSON object of quota policy fields.');
  }
  const policy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const field = QUOTA_POLICY_FIELDS[key as keyof ResourceQuotaPolicy];
    if (!Object.prototype.hasOwnProperty.call(QUOTA_POLICY_FIELDS, key) || !field) {
      throw new WaironError(
        `WAIRON_QUOTA_POLICY sets an unknown field "${key}"; the known fields are ${Object.keys(QUOTA_POLICY_FIELDS).join(', ')}.`,
      );
    }
    if (!field.accepts(value)) {
      throw refuseValue('WAIRON_QUOTA_POLICY', key, field.expects, value);
    }
    policy[key] = value;
  }
  return policy as Partial<ResourceQuotaPolicy>;
}

function masterCredential(): string | null {
  const token = process.env['WAIRON_ADMIN_TOKEN'];
  if (token === undefined) return null;
  const weak = adminTokenProblem(token);
  if (weak !== undefined) throw new WaironError(weak);
  return token;
}

function mapAdminError(e: unknown): WaironError {
  if (e instanceof localAdmin.AdminAuthError) {
    return new WaironError('Forbidden: set WAIRON_ADMIN_TOKEN to the server\'s admin credential to run host commands.');
  }
  if (e instanceof localAdmin.LockValidationError) {
    const lines = e.errors.map((x) => `  • ${x.specId ? `[${x.specId}] ` : ''}[${x.code}] ${x.message}`).join('\n');
    return new WaironError(`${e.message}\n${lines}`);
  }
  return new WaironError(e instanceof Error ? e.message : String(e));
}

// ── declarative env-based identity-provider seeding ─────────────────────────

/**
 * Declarative env-based seeding of the `default` OIDC identity provider, so a
 * whole SSO setup ships in the compose file with no post-deploy clicking.
 * Activates ONLY when WAIRON_OIDC_ISSUER is set; otherwise a no-op. The host
 * does the seeding itself from its own environment (a raw
 * WAIRON_OIDC_CLIENT_SECRET lands in the secret store under the fixed ref
 * `oidc-default`; the provider record carries only the ref) — this command
 * passes nothing but its configuration. Idempotent, so every boot re-seeds.
 * Exported for tests.
 */
export function seedIdentityProviderFromEnv(cfg: HostConfig): void {
  // The secret store keys off WAIRON_DATA_DIR — anchor it to the resolved data
  // dir when seeding will run (same precedent as WAIRON_PACKS_DIR in resolveHostConfig).
  if (process.env['WAIRON_OIDC_ISSUER']?.trim() && !process.env['WAIRON_DATA_DIR']) {
    process.env['WAIRON_DATA_DIR'] = cfg.dataDir;
  }
  if (localAdmin.seedDefaultProvider(cfg)) logger.info("seeded identity provider 'default' from env");
}

// ── wairon serve ────────────────────────────────────────────────────────────

export async function runServe(options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  // Declarative SSO bootstrap BEFORE the listeners bind, so the provider exists
  // the moment the server accepts its first sign-in.
  try {
    seedIdentityProviderFromEnv(cfg);
  } catch (e) {
    throw new WaironError(
      `Failed to seed identity provider 'default' from WAIRON_OIDC_* env: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  let handle;
  try {
    handle = localAdmin.startHostServer(cfg);
  } catch (e) {
    throw new WaironError(e instanceof Error ? e.message : String(e));
  }
  // The ports actually bound (a configured 0 means the OS picked one).
  let bound;
  try {
    bound = await handle.listening;
  } catch (e) {
    throw new WaironError(`Could not listen: ${e instanceof Error ? e.message : String(e)}`);
  }
  logger.success('wairon hosting server started.');
  logger.info(`  data plane:  ${chalk.cyan(`http://${cfg.host}:${bound.port}/mcp`)}   (auth ${cfg.authEnabled ? chalk.green('ON') : chalk.yellow('OFF')})`);
  logger.info(`  admin plane: ${chalk.cyan(`http://${cfg.adminHost}:${bound.adminPort}/admin`)}`);
  logger.info(`  data dir:    ${chalk.gray(cfg.dataDir)}`);
  logger.blank();
  logger.info('Press Ctrl+C to stop.');
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      logger.info('Shutting down…');
      handle!.close();
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

// ── wairon dev ────────────────────────────────────────────────────────────────
//
// The local single-project developer server: serves the SAME hosted web UI
// (src/server/web.ts serveApp) pointed at the CURRENT project (the cwd's .wai/),
// auto-signed-in, single-project, with no login screen and no tenancy chrome. It
// REUSES the whole hosted web pipeline (web_session_orchestrator, web_graph_orchestrator,
// the auth bridge, serveApp) — this is NOT a forked/second UI. Loopback ONLY, auth
// off, dev-only. The developer keeps this open while an agent edits specs and
// refreshes to see the live graph (validator issues overlay as ⚠ badges).

/** Best-effort, cross-platform browser open. Never fatal: a headless box has no
 *  browser, so any failure is swallowed and the printed URL stands. */
function openBrowser(url: string): void {
  try {
    const platform = process.platform;
    const cmd = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
    processes.start(cmd, args);
  } catch {
    /* opening a browser is best-effort and never fatal */
  }
}

/** The first port `wairon dev` tries when no --port is given, and the last. */
export const DEV_PORT_FIRST = 8080;
export const DEV_PORT_LAST = 8099;

/** Whether a TCP port is free on 127.0.0.1: a listener can bind it, and is closed again at once. */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '127.0.0.1');
  });
}

/**
 * The port `wairon dev` serves on; the dev admin listener takes the next one.
 * Without --port, the first port from 8080 upward (at most 8099) that is free
 * together with the next, so another project's dev server, or anything else on
 * 8080, never stops this one. With --port, exactly that port, refused plainly
 * when it or the next one is taken.
 */
export async function chooseDevPort(requested?: string): Promise<number> {
  const free = async (port: number): Promise<boolean> => (await portIsFree(port)) && (await portIsFree(port + 1));
  if (requested !== undefined) {
    const port = Number(requested);
    if (!Number.isInteger(port) || port < 1 || port > 65534) {
      throw new WaironError(`--port ${requested} is not a port number (1-65534).`);
    }
    if (!(await free(port))) {
      throw new WaironError(`Port ${port} or ${port + 1} (the dev admin port beside it) is already in use. Choose another --port, or leave it out and wairon dev picks a free one.`);
    }
    return port;
  }
  for (let port = DEV_PORT_FIRST; port <= DEV_PORT_LAST; port++) {
    if (await free(port)) return port;
  }
  throw new WaironError(`No free port between ${DEV_PORT_FIRST} and ${DEV_PORT_LAST + 1} for the dev server and its admin listener. Stop another wairon dev, or pass --port.`);
}

// eslint-disable-next-line no-control-regex
const ANSI_CODES = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Thrown in place of process.exit while a dev-page command runs, so a failing command never ends the dev server. */
class CommandExit extends Error {
  constructor(readonly code: number) { super(`exited with code ${code}`); }
}

/** Whether a dev-page command is capturing the console (the page runs one at a time). */
let capturing = false;

/**
 * Run one of the CLI's own commands for the dev page: everything it prints is captured, colour codes
 * removed, one line per entry; a thrown error or an exit with a non-zero code is a failed result with
 * the reason as its last line, never an ended process. One at a time.
 */
async function captureCommand(name: string, root: string, body: () => Promise<void>): Promise<DevCommandResult> {
  if (capturing) throw new Error('another command is running');
  capturing = true;
  const lines: string[] = [];
  const take = (...args: unknown[]): void => {
    const text = args.map((a) => (typeof a === 'string' ? a : util.inspect(a))).join(' ').replace(ANSI_CODES, '');
    for (const line of text.split(/\r?\n/)) lines.push(line);
  };
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, exit: process.exit };
  console.log = take;
  console.info = take;
  console.warn = take;
  console.error = take;
  process.exit = ((code?: number | string | null) => { throw new CommandExit(Number(code ?? 0)); }) as typeof process.exit;
  let ok = true;
  try {
    await runWithProjectRoot(root, body);
  } catch (e) {
    if (e instanceof CommandExit) {
      ok = e.code === 0;
    } else {
      ok = false;
      take(e instanceof Error ? e.message : String(e));
    }
  } finally {
    console.log = saved.log;
    console.info = saved.info;
    console.warn = saved.warn;
    console.error = saved.error;
    process.exit = saved.exit;
    capturing = false;
  }
  return { command: name, ok, output: lines };
}

/** Every command under `root`, itself included. */
function commandsUnder(root: Command): Command[] {
  return [root, ...root.commands.flatMap((c) => commandsUnder(c))];
}

/**
 * The argv one checked family command runs as, read from the command tree itself: the command's words
 * (`member rename-alias`), its arguments, each option as the command defines it (a boolean option bare,
 * any other with its value), then --report for a preview, or --yes when the command asks for confirmation.
 */
function familyArgv(program: Command, command: DevFamilyCommand): string[] {
  const dash = command.action.indexOf('-');
  const words = [command.action.slice(0, dash), command.action.slice(dash + 1)];
  const group = program.commands.find((c) => c.name() === words[0]);
  // `externals <action>` takes its action as an argument; `member` and `network` have subcommands.
  const leaf = group?.commands.find((c) => c.name() === words[1]) ?? group;
  if (!leaf) throw new Error(`no "${words.join(' ')}" command`);
  const argv = [...words, ...command.args];
  for (const [name, value] of Object.entries(command.options)) {
    const option = leaf.options.find((o) => o.long === `--${name}`);
    if (!option) throw new Error(`"${words.join(' ')}" takes no --${name}`);
    if (option.isBoolean()) argv.push(`--${name}`);
    else argv.push(`--${name}`, value);
  }
  if (command.report) argv.push('--report');
  else if (leaf.options.some((o) => o.long === '--yes')) argv.push('--yes');
  return argv;
}

/**
 * The human commands `wairon dev` hands its server so the page runs exactly what the terminal runs:
 * the CLI's lock (unattended, this machine's git identity as approver
 * exactly as `wairon lock` records it), generate, doctor --fix, and the family panel's commands,
 * each parsed by a fresh copy of the CLI's own command tree, which the CLI hands in.
 */
export function devCommandsFor(root: string, commandTree?: () => Command): DevCommands {
  const lock: DevLockCommand = (at, expectedStateId) => captureCommand('lock', at ?? root, async () => {
    // Imported on use: the runner imports this module's siblings.
    const { lockCommand } = await import('../cli/runner.js');
    // The page's Lock locks only the design of the review it showed.
    await lockCommand({ yes: true, state: expectedStateId });
  });
  const generate: DevCommand = () => captureCommand('generate', root, async () => { await runGenerate({}); });
  const doctor: DevCommand = () => captureCommand('doctor', root, async () => { await runDoctor({ fix: true }); });
  const family: DevFamilyRunner = (command) => captureCommand(command.action, root, async () => {
    if (!commandTree) throw new Error('this server was started without the command tree, so it runs no family command');
    const program = commandTree();
    // A usage error is printed into the captured output and fails the command, never the dev server.
    for (const c of commandsUnder(program)) {
      c.exitOverride();
      c.configureOutput({ writeOut: (s) => console.log(s.trimEnd()), writeErr: (s) => console.error(s.trimEnd()) });
    }
    await program.parseAsync(familyArgv(program, command), { from: 'user' });
  });
  const upgrade: DevUpgradeCommand = (report) => captureCommand('upgrade', root, async () => {
    // Imported on use: the upgrade command imports this module's siblings.
    const { runUpgrade } = await import('./upgrade.js');
    await runUpgrade({ report, yes: !report });
  });
  let invocation = 'wairon';
  try {
    invocation = waironCommand(root);
  } catch {
    /* the plain name */
  }
  return { lock, generate, doctor, family, upgrade, invocation };
}

export async function runDev(options: HostOptions = {}): Promise<void> {
  // The dev server serves the project the binding rule binds from here — the
  // same root `wairon status` reports and the MCP server attaches to: the
  // nearest folder with an L0, never past the repository root unless declared.
  const binding = resolveProjectBinding(process.cwd());
  if (!binding) {
    throw new WaironError(
      'No wairon project binds this folder. Run `wairon dev` inside a wairon project (or run `wairon init` first).',
    );
  }
  const cwd = binding.root;
  let projectId: string | null = null;
  try {
    const config = runWithProjectRoot(cwd, () => loadProjectConfig());
    if (config) projectId = effectiveProjectId(config);
  } catch { /* an unreadable configuration names no id */ }

  // Ephemeral, per-cwd dev data dir under the OS temp dir — NOT the project's own
  // .wai. A deterministic hash of the cwd keeps it stable across restarts (so the
  // dev session is reused, not churned) while isolating unrelated projects.
  const hash = crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 16);
  const dataDir = path.join(os.tmpdir(), 'wairon-dev', hash);
  // The directory is not created here: registering the project resets a stale one first (a dev data dir is
  // disposable, never backed up or migrated), and nothing may be written into it before that.

  const port = await chooseDevPort(options.port === undefined || options.port === null ? undefined : String(options.port));
  if (options.port === undefined && port !== DEV_PORT_FIRST) logger.info(chalk.gray(`  (port ${DEV_PORT_FIRST} is taken; serving on ${port})`));
  // A permissive-but-loopback exposure: the web UI on, TLS not required (plain http
  // on 127.0.0.1). devMode independently forces the web UI on in http.ts, so this is
  // belt-and-suspenders; requireTls:false keeps the dev cookie non-Secure over http.
  const exposurePolicy: HostExposurePolicy = {
    adminApiMode: 'enabled',
    adminUiEnabled: true,
    identityApiEnabled: true,
    landscapeApiEnabled: true,
    projectPolicyApiEnabled: true,
    cliControlEnabled: true,
    requireTls: false,
    operationsApiEnabled: true,
    webUiEnabled: true,
  };
  const cfg: HostConfig = {
    host: '127.0.0.1',
    port,
    adminHost: '127.0.0.1',
    adminPort: port + 1,
    dataDir,
    authEnabled: false,
    devMode: true,
    exposurePolicy,
    // This CLI's own human commands, so the page runs exactly what the terminal runs.
    devCommands: devCommandsFor(cwd, options.commandTree),
  };
  // The build this process was started from, so the page can say when the build on disk moved on.
  const buildStamp = captureBuildStamp(process.argv[1] ?? '');
  if (buildStamp) cfg.buildStamp = buildStamp;

  // Register the cwd as the single local project 'local' (idempotent upsert). Its
  // rootPath is the cwd itself, so resolveProjectRoot('local') → the cwd, and the
  // whole hosted graph pipeline resolves against the developer's own .wai/ tree.
  // The host admits this registration only for the dev-mode config built above. It also resets a stale
  // data dir and registers every readable member of the family; an unreadable member never stops the start.
  const registration = localAdmin.registerLocalDevProject(cfg, 'local', cwd);

  let handle;
  try {
    handle = localAdmin.startHostServer(cfg);
  } catch (e) {
    throw new WaironError(e instanceof Error ? e.message : String(e));
  }

  const url = `http://127.0.0.1:${port}`;
  logger.success('wairon dev server started (local, single-project, no login).');
  logger.info(`  open:      ${chalk.cyan(url)}`);
  logger.info(`  project:   ${projectId ?? path.basename(cwd)} at ${chalk.gray(cwd)}  ${chalk.gray('(served as "local")')}`);
  logger.info(`  data dir:  ${chalk.gray(dataDir)}  ${chalk.gray('(ephemeral)')}`);
  if (registration.reset) logger.info(chalk.gray('  (a stale development data dir was discarded and the start is fresh)'));
  const unreadable = registration.members.filter((m) => m.action === 'unreadable');
  if (unreadable.length > 0) {
    logger.blank();
    logger.warn(`${unreadable.length} member(s) of the family could not be loaded (the rest is served):`);
    for (const m of unreadable) {
      logger.warn(`  ${m.qualifier}${m.record.memberPath ? chalk.gray(` (${m.record.memberPath})`) : ''}: ${m.reason ?? 'it cannot be read'}`);
    }
  }
  // Say where the page is shown, so an agent's review (sdd_review) can name it.
  try { runWithProjectRoot(cwd, () => announceDevServer(url, process.pid)); } catch { /* an unwritable announcement never stops the server */ }

  logger.blank();
  logger.info("The page follows the specs live and shows an agent's review and lock requests. Press Ctrl+C to stop.");

  if (options.open) openBrowser(url);

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      logger.info('Shutting down…');
      handle!.close();
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
  // On shutdown, the announcement is withdrawn (the page is gone with the server).
  try { runWithProjectRoot(cwd, () => withdrawDevServer(process.pid)); } catch { /* nothing left to withdraw */ }
}

// ── wairon host project <action> ──────────────────────────────────────────────

export async function runHostProject(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'create': {
        if (!options.id) throw new WaironError('`--id <id>` is required for `host project create`.');
        if (!options.unit) {
          throw new WaironError(
            '`--unit <unitId>` is required for `host project create` — every project is placed in an organization unit at creation.',
          );
        }
        const rec = localAdmin.createProject(cfg, cred, options.id, options.unit);
        logger.success(`Created project "${rec.id}" at ${chalk.gray(rec.rootPath)}`);
        break;
      }
      case 'list': {
        const list = localAdmin.listProjects(cfg, cred);
        if (!list.length) {
          logger.info('No projects.');
        } else {
          for (const r of list) logger.info(`  ${r.id.padEnd(20)} ${r.status.padEnd(9)} ${chalk.gray(r.rootPath)}${r.status === 'disabled' && r.disabledReason ? chalk.gray(` (${r.disabledReason})`) : ''}`);
        }
        break;
      }
      case 'destroy': {
        if (!options.id) throw new WaironError('`--id <id>` is required for `host project destroy`.');
        localAdmin.destroyProject(cfg, cred, options.id);
        logger.success(`Destroyed project "${options.id}".`);
        break;
      }
      default:
        throw new WaironError(`Unknown project action "${action}" (create | list | destroy).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host demo ──────────────────────────────────────────────────────────

/**
 * Provision a project and seed it with the rich "ShopFlow" example spec tree, so
 * the architecture canvas renders substantial content across all views. Every
 * project is placed in an organization unit at creation (permission model), so
 * this first ensures an owner unit exists (idempotent upsert; defaults to a root
 * unit named after `--unit`, default "demo"). `--force` destroys and reseeds an
 * existing project instead of erroring.
 */
export async function runHostDemo(options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  const id = options.id || 'demo';
  const unitId = options.unit || 'demo';
  try {
    // Ensure the owner unit exists (idempotent — updates it if already present).
    // A root unit must be a business_entity per the org-unit hierarchy.
    localAdmin.upsertUnit(cfg, cred, {
      id: unitId,
      name: unitId,
      slug: unitId,
      kind: 'business_entity',
      status: 'active',
      createdAt: '',
      createdBy: { userId: 'master', kind: 'service', issuer: 'local' },
    });

    const existing = localAdmin.existingProjectRoot(cfg.dataDir, id);
    if (existing && !options.force) {
      throw new WaironError(
        `Project "${id}" already exists at ${existing}. Re-run with --force to destroy and reseed it.`,
      );
    }
    if (existing) localAdmin.destroyProject(cfg, cred, id);
    const rec = localAdmin.createProject(cfg, cred, id, unitId);

    const summary = runWithProjectRoot(rec.rootPath, () => {
      seedDemoTree();
      const model = buildCanvasDataModel();
      return {
        subsystems: model.subsystems.length,
        components: model.components.length,
        edges: model.edges.length,
        crossEdges: model.edges.filter((e) => e.cross).length,
        types: model.types.length,
        typeEdges: model.typeEdges.length,
        databases: model.system.databases?.length ?? 0,
        narratives: model.components.reduce((n, c) => n + c.narratives.length, 0),
      };
    });

    logger.success(`Seeded demo project "${rec.id}" at ${chalk.gray(rec.rootPath)}`);
    logger.info(
      `  ${summary.subsystems} subsystems · ${summary.components} components · ${summary.edges} dependency edges (${summary.crossEdges} cross-subsystem)`,
    );
    logger.info(
      `  ${summary.types} types · ${summary.typeEdges} ERD edges · ${summary.databases} databases · ${summary.narratives} narratives`,
    );
    logger.blank();
    logger.info(`Explore it in the web UI canvas (Components / Types / Databases / Flow).`);
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host unit <action> ─────────────────────────────────────────────────

export async function runHostUnit(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'create': {
        if (!options.slug) throw new WaironError('`--slug <slug>` is required for `host unit create`.');
        // A unit's qualified dot-path id is its parent's id + '.' + slug; a root
        // unit's id IS its slug.
        const qualifiedId = options.parent ? `${options.parent}.${options.slug}` : options.slug;
        const stored = localAdmin.upsertUnit(cfg, cred, {
          id: qualifiedId,
          name: options.name ?? options.slug,
          slug: options.slug,
          // A top-level unit must be a business_entity (the org-unit hierarchy's
          // root kind), so that is the default without --parent; under a parent, team.
          kind: options.kind ?? (options.parent ? 'team' : 'business_entity'),
          ...(options.parent ? { parentId: options.parent } : {}),
          status: 'active',
          createdAt: '',
          createdBy: { userId: 'master', kind: 'service', issuer: 'local' },
        });
        logger.success(`Created organization unit "${stored.id}".`);
        break;
      }
      default:
        throw new WaironError(`Unknown unit action "${action}" (create).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host permission <action> ──────────────────────────────────────────

const CAPABILITIES: Capability[] = ['project:read', 'project:create', 'project:write', 'project:admin', 'approval:decide', 'share:create', 'stage:promote'];
const PERMISSION_VALUES: PermissionValue[] = ['yes', 'approval', 'no', 'inherit'];

/**
 * The assignment scope from the mutually exclusive --project/--unit/--instance
 * flags; --project with --subsystem is the subsystem scope
 * `<project>/<subsystem>`, and --subsystem without --project is refused.
 */
function resolveScopeOptions(options: HostOptions): { kind: ScopeKind; id?: string } {
  if (options.subsystem) {
    if (!options.project) throw new WaironError('`--subsystem <id>` needs `--project <id>`: a subsystem scope is `<project>/<subsystem>`.');
    return { kind: 'subsystem', id: `${options.project}/${options.subsystem}` };
  }
  if (options.project) return { kind: 'project', id: options.project };
  if (options.unit) return { kind: 'unit', id: options.unit };
  return { kind: 'instance' };
}

/**
 * Warn when a user's effective project:read at a scope is not yes. Read and write
 * are separate capabilities the resolver decides independently, so a write grant
 * (or a token owned by someone) can cover a project its subject cannot open; this
 * says so at the moment it is created, with the grant that fixes it. A check
 * that fails warns nothing — the write already succeeded.
 */
function warnIfUnreadable(
  cfg: HostConfig,
  cred: string | null,
  userId: string,
  scope: { kind: ScopeKind; id?: string },
  why: string,
): void {
  // A subsystem scope is read at its project: read has no subsystem rung.
  const target = scope.kind === 'subsystem'
    ? { kind: 'project' as ScopeKind, id: (scope.id ?? '').split('/')[0] }
    : scope;
  let read: string;
  try {
    read = localAdmin.explain(cfg, cred, userId, 'project:read', target.kind, target.id ?? '').value;
  } catch {
    return;
  }
  if (read === 'yes') return;
  const where = target.kind === 'instance' ? 'the instance' : `${target.kind} ${target.id}`;
  const flag = target.kind === 'instance' ? '--instance' : `--${target.kind} ${target.id}`;
  logger.warn(
    `project:read for "${userId}" at ${where} resolves to ${read} — ${why}. `
      + `Grant it with \`wairon host permission set --user ${userId} --capability project:read ${flag}\`.`,
  );
}

/**
 * Warn when the user a grant names has no user record, matched by record id or
 * subject id through the host adapter's user listing: the assignment is stored,
 * but the subject is not a known user. A listing that fails warns nothing.
 */
function warnIfNoUserRecord(cfg: HostConfig, cred: string | null, userId: string): void {
  let users;
  try {
    users = localAdmin.listUsers(cfg, cred);
  } catch {
    return;
  }
  if (users.some((u) => !u.noRecord && (u.id === userId || u.subject?.userId === userId))) return;
  logger.warn(
    `"${userId}" has no user record: the grant is stored, but the subject is not a known user, so nothing lists or deactivates it. `
      + `Create the record with: wairon host user add --user ${userId}`,
  );
}

export async function runHostPermission(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'set': {
        if (!options.user) throw new WaironError('`--user <userId>` is required for `host permission set`.');
        if (!options.capability || !CAPABILITIES.includes(options.capability as Capability)) {
          throw new WaironError(`\`--capability\` must be one of: ${CAPABILITIES.join(', ')}.`);
        }
        const value = (options.value ?? 'yes') as PermissionValue;
        if (!PERMISSION_VALUES.includes(value)) {
          throw new WaironError(`\`--value\` must be one of: ${PERMISSION_VALUES.join(', ')}.`);
        }
        const scope = resolveScopeOptions(options);
        const stored = localAdmin.setAssignment(cfg, cred, {
          id: '',
          subjectKind: 'user',
          subjectId: options.user,
          scopeKind: scope.kind,
          ...(scope.id !== undefined ? { scopeId: scope.id } : {}),
          capability: options.capability as Capability,
          value,
          createdAt: '',
        });
        logger.success(
          `Assignment ${stored.id}: ${options.user} ${options.capability}=${value} @ ${scope.kind}${scope.id ? ` ${scope.id}` : ''}`,
        );
        // A grant for a subject that has no user record is stored, but nothing lists or
        // deactivates the subject until the record exists: say so, never refuse.
        warnIfNoUserRecord(cfg, cred, options.user);
        // Read and write are separate capabilities: a write grant over a scope the
        // subject cannot read leaves them unable to open what they may change.
        if (options.capability === 'project:write' && (value === 'yes' || value === 'approval')) {
          warnIfUnreadable(cfg, cred, options.user, scope, `${options.user} can write here but cannot read it`);
        }
        break;
      }
      case 'list': {
        const scope = resolveScopeOptions(options);
        const list = localAdmin.listAssignments(
          cfg,
          cred,
          options.project || options.unit || options.instance || options.subsystem ? scope.kind : undefined,
          scope.id,
          options.user ? 'user' : undefined,
          options.user,
        );
        if (!list.length) {
          logger.info('No assignments.');
        } else {
          for (const a of list) {
            const subject = a.subjectKind === 'everyone' ? 'everyone' : a.subjectId;
            logger.info(`  ${a.id}  ${String(subject).padEnd(20)} ${a.capability.padEnd(16)} ${a.value.padEnd(9)} ${a.scopeKind}${a.scopeId ? ` ${a.scopeId}` : ''}${a.scopeNote ? `  (${a.scopeNote})` : ''}`);
          }
        }
        break;
      }
      case 'remove': {
        if (!options.id) throw new WaironError('`--id <assignmentId>` is required for `host permission remove`.');
        localAdmin.removeAssignment(cfg, cred, options.id);
        logger.success(`Removed assignment "${options.id}".`);
        break;
      }
      default:
        throw new WaironError(`Unknown permission action "${action}" (set | list | remove).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host user <action> ────────────────────────────────────────────────

export async function runHostUser(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'list': {
        const users = localAdmin.listUsers(cfg, cred);
        if (!users.length) {
          logger.info('No users.');
          break;
        }
        for (const u of users) {
          const status = u.noRecord ? 'no user record' : (u.status ?? '');
          logger.info(`  ${u.id.padEnd(24)} ${status.padEnd(15)} ${u.unitId ?? '—'}`);
        }
        break;
      }
      case 'add': {
        if (!options.user) throw new WaironError('`--user <id>` is required for `host user add`.');
        // add never replaces a record: upserting over one would drop the role
        // bindings it carries. A no-record row is a grant's subject, not a record.
        const held = localAdmin.listUsers(cfg, cred).find(u => !u.noRecord && (u.id === options.user || u.subject?.userId === options.user));
        if (held) {
          throw new WaironError(
            `User "${options.user}" already has a record; \`host user add\` never replaces one, which would drop its role bindings. `
            + 'Change its status with `wairon host user set-status`.',
          );
        }
        const stored = localAdmin.upsertUser(cfg, cred, {
          id: options.user,
          subject: { userId: options.user, kind: 'human', issuer: 'local' },
          status: 'active',
          createdAt: '',
          ...(options.name ? { displayName: options.name } : {}),
          ...(options.email ? { email: options.email } : {}),
          ...(options.unit ? { unitId: options.unit } : {}),
        });
        logger.success(`User "${stored.id}" is recorded (active).`);
        break;
      }
      case 'set-status': {
        if (!options.user) throw new WaironError('`--user <id>` is required for `host user set-status`.');
        if (!options.userStatus) throw new WaironError('`--status <active|inactive>` is required for `host user set-status`.');
        const updated = localAdmin.setUserStatus(cfg, cred, options.user, options.userStatus);
        logger.success(`User "${updated.id}" is now ${updated.status}.`);
        if (updated.status === 'inactive') {
          logger.info(`The API keys and web sessions of "${updated.id}" were revoked.`);
        } else if (updated.status === 'active') {
          logger.info(
            `No revoked key comes back: mint new keys for "${updated.id}" with \`wairon host key mint --owner ${updated.id}\`.`,
          );
        }
        break;
      }
      default:
        throw new WaironError(`Unknown user action "${action}" (list | add | set-status).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host key <action> ──────────────────────────────────────────────────

export async function runHostKey(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'mint': {
        if (!options.project) throw new WaironError('`--project <id|*>` is required for `host key mint`.');
        // Owner-bound mint (the assignment-model path): the token carries NO
        // permissions — it acts as the owner's LIVE permission, narrowed to the
        // named project. Seed the owner's authority with `host permission set`.
        if (options.owner) {
          const minted = localAdmin.mintToken(cfg, cred, {
            ownerUserId: options.owner,
            label: options.label ?? `cli token (${options.project})`,
            projects: options.project === '*' ? ['*'] : [options.project],
          });
          logger.success(`API key minted for owner "${options.owner}" (shown once — store it now):`);
          logger.blank();
          console.log(`  ${chalk.bold(minted.token)}`);
          logger.blank();
          // The token acts as its owner's live permission: an owner who cannot read
          // the project mints a token that cannot read it either.
          if (options.project !== '*') {
            warnIfUnreadable(cfg, cred, options.owner, { kind: 'project', id: options.project },
              `the token acts as "${options.owner}"'s live permission, so it cannot read the project either`);
          }
          break;
        }
        const role = (options.role ?? 'editor') as DisplayRole;
        if (role !== 'editor' && role !== 'admin') throw new WaironError('`--role` must be editor or admin.');
        const key = localAdmin.mintKey(cfg, cred, options.project, role);
        logger.success('API key minted (shown once — store it now):');
        logger.blank();
        console.log(`  ${chalk.bold(key)}`);
        logger.blank();
        logger.warn(
          'This key has NO owner: under the permission model it resolves to ZERO permissions ' +
            'on the data plane. Mint with `--owner <userId>` and seed authority with `host permission set`.',
        );
        break;
      }
      case 'list': {
        const list = localAdmin.listKeys(cfg, cred, options.project ?? '*');
        if (!list.length) {
          logger.info('No keys.');
        } else {
          // A key acts as its owner, so the owner leads; the legacy role is display-only and
          // shown only where one was set (it used to default to "editor" for owner-bound keys).
          for (const r of list) {
            const owner = r.ownerSubject ? `owner ${r.ownerSubject.userId}` : 'no owner (zero permissions)';
            const extras = [
              r.role ? `legacy role ${r.role}` : '',
              r.label ? `label "${r.label}"` : '',
              r.expiresAt ? `expires ${r.expiresAt}` : '',
            ].filter(Boolean);
            logger.info(`  ${r.id}  ${owner}  projects ${r.projects.join(',')}${extras.length ? `  ${extras.join('  ')}` : ''}`);
          }
        }
        break;
      }
      case 'revoke': {
        if (!options.id) throw new WaironError('`--id <id>` is required for `host key revoke`.');
        localAdmin.revokeKey(cfg, cred, options.id);
        logger.success(`Revoked key "${options.id}".`);
        break;
      }
      default:
        throw new WaironError(`Unknown key action "${action}" (mint | list | revoke).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host lock ────────────────────────────────────────────────────────

export async function runHostLock(options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  if (!options.project) throw new WaironError('`--project <id>` is required for `host lock`.');
  try {
    const outcome = localAdmin.lockProject(cfg, masterCredential(), options.project);
    const rec = outcome.lock;
    // What the lock did: nothing to approve, the record kept, or a record written.
    if (!rec) logger.info(outcome.summary);
    else if (outcome.kept) logger.info(`${outcome.summary} (@ ${shortIdentity(`${rec.stateId.algorithm}:${rec.stateId.digest}`)})`);
    else logger.success(`Locked "${options.project}" @ ${shortIdentity(`${rec.stateId.algorithm}:${rec.stateId.digest}`)} (status ${rec.status}).`);
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host git <action> ──────────────────────────────────────────────────

// ── wairon host producer <action> ─────────────────────────────────────────────

export async function runHostProducer(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  const target = options.target ?? 'notion';
  try {
    switch (action) {
      case 'configure': {
        if (!options.project || !options.page) throw new WaironError('`--project <id>` and `--page <id>` are required.');
        localAdmin.configureProducer(cfg, cred, options.project, target, options.page);
        logger.success(`Configured "${target}" for project "${options.project}".`);
        break;
      }
      case 'produce': {
        if (!options.project) throw new WaironError('`--project <id>` is required.');
        await localAdmin.produceProducer(cfg, cred, options.project, target);
        logger.success(`Produced "${options.project}" to "${target}".`);
        break;
      }
      case 'remove': {
        if (!options.project) throw new WaironError('`--project <id>` is required.');
        localAdmin.removeProducer(cfg, cred, options.project, target);
        logger.success(`Removed "${target}" from project "${options.project}".`);
        break;
      }
      case 'list': {
        if (!options.project) throw new WaironError('`--project <id>` is required.');
        const list = localAdmin.listProducers(cfg, cred, options.project);
        if (!list.length) logger.info('No producers configured.');
        else for (const p of list) logger.info(`  ${p.target.padEnd(10)} → ${p.parentPageId}`);
        break;
      }
      default:
        throw new WaironError(`Unknown producer action "${action}" (configure | produce | remove | list).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host secret <action> ───────────────────────────────────────────────

export async function runHostSecret(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'set': {
        if (!options.key || options.value === undefined) throw new WaironError('`--key <name>` and `--value <secret>` are required.');
        localAdmin.setSecret(cfg, cred, options.key, options.value);
        logger.success(`Secret "${options.key}" set (read live — no restart needed).`);
        break;
      }
      case 'list': {
        const keys = localAdmin.listSecrets(cfg, cred);
        if (!keys.length) logger.info('No secrets set.');
        else for (const k of keys) logger.info(`  ${k}`);
        break;
      }
      default:
        throw new WaironError(`Unknown secret action "${action}" (set | list).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

// ── wairon host packs <action> ────────────────────────────────────────────────

// ── host packs: the impact before a project pack write ─────────────────────────
//
// Installing a pack into a hosted project, or removing one from it, is
// intentional: in a terminal the command shows what the write would change
// first — measured by the host, writing nothing — and asks. `--yes`, or a run
// with no terminal to ask on, writes without the report and says so. The report
// states changes and never judges them: a pack that loosens wairon's checks is a
// change like any other. The server-global tier governs no project by itself,
// so its writes ask nothing.

/** An unattended run: --yes, or no terminal to ask on. */
function hostPackWriteUnattended(yes?: boolean): boolean {
  return yes === true || !process.stdin.isTTY || !process.stdout.isTTY;
}

/** Ask whether to write; anything but yes is no. */
async function askHostPackWrite(message: string): Promise<boolean> {
  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
    { type: 'confirm', name: 'confirmed', message, default: false },
  ]);
  return confirmed === true;
}

/** The line an unattended project pack write ends with. */
function sayHostPackAppliedUnseen(name: string, verb: 'installed' | 'removed'): void {
  logger.info(`${verb === 'installed' ? 'Installed' : 'Removed'} "${name}" without showing its impact (--yes, or no terminal) — run the command in a terminal to see it first.`);
}

/** The impact report: the doctrine against wairon's defaults by profile, the governing profiles, the finding changes and both totals. */
function printHostPackImpact(impact: PackImpact): void {
  const removal = impact.direction === 'remove';
  logger.blank();
  console.log(chalk.bold(`Pack impact — ${impact.pack}${impact.version ? ` v${impact.version}` : ''}${impact.replaces ? ` (replaces v${impact.replaces})` : ''}`));
  console.log(chalk.dim(removal
    ? '  Measured as removed: the findings below are what the pack accounts for on this project now.'
    : '  Measured as applied. Nothing has been written. Changes are stated, never judged.'));
  console.log(chalk.bold('\n  What it changes against wairon\'s defaults'));
  if (impact.doctrine.length === 0) console.log(chalk.dim('    (no changes against wairon\'s defaults)'));
  const groups = new Map<string, PackImpact['doctrine']>();
  for (const c of impact.doctrine) groups.set(c.profile ?? '', [...(groups.get(c.profile ?? '') ?? []), c]);
  for (const [profile, list] of groups) {
    console.log(`  ${profile === '' ? 'pack-wide' : `profile ${chalk.bold(profile)}`}`);
    for (const c of list) {
      const range = c.from !== undefined || c.to !== undefined ? chalk.dim(` (${c.from ?? '—'} → ${c.to ?? '—'})`) : '';
      console.log(`    ${c.axis} ${chalk.bold(c.change)}: ${c.subject}${range}${c.reason ? chalk.dim(` — ${c.reason}`) : ''}`);
    }
  }
  console.log(`\n  Governs here: ${impact.governing.length > 0 ? impact.governing.join(', ') : chalk.dim('none of its profiles')}`);
  const f = impact.findings;
  console.log(chalk.bold(`\n  Findings on this project${removal ? ' once it no longer applies' : ''}: ${f.introduced.length} introduced, ${f.resolved.length} resolved, ${f.regraded.length} regraded`));
  for (const i of f.introduced) console.log(`    + ${i.severity} [${i.code}]${i.specId ? chalk.dim(` ${i.specId}`) : ''} ${i.message}`);
  for (const i of f.resolved) console.log(`    - ${i.severity} [${i.code}]${i.specId ? chalk.dim(` ${i.specId}`) : ''} ${i.message}`);
  for (const r of f.regraded) console.log(`    ~ ${r.finding.severity} [${r.finding.code}]${r.finding.specId ? chalk.dim(` ${r.finding.specId}`) : ''} ${chalk.dim(`was ${r.from}`)}`);
  const totals = (v: PackImpact['before']): string => `${v.errors} error(s), ${v.warnings} warning(s), ${v.notices} notice(s)`;
  console.log(`\n  Before: ${totals(impact.before)}\n  After:  ${totals(impact.after)}`);
  logger.blank();
}

export async function runHostPacks(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  const project = options.project;
  const scope = project ? `project "${project}"` : 'server-global';
  try {
    switch (action) {
      case 'list': {
        const list = project ? localAdmin.listProjectPacks(cfg, cred, project) : localAdmin.listGlobalPacks(cfg, cred);
        if (!list.length) {
          logger.info(`No ${scope} packs.`);
          break;
        }
        logger.info(`${scope} packs:`);
        for (const p of list) {
          if (p.error) console.log(`  ${chalk.red('✖')} ${chalk.bold(p.name)}  ${chalk.red(p.error)}`);
          else console.log(`  ${chalk.green('●')} ${chalk.bold(p.name.padEnd(20))} ${chalk.gray(`${p.profiles} profile(s), ${p.languages} language(s), ${p.rules} rule(s)`)}`);
        }
        break;
      }
      case 'install': {
        if (!options.file) throw new WaironError('`--file <path>` (a declarative pack YAML) is required for install.');
        const name = options.name ?? path.basename(options.file).replace(/\.(ya?ml)$/i, '');
        const content = files.readText(path.resolve(options.file));
        // Steps 10-14: into a project, the impact first — then install only on yes.
        if (project && !hostPackWriteUnattended(options.yes)) {
          printHostPackImpact(localAdmin.previewProjectPack(cfg, cred, project, name, content));
          if (!(await askHostPackWrite(`Install the pack "${name}" into ${scope}?`))) {
            logger.info('Nothing was installed.');
            break;
          }
        }
        const desc = project
          ? localAdmin.installProjectPack(cfg, cred, project, name, content)
          : localAdmin.installGlobalPack(cfg, cred, name, content);
        logger.success(`Installed ${scope} pack "${desc.name}" (${desc.profiles} profile(s), ${desc.languages} language(s)).`);
        if (project) logger.info('Committed with the project — every clone and CI will enforce it.');
        // Step 16: an unattended run says it installed without showing the impact.
        if (project && hostPackWriteUnattended(options.yes)) sayHostPackAppliedUnseen(desc.name, 'installed');
        break;
      }
      case 'remove': {
        if (!options.name) throw new WaironError('`--name <name>` is required for `host packs remove`.');
        // Steps 20-24: from a project, the impact first — then remove only on yes.
        if (project && !hostPackWriteUnattended(options.yes)) {
          printHostPackImpact(localAdmin.previewProjectPackRemoval(cfg, cred, project, options.name));
          if (!(await askHostPackWrite(`Remove the pack "${options.name}" from ${scope}?`))) {
            logger.info('Nothing was removed.');
            break;
          }
        }
        if (project) localAdmin.removeProjectPack(cfg, cred, project, options.name);
        else localAdmin.removeGlobalPack(cfg, cred, options.name);
        logger.success(`Removed ${scope} pack "${options.name}".`);
        // Step 26: an unattended run says it removed without showing the impact.
        if (project && hostPackWriteUnattended(options.yes)) sayHostPackAppliedUnseen(options.name, 'removed');
        break;
      }
      default:
        throw new WaironError(`Unknown packs action "${action}" (list | install | remove).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}

export async function runHostGit(action: string, options: HostOptions = {}): Promise<void> {
  const cfg = resolveHostConfig(options);
  const cred = masterCredential();
  try {
    switch (action) {
      case 'enable': {
        if (!options.project || !options.remote) {
          throw new WaironError('`--project <id>` and `--remote <url>` are required for `host git enable`.');
        }
        localAdmin.enableGit(cfg, cred, options.project, options.remote, options.branch ?? 'main');
        logger.success(`Git backing enabled for "${options.project}" (cloned ${options.remote}).`);
        break;
      }
      case 'disable': {
        if (!options.project) throw new WaironError('`--project <id>` is required for `host git disable`.');
        localAdmin.disableGit(cfg, cred, options.project);
        logger.success(`Git backing disabled for "${options.project}".`);
        break;
      }
      case 'sync': {
        if (!options.project) throw new WaironError('`--project <id>` is required for `host git sync`.');
        localAdmin.syncGit(cfg, cred, options.project);
        logger.success(`Synced "${options.project}" (default → working branch).`);
        break;
      }
      case 'commit': {
        if (!options.project) throw new WaironError('`--project <id>` is required for `host git commit`.');
        const publish = localAdmin.commitProject(cfg, cred, options.project, options.subsystem, options.message);
        if (!publish.published) {
          logger.info('Nothing to publish — the scoped .wai/ path is clean (or the project is not git-backed).');
        } else {
          logger.success(`Published ${publish.commitSha?.slice(0, 12)}…${publish.compareUrl ? ` (${publish.compareUrl})` : ''}`);
        }
        break;
      }
      case 'status': {
        if (!options.project) throw new WaironError('`--project <id>` is required for `host git status`.');
        const s = localAdmin.getGitBinding(cfg, cred, options.project);
        if (!s.enabled) {
          logger.info('Not git-backed.');
        } else {
          logger.info(`  remote:   ${s.remote}`);
          logger.info(`  branch:   ${s.branch} (working: ${s.workingBranch})`);
          logger.info(`  dirty:    ${s.dirty === true ? 'yes (.wai/ has unpublished changes)' : 'no'}`);
          logger.info(`  sync:     ${s.periodicSyncMinutes !== undefined ? `every ${s.periodicSyncMinutes}m (skip-if-clean: ${s.skipIfClean !== false})` : 'manual only'}`);
          if (s.lastSyncAt) logger.info(`  last:     ${s.lastSyncAt}`);
        }
        break;
      }
      case 'sync-config': {
        if (!options.project) throw new WaironError('`--project <id>` is required for `host git sync-config`.');
        const minutes = options.interval !== undefined ? Number(options.interval) : undefined;
        localAdmin.configureGitSync(cfg, cred, options.project, minutes, options.skipIfClean);
        logger.success(
          minutes !== undefined
            ? `Periodic sync every ${minutes}m for "${options.project}".`
            : `Periodic sync disabled for "${options.project}".`,
        );
        break;
      }
      default:
        throw new WaironError(`Unknown git action "${action}" (enable | disable | sync | commit | status | sync-config).`);
    }
  } catch (e) {
    throw mapAdminError(e);
  }
}
