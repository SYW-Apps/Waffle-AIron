import { files } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { assertProjectInitialized, isProjectInitialized } from '../config/paths.js';
import { loadProjectConfig } from '../core/index.js';
import { aiDir, getProjectRoot, isOutsideRoot, backupBeside, writeFile, resolveProjectBinding } from '../utils/fs.js';
import { ProjectNotInitializedError, WaironError } from '../utils/errors.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import { effectiveProjectId, pluginTargetTypes } from '../models/project.js';

/** The Gemini/Antigravity home dir. Precedence: override > GEMINI_CONFIG_DIR > ~/.gemini. */
function geminiGlobalDir(override?: string): string {
  return override || process.env['GEMINI_CONFIG_DIR'] || path.join(os.homedir(), '.gemini');
}

/**
 * Where Claude Code reads MCP *server definitions* from.
 *   - project scope: `<projectRoot>/.mcp.json` (shared/committed; same file `claude mcp add -s project` writes)
 *   - user scope (global): the Claude state file `.claude.json` — in CLAUDE_CONFIG_DIR / --config-dir if set,
 *     else `~/.claude.json`; the wairon entry goes under its top-level `mcpServers`.
 *
 * IMPORTANT: `.claude/settings.json` is NOT a server-definition source. It only governs permissions and
 * which `.mcp.json` servers are enabled — so an `mcpServers` block written there is silently ignored by
 * Claude (the tools never load). That mis-targeting was the long-standing reason the sdd_* tools were invisible.
 */
export function claudeMcpConfigPath(useGlobal: boolean, override?: string): string {
  // The BOUND project's root (the binding rule), not the cwd: run from a
  // subfolder, `.mcp.json` still lands where Claude reads it — the project root.
  if (!useGlobal) return path.join(getProjectRoot(), '.mcp.json');
  const dir = override || process.env['CLAUDE_CONFIG_DIR'];
  return dir ? path.join(dir, '.claude.json') : path.join(os.homedir(), '.claude.json');
}

/** Validate that `dir` looks like a real config directory for the selected agent. */
export function validateConfigDir(dir: string, backend: 'claude' | 'gemini'): void {
  const resolved = path.resolve(dir);
  const agent = backend === 'claude' ? 'Claude' : 'Gemini/Antigravity';

  if (!files.exists(resolved)) {
    const parent = path.dirname(resolved);
    if (!files.exists(parent)) {
      throw new WaironError(`--config-dir "${dir}" does not exist and its parent is missing — check the path.`);
    }
    logger.warn(`Config dir "${resolved}" does not exist yet; it will be created.`);
    return;
  }
  if (!files.stat(resolved).isDirectory()) {
    throw new WaironError(`--config-dir "${dir}" is not a directory.`);
  }

  const markers = backend === 'claude'
    ? ['settings.json', 'settings.local.json', '.credentials.json', 'projects', 'statsig', 'todos', 'shell-snapshots', 'CLAUDE.md']
    : ['settings.json', 'GEMINI.md', 'oauth_creds.json', 'antigravity-cli', 'tmp'];

  const entries = files.list(resolved);
  if (entries.length === 0) {
    logger.warn(`Config dir "${resolved}" is empty; proceeding (treating it as a fresh ${agent} config dir).`);
    return;
  }
  if (!markers.some((m) => files.exists(path.join(resolved, m)))) {
    throw new WaironError(
      `"${dir}" does not look like a ${agent} config directory (none of ${markers.slice(0, 4).join(', ')} found). ` +
      `Point --config-dir at the agent's config directory.`,
    );
  }
}

// ---------------------------------------------------------------------------
// wairon mcp serve
// ---------------------------------------------------------------------------

/** The binding as every surface announces it: `project <id> at <root>`. */
function bindingLine(root: string): string {
  let id: string | null = null;
  try {
    const config = loadProjectConfig();
    if (config) id = effectiveProjectId(config);
  } catch { /* an unreadable configuration names no id */ }
  return `project ${id ?? path.basename(root)} at ${root}`;
}

/**
 * The root `mcp serve` attaches to, and HOW it resolved: a pinned
 * WAIRON_PROJECT_DIR holding a .wai, else the binding rule from the cwd (the
 * root every CLI command and `wairon dev` bind), else a cwd holding a .wai of
 * its own (not yet bootstrapped), else the cwd.
 */
function serveRoot(cwd: string, envDir: string | undefined): { root: string; how: string } {
  if (envDir && files.exists(path.join(envDir, '.wai'))) return { root: path.resolve(envDir), how: 'WAIRON_PROJECT_DIR (pinned at install)' };
  const binding = resolveProjectBinding(cwd);
  // An ancestor binding is observable here; roots (if the client sends them)
  // can still correct it post-connect via scopeToClientWorkspace.
  if (binding?.via === 'here') return { root: binding.root, how: 'cwd' };
  if (binding?.via === 'ancestor') return { root: binding.root, how: `walked up to ancestor inside the repository — cwd (${cwd}) holds no project` };
  if (binding) return { root: binding.root, how: `walked up past the repository root to the project that declares it as a member — cwd (${cwd})` };
  if (files.exists(path.join(cwd, '.wai'))) return { root: cwd, how: 'cwd (its .wai holds no L0 yet)' };
  return { root: cwd, how: 'cwd (no project binds this folder)' };
}

export async function runMcpServe(): Promise<void> {
  // A host (e.g. Antigravity) may launch this server with a cwd that is NOT the
  // project — especially a globally-registered server shared across projects.
  // Resolve the project root explicitly so the sdd_* tools operate on the right
  // .wai/ tree: WAIRON_PROJECT_DIR env > the binding rule from cwd > cwd.
  const { setProjectRoot, getProjectRoot } = await import('../utils/fs.js');
  const cwd = path.resolve(process.cwd());
  const envDir = process.env['WAIRON_PROJECT_DIR'];

  // Resolve the project root and record HOW we got it, so the stderr log makes a
  // silent mis-attachment (walking up to an ANCESTOR .wai) observable. The walk
  // is the binding rule every CLI command and `wairon dev` use — never past the
  // repository root unless an ancestor declares the crossing as a member.
  const { root: resolved, how } = serveRoot(cwd, envDir);
  setProjectRoot(resolved);

  const initialized = isProjectInitialized();
  // Log to stderr (never stdout — stdout is the JSON-RPC channel). Visible in the
  // host's MCP server logs, so you can confirm which project the server attached to.
  process.stderr.write(
    `[wairon mcp] v${WAIRON_VERSION} — ${bindingLine(getProjectRoot())} [via ${how}] ` +
    `(.wai ${initialized ? 'found' : 'NOT found — sdd_* tools will report no project'})\n`,
  );

  // Dynamic import so the MCP server module is only loaded when this command
  // runs (avoids pulling @modelcontextprotocol/sdk into every command).
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { startMcpServer } = require('../mcp/server.js') as typeof import('../mcp/server.js');
  /* eslint-enable @typescript-eslint/no-require-imports */

  await startMcpServer();
}

// ---------------------------------------------------------------------------
// wairon mcp install  — write MCP server config to the project's .claude/settings.json
// ---------------------------------------------------------------------------

export interface McpInstallOptions {
  /** Target AI assistant. Accepts aliases (agy/antigravity → gemini); see normalizeBackend. */
  backend?: string;
  global?:  boolean;
  /** Explicit config dir to install into (highest precedence; validated). Requires backend. */
  configDir?: string;
  /** Register a HOSTED http entry against this instance instead of the local stdio server. */
  hostedUrl?: string;
  /** Hosted only: the project selector to carry on the entry. */
  hostedProject?: string;
  /** Hosted only: the bearer to carry; falls back to the stored credential for the instance. */
  hostedToken?: string;
}

/** What kind of wairon server an agent's MCP configuration is attached to. */
export type McpSourceKind = 'local' | 'hosted';

/** What the agent's own MCP configuration says wairon is attached to. */
export interface DetectedMcpSource {
  kind: McpSourceKind;
  /** The config file the entry was read from — named in output so a surprise is traceable. */
  configPath: string;
  url?: string;
  projectId?: string;
  token?: string;
}

/**
 * The config files an AI tool may define the wairon MCP server in, in
 * precedence order: the project's own files of every tool first, then the
 * machine-wide ones, so a project-level entry of any tool is never hidden by a
 * machine-wide entry of another (a ~/.claude.json naming a hosted server once
 * hid a checkout's own .gemini/settings.json).
 */
function mcpConfigCandidates(cwd: string): string[] {
  return [
    path.join(cwd, '.mcp.json'),
    path.join(cwd, '.gemini', 'settings.json'),
    claudeMcpConfigPath(true),
    path.join(geminiGlobalDir(), 'antigravity-cli', 'mcp_config.json'),
  ];
}

/**
 * cli_mcp_adapter.detectHostedMcpSource — read the wairon entry out of the
 * agent's own MCP configuration and report what it points at.
 *
 * This is what lets `wairon remote` attach without a second round of
 * configuration: if the agent already works against a hosted project, the CLI
 * can address the SAME project with the SAME credential, and the two cannot
 * drift apart. Purely a read, and deliberately total — an unparseable agent
 * config must never break an ordinary wairon command, so anything unreadable
 * simply contributes nothing.
 */
export function detectHostedMcpSource(cwd: string = process.cwd()): DetectedMcpSource | null {
  for (const configPath of mcpConfigCandidates(cwd)) {
    let entry: Record<string, unknown> | undefined;
    try {
      if (!files.exists(configPath)) continue;
      const parsed = JSON.parse(files.readText(configPath)) as {
        mcpServers?: Record<string, Record<string, unknown>>;
      };
      entry = parsed.mcpServers?.['wairon'];
    } catch {
      continue; // unreadable or malformed — not our problem to report here
    }
    if (!entry) continue;

    const url = typeof entry.url === 'string' ? entry.url : undefined;
    if (!url) return { kind: 'local', configPath };

    const headers = (entry.headers ?? {}) as Record<string, unknown>;
    const source: DetectedMcpSource = { kind: 'hosted', configPath, url: mcpBaseUrl(url) };
    const project = headerValue(headers, 'x-wairon-project') ?? projectFromQuery(url);
    if (project) source.projectId = project;
    const authorization = headerValue(headers, 'authorization');
    const bearer = authorization && /^bearer\s+/i.test(authorization)
      ? authorization.replace(/^bearer\s+/i, '').trim()
      : undefined;
    if (bearer) source.token = bearer;
    return source;
  }
  return null;
}

/** Case-insensitive header lookup (config files are hand-edited). */
function headerValue(headers: Record<string, unknown>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** The `?project=` selector carried on an endpoint URL, when it has one. */
function projectFromQuery(endpoint: string): string | undefined {
  try {
    return new URL(endpoint).searchParams.get('project') ?? undefined;
  } catch {
    return undefined;
  }
}

/** An MCP endpoint URL reduced to the instance base the CLI addresses. */
function mcpBaseUrl(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return `${parsed.origin}${parsed.pathname.replace(/\/mcp\/?$/, '').replace(/\/+$/, '')}`;
  } catch {
    return endpoint.replace(/\/mcp\/?(\?.*)?$/, '').replace(/\/+$/, '');
  }
}

/**
 * Map a user-supplied --backend value to a supported MCP backend. wairon only
 * writes Claude (settings.json) and Gemini/Antigravity (settings.json /
 * mcp_config.json) configs, so every alias resolves to one of those. Unknown
 * backends throw rather than silently defaulting to Claude.
 */
export function normalizeBackend(input: string): 'claude' | 'gemini' {
  const v = input.trim().toLowerCase();
  if (['claude', 'claude-code', 'claudecode', 'cc'].includes(v)) return 'claude';
  if (['gemini', 'gemini-cli', 'google', 'agy', 'antigravity'].includes(v)) return 'gemini';
  throw new WaironError(
    `Unknown --backend "${input}". Supported: claude (Claude Code) or gemini ` +
    `(a.k.a. agy / antigravity — both are Gemini-based). MCP auto-registration ` +
    `for codex / cursor / copilot is not yet supported; configure those manually.`
  );
}

/** The AI assistants an MCP install writes a server entry for. */
export type McpBackend = 'claude' | 'gemini';

/**
 * mcp_config_write — one write an MCP install would make, stated before it is
 * made: the backend, the file, whether that file lies outside the project root
 * (a configuration every project on the machine shares), and the wairon entry
 * the file holds now beside the one it would hold.
 */
export interface McpConfigWrite {
  backend: McpBackend;
  path: string;
  outsideProject: boolean;
  /** The wairon entry the file holds now; undefined when none (or no readable file). */
  before?: unknown;
  after: Record<string, unknown>;
  upToDate: boolean;
  /** True when the write takes the wairon entry OUT of the file: the wairon plugin serves this backend's target. */
  removes?: boolean;
}

/** One resolved backend's write, with what writing it needs. */
interface InstallTarget extends McpConfigWrite {
  configBase: string;
  settings: Record<string, unknown>;
  useGlobal: boolean;
  /** The plugin serves this backend's target, though --backend named it, so the entry is still written. */
  pluginServedExplicit?: boolean;
}

/** The target types each MCP backend serves. */
function backendTargetTypes(backend: McpBackend): string[] {
  return backend === 'claude' ? ['claude'] : ['gemini', 'agy'];
}

/** The enabled target types the wairon plugin serves; none when the configuration cannot be read. */
function pluginServedTargetTypes(): string[] {
  try {
    const config = loadProjectConfig();
    return config ? pluginTargetTypes(config) : [];
  } catch {
    return [];
  }
}

/**
 * Whether the wairon plugin serves this backend: every enabled target the backend serves
 * (gemini and agy share one) is plugin-served, so removing its entry takes the server from
 * no tool that still relies on it.
 */
function pluginServesBackend(backend: McpBackend, served: string[]): boolean {
  let enabled: string[] = [];
  try {
    const config = loadProjectConfig();
    enabled = (config?.targets ?? [])
      .filter((t) => !('enabled' in t) || t.enabled)
      .map((t) => t.type)
      .filter((t) => backendTargetTypes(backend).includes(t));
  } catch {
    return false;
  }
  return enabled.length > 0 && enabled.every((t) => served.includes(t));
}

/** Steps 2-3 of installMcpServer: the explicit --backend, else the configured targets' backends, else Claude. */
function resolveBackends(options: McpInstallOptions): ('claude' | 'gemini')[] {
  if (options.backend) return [normalizeBackend(options.backend)];
  const backends: ('claude' | 'gemini')[] = [];
  try {
    // A missing configuration contributes nothing, like an unreadable one.
    const config = loadProjectConfig();
    const enabledTypes = (config?.targets ?? [])
      .filter((t) => !('enabled' in t) || t.enabled)
      .map((t) => t.type);
    if (enabledTypes.includes('claude')) backends.push('claude');
    if (enabledTypes.includes('gemini') || enabledTypes.includes('agy')) backends.push('gemini');
  } catch {
    // Fallback if config loading fails
  }
  return backends.length ? backends : ['claude'];
}

/**
 * Steps 1-10 of installMcpServer, writing nothing: per backend, the file it
 * loads server definitions from, what that file holds, and the entry an
 * install would put there. planMcpInstall answers exactly this, so a caller's
 * plan and the install it confirms can never disagree.
 */
function resolveInstallTargets(options: McpInstallOptions): InstallTarget[] {
  // A LOCAL entry serves this checkout's spec tree, so it needs one. A HOSTED
  // entry serves the instance's tree: a hosted user has no checkout, and the
  // entry is written here without creating anything else.
  if (!options.hostedUrl) assertProjectInitialized();
  if (options.configDir && !options.backend) {
    throw new WaironError('--config-dir requires --backend (claude or gemini), since a config dir is agent-specific.');
  }
  const root = getProjectRoot();
  const served = pluginServedTargetTypes();
  return resolveBackends(options).map((backend) => {
    if (options.configDir) validateConfigDir(options.configDir, backend);
    // An explicit --config-dir implies a global-style install into that dir.
    const useGlobal = !!(options.global || options.configDir);

    // ── Resolve where to write settings ──────────────────────────────────────
    let configBase: string;
    let settingsPath: string;
    if (backend === 'gemini') {
      if (useGlobal) {
        // Global install (opt-in): just the Antigravity home MCP config. We do NOT
        // install a plugin — a plugin named "wairon" collides with the "wairon" MCP
        // server. (Any leftover plugin from older installs is retired by
        // `wairon doctor --fix`, not here — install only installs.)
        configBase = path.join(geminiGlobalDir(options.configDir), 'antigravity-cli');
        settingsPath = path.join(configBase, 'mcp_config.json');
      } else {
        // Project-local Gemini/Antigravity settings — stays within the project.
        configBase = path.join(root, '.gemini');
        settingsPath = path.join(configBase, 'settings.json');
      }
    } else {
      // Claude reads server definitions from .mcp.json (project) or .claude.json (user scope),
      // NOT .claude/settings.json. claudeMcpConfigPath resolves the correct one.
      settingsPath = claudeMcpConfigPath(useGlobal, options.configDir);
      configBase = path.dirname(settingsPath);
    }

    // ── Read existing settings (or start fresh) ───────────────────────────────
    let settings: Record<string, unknown> = {};
    if (files.exists(settingsPath)) {
      try {
        settings = JSON.parse(files.readText(settingsPath)) as Record<string, unknown>;
      } catch {
        logger.warn(`Could not parse ${settingsPath} — starting fresh.`);
      }
    }
    const mcpServers = (settings['mcpServers'] ?? {}) as Record<string, unknown>;

    const isPackaged = typeof (process as any).pkg !== 'undefined';
    const scriptPath = process.argv[1] ? path.resolve(process.argv[1]).replace(/\\/g, '/') : null;
    const useDirectNode = !isPackaged && scriptPath && (scriptPath.endsWith('.js') || scriptPath.endsWith('.ts'));

    // A HOSTED registration points the agent at an INSTANCE rather than at this
    // checkout: the same http endpoint, bearer and project selector the CLI's
    // remote surface uses, so `wairon remote` can read this entry back and the
    // agent and CLI provably work on the same project.
    const desiredEntry: Record<string, unknown> = options.hostedUrl
      ? hostedMcpEntry(options)
      : useGlobal
        ? machineEntry(useDirectNode ? scriptPath : null)
        : projectEntry(root, useDirectNode ? scriptPath : null);

    const existingEntry = mcpServers['wairon'];
    const servedByPlugin = served.length > 0 && pluginServesBackend(backend, served);
    // No --backend named: the plugin provides the server, so a project file's entry is taken out.
    // A file outside the project root (a machine-wide configuration) is never touched this way.
    if (servedByPlugin && !options.backend && !options.hostedUrl && !isOutsideRoot(root, settingsPath)) {
      const { wairon: _removed, ...others } = mcpServers;
      return {
        backend,
        path: settingsPath,
        outsideProject: false,
        ...(existingEntry !== undefined ? { before: existingEntry } : {}),
        after: others,
        upToDate: existingEntry === undefined,
        removes: true,
        configBase,
        settings,
        useGlobal,
      };
    }
    return {
      backend,
      path: settingsPath,
      outsideProject: isOutsideRoot(root, settingsPath),
      ...(existingEntry !== undefined ? { before: existingEntry } : {}),
      after: desiredEntry,
      upToDate: !!existingEntry && JSON.stringify(existingEntry) === JSON.stringify(desiredEntry),
      ...(servedByPlugin && options.backend ? { pluginServedExplicit: true } : {}),
      configBase,
      settings,
      useGlobal,
    };
  });
}

/**
 * The entry of a machine-wide (user-scope) registration: machine-specific by
 * nature, so it names the running CLI by its absolute path when it runs as a
 * script, and stays unpinned — it is shared across projects and scopes per
 * session through MCP roots and the cwd.
 */
function machineEntry(scriptPath: string | null): Record<string, unknown> {
  return scriptPath
    ? { command: 'node', args: [scriptPath, 'mcp', 'serve'], env: {} }
    : { command: 'wairon', args: ['mcp', 'serve'], env: {} };
}

/**
 * The entry of a project-scoped registration (.mcp.json, .gemini/settings.json).
 * That file is committed and shared, so it holds nothing machine-specific: the
 * CLI by a path relative to the project when the running script lives inside it
 * (a checkout of wairon itself), else `wairon` on the PATH. It carries no
 * absolute project pin either: the host starts a project's server in that
 * project, where the server attaches to the cwd's own .wai.
 */
function projectEntry(root: string, scriptPath: string | null): Record<string, unknown> {
  if (scriptPath && !isOutsideRoot(root, scriptPath)) {
    const relative = path.relative(root, scriptPath).replace(/\\/g, '/');
    return { command: 'node', args: [`./${relative}`, 'mcp', 'serve'] };
  }
  return { command: 'wairon', args: ['mcp', 'serve'] };
}

/**
 * planInstall — what runMcpInstall would write for these options, computed the
 * same way and writing nothing: one entry per resolved backend, naming the file,
 * whether it lies outside the project root, and the wairon entry before and
 * after. The plan a caller prints and confirms before an install may touch a
 * machine-wide file.
 */
export function planMcpInstall(options: McpInstallOptions): McpConfigWrite[] {
  return resolveInstallTargets(options).map(({ backend, path: file, outsideProject, before, after, upToDate, removes }) => ({
    backend, path: file, outsideProject, ...(before !== undefined ? { before } : {}), after, upToDate, ...(removes ? { removes } : {}),
  }));
}

export function runMcpInstall(options: McpInstallOptions = {}): void {
  for (const target of resolveInstallTargets(options)) {
    const agentLabel = backendLabel(target);
    if (target.removes) {
      if (target.upToDate) {
        logger.info(`The wairon plugin serves ${agentLabel}: no wairon entry to remove from ${chalk.gray(target.path)}.`);
      } else {
        removeInstallTarget(target);
        logger.success(`Removed the wairon entry for ${agentLabel} from ${chalk.cyan(target.path)}: the wairon plugin provides the server, and both would give the agent every tool twice.`);
      }
      continue;
    }
    if (target.pluginServedExplicit) {
      logger.warn(`The wairon plugin already provides the wairon server for ${agentLabel}: writing this entry too gives the agent every tool twice.`);
    }
    // Self-heal: if an entry already exists but points somewhere else (e.g. a
    // stale path from a moved repo or an earlier machine), rewrite it instead of
    // skipping. Skipping is exactly how a broken `command`/`args` path survives
    // and leaves the agent with no wairon tools.
    if (target.upToDate) {
      logger.info(`wairon MCP server already registered (up to date) for ${agentLabel} in ${chalk.gray(target.path)}.`);
      continue;
    }
    writeInstallTarget(target);
    reportInstalled(target, agentLabel);
  }
}

/**
 * Step 11: write the entry under mcpServers.wairon, every other key kept. A
 * file outside the project root that already exists is first copied beside
 * itself, so a machine-wide configuration is never replaced without its
 * previous value kept.
 */
function writeInstallTarget(target: InstallTarget): void {
  // Re-read just before writing: the agent tool (or another process) may have changed the file
  // since it was planned, and these files are the agent tools', which take no wairon lock.
  const settings = settingsAsTheyStand(target.path) ?? target.settings;
  const mcpServers = (settings['mcpServers'] ?? {}) as Record<string, unknown>;
  mcpServers['wairon'] = target.after;
  settings['mcpServers'] = mcpServers;
  if (!files.exists(target.configBase)) files.ensureDir(target.configBase);
  if (target.outsideProject && files.exists(target.path)) {
    logger.info(`Backed up ${chalk.gray(target.path)} to ${chalk.cyan(backupBeside(target.path))} before replacing it (outside the project root).`);
  }
  // Atomic, and keeps the file's line endings: a committed .mcp.json checked out with CRLF stays CRLF.
  writeFile(target.path, JSON.stringify(settings, null, 2) + '\n');
}

/** Take the wairon entry out of a project file, every other server and key kept; the write is atomic and keeps the file's line endings. */
function removeInstallTarget(target: InstallTarget): void {
  // Re-read just before writing, as a write does: the agent tool may have changed the file since it was planned.
  const settings = settingsAsTheyStand(target.path) ?? target.settings;
  const mcpServers = settings['mcpServers'];
  if (!mcpServers || typeof mcpServers !== 'object' || !('wairon' in (mcpServers as Record<string, unknown>))) return;
  delete (mcpServers as Record<string, unknown>)['wairon'];
  writeFile(target.path, JSON.stringify(settings, null, 2) + '\n');
}

/** The config file's settings as they stand now: empty when it is gone, null when it no longer parses (the planned read then stands). */
function settingsAsTheyStand(file: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = files.readText(file);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Step 12: where it wrote, what the entry points at, and what the agent must do to pick it up. */
/**
 * Who reads the file an install wrote: Antigravity loads only the global
 * mcp_config.json, and the project .gemini/settings.json is the Gemini CLI's.
 */
function backendLabel(target: InstallTarget): string {
  if (target.backend === 'claude') return 'Claude';
  return target.useGlobal ? 'Antigravity' : 'Gemini CLI';
}

function reportInstalled(target: InstallTarget, agentLabel: string): void {
  const wasStale = target.before !== undefined;
  logger.success(`wairon MCP server ${wasStale ? 'updated (was stale)' : 'registered'} for ${agentLabel} in ${chalk.cyan(target.path)}.`);
  logger.blank();
  // A pointer, not a list: a hand-kept list of tool names went stale every
  // time a tool was added (it named 12 of 37). The server lists its own tools.
  logger.info('AI tools using this config get the wairon MCP server: the sdd_* spec-authoring, validation, member and');
  logger.info('rename tools, plus live agent briefs (sdd_get_agent_brief). The full list is in docs/cli.md ("MCP tools"), shipped with the package (node_modules/@wairon/cli/docs/cli.md) and at https://github.com/SYW-Apps/Waffle-AIron/blob/main/docs/cli.md');
  logger.blank();
  const restartApp = target.backend === 'claude' ? 'claude' : target.useGlobal ? 'Antigravity CLI (agy)' : 'Gemini CLI';
  logger.info(`Restart ${chalk.bold(restartApp)} (or reload MCP servers) to activate.`);

  // A project-scoped .mcp.json server needs a one-time trust approval the next
  // time Claude launches in this project (it shows as "⏸ Pending approval").
  if (target.backend === 'claude' && !target.useGlobal) {
    logger.warn('Claude shows project .mcp.json servers as "⏸ Pending approval" — approve wairon once on next launch (or run `claude` and accept the trust prompt).');
  }

  // A hosted entry carries the bearer. A project-scoped file is usually
  // committed, so say plainly that this one must not be.
  if (target.after['type'] === 'http' && !target.useGlobal) {
    logger.warn(`${target.path} now holds your hosted credential: keep it out of version control (add it to .gitignore), or install with --global instead.`);
  }

  // Antigravity loads MCP from its global mcp_config.json, NOT the project's
  // .gemini/settings.json — so a project-local install won't surface tools there.
  if (target.backend === 'gemini' && !target.useGlobal) {
    logger.warn('Note: Antigravity (agy) reads MCP servers from its global ~/.gemini/antigravity-cli/mcp_config.json, not this project file.');
    logger.warn('If the agent cannot see the sdd_* tools, run: ' + chalk.bold('wairon mcp install --backend gemini --global'));
  }
  logger.blank();
}

// ---------------------------------------------------------------------------
// wairon mcp status  — show whether the MCP server is configured
// ---------------------------------------------------------------------------

export function runMcpStatus(): void {
  assertProjectInitialized();

  const projectConfig = loadProjectConfig();
  if (!projectConfig) throw new ProjectNotInitializedError();
  const claudeProject = claudeMcpConfigPath(false);
  const claudeGlobal  = claudeMcpConfigPath(true);
  const geminiProject = path.join(getProjectRoot(), '.gemini', 'settings.json');
  const geminiGlobal  = path.join(geminiGlobalDir(), 'antigravity-cli', 'mcp_config.json');

  logger.blank();
  logger.info(`${chalk.bold('wairon MCP Server')}`);
  logger.blank();

  const checks = [
    { label: 'Claude (project)', filePath: claudeProject, fallbackName: '.mcp.json' },
    { label: 'Claude (user/global)', filePath: claudeGlobal, fallbackName: '.claude.json' },
    { label: 'Antigravity (project)', filePath: geminiProject, fallbackName: 'settings.json' },
    { label: 'Antigravity (global)', filePath: geminiGlobal, fallbackName: 'mcp_config.json' },
  ];

  for (const { label, filePath, fallbackName } of checks) {
    if (!files.exists(filePath)) {
      console.log(`  ${label}: ${chalk.gray(`${fallbackName} not found`)}`);
      continue;
    }
    try {
      const s = JSON.parse(files.readText(filePath)) as Record<string, unknown>;
      const registered = !!(s['mcpServers'] as Record<string, unknown> | undefined)?.['wairon'];
      const mark = registered ? chalk.green('✓ registered') : chalk.gray('not registered');
      console.log(`  ${label}: ${mark}  ${chalk.gray(filePath)}`);
    } catch {
      console.log(`  ${label}: ${chalk.red('parse error')}  ${chalk.gray(filePath)}`);
    }
  }

  logger.blank();
  logger.info(`Project: ${chalk.bold(projectConfig.name)}`);
  logger.blank();
  logger.info(`To register for Claude: ${chalk.bold('wairon mcp install --backend claude')}`);
  logger.info(`To register for Antigravity (agy): ${chalk.bold('wairon mcp install --backend gemini')}`);
  logger.info(`To start manually: ${chalk.bold('wairon mcp serve')}`);
  logger.blank();

  // Also show wai dir location so user knows where context comes from
  const mcpDir = aiDir('mcp');
  if (files.exists(mcpDir)) {
    logger.info(`MCP state dir: ${chalk.gray(mcpDir)}`);
  }
}

/**
 * The instance's base URL as given, without trailing slashes or the data
 * plane's own /mcp: the server prints its data plane as <base>/mcp, and an
 * operator who pastes that must not get <base>/mcp/mcp.
 */
function hostedBaseUrl(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/mcp$/i, '');
}

/**
 * The hosted (http) MCP entry: the instance's /mcp endpoint plus the headers the
 * data plane reads — the bearer it authenticates, and the project it binds. The
 * token comes from the flag, else the machine's stored credential for that
 * instance, so `wairon login` once is enough to wire an agent.
 */
function hostedMcpEntry(options: McpInstallOptions): Record<string, unknown> {
  const base = hostedBaseUrl(options.hostedUrl!);
  // The credential is RESOLVED BY THE CALLER, never read here: this adapter's
  // job is the config file, and reaching into the credential store would make
  // it depend on state it has no business knowing about.
  const token = (options.hostedToken ?? '').trim();
  if (!token) {
    throw new WaironError(
      `No credential for ${base}. Run \`wairon login ${base}\` first, or pass --token.`,
    );
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (options.hostedProject) headers['X-Wairon-Project'] = options.hostedProject;
  return { type: 'http', url: `${base}/mcp`, headers };
}

/** Where a legacy global Antigravity plugin would sit, under the same gemini home a global install writes into. */
function legacyPluginDir(): string {
  return path.join(geminiGlobalDir(), 'config', 'plugins', 'wairon');
}

/**
 * The legacy global Antigravity plugin (`<gemini home>/config/plugins/wairon`),
 * or null when there is none. A plugin named "wairon" collides with the
 * "wairon" MCP server in Antigravity ("server wairon is not allowed in this
 * context"); we no longer install one, and `wairon doctor --fix` retires it.
 */
export function findLegacyPlugin(): string | null {
  const dir = legacyPluginDir();
  // Only the layout wairon once installed: one skills/wairon/SKILL.md and no plugin manifest.
  // The wairon plugin installed into Antigravity today carries a plugin.json and is never reported.
  if (!files.exists(dir)) return null;
  const legacy = files.exists(path.join(dir, 'skills', 'wairon', 'SKILL.md')) && !files.exists(path.join(dir, 'plugin.json'));
  return legacy ? dir : null;
}

/**
 * Retire the legacy plugin WITHOUT deleting it: move it out of the plugins
 * directory (where it would still load) to
 * `<gemini home>/config/wairon-plugin.wairon-backup-<timestamp>`, and answer
 * that path; null when there was none, or when the move failed (warned).
 */
export function retireLegacyPlugin(): string | null {
  const dir = findLegacyPlugin();
  if (!dir) return null;
  const backup = path.join(path.dirname(path.dirname(dir)), `wairon-plugin.wairon-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  try {
    files.rename(dir, backup);
    logger.info(`Moved the legacy global Antigravity plugin ${chalk.gray(dir)} aside to ${chalk.cyan(backup)} (it collides with the wairon MCP server).`);
    return backup;
  } catch (e) {
    logger.warn(`Could not move the legacy wairon Antigravity plugin aside: ${String(e)}`);
    return null;
  }
}
