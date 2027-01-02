import { files } from '../io/index.js';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import {
  ensureDir,
  writeFile,
  fromProjectRoot,
  findSystemRoot,
  getProjectRootOverride,
  setProjectRoot,
  pathExists,
  ignoreWriteLock as ignoreWriteLockAt,
} from '../utils/fs.js';
import { writeYamlFile } from '../utils/yaml.js';
import { AI_PATHS } from '../config/paths.js';
import {
  createProjectConfig,
  projectConfigExists,
  loadSystemSpec,
  loadProjectConfig,
  createMember,
  defaultPackSelections,
  ensureProjectInitialized,
  // Through the core adapter, never ../utils/ai-guide.js: writing a tool's
  // configuration file is sdd_core work, and init is an sdd_cli command.
  globalGuideFilePath,
  localGuideFilePath,
  injectGuide,
  writeRootGuideDelegator,
  syncContextFiles,
} from './adapters/core.js';
import { exportSddSkills } from './adapters/skills.js';
import { reportPluginSkills } from './skills.js';
import { reportMemberPacks } from './subsystem.js';
import type { MemberCreation } from '../core/index.js';
import { defaultTargetConfig } from '../config/defaults.js';
import { ProjectConfig, TargetConfig, activeTargetTypes, pluginTargetTypes, declaredMembers, effectiveProjectId } from '../models/project.js';
import { detectPlugin } from './agent-plugins.js';

// ---------------------------------------------------------------------------
// init command
// ---------------------------------------------------------------------------

interface InitOptions {
  yes?: boolean;
  /** Target types whose tool has the wairon plugin installed: recorded via: plugin without asking the tool. */
  plugin?: string[];
}

/** The built-in targets whose tool has a wairon plugin. */
const PLUGIN_TOOLS = ['claude', 'codex', 'cursor', 'agy', 'gemini'];

/**
 * Step 18 and the --plugin part of step 20: mark each chosen target `via: plugin` when --plugin named it
 * or its tool's own plugin listing says the wairon plugin is enabled (and say which said so). A tool
 * that answers absent or unknown leaves the target served by the project. --plugin naming a tool that
 * is not a chosen target, or one with no plugin, is refused before anything is written.
 */
function recordPluginTargets(targets: TargetConfig[], named: string[] | undefined): TargetConfig[] {
  const wanted = (named ?? []).map((n) => n.trim().toLowerCase()).filter((n) => n !== '');
  for (const name of wanted) {
    if (!PLUGIN_TOOLS.includes(name)) {
      throw new WaironError(`--plugin ${name}: that tool has no wairon plugin (the tools with one: ${PLUGIN_TOOLS.join(', ')}).`);
    }
    if (!targets.some((t) => t.type === name)) {
      throw new WaironError(`--plugin ${name}: ${name} is not one of the chosen targets (${targets.map((t) => t.type).join(', ')}).`);
    }
  }
  return targets.map((t) => {
    if (!PLUGIN_TOOLS.includes(t.type)) return t;
    if (wanted.includes(t.type)) {
      logger.info(`${t.type}: recorded as served by the wairon plugin (named with --plugin).`);
      return { ...t, via: 'plugin' } as TargetConfig;
    }
    if (detectPlugin(t.type) === 'enabled') {
      logger.info(`${t.type}: ${t.type === 'codex' ? 'codex plugin list' : 'claude plugin list'} shows the wairon plugin enabled, so the target is recorded as served by the plugin (via: plugin).`);
      return { ...t, via: 'plugin' } as TargetConfig;
    }
    return t;
  });
}

interface AiGuidePlan {
  claudeGlobal: boolean;
  claudeLocal: boolean;
  geminiGlobal: boolean;
  geminiLocal: boolean;
}

export async function runInit(options: InitOptions = {}): Promise<void> {
  logger.header('wairon init');

  const cwd = process.cwd();
  const ancestorRoot = findSystemRoot(cwd);

  // Case (b): this very directory is already an initialized wairon project.
  if (ancestorRoot && path.resolve(ancestorRoot) === path.resolve(cwd)) {
    logger.info('Project already initialized.');
    logger.info('Design your spec tree with the SDD architect skill, validate it, then run `wairon lock` to approve it.');
    return;
  }

  // --plugin naming a tool that has no wairon plugin is refused before anything is asked or written.
  for (const name of options.plugin ?? []) {
    if (!PLUGIN_TOOLS.includes(name.trim().toLowerCase())) recordPluginTargets([], [name]);
  }

  // Every path below asks questions unless --yes. Without a terminal to ask
  // them on, inquirer died with an ERR_USE_AFTER_CLOSE stack trace; say what
  // to do instead, before anything is written.
  if (!options.yes && !process.stdin.isTTY) {
    throw new WaironError(
      'Non-interactive shell: `wairon init` asks questions and there is no terminal to ask them on. '
        + 'Re-run with --yes (-y) to use the defaults (project name from the directory, profile backend, '
        + 'target claude). Nothing was written.',
    );
  }

  // Case (c): a parent project binds this folder (the binding rule: inside the
  // same repository, or across it only where the parent declares it). A
  // project.yaml outside this folder is never edited without a question:
  // --yes refuses with the exact commands, a terminal asks.
  if (ancestorRoot) {
    if (options.yes) throw new WaironError(boundByParentMessage(ancestorRoot, cwd));
    await runInitAsMember(ancestorRoot, cwd, options);
    return;
  }

  // Case (a): no ancestor project → bootstrap a fresh standalone project.
  if (options.yes) {
    await runInitNonInteractive(options);
    return;
  }

  await runInitInteractive(options);
}

// ---------------------------------------------------------------------------
// Member branch: cwd is a subdirectory of an existing project
// ---------------------------------------------------------------------------

/** A directory name as a member alias: lowercased, every character outside [a-z0-9-_] made a hyphen. */
function memberAliasOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'member';
}

/** The two ways out of a folder a parent project binds: become its member, or become an independent repository. */
function boundByParentCommands(parentRoot: string, cwd: string): string[] {
  const relPath = (path.relative(parentRoot, cwd) || '.').split(path.sep).join('/');
  const alias = memberAliasOf(path.basename(cwd));
  return [
    `make it a member project of that parent: cd "${parentRoot}" && wairon member add ${alias} ${relPath} --project`,
    'or start an independent project here: make this folder its own repository (`git init`), then re-run `wairon init`',
  ];
}

/** Step 6: the refusal under --yes — the project and root that bind this folder, and the exact commands. */
function boundByParentMessage(parentRoot: string, cwd: string): string {
  const [member, independent] = boundByParentCommands(parentRoot, cwd);
  return `This folder is bound by the wairon project at ${parentRoot}, and --yes cannot answer whether it should join it — `
    + 'init never edits a project.yaml outside this folder without asking. Nothing was written. To '
    + `${member}; ${independent}.`;
}

async function runInitAsMember(
  parentRoot: string,
  cwd: string,
  options: InitOptions,
): Promise<void> {
  const relPath = (path.relative(parentRoot, cwd) || '.').split(path.sep).join('/');
  const defaultAlias = memberAliasOf(path.basename(cwd));

  logger.info(`Detected a parent wairon project at ${parentRoot} — it binds this folder.`);
  logger.info(`This directory ("${relPath}") is not yet a wairon project.`);

  // Steps 7-9: ask (yes edits the parent's project.yaml, outside this folder),
  // and stop without changes when declined.
  if (!options.yes) {
    const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
      {
        type: 'confirm',
        name: 'proceed',
        message: `Create "${relPath}" as a member project of the parent project? (edits ${path.join(parentRoot, '.wai', 'project.yaml')})`,
        default: false,
      },
    ]);
    if (!proceed) {
      logger.info('Cancelled — no changes made.');
      for (const line of boundByParentCommands(parentRoot, cwd)) logger.info(`To ${line}.`);
      return;
    }
  }

  let alias = defaultAlias;
  if (!options.yes) {
    const { id } = await inquirer.prompt<{ id: string }>([
      {
        type: 'input',
        name: 'id',
        message: 'Member alias (also its project id):',
        default: defaultAlias,
      },
    ]);
    alias = memberAliasOf(id?.trim() || defaultAlias);
  }

  // Everything below runs against the PARENT root: the member is declared
  // there, and this directory is scaffolded as its project.
  const prevOverride = getProjectRootOverride();
  setProjectRoot(parentRoot);
  let creation: MemberCreation;
  try {
    // Step 10: the parent's system spec; a parent without one is refused.
    const system = loadSystemSpec();
    if (!system) {
      throw new WaironError(`Parent project at ${parentRoot} has no system spec.`);
    }
    // Step 11: the members the parent already declares — a re-run finds this
    // directory under the alias it was declared with.
    const config = loadProjectConfig();
    const declared = config ? declaredMembers(config).find((m) => m.path === relPath) : undefined;
    // Step 12: the member — its alias and its path from the parent root.
    if (declared) alias = declared.alias;
    // Step 13: scaffold this directory's project and declare it in the
    // parent's `members`; no L1 spec is written into the parent.
    creation = createMember(alias, relPath, undefined, 'project');
  } finally {
    setProjectRoot(prevOverride);
  }

  // Step 14: the member was created.
  logger.success(`Created "${relPath}" as the member "${alias}" of the parent project.`);
  logger.info(`Declared it in the parent's project.yaml \`members\` and scaffolded this directory as its project (id "${alias}").`);
  // What scaffolding applied: the parent's required packs, the projectType, and
  // each requirement nothing installed satisfies — as `wairon member add` states it.
  reportMemberPacks(creation);
  logger.info(`Design it from here, and export what the parent consumes from its L0; the parent references it as ${alias}::<name>.`);
}

// ---------------------------------------------------------------------------
// Non-interactive (--yes) path: sensible defaults, no prompts
// ---------------------------------------------------------------------------

/**
 * The name a new project defaults to: the one the folder's own manifest
 * already gives it — package.json's `name` (its npm scope dropped), else
 * Cargo.toml's `[package] name` — and the folder's name when it has none.
 */
function defaultProjectNameAt(cwd: string): string {
  try {
    const pkg = JSON.parse(files.readText(path.join(cwd, 'package.json'))) as { name?: unknown };
    if (typeof pkg.name === 'string' && pkg.name.trim() !== '') return pkg.name.trim().replace(/^@[^/]+\//, '');
  } catch { /* no package.json, or not JSON */ }
  try {
    const cargo = files.readText(path.join(cwd, 'Cargo.toml'));
    const section = cargo.split(/^\[/m).find((s) => s.startsWith('package]'));
    const name = section?.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    if (name) return name;
  } catch { /* no Cargo.toml */ }
  return path.basename(cwd);
}

async function runInitNonInteractive(options: InitOptions): Promise<void> {
  const cwd = process.cwd();
  const projectName = defaultProjectNameAt(cwd);
  const now = new Date().toISOString();

  // Claude only: a tool nobody chose gets no files. Another target is one
  // `wairon init` question (interactive) or a project.yaml `targets` entry away.
  const targets: TargetConfig[] = recordPluginTargets([defaultTargetConfig('claude')], options.plugin);
  const projectConfig = buildProjectConfig(projectName, targets, now, 'backend');

  const guidePlan: AiGuidePlan = {
    claudeGlobal: false,
    claudeLocal: true,
    geminiGlobal: false,
    geminiLocal: false,
  };

  await executeInit(
    projectName,
    projectConfig,
    guidePlan,
  );

  logger.success(`Project "${projectName}" initialized (non-interactive).`);
  logger.info('Run `wairon status` to view your spec dashboard, or edit `.wai/phased_design.md` to begin designing.');
}

// ---------------------------------------------------------------------------
// Interactive path
// ---------------------------------------------------------------------------

async function runInitInteractive(options: InitOptions): Promise<void> {
  const cwd = process.cwd();
  const defaultProjectName = defaultProjectNameAt(cwd);

  // ------------------------------------------------------------------
  // Phase 1 — Project name
  // ------------------------------------------------------------------

  const { projectName } = await inquirer.prompt<{ projectName: string }>([
    {
      type: 'input',
      name: 'projectName',
      message: 'Project name:',
      default: defaultProjectName,
    },
  ]);

  // ------------------------------------------------------------------
  // Phase 1b — Project Type
  // ------------------------------------------------------------------

  const { projectType } = await inquirer.prompt<{ projectType: 'backend' | 'frontend-reactive' | 'frontend-controller' | 'lowlevel-os' | 'game-ecs' | 'realtime-embedded' | 'plc-cyclic' | 'fullstack' }>([
    {
      type: 'select',
      name: 'projectType',
      message: 'Project type / architecture profile:',
      choices: [
        { name: 'Backend-only (standard DDD backend/services)', value: 'backend' },
        { name: 'Frontend Reactive (React, Vue 3, Svelte, SolidJS)', value: 'frontend-reactive' },
        { name: 'Frontend Controller (Angular, Flutter, Mobile/Native)', value: 'frontend-controller' },
        { name: 'Low-Level OS (processes, devices, schedulers — no profile-specific rules yet)', value: 'lowlevel-os' },
        { name: 'Game ECS (Entity-Component-System simulation — no profile-specific rules yet)', value: 'game-ecs' },
        { name: 'Real-Time Embedded (control loops, sensors, actuators — no profile-specific rules yet)', value: 'realtime-embedded' },
        { name: 'PLC Cyclic (IEC 61131-3 Structured Text, scan loops)', value: 'plc-cyclic' },
        { name: 'Fullstack / Monorepo (supports custom profile per subsystem)', value: 'fullstack' },
      ],
      default: 'backend',
    },
  ]);

  // ------------------------------------------------------------------
  // Phase 2 — Targets selection
  // ------------------------------------------------------------------

  const { targetTypes, customPath, customLabel } = await inquirer.prompt<{
    targetTypes: ('claude' | 'gemini' | 'agy' | 'cursor' | 'copilot' | 'codex' | 'custom')[];
    customPath: string;
    customLabel: string;
  }>([
    {
      type: 'checkbox',
      name: 'targetTypes',
      message: 'Which AI coding tools will you use? (Space to select · Enter to confirm)',
      choices: [
        { name: 'Claude Code           (.claude/agents/)', value: 'claude', checked: true },
        { name: 'Antigravity CLI (agy) (.gemini/agents/)', value: 'agy', checked: true },
        { name: 'Cursor Rules          (.cursor/rules/)', value: 'cursor' },
        { name: 'GitHub Copilot        (.github/prompts/)', value: 'copilot' },
        { name: 'Codex CLI             (.codex/agents/)',  value: 'codex' },
        { name: 'Gemini CLI (Legacy)   (.gemini/agents/)', value: 'gemini' },
        { name: 'Custom path           (any other tool)',  value: 'custom' },
      ],
    },
    {
      type: 'input',
      name: 'customPath',
      message: 'Custom agents output directory (relative to project root):',
      default: '.ai-agents',
      when: (ans) => ans.targetTypes?.includes('custom') ?? false,
    },
    {
      type: 'input',
      name: 'customLabel',
      message: 'Label for this custom target (e.g. "Cursor"):',
      default: 'Custom',
      when: (ans) => ans.targetTypes?.includes('custom') ?? false,
    },
  ]);

  const targets: TargetConfig[] = [];
  for (const t of targetTypes) {
    if (t !== 'custom') {
      targets.push(defaultTargetConfig(t));
    } else if (customPath) {
      targets.push({ type: 'custom', label: customLabel ?? 'Custom', outputDir: customPath, enabled: true });
    }
  }

  if (targets.length === 0) {
    targets.push(defaultTargetConfig('claude'));
    logger.warn('No targets selected — defaulting to Claude Code.');
  }
  // Which chosen tools have the wairon plugin: named with --plugin, or reported by the tool's own listing.
  const plannedTargets = recordPluginTargets(targets, options.plugin);
  targets.splice(0, targets.length, ...plannedTargets);

  // ------------------------------------------------------------------
  // Phase 3 — Guide scopes (Determined automatically to reduce prompts)
  // ------------------------------------------------------------------
  const guidePlan: AiGuidePlan = {
    claudeGlobal: false,
    claudeLocal: false,
    geminiGlobal: false,
    geminiLocal: false,
  };

  const selectedTypes = targets.map((t) => t.type);

  if (selectedTypes.includes('claude')) {
    guidePlan.claudeLocal = true;
  }
  if (selectedTypes.includes('gemini') || selectedTypes.includes('agy')) {
    guidePlan.geminiLocal = true;
  }

  // ------------------------------------------------------------------
  // Phase 4 — Confirmation summary
  // ------------------------------------------------------------------

  logger.blank();
  logger.header('Init summary');
  logger.blank();
  console.log(`  ${chalk.bold('Project:')}  ${projectName}`);
  console.log(`  ${chalk.bold('Profile:')}  ${projectType}`);
  console.log(`  ${chalk.bold('Targets:')}  ${targets.map((t) => t.type).join(', ')}`);
  console.log(`  ${chalk.bold('Guide:')}    Auto-inject local AI rules card (${selectedTypes.filter(t => ['claude', 'gemini', 'agy'].includes(t)).join(', ') || 'none'})`);
  logger.blank();

  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
    {
      type: 'confirm',
      name: 'confirmed',
      message: 'Proceed with initialization?',
      default: true,
    },
  ]);

  if (!confirmed) {
    logger.info('Cancelled.');
    return;
  }

  // ------------------------------------------------------------------
  // Phase 5 — Execute
  // ------------------------------------------------------------------

  const now = new Date().toISOString();
  const projectConfig = buildProjectConfig(projectName, targets, now, projectType);

  await executeInit(
    projectName,
    projectConfig,
    guidePlan,
  );
}

// ---------------------------------------------------------------------------
// Execution — creates all files after confirmation
// ---------------------------------------------------------------------------

/**
 * Write wairon's block of one target's repository-root pointer file and say
 * what happened: a new file created, or the block written into the user's own
 * file with every line of theirs kept (ai_tool_guide.writeDelegator never
 * deletes text a person wrote there).
 */
function rootPointer(projectRoot: string, target: string, file: string, what: string): void {
  const existed = pathExists(path.join(projectRoot, file));
  writeRootGuideDelegator(projectRoot, target);
  logger.success(existed
    ? `Wrote wairon's block into the existing root ${file} (${what}) — your own text in it is kept as it was`
    : `Created root ${file} ${what}`);
}

async function executeInit(
  projectName: string,
  projectConfig: ProjectConfig,
  guidePlan: AiGuidePlan,
): Promise<void> {
  const projectRoot = fromProjectRoot();
  const cwd = process.cwd();

  logger.blank();
  logger.info('Creating .wai/ project structure...');

  // Directories
  ensureDir(AI_PATHS.root());
  ensureDir(AI_PATHS.templatesDir());
  ensureDir(AI_PATHS.rulesDir());
  ensureDir(AI_PATHS.docsDir());
  ensureDir(AI_PATHS.generatedDir());
  // The spec tree's write lock (.wai/.spec-write.lock) is a file of the moment,
  // never of the design: ignored by .wai's own .gitignore, so a team that
  // commits .wai/ wholesale never commits one a crashed session left behind.
  ignoreWriteLock();

  // Complete only what is missing. runInit's early return looks for the spec
  // tree, so a half-finished init reaches here with its configuration in place;
  // that configuration is kept exactly as it is.
  const hadConfig = projectConfigExists();
  if (!hadConfig) {
    // A NEW configuration seeds the store packs that declare `applyByDefault`, and
    // records the machine-wide decision explicitly. This is what a machine-wide
    // install should mean: a default for projects created from now on, written
    // where it is visible in review and removable — not retroactive authority over
    // projects that never mentioned it. A kept configuration reads no packs.
    createProjectConfig({
      ...projectConfig,
      extensions: {
        packs: defaultPackSelections(),
        useGlobalPacks: false,
      },
    });
  } else {
    logger.info('Kept the existing .wai/project.yaml.');
  }

  // No agent file is written here: agents are live briefs resolved from the spec
  // tree at read time, and `wairon generate` writes agent files only when
  // rules.materializeAgentFiles is on.
  const targetTypes = activeTargetTypes(projectConfig);

  // Starter docs + rules
  writeStarterDocs(projectName);
  writeStarterRules();
  writeStarterDesignGuide(projectName);
  writeStarterProjectContext(projectName);

  // Inject AI guides
  if (guidePlan.claudeGlobal) {
    const p = globalGuideFilePath('claude')!;
    injectGuide(p, 'global');
    logger.success(`Injected wairon guide into ${p}`);
  }
  if (guidePlan.claudeLocal) {
    const p = localGuideFilePath(projectRoot, 'claude')!;
    injectGuide(p, 'local');
    logger.success(`Injected wairon guide into ${path.relative(cwd, p)}`);
    rootPointer(projectRoot, 'claude', 'CLAUDE.md', 'pointing to .claude/CLAUDE.md');
  }
  if (guidePlan.geminiGlobal) {
    const p = globalGuideFilePath('gemini')!;
    injectGuide(p, 'global');
    logger.success(`Injected wairon guide into ${p}`);
  }
  if (guidePlan.geminiLocal) {
    const p = localGuideFilePath(projectRoot, 'gemini')!;
    injectGuide(p, 'local');
    logger.success(`Injected wairon guide into ${path.relative(cwd, p)}`);
    rootPointer(projectRoot, 'gemini', 'GEMINI.md', 'carrying the wairon guide');
  }

  // Root instructions/rules for other targets if active
  if (targetTypes.includes('cursor')) {
    rootPointer(projectRoot, 'cursor', '.cursorrules', 'pointing to .cursor/rules/');
  }
  if (targetTypes.includes('copilot')) {
    rootPointer(projectRoot, 'copilot', '.github/copilot-instructions.md', 'pointing to .github/prompts/');
  }
  if (targetTypes.includes('codex')) {
    rootPointer(projectRoot, 'codex', '.codexrules', 'pointing to .codex/agents/');
  }

  // A target the wairon plugin serves gets no project MCP entry: the plugin provides the server.
  const servedByPlugin = pluginTargetTypes(projectConfig);
  if (servedByPlugin.length > 0) {
    logger.info(`The wairon plugin provides the MCP server and the built-in skills for: ${servedByPlugin.join(', ')} — none is written into the project for them.`);
    try {
      const { runMcpInstall, planMcpInstall } = require('./mcp.js') as typeof import('./mcp.js');
      // No backend named: a plugin-served backend's project file loses a wairon entry it holds.
      if (planMcpInstall({ global: false }).some((w) => w.removes && !w.upToDate)) runMcpInstall({ global: false });
    } catch (err) {
      logger.warn(`Could not take the wairon MCP entry out of the project for the plugin-served tools: ${err}`);
    }
  }

  // Register MCP server locally for Claude Code target
  if (targetTypes.includes('claude') && !servedByPlugin.includes('claude')) {
    try {
      const { runMcpInstall } = require('./mcp.js') as typeof import('./mcp.js');
      runMcpInstall({ global: false, backend: 'claude' });
    } catch (err) {
      logger.warn(`Failed to automatically register MCP server for Claude: ${err}`);
    }
  }

  // Register only what a selected tool reads. The project .gemini/settings.json
  // is the Gemini CLI's; Antigravity (agy) reads MCP servers ONLY from its
  // machine-wide mcp_config.json, which init never writes (global registration
  // is opt-in) — so for an agy target, say how to register instead of writing a
  // project file it ignores and then warning that it is ignored.
  const geminiTypes = targetTypes.filter((t) => t === 'gemini' || t === 'agy');
  const geminiServed = geminiTypes.length > 0 && geminiTypes.every((t) => servedByPlugin.includes(t));
  if (geminiServed) {
    // The plugin provides the server for every Gemini-backend target.
  } else if (targetTypes.includes('gemini')) {
    try {
      const { runMcpInstall } = require('./mcp.js') as typeof import('./mcp.js');
      runMcpInstall({ backend: 'gemini', global: false });
    } catch (err) {
      logger.warn(`Failed to automatically register MCP server for the Gemini CLI: ${err}`);
    }
  } else if (targetTypes.includes('agy')) {
    logger.info(
      'Antigravity (agy) reads MCP servers only from its machine-wide ~/.gemini/antigravity-cli/mcp_config.json, '
        + `which init does not write. To give it the wairon tools: ${chalk.bold('wairon mcp install --backend gemini --global')}`,
    );
  }

  // Seed the context directory with auto-generated files (domains.md + wairon-guide.md)
  syncContextFiles();
  logger.verbose('Context files seeded in .wai/context/');

  // Bootstrap the L0 system spec through core — completing only what is missing,
  // the same bootstrap every chained subproject gets — then export the SDD skills
  // for this init's targets.
  try {
    ensureProjectInitialized(projectName);
    const skillsResult = exportSddSkills(targetTypes);
    reportPluginSkills(skillsResult);
    logger.success(`Bootstrapped SDD spec system and installed SDD skills into ${skillsResult.destinations.length} target(s).`);
  } catch (err) {
    logger.warn(`Failed to bootstrap SDD Specs: ${String(err)}`);
  }

  // Done
  logger.blank();
  logger.success(`Project "${projectName}" initialized.`);
  logger.blank();
  logger.info('What was created:');
  logger.info('  .wai/               — source of truth for agent topology');
  if (!hadConfig) logger.info('  .wai/project.yaml   — project config');
  logger.info('  .wai/phased_design.md — spec kit alternative design workbook');
  logger.info('  .wai/specs/         — SDD spec tree (L0 .index.yaml bootstrapped)');
  logger.info('  .wai/context/       — shared context directory (domains.md, wairon-guide.md)');
  logger.info('  .wai/.gitignore     — keeps the spec write lock (.spec-write.lock*) out of git');
  if (hadConfig) logger.info('Kept .wai/project.yaml as it was (not recreated).');
  logger.blank();
  logger.info('Next steps:');
  logger.info('  Edit .wai/context/project.md — describe the project concept and stack details for the AI');
  logger.info('  Design your spec tree with the SDD architect skill or the wairon MCP sdd_* tools');
  logger.info('  wairon status               — view the spec tree, its authoring readiness and approval state');
  logger.info('  wairon validate             — check the spec tree & component boundaries');
  logger.info('  wairon lock                 — approve the validated design (commit .wai/lock.json); `wairon lock-check` gates CI on it');
  logger.blank();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The id a new project starts with: its name slugified, or — when the id
 * grammar refuses that slug (a Windows device name, the reserved `super`) or
 * the name yields none — the slug with `-project` appended (`project` for an
 * empty one), with one line saying why the name was not usable as it is.
 */
export function initialProjectId(name: string): string {
  const id = effectiveProjectId({ name });
  if (id !== null) return id;
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '').slice(0, 48);
  const fallback = effectiveProjectId({ name: slug ? `${slug}-project` : 'project' }) ?? 'project';
  logger.warn(`The name "${name}" gives no usable project id (${slug ? `"${slug}" is a name the id grammar refuses — a device name or a reserved word` : 'it holds no letter or digit'}), so the project id is "${fallback}". Change it with \`wairon project rename <id>\` before anything else consumes it.`);
  return fallback;
}

/** Compose a new project's configuration. Its pack selections are seeded only
 *  when the configuration is actually created (see executeInit). */
function buildProjectConfig(
  name: string,
  targets: TargetConfig[],
  now: string,
  projectType: 'backend' | 'frontend-reactive' | 'frontend-controller' | 'lowlevel-os' | 'game-ecs' | 'realtime-embedded' | 'plc-cyclic' | 'fullstack',
): ProjectConfig {
  // The project's id is its name slugified; a slug the id grammar refuses (a
  // device name such as con, the reserved `super`, nothing at all) takes
  // `-project`, said once, so a new project never starts without an id.
  const id = initialProjectId(name);
  return {
    schemaVersion: '1.0.0',
    id,
    name,
    projectType,
    targets,
    // New projects start with budgets off — the same output a project got
    // before execution budgets existed. Opt in with `execution.tier`.
    execution: { tier: 'off', overrides: {} },
    rules: {
      noOverlappingOwnership: true,
      requireOwnedPaths: true,
      metaAgentTags: ['meta', 'guardian', 'architect'],
      enforceReproducibility: true,
      // Off by default: `init` (and every default `generate`) writes NO
      // agent files — agents are served as live briefs, and files are the
      // opt-in materialized view of the same briefs.
      materializeAgentFiles: false,
      sddRuleSeverity: {},
    },
    paths: {
      specsDir: '.wai/specs',
    },
    // The built-in practice every project starts with, written out so the default is
    // visible configuration: remove it, or drop it per scope with `!yagni-by-phase`.
    practices: { use: ['yagni-by-phase'] },
    createdAt: now,
    updatedAt: now,
  };
}

function writeStarterDocs(projectName: string): void {
  const content = `# ${projectName} — Agent Topology Notes

This directory contains project-specific notes about the agent topology.

## Overview

Describe the overall agent strategy for this project here. See also [.wai/phased_design.md](../phased_design.md) for the active system design log.

## Agents

Agents are live briefs resolved from the spec tree (\`.wai/specs/\`) whenever they are needed — an AI tool fetches one through the \`sdd_get_agent_brief\` MCP tool, and \`wairon list\` shows the current topology. \`wairon generate\` writes agent files only when \`rules.materializeAgentFiles\` is on in \`.wai/project.yaml\`.

## Decisions

Document topology decisions and the reasoning behind them here.
`;
  writeFile(AI_PATHS.docsDir() + '/topology.md', content);
}

function writeStarterRules(): void {
  const rules = {
    version: '1.0.0',
    notes: [
      'Prefer existing agents before creating new ones.',
      'Only create a new agent when a durable architectural boundary exists.',
      'Every non-meta agent must have at least one owned path.',
      'Generated outputs must be reproducible from the registry.',
      'Avoid overlapping primary ownership between agents.',
    ],
  };
  writeYamlFile(AI_PATHS.rulesDir() + '/topology.yaml', rules);
}

function writeStarterDesignGuide(projectName: string): void {
  const content = `# SDD Phased Design Blueprint & Quest Log

This document serves as your living system-design workbook and project-level guide for AI Spec-Driven Development (SDD) in **${projectName}**. 
It aligns developer intent with structured, verified specifications under the \`wairon\` framework.

---

## Stage 1: The Constitution (Guardrails & Rules)

Define the non-negotiable architectural guardrails here. The AI agent must follow these constraints.

*   [ ] **Primary Language & Runtime:** Node.js (TypeScript) / Python / etc.
*   [ ] **Architectural Style:** Clean Architecture / Hexagonal / Domain-Driven Design (DDD).
*   [ ] **Data Persistence Rules:** E.g. No raw SQL in controllers; held state lives in a data component — a \`Store\` by default, or a \`Repository\` (owning its \`Store\`, \`Index\`es and \`Query\`s) once lookups or a backend are worth keeping private behind one facade.
*   [ ] **Stereotype Dependencies** (enforced by \`sdd_validate_tree\`):
    *   Only \`Portal\` components accept external traffic; a gateway is a \`Portal\` with the \`gateway\` variant.
    *   A \`Portal\` never depends on a \`Store\`, \`Registry\` or \`Adapter\`: its reads and writes go through an \`Orchestrator\`. Reading a \`Repository\` or \`Index\` directly is a warning a small system may allow with its reason; writing through one is an error.
    *   State never lives as fields inside an \`Orchestrator\`; logic is an \`Orchestrator\` (\`dependencyClass: pure | read\` bounds what it may depend on).
    *   An \`Index\` depends on the \`Store\` it reads and does no IO; a \`Store\` may use an \`Adapter\` as its backend. A \`Registry\` is only a directory of live things a \`Supervisor\` keeps: never a member of a \`Repository\`, never a way to write.
    *   Outbound calls to third parties go through an \`Adapter\`.

---

## Stage 2: System Definition (Level 0 & Level 1)

*   [ ] **System Vision (L0):** Define \`.wai/specs/.index.yaml\`.
    *   *AI Action:* Run \`sdd_initialize_system\` to create the system vision.
*   [ ] **Subsystem Isolation (L1):** Define subsystems in \`.wai/specs/<subsystem>/.index.yaml\`.
    *   *AI Action:* Run \`sdd_add_subsystem\` to declare the core bounded contexts (e.g. \`billing\`, \`catalog\`, \`users\`).

---

## Stage 3: Ingress Portals & Outbound Adapters (Level 2 & Level 3)

Portals are where requests enter a subsystem; Adapters are where calls leave it.

*   [ ] **Define Ingress Portals (REST / gRPC / MessageBus):**
    *   *AI Action:* Create L2 Portal components with \`status: draft\` and map their L3 interfaces.
    *   *Design check:* Bind each method's wire endpoint with \`sdd_set_endpoints\`, and give every Portal its \`transport\`; a Portal that callers outside the design reach declares a Portal-level \`invokedBy\` entry.
    *   *Design check:* A subsystem another subsystem calls lists those callers in its \`publicInterfaces[].consumers\`.
*   [ ] **Define Outbound Adapters (third-party clients / publishers):**
    *   *AI Action:* Declare an \`Adapter\` for each external API, database driver or event publisher the subsystem calls.
    *   *Design check:* Generic I/O several subsystems need (files, processes, outbound HTTP) is one Adapter published with \`shared: true\`; any subsystem depends on it directly. It holds no state and depends only on pure logic and other shared Adapters.

---

## Stage 4: Subsystem Core & Stereotypes (Level 2 & Level 3)

Flesh out the internal components that do the actual work.

*   [ ] **Orchestrators:** Handle transaction scripts and workflow coordination.
*   [ ] **Stores & Repositories:** Handle persistence.
*   [ ] **Adapters:** Call external third-party APIs (e.g. Stripe, SendGrid).
*   *AI Action:* Create components with \`status: draft\` and define their interfaces/signatures.

---

## Stage 5: Execution Flow Narratives (Level 4 & Level 5)

Map the behavior step-by-step.

*   [ ] **Write Narratives:** Write Level 5 narrative steps mapping methods to internal calls.
    *   *AI Action:* For each interface method, describe the sequential call stack (e.g. Call \`payment_store.save\`, then Call \`stripe_adapter.charge\`).
    *   *AI Action:* Call the \`sdd_get_status\` MCP tool to verify completeness, and \`sdd_validate_tree\` to ensure no circular loops or dependency leaks exist.

---

## Stage 6: Approval & Implementation

Once the specs validate cleanly, the human approves the design with \`wairon lock\`; implementation starts from the approved design.

*   [ ] **Validation Check (AI):** Call the \`sdd_validate_tree\` MCP tool (must return 0 errors).
*   [ ] **Approval (human):** The developer runs \`wairon lock\` from their terminal and commits \`.wai/lock.json\` — the AI does not run this. The lock records the approval; it does not rewrite spec files or their \`status\`. \`wairon lock-check\` gates merges on it in CI.
*   [ ] **Code Implementation (AI):** Confirm \`sdd_get_status\` reports the design approved, then delegate each component via the \`sdd-delegate\` skill (live briefs from \`sdd_get_agent_brief\`); code must match the L3 interfaces and L5 narratives.
`;
  // Written verbatim: AI steps reference MCP tools; the one CLI step is explicitly
  // human-run, so `wairon` stays literal (no dev-path substitution).
  writeFile(fromProjectRoot('.wai', 'phased_design.md'), content);
}

function writeStarterProjectContext(projectName: string): void {
  const content = `# ${projectName}

## Overview
A new project initialized with Wairon.
(The AI agent should overwrite this description with a complete overview of the project concept and stack once the user specifies their choices)

## Tech Stack
- [Specify Language, Framework, and Databases here]

## Key Conventions
- Follow Spec-Driven Development (SDD) using Wairon.
- Refrain from writing code implementation until specifications are approved.
`;
  writeFile(AI_PATHS.contextProjectMd(), content);
}

/**
 * Step 15 of runInit: .wai/.gitignore ignoring the spec tree's write lock —
 * created when absent, the line added when the file lacks it, anything else
 * in it kept. Inside .wai, so it covers the project whether or not it keeps a
 * root .gitignore, and travels with .wai/ wherever that is committed.
 */
function ignoreWriteLock(): void {
  ignoreWriteLockAt(AI_PATHS.root());
}
