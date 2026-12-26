import { files } from '../io/index.js';
import * as os from 'os';
import { processes } from '../io/index.js';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { logger } from '../utils/logger.js';
import { recodedCodes } from './rules.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import { AI_PATHS, aiPathsAt } from '../config/paths.js';
import { InvalidProjectConfigError, LockRecordUnreadableError, ProjectNotInitializedError, refusedFieldsText, type RefusedField } from '../utils/errors.js';
import {
  loadProjectConfig,
  projectConfigExists,
  repairForeignStepFields,
  repairSignatures,
  repairTypeSpellings,
  retireTechnologies,
  retireNarrativeDetail,
  foldWriteRegistries,
  relocateAllows,
  readLockState,
  // Through the core adapter, never ../core/stamp.js or ../utils/ai-guide.js:
  // reading a stamp and refreshing the guides are sdd_core work, and doctor is
  // an sdd_cli command. Eighth instance of that crossing, closed where the
  // other seven were.
  readStampVersion,
  localGuideFilePath,
  reinjectLocalGuides,
  // Same crossing, same place it closes: rebuilding the derived context
  // documents and asking where they live is sdd_core work. `CONTEXT_PATHS` is
  // gone from here for the same reason — the layout of `.wai/context/` is the
  // store's to state, not a list this command spells out for itself.
  syncContextFiles,
  derivedDocPaths,
  staleDerivedDocs,
  // The pack diagnosis is sdd_core's too, and reaches it the same way.
  // The spec tree's write lock as its file stands — reported when present.
  inspectLock,
  diagnoseProjectPacks,
  // The family a --fix cascades into, and the plain report summarises per member.
  projectFamily,
  loadTypeSpecs,
  loadGroupSpecs,
  loadComponentSpecs,
  loadSubsystemSpecs,
  scanAllSpecs,
} from './adapters/core.js';
import { pathExists, readFileOrNull, fromProjectRoot, getProjectRoot, isOutsideRoot, runWithProjectRoot, renamePath, ensureDir, ignoreWriteLock } from '../utils/fs.js';
import { misplacedGroupFiles } from '../models/specs.js';
import { holdsOf, misplacedGroupMembers } from '../models/specs.js';
import { checkSkillFreshness, exportSddSkills } from './adapters/skills.js';
import { reportPluginSkills } from './skills.js';
// A configuration's enabled targets are the project_config type's own behaviour.
import { activeTargetTypes, pluginTargetTypes, isPart, type ProjectConfig } from '../models/project.js';
import { detectPlugin } from './agent-plugins.js';
import { isNewerVersion } from '../utils/version.js';
import { computeApprovalId, validateFamily, validateProject } from './validate.js';
// The approver's own projection, taken from the models rather than from
// sdd_core's lock store: rendering a name is the value object's behaviour, and
// a command has no business reaching a Store to get it.
import { approvalStamp } from '../models/lock.js';
import { checkApproval } from './lock.js';
import {
  claudeMcpConfigPath, planMcpInstall, runMcpInstall, findLegacyPlugin, retireLegacyPlugin,
  type McpConfigWrite, type McpInstallOptions,
} from './mcp.js';
// Unfinished family-migration transactions (an upgrade or a member migration a
// crash left half-done) are recovered through the migration portal. Bound as a
// namespace so each call site names the contract method it reaches.
import * as migrations from './adapters/migrations.js';
import type { RecoveredTransaction } from '../migrations/types.js';
import type { DetailRetirement, TreeLockState } from '../core/index.js';
// Where the tree stands against the running major: a tree another major wrote is `wairon upgrade`'s.
import { standing } from '../cli/adapters/upgrade.js';
import type { TreeStanding } from '../upgrade/index.js';

/** The bound project's configuration, or why it cannot be read: each field its schema refuses, or the one reason it does not parse. */
interface ConfigReading {
  config: ProjectConfig | null;
  refused: RefusedField[];
  reason: string;
}

/** Read the bound project's configuration without stopping on one that cannot be read. */
function readConfiguration(): ConfigReading {
  try {
    const config = loadProjectConfig();
    // A configuration gone since the caller's check reads null: the loader's own error says so.
    if (!config) throw new ProjectNotInitializedError();
    return { config, refused: [], reason: '' };
  } catch (e) {
    if (e instanceof InvalidProjectConfigError) return { config: null, refused: e.fields, reason: refusedFieldsText(e.fields) };
    return { config: null, refused: [], reason: e instanceof Error ? e.message : String(e) };
  }
}

/** The project.yaml field `doctor --fix` moves by itself, when it holds the retired depth. */
const RETIRED_DEPTH_FIELD = 'rules.designDepth';

/** The refused fields a person corrects by hand: every one but the retired depth the retirement moves. */
function toCorrectByHand(refused: RefusedField[], retirement: DetailRetirement | null): RefusedField[] {
  return refused.filter((f) => !(f.path === RETIRED_DEPTH_FIELD && retirement?.rulesDepthNarratives));
}

/** Whether the plugin serves every enabled gemini-backend target (gemini, agy), and there is one. */
function geminiPluginServed(targets: string[], served: string[]): boolean {
  const gemini = targets.filter((t) => t === 'gemini' || t === 'agy');
  return gemini.length > 0 && gemini.every((t) => served.includes(t));
}

/** Whether a project file holds a wairon MCP entry. */
function holdsWaironEntry(file: string): boolean {
  try {
    if (!files.exists(file)) return false;
    const parsed = JSON.parse(files.readText(file)) as { mcpServers?: Record<string, unknown> };
    return !!parsed.mcpServers && 'wairon' in parsed.mcpServers;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// doctor command
//
// A health check for a wairon project. Its headline job is staleness
// detection: generated files (the injected guide, the .wai/context guides,
// the global Antigravity plugin skill) carry a version stamp, and doctor warns
// when they were produced by an older wairon than the one installed — the
// classic "the agent is reading an out-of-date guide" trap. It also surfaces
// missing skills, an unregistered MCP server, and spec-tree conformance.
// ---------------------------------------------------------------------------

type Mark = 'ok' | 'warn' | 'error';

interface Tally {
  warn: number;
  error: number;
}

function icon(mark: Mark): string {
  if (mark === 'ok') return chalk.green('✓');
  if (mark === 'warn') return chalk.yellow('⚠');
  return chalk.red('✗');
}

function line(tally: Tally, mark: Mark, msg: string): void {
  console.log(`  ${icon(mark)} ${msg}`);
  if (mark === 'warn') tally.warn++;
  else if (mark === 'error') tally.error++;
}

/** Verdict on a generated file's freshness from its version stamp. */
function stampVerdict(content: string | null): { mark: Mark; note: string } {
  if (content === null) return { mark: 'error', note: 'missing' };
  const v = readStampVersion(content);
  if (v === null) return { mark: 'warn', note: 'unstamped (older wairon)' };
  if (v === WAIRON_VERSION) return { mark: 'ok', note: `v${v}` };
  return { mark: 'warn', note: `v${v} — stale, installed is v${WAIRON_VERSION}` };
}

/**
 * Health of a wairon MCP entry in a settings/mcp_config file. Beyond "is it
 * registered", this validates that a node-launched server actually points at a
 * file that exists — a stale path (moved repo, wrong machine) registers fine but
 * silently fails to launch, leaving the agent with zero wairon tools.
 */
function mcpEntryHealth(settingsPath: string, checkLaunched = true, projectScoped = true): { mark: Mark; note: string; remedy?: string } {
  if (!files.exists(settingsPath)) return { mark: 'warn', note: 'not registered' };
  let entry: { command?: string; args?: unknown[] } | undefined;
  try {
    const s = JSON.parse(files.readText(settingsPath)) as { mcpServers?: Record<string, { command?: string; args?: unknown[] }> };
    entry = s.mcpServers?.['wairon'];
  } catch {
    return { mark: 'error', note: 'parse error' };
  }
  if (!entry) return { mark: 'warn', note: 'not registered' };
  if (entry.command === 'node' && Array.isArray(entry.args) && typeof entry.args[0] === 'string') {
    // A project-scoped entry names the CLI relative to the project (the host
    // starts it there); a machine-wide one by its absolute path.
    const scriptPath = entry.args[0];
    if (!files.exists(path.resolve(getProjectRoot(), scriptPath))) {
      return { mark: 'error', note: `registered but the server path is missing — ${scriptPath}` };
    }
  }
  // Which build the entry would start, against the CLI that is running now: two
  // installs on one machine is how an assistant ends up on an older build.
  const launched = checkLaunched ? launchedVersion(entry) : null;
  if (launched !== null && launched !== WAIRON_VERSION) {
    const how = entry.command === 'node' ? `by the path ${String(entry.args?.[0])}` : 'as `wairon` on the PATH';
    const older = isNewerVersion(WAIRON_VERSION, launched);
    return {
      mark: 'warn',
      note: `registered, but it launches wairon ${launched} ${how}, while this CLI is ${WAIRON_VERSION}`
        + (older ? ': the assistant\'s tools are an OLDER build than the CLI' : ': a different build than this CLI'),
      remedy: entry.command === 'wairon'
        ? 'two installs? find them with `where wairon` (Windows) or `which -a wairon`, update or remove the old one, then reconnect the assistant'
        : 'run `wairon mcp install` to point it at this CLI, then reconnect the assistant',
    };
  }
  // A committed .mcp.json that names one machine's toolchain by an absolute path
  // breaks on every other machine, and keeps launching that toolchain after an upgrade.
  if (projectScoped && entry.command === 'node' && Array.isArray(entry.args) && typeof entry.args[0] === 'string' && path.isAbsolute(entry.args[0])) {
    return {
      mark: 'warn',
      note: `registered, but it launches a toolchain by an absolute path (${entry.args[0]}): machine-specific in a committed file`,
      remedy: 'run `wairon mcp install --backend claude` to write the portable entry',
    };
  }
  // Name the build the entry starts also when it matches, so a reader can tell which install it is.
  return { mark: 'ok', note: launched !== null ? `registered (starts wairon ${launched})` : 'registered' };
}

/**
 * The wairon version a registered MCP entry would start, when it can be told
 * cheaply and safely: `wairon` on the PATH answers `--version` (the same
 * command the developer's shell would run), and a `node <script>` entry names
 * a built @wairon/cli package whose manifest holds the version. Nothing else
 * from a repository's .mcp.json is ever executed. Null when it cannot be told.
 */
function launchedVersion(entry: { command?: string; args?: unknown[] }): string | null {
  const valid = (v: string): string | null => (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) && v !== '0.0.0-dev' ? v : null);
  if (entry.command === 'wairon') {
    try {
      // Windows resolves `wairon` through its .cmd shim, which only a shell runs;
      // the command line is a constant, never built from the repository.
      const opts: processes.RunOptions = { timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true };
      const out = process.platform === 'win32' ? processes.runShell('wairon --version', opts) : processes.run('wairon', ['--version'], opts);
      return valid(out.trim().split(/\s+/).pop() ?? '');
    } catch {
      return null;
    }
  }
  if (entry.command === 'node' && Array.isArray(entry.args) && typeof entry.args[0] === 'string') {
    let dir = path.dirname(path.resolve(getProjectRoot(), entry.args[0]));
    for (;;) {
      const manifest = path.join(dir, 'package.json');
      if (files.exists(manifest)) {
        try {
          const pkg = JSON.parse(files.readText(manifest)) as { name?: string; version?: string };
          return pkg.name === '@wairon/cli' && typeof pkg.version === 'string' ? valid(pkg.version) : null;
        } catch {
          return null;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
  return null;
}

/** doctor_options — the flags of `wairon doctor`. */
export interface DoctorOptions {
  /**
   * Apply the repairs before the report: finish unfinished transactions, retire the narrative
   * detail and the `narratives` design depth, rebuild the derived documents, skills and guides,
   * repair foreign step fields, signatures and type spellings, register the MCP server. It never moves a tree another wairon major wrote (`wairon upgrade`).
   */
  fix?: boolean;
  /** Answer the confirmation of a write outside the project root, together with `global`. */
  yes?: boolean;
  /** Consent to the --fix writes outside the project root; with --yes it answers their confirmation. */
  global?: boolean;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<void> {
  const tally: Tally = { warn: 0, error: 0 };

  logger.blank();
  console.log(`${chalk.bold('wairon doctor')} ${chalk.gray(`— installed v${WAIRON_VERSION}`)}`);
  logger.blank();

  // --fix runs before the report so the output reflects the repaired state.
  if (options.fix) {
    await applyFixes(options, tally);
  }

  // ── Project ───────────────────────────────────────────────────────────────
  console.log(chalk.bold('Project'));
  if (!projectConfigExists()) {
    line(tally, 'error', 'Not a wairon project (no .wai/project.yaml). Run `wairon init`.');
    printSummary(tally);
    process.exit(1);
  }
  line(tally, 'ok', 'Initialized (.wai/ present)');

  // Major, before the configuration, which only its own major can judge: where
  // the tree stands against the running wairon. A tree another major wrote
  // waits for `wairon upgrade`; a newer one for a newer release.
  const where = reportMajor(tally);

  // Narrative detail, planned before the configuration is read: a rules depth
  // of `narratives` is what makes it unreadable. Another major's is its
  // upgrade's to move, so nothing is planned, or promised, for it.
  const retirement = where?.state === 'current' ? planNarrativeDetail(tally) : null;

  // The configuration, and its active targets. With none that reads, the
  // checks below that need it are left out.
  const config = reportConfiguration(tally, where, retirement);
  const configOk = config !== null;
  const targets = config ? activeTargetTypes(config) : [];
  const served = config ? pluginTargetTypes(config) : [];

  // Transactions: each unfinished family migration under this root, as an
  // error pointing at --fix; silent when there is none.
  reportPendingTransactions(tally);

  // Write lock: a live generation in .wai/.spec-write.lock/, with its holder;
  // silent when there is none.
  reportTreeLock(tally);

  const hasSystemSpec = pathExists(AI_PATHS.specsSystem());
  if (hasSystemSpec) {
    line(tally, 'ok', 'System spec present (.wai/specs/.index.yaml)');
  } else {
    line(tally, 'warn', 'No system spec yet — design one via the sdd-architect skill / sdd_initialize_system');
  }

  logger.blank();

  // ── Narrative detail ────────────────────────────────────────────────────────
  if (retirement) reportNarrativeDetail(tally, retirement);

  // ── Spec tree conformance ───────────────────────────────────────────────────
  if (hasSystemSpec && config) {
    console.log(chalk.bold('Spec tree'));
    try {
      // The family gate: the bound project's own and every member's, so a clean
      // top never reads as a clean family.
      const result = validateFamily({ rules: config.rules, projectType: config.projectType });
      const counts = severityCounts(result.issues);
      const { errs, warns, notes } = counts;
      // The lock's conformance bucket counts the bound project only, so a parent names its total as the family's.
      const members = new Set<string>();
      for (const issue of result.issues) if (issue.project) members.add(issue.project);
      const memberCount = Object.keys((config as { members?: Record<string, unknown> }).members ?? {}).length;
      const familySize = Math.max(memberCount, members.size);
      const label = familySize > 0
        ? `Conformance (family: this project + ${familySize} member${familySize === 1 ? '' : 's'})`
        : 'Conformance';
      // Notices are counted and named, but alone they leave the check passing.
      const noted = notes > 0 ? `, ${notes} notice(s)` : '';
      if (errs > 0) line(tally, 'error', `${label}: ${errs} error(s), ${warns} warning(s)${noted} — see \`wairon validate\` (you: \`sdd_validate_tree\`)`);
      else if (warns > 0) line(tally, 'warn', `${label}: ${warns} warning(s)${noted} — see \`wairon validate\` (you: \`sdd_validate_tree\`)`);
      else if (notes > 0) line(tally, 'ok', `${label}: 0 errors, 0 warnings, ${notes} notice(s) — see \`wairon validate\` (you: \`sdd_validate_tree\`)`);
      else line(tally, 'ok', `${label}: 0 errors, 0 warnings`);
      // One line per project of the family with findings, the bound project's own counts included.
      const byProject = new Map<string, typeof result.issues>();
      for (const issue of result.issues) {
        const key = issue.project ?? '';
        byProject.set(key, [...(byProject.get(key) ?? []), issue]);
      }
      if (byProject.size > 1 || (byProject.size === 1 && !byProject.has(''))) {
        for (const [key, issues] of [...byProject].sort(([a], [b]) => a.localeCompare(b))) {
          const own = severityCounts(issues);
          if (own.errs === 0 && own.warns === 0 && own.notes === 0) continue;
          console.log(`      ${key === '' ? 'this project' : `member ${key}`}: ${own.errs} error(s), ${own.warns} warning(s), ${own.notes} notice(s)`);
        }
      }
    } catch (e) {
      line(tally, 'warn', `Could not run conformance check: ${e instanceof Error ? e.message : String(e)}`);
    }
    logger.blank();

    // ── Narrative steps ────────────────────────────────────────────────────
    // Fields a step's own type cannot have, dry-run: each one named with the
    // step it sits on. They configure nothing — what a retype left behind
    // before the writer rebuilt retyped steps. Silent once none remain.
    try {
      const foreign = repairForeignStepFields(false);
      if (foreign.length > 0) {
        console.log(chalk.bold('Narrative steps'));
        for (const repair of foreign) {
          line(
            tally,
            'warn',
            `${repair.implementation}.${repair.method} step ${repair.stepNumber} (${repair.stepType}) carries `
            + `${repair.fields.join(', ')} — a ${repair.stepType} step cannot.`,
          );
        }
        line(tally, 'warn', 'Run `wairon doctor --fix` to drop them (or give each step the type that carries them).');
        logger.blank();
      }
    } catch (e) {
      line(tally, 'warn', `Could not plan the narrative-step repair: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── Technologies ───────────────────────────────────────────────────────
    // wairon 6's `technologies`, dry-run: each name an implementation still
    // declares and what `doctor --fix` would do with it. Silent once none is.
    try {
      const retirement = retireTechnologies(false);
      if (retirement.technologies.length > 0) {
        console.log(chalk.bold('Technologies'));
        for (const tech of retirement.technologies) line(tally, 'warn', `${tech.name} (${tech.implementations.join(', ')}): ${tech.message}`);
        line(tally, 'warn', 'Run `wairon doctor --fix` to rewrite them into reaches and catalogue entries (a design change: the human re-locks).');
        logger.blank();
      }
    } catch (e) {
      line(tally, 'warn', `Could not plan the technologies retirement: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── Write-path Registries ──────────────────────────────────────────────
    // A Registry is no longer a write path to a Store (7.0), dry-run: each
    // write-path Registry with the Store it would fold into, and each one the
    // fold would refuse with why. Silent once the tree holds none.
    try {
      const fold = foldWriteRegistries(false);
      if (fold.folded.length > 0 || fold.refused.length > 0) {
        console.log(chalk.bold('Write-path Registries'));
        for (const f of fold.folded) line(tally, 'warn', `${f.registry}: a write path, would fold into Store "${f.store}"${f.methods.length ? ` (${f.methods.join(', ')})` : ''}.`);
        for (const r of fold.refused) line(tally, 'warn', `${r} — the fold leaves it; resolve it by hand.`);
        if (fold.folded.length > 0) line(tally, 'warn', 'Run `wairon doctor --fix` to fold them into their Stores (a design change: the human re-locks).');
        logger.blank();
      }
    } catch (e) {
      line(tally, 'warn', `Could not plan the Registry fold: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── Signatures ─────────────────────────────────────────────────────────
    // Stored signature texts their params contradict, and restatements equal
    // to a method's signature source, dry-run: each interface or type named.
    // Silent once every stored signature is in its stored form.
    try {
      const signatures = repairSignatures(false);
      if (signatures.length > 0) {
        console.log(chalk.bold('Signatures'));
        for (const repair of signatures) {
          line(tally, 'warn', `${repair.kind} ${repair.specId}: ${describeSignatureRepair(repair)}`);
        }
        line(tally, 'warn', 'Run `wairon doctor --fix` to write them in their stored form (any save of the spec does too).');
        logger.blank();
      }
    } catch (e) {
      line(tally, 'warn', `Could not plan the signature repair: ${e instanceof Error ? e.message : String(e)}`);
    }

    // ── Type spellings ─────────────────────────────────────────────────────
    // Stored type positions that are an alias of their canonical spelling,
    // dry-run: each interface or type named; then, apart, the int proposals
    // and the positions only an author can settle. Silent once every stored
    // type position is canonical.
    try {
      const spellings = repairTypeSpellings(false);
      const rewriting = spellings.filter((repair) => repair.rewritten.length > 0);
      const proposals = spellings.flatMap((repair) => repair.proposals);
      const authorNeeded = spellings.flatMap((repair) => repair.authorNeeded);
      if (spellings.length > 0) console.log(chalk.bold('Type spellings'));
      if (rewriting.length > 0) {
        for (const repair of rewriting) {
          line(tally, 'warn', `${repair.kind} ${repair.specId}: ${repair.rewritten.length} position(s) to respell (${describeRespellings(repair.rewritten)})`);
        }
        line(tally, 'warn', 'Run `wairon doctor --fix` to write them in their canonical spelling (any save of the spec does too).');
      }
      if (proposals.length > 0) {
        console.log(`  ${chalk.gray('int proposed — never written: confirm by writing int, or write float')}`);
        for (const proposal of proposals) {
          line(tally, 'warn', `${proposal.kind} ${proposal.specId} ${proposal.path}: "${proposal.written}" → ${proposal.stored} (proposed)`);
        }
      }
      const enumProposals = spellings.flatMap((repair) => repair.enumProposals);
      if (enumProposals.length > 0) {
        console.log(`  ${chalk.gray('enum proposed — never written: define the enum, then write its id here')}`);
        for (const proposal of enumProposals) line(tally, 'warn', describeEnumProposal(proposal));
      }
      if (authorNeeded.length > 0) {
        console.log(`  ${chalk.gray('needs an author — no rewrite can settle these')}`);
        for (const problem of authorNeeded) {
          line(tally, 'warn', `${problem.kind} ${problem.specId} ${problem.path ?? ''}: "${problem.written}" — ${problem.replacement ? `write ${problem.replacement}` : problem.detail}`);
        }
      }
      if (spellings.length > 0) logger.blank();
    } catch (e) {
      line(tally, 'warn', `Could not plan the type-spelling repair: ${e instanceof Error ? e.message : String(e)}`);
    }

  }

  // ── Members ────────────────────────────────────────────────────────────────
  // The repairs above plan this project's own specs only. Each member's,
  // planned the same way bound to its root, in one line per member with
  // something pending. Silent when no member has anything.
  if (configOk) {
    try {
      reportMemberRepairs(tally);
    } catch (e) {
      line(tally, 'warn', `Could not plan the members' repairs: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ── Generated context files ─────────────────────────────────────────────────
  console.log(chalk.bold(`Generated files ${chalk.gray('(stale = older than installed)')}`));
  // A file stamped by this release can still be stale in CONTENT (the project
  // context it embeds, the domain map): never called current while a
  // regenerate would rewrite it.
  let contentStale: Set<string>;
  try { contentStale = new Set(staleDerivedDocs().map((f) => path.resolve(f))); } catch { contentStale = new Set(); }
  for (const p of derivedDocPaths()) {
    const label = path.relative(getProjectRoot(), p).replace(/\\/g, '/');
    if (!pathExists(p)) {
      line(tally, 'warn', `${label} — not generated yet (run \`wairon generate\`)`);
      continue;
    }
    const { mark, note } = stampVerdict(readFileOrNull(p));
    if (mark === 'ok' && contentStale.has(path.resolve(p))) {
      line(tally, 'warn', `${label} (${note}) — stale: its content differs from what \`wairon generate\` writes now (run \`wairon generate\` or \`wairon doctor --fix\`)`);
      continue;
    }
    line(tally, mark, `${label} (${note})`);
  }

  // Injected guides, de-duplicated by path (claude → .claude/CLAUDE.md, gemini/agy → .gemini/GEMINI.md)
  const seenGuides = new Set<string>();
  for (const t of targets) {
    const gp = localGuideFilePath(process.cwd(), t);
    if (!gp || seenGuides.has(gp)) continue;
    seenGuides.add(gp);
    const rel = path.relative(process.cwd(), gp).replace(/\\/g, '/');
    if (!pathExists(gp)) {
      line(tally, 'warn', `${rel} guide — not injected (run \`wairon generate\`)`);
      continue;
    }
    const { mark, note } = stampVerdict(readFileOrNull(gp));
    line(tally, mark === 'error' ? 'warn' : mark, `${rel} guide (${note})`);
  }
  logger.blank();

  // ── Skills ──────────────────────────────────────────────────────────────────
  if (targets.length > 0) {
    console.log(chalk.bold('SDD skills'));
    for (const t of targets) {
      const f = checkSkillFreshness(t);
      if (!f.dir) continue; // target has no skills dir
      if (served.includes(t)) {
        if (f.duplicate.length > 0) {
          line(tally, 'warn', t + ': the wairon plugin provides the built-in skills, and ' + f.duplicate.length + ' still copied into the project (' + f.duplicate.join(', ') + ') - the agent sees them twice; run `wairon doctor --fix` to remove them');
        } else {
          line(tally, 'ok', t + ': built-in skills provided by the wairon plugin');
        }
        continue;
      }
      const total = f.ok.length + f.stale.length + f.missing.length;
      if (f.missing.length === 0 && f.stale.length === 0) {
        line(tally, 'ok', `${t}: ${f.ok.length}/${total} up to date`);
      } else {
        const parts: string[] = [];
        if (f.stale.length) parts.push(`${f.stale.length} stale`);
        if (f.missing.length) parts.push(`${f.missing.length} missing`);
        line(tally, 'warn', `${t}: ${parts.join(', ')} — run \`wairon generate\``);
      }
    }
    logger.blank();
  }

  // ── Lock ────────────────────────────────────────────────────────────────────
  // A voided lock used to be discoverable only by attempting the next gated
  // action, which fails closed but tells you late. Silent for a project that was never locked.
  if (projectConfigExists()) {
    try {
      const lock = readLockState(computeApprovalId());
      if (lock.state === 'locked') {
        console.log(chalk.bold('Lock'));
        line(tally, 'ok', `approved at ${approvalStamp(lock.record!)}`);
        logger.blank();
      } else if (lock.state === 'stale') {
        // lock-check's own verdict, word for word: an approval a change of the
        // release carried over reads approved (re-validated under this release),
        // one the release finds issues in names them, and any other stale
        // approval says what moved — the inputs by name when the record has them.
        const verdict = checkApproval(false);
        console.log(chalk.bold('Lock'));
        line(tally, verdict.approved ? 'ok' : 'warn', verdict.approved ? verdict.message : `stale — ${verdict.message}`);
        logger.blank();
      }
    } catch (e) {
      // A health check never breaks the health report — but an approval
      // record that cannot be read is the one failure it must name, never
      // swallow: every gate refuses on it.
      if (e instanceof LockRecordUnreadableError) {
        console.log(chalk.bold('Lock'));
        line(tally, 'error', e.message);
        logger.blank();
      }
    }
  }

  // Approvals used to be kept outside every project, in ~/.wairon/baselines/.
  // They live in the committed lock record now, so anything still there is dead
  // weight from an older install — reported, never deleted: it is the user's
  // data and removing it is their call, not a health check's.
  try {
    const legacy = path.join(os.homedir(), '.wairon', 'baselines');
    const leftovers = files.exists(legacy) ? files.list(legacy).filter((f) => f.endsWith('.json')) : [];
    if (leftovers.length) {
      console.log(chalk.bold('Approvals'));
      line(tally, 'warn',
        `${leftovers.length} leftover approval baseline(s) in ${legacy} — approvals moved into `
        + '.wai/lock.json, so these are no longer read. Safe to delete.');
      logger.blank();
    }
  } catch { /* a health check must never break the health report */ }

  // ── Extension packs ─────────────────────────────────────────────────────────
  // The migration surface: which packs govern this project, and which govern it
  // only because nobody said otherwise.
  if (configOk) {
    const packs = diagnoseProjectPacks();
    if (packs.unresolved.length || packs.notApplied.length || packs.globalsApplied.length) {
      console.log(chalk.bold('Extension packs'));

      // Declared but absent — the gate already fails on these; repeat them here
      // because doctor is where a user looks when something is off.
      for (const bad of packs.unresolved) {
        line(tally, 'error', `${bad.label}: declared but unresolvable — ${bad.message}`);
      }

      // Installed and NOT applied. When the project never declared a position on
      // machine-wide packs, these are exactly the packs that used to apply
      // automatically — the migration set.
      if (packs.notApplied.length > 0) {
        const names = packs.notApplied.map((p) => `${p.name}@${p.version}`).join(', ');
        if (packs.globalsUndeclared) {
          line(tally, 'warn',
            `${packs.notApplied.length} installed pack(s) are NOT applied to this project: ${names}. `
            + 'Machine-wide packs no longer apply unless a project selects them, so if this project relied on them its gate is now weaker. '
            + 'Select the ones it needs with `wairon pack use <name>` — `wairon doctor --fix` never selects the packs of the machine it runs on into a project.');
        } else {
          line(tally, 'ok', `${packs.notApplied.length} installed pack(s) are available but deliberately not applied: ${names}.`);
        }
      }

      // Opted into machine-wide packs: legal, but the doctrine does not travel.
      if (packs.globalsApplied.length > 0) {
        line(tally, 'warn',
          `${packs.globalsApplied.length} pack(s) apply from the machine-wide store via extensions.useGlobalPacks: true — `
          + `${packs.globalsApplied.map((p) => `${p.name}@${p.version}`).join(', ')}. `
          + 'That doctrine does not travel with the repository, so a clone or CI enforces different rules. '
          + 'Prefer selecting each pack by name (`wairon pack use <name>`).');
      }
      logger.blank();
    }
  }

  // ── MCP server ──────────────────────────────────────────────────────────────
  // Which backends are active is the configuration's to say: with none that reads, only the legacy plugin is looked for.
  const pluginDir = findLegacyPlugin();
  if (configOk || pluginDir) console.log(chalk.bold('MCP server'));
  const wantClaude = configOk && (targets.includes('claude') || targets.length === 0) && !served.includes('claude');
  const geminiByPlugin = geminiPluginServed(targets, served);
  const wantGemini = (targets.includes('gemini') || targets.includes('agy')) && !geminiByPlugin;

  // A target the wairon plugin serves expects no project entry: one there gives the agent every tool twice.
  if (served.includes('claude') && holdsWaironEntry(claudeMcpConfigPath(false))) {
    line(tally, 'warn', 'Claude (project .mcp.json): the wairon plugin provides the server, and the project entry gives the agent every tool twice - run `wairon doctor --fix` to remove it');
  } else if (served.includes('claude')) {
    line(tally, 'ok', 'Claude: wairon MCP server provided by the wairon plugin');
  }
  if (geminiByPlugin && holdsWaironEntry(fromProjectRoot('.gemini', 'settings.json'))) {
    line(tally, 'warn', 'Gemini CLI (project .gemini/settings.json): the wairon plugin provides the server, and the project entry gives the agent every tool twice - run `wairon doctor --fix` to remove it');
  }

  // What each tool's own plugin listing says, against the configuration. An unknown listing reports nothing.
  for (const t of targets) {
    const presence = detectPlugin(t);
    if (presence === 'enabled' && !served.includes(t)) {
      console.log('  ' + chalk.cyan('i') + ' ' + t + ': the wairon plugin is installed and enabled in the tool; mark the target `via: plugin` in .wai/project.yaml so wairon stops writing the skills and the MCP entry into the project');
    } else if (presence === 'absent' && served.includes(t)) {
      line(tally, 'warn', t + ': marked `via: plugin`, but the tool does not list the wairon plugin as installed and enabled - the tool gets no wairon server at all; install the plugin or remove `via: plugin`');
    }
  }

  if (wantClaude) {
    // Claude loads server definitions from .mcp.json (project scope) — NOT
    // .claude/settings.json, whose mcpServers block it ignores.
    const h = mcpEntryHealth(claudeMcpConfigPath(false));
    line(tally, h.mark, `Claude (project .mcp.json): ${h.note}${h.mark === 'ok' ? '' : ` — ${h.remedy ?? 'run `wairon mcp install --backend claude`'}`}`);
  }
  if (wantGemini) {
    // Antigravity loads MCP from its GLOBAL mcp_config.json — that's the file that
    // actually controls whether the agy agent sees the sdd_* tools.
    const agyHome = path.join(os.homedir(), '.gemini', 'antigravity-cli');
    if (!files.exists(agyHome)) {
      // No Antigravity on this machine: nothing reads that file, so a missing
      // registration is not something to fix here.
      line(tally, 'ok', `Antigravity: not installed on this machine (no ${agyHome}) — nothing to register. `
        + 'Once it is: `wairon mcp install --backend gemini --global`');
    } else {
      const hg = mcpEntryHealth(path.join(agyHome, 'mcp_config.json'), true, false);
      line(tally, hg.mark, `Antigravity (global mcp_config.json): ${hg.note}${hg.mark === 'ok' ? '' : ` — ${hg.remedy ?? 'run `wairon mcp install --backend gemini --global`'}`}`);
    }
    // The project .gemini/settings.json is the Gemini-CLI convention; Antigravity ignores it.
    const projPath = fromProjectRoot('.gemini', 'settings.json');
    if (files.exists(projPath)) {
      const hp = mcpEntryHealth(projPath);
      line(tally, hp.mark, `Gemini CLI (project): ${hp.note}${hp.mark === 'ok' ? '' : ` — ${hp.remedy ?? 'run `wairon mcp install --backend gemini`'}`} ${chalk.gray('(Antigravity ignores this file)')}`);
    }
  }

  // ── Legacy global Antigravity plugin — should NOT exist (name collides with
  //    the wairon MCP server). Flag it for retirement if a stale copy is present.
  if (pluginDir) {
    line(tally, 'warn', `Legacy Antigravity plugin present (${pluginDir}) — it collides with the wairon MCP server. Move it aside with \`wairon doctor --fix --global\` (it is outside the project, so --fix asks first).`);
  }
  if (configOk || pluginDir) logger.blank();

  printSummary(tally);
  if (tally.error > 0) process.exit(1);
}

/**
 * Apply the fixes: regenerate context files, skills, and local guides (so their
 * version stamps match the installed wairon), the spec repairs, and the MCP
 * registration. Every write outside the
 * project root — a machine-wide MCP config, the legacy global plugin — is
 * listed in its own plan and made only with its own confirmation.
 */
async function applyFixes(options: DoctorOptions, tally: Tally): Promise<void> {
  // The heading first, so every line below — the recovery's included — reads as a fix applied.
  console.log(chalk.bold('Applying fixes…'));
  // First: a family migration a crash left unfinished is resolved before any
  // other repair reads a file that transaction may have half-swapped.
  recoverTransactions(tally);
  if (!projectConfigExists()) return; // the report below will flag this

  // A tree another major wrote is not repaired here: the fixes below read the
  // current major's forms, and `wairon upgrade` is what moves the tree. Told
  // from the raw stamp, before anything reads the configuration.
  try {
    const where = standing(getProjectRoot());
    if (where.state !== 'current') {
      logger.warn(`--fix skipped: this tree was written by another wairon major (${where.state}). ${where.state === 'older' ? 'Run \`wairon upgrade\` first.' : (where.advice ?? 'Install the release that wrote it.')}`);
      logger.blank();
      return;
    }
  } catch (e) {
    logger.warn(`--fix skipped: could not read where the tree stands (${e instanceof Error ? e.message : String(e)}).`);
    logger.blank();
    return;
  }

  // The narrative detail and the `narratives` depths, before the configuration
  // is first read: that value in the rules is what makes it unreadable.
  repairNarrativeDetail('');

  // The fixes below need a configuration that is valid.
  const { config, reason } = readConfiguration();
  if (!config) {
    logger.warn(`--fix skipped: .wai/project.yaml is invalid (${reason}). Correct it first.`);
    logger.blank();
    return;
  }
  const targets = activeTargetTypes(config);

  try {
    syncContextFiles();
    reportPluginSkills(exportSddSkills(targets));
    const guides = reinjectLocalGuides(process.cwd(), targets);
    console.log(`  ${icon('ok')} Regenerated context files, skills, and ${guides.length} local guide(s).`);
  } catch (e) {
    console.log(`  ${icon('error')} Regeneration failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // The packs installed on this machine are never recorded into the project:
  // what happens to be in a developer's home store is not doctrine, and a
  // selection written from it drifts an approved project and asks for a pack
  // CI cannot obtain. The report names them; `wairon pack use <name>`
  // selects one the project actually wants.

  // The per-project spec repairs — foreign step fields, signatures, type
  // spellings.
  repairProjectSpecs('');

  // The groups: a group folder, or a grouped type's, component's, contract's,
  // implementation's or subsystem's file outside the folder its parent chain or
  // group names is moved there (TYPE_GROUP_MISPLACED, GROUP_MISPLACED).
  repairGroupPlacement('');

  // The members: the repairs above wrote this project only. Cascade into each
  // member below it, the way the family run validates them.
  repairMembers();
  repairPartIgnores();

  // The derived documents describe the tree as it stands NOW: the first
  // regeneration above ran before the spec repairs and the members' repairs
  // moved it, so it is written once more, last.
  try {
    syncContextFiles();
  } catch (e) {
    console.log(`  ${icon('error')} Regeneration failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  await repairMcpRegistration(options, targets);

  logger.blank();
}


// ── the per-project repairs, and their cascade into the members ─────────────

/** How a project reads in a --fix line: nothing for the bound project, `[alias] ` for a member. */
function whoPrefix(who: string): string {
  return who === '' ? '' : `[${who}] `;
}

/** Errors, warnings and notices of a set of findings. */
function severityCounts(issues: { severity: string }[]): { errs: number; warns: number; notes: number } {
  return {
    errs: issues.filter((i) => i.severity === 'error').length,
    warns: issues.filter((i) => i.severity === 'warning').length,
    notes: issues.filter((i) => i.severity === 'notice').length,
  };
}

/** One enum proposal in a line: where, what is written, and the enum to define. */
function describeEnumProposal(p: { kind: string; specId: string; path: string; written: string; enumId: string; values: string[]; optional: boolean }): string {
  return `${p.kind} ${p.specId} ${p.path}: "${p.written}" → enum ${p.enumId} (${p.values.join(', ')}), written as ${p.enumId}${p.optional ? '?' : ''} (proposed)`;
}

/**
 * --fix, before the bound project's configuration is first read: retire the
 * narrative `detail` dial and every design depth of `narratives`, a
 * subsystem's or the project-wide rules.designDepth, which becomes
 * `implementations`. Removing `detail` re-opens no approval (the approved
 * digest reads only the keys the schema knows); a moved depth is a design
 * change. Each method whose steps are now binding is for its author, never
 * written here. Answers whether the rules depth moved, so that a configuration
 * nothing could read reads now.
 */
function repairNarrativeDetail(who: string): boolean {
  const at = whoPrefix(who);
  try {
    const retirement = retireNarrativeDetail(true);
    const done: string[] = [];
    if (retirement.rewritten.length > 0) done.push(`retired the narrative detail dial from ${retirement.rewritten.length} implementation(s)`);
    if (retirement.depthsMoved.length > 0) done.push(`moved ${retirement.depthsMoved.length} subsystem(s) to designDepth implementations`);
    if (retirement.rulesDepthNarratives) done.push(`moved ${RETIRED_DEPTH_FIELD} in project.yaml from narratives to implementations`);
    if (done.length > 0) {
      const said = `${done.join(', ')}; ${depthMoves(retirement) ? 'the approval re-opens and the human re-locks' : 'no approval re-opens for it'}`;
      console.log(`  ${icon('ok')} ${at}${said.charAt(0).toUpperCase()}${said.slice(1)}`);
      for (const id of retirement.rewritten) console.log(`      ${id}`);
      for (const id of retirement.depthsMoved) console.log(`      subsystem ${id}: designDepth narratives -> implementations`);
    }
    for (const method of retirement.nowBinding) {
      console.log(`  ${icon('warn')} ${at}${method}: its written steps are now binding, the whole list of what it calls: confirm they are, or delete them to leave the method open.`);
    }
    return retirement.rulesDepthNarratives;
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Narrative detail retirement failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Whether a retirement moves a design depth, a subsystem's or the rules', which the approval covers. */
function depthMoves(retirement: DetailRetirement): boolean {
  return retirement.depthsMoved.length > 0 || retirement.rulesDepthNarratives;
}

/** Plain doctor: what `--fix` would retire of the narrative detail, or null when it could not be planned (said here). */
function planNarrativeDetail(tally: Tally): DetailRetirement | null {
  try {
    return retireNarrativeDetail(false);
  } catch (e) {
    line(tally, 'warn', `Could not plan the narrative detail retirement: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Plain doctor: each implementation still declaring the retired "detail" dial,
 * each design depth of "narratives" with what it would become, and each method
 * whose written steps would become binding. Silent once the tree declares none.
 */
function reportNarrativeDetail(tally: Tally, retirement: DetailRetirement): void {
  if (retirement.rewritten.length === 0 && !depthMoves(retirement)) return;
  console.log(chalk.bold('Narrative detail'));
  for (const id of retirement.rewritten) line(tally, 'warn', `${id}: still declares the retired "detail" dial.`);
  for (const id of retirement.depthsMoved) line(tally, 'warn', `subsystem ${id}: designDepth "narratives" is retired and would become "implementations".`);
  if (retirement.rulesDepthNarratives) line(tally, 'warn', `project.yaml: ${RETIRED_DEPTH_FIELD} "narratives" is retired and would become "implementations".`);
  for (const method of retirement.nowBinding) line(tally, 'warn', `${method}: its written steps would become binding, the whole list of what it calls.`);
  line(tally, 'warn', depthMoves(retirement)
    ? 'Run `wairon doctor --fix` to retire them (a moved designDepth is a design change, so the approval re-opens and the human re-locks; removing "detail" re-opens none).'
    : 'Run `wairon doctor --fix` to retire them (no approval re-opens for it).');
  logger.blank();
}

/**
 * Plain doctor: whether the configuration is valid, each refused field with its
 * reason; the configuration itself, or null when none can be read. In a tree
 * another major wrote, what this release refuses is the upgrade's to move or to
 * name, never a value to write by hand. In a current one the retired depth is
 * `--fix`'s to move, and anything else the person's to correct first.
 */
function reportConfiguration(tally: Tally, where: TreeStanding | null, retirement: DetailRetirement | null): ProjectConfig | null {
  const { config, refused, reason } = readConfiguration();
  if (config) {
    line(tally, 'ok', '.wai/project.yaml is valid');
    return config;
  }
  if (where !== null && where.state !== 'current' && refused.length > 0) {
    const fields = refused.map((f) => f.path).join(', ');
    line(tally, 'warn', where.state === 'older'
      ? `.wai/project.yaml holds what wairon ${where.runningMajor} no longer reads (${fields}): \`wairon upgrade\` moves it, or names what to correct first`
      : `.wai/project.yaml holds what wairon ${where.runningMajor} does not read (${fields}): the release that reads this tree judges it`);
    return null;
  }
  const byHand = toCorrectByHand(refused, retirement);
  let next = ' — run `wairon doctor --fix` to move it';
  if (refused.length === 0) next = '. Correct it first: `wairon doctor --fix` repairs no spec until then';
  else if (byHand.length > 0) next = `. Correct ${byHand.map((f) => f.path).join(', ')} in .wai/project.yaml first: \`wairon doctor --fix\` repairs no spec until then`;
  line(tally, 'error', `.wai/project.yaml is invalid: ${reason}${next}`);
  return null;
}

/**
 * The per-project spec repairs, each idempotent and each writing the bound
 * project's own specs only: drop the foreign
 * narrative-step fields, regenerate the stored signatures, rewrite the stored
 * type spellings (printing the int and enum proposals and the positions
 * needing an author, none of which is written). Each failure is printed and
 * the next repair still runs.
 */
function repairProjectSpecs(who: string): void {
  const at = whoPrefix(who);
  // Drop every narrative-step field its own step type cannot have — the
  // leftovers of retypes made before the writer rebuilt a retyped step. The
  // field configures nothing, and no step's `type` is ever guessed at from it.
  try {
    const repairs = repairForeignStepFields(true);
    if (repairs.length > 0) {
      console.log(`  ${icon('ok')} ${at}Dropped foreign fields from ${repairs.length} narrative step(s):`);
      for (const repair of repairs) {
        console.log(`      ${repair.implementation}.${repair.method} step ${repair.stepNumber} (${repair.stepType}): ${repair.fields.join(', ')}`);
      }
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Narrative-step repair failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Regenerate every stored signature text its params contradict, and drop
  // every restatement equal to its method's signature source: exactly what any
  // later save of the spec would write.
  try {
    const signatures = repairSignatures(true);
    if (signatures.length > 0) {
      console.log(`  ${icon('ok')} ${at}Rewrote ${signatures.length} spec(s) into their stored signature form:`);
      for (const repair of signatures) {
        console.log(`      ${repair.kind} ${repair.specId}: ${describeSignatureRepair(repair)}`);
      }
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Signature repair failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Rewrite every stored type position that is an alias into its canonical
  // spelling (`Result<(), E>` → `result<void, E>` among them). The int and enum
  // proposals and the positions needing an author are printed, never written.
  try {
    const spellings = repairTypeSpellings(true);
    const rewritten = spellings.filter((repair) => repair.rewritten.length > 0);
    if (rewritten.length > 0) {
      const positions = rewritten.reduce((n, repair) => n + repair.rewritten.length, 0);
      console.log(`  ${icon('ok')} ${at}Rewrote ${positions} type position(s) in ${rewritten.length} spec(s) into their canonical spelling.`);
    }
    const proposals = spellings.flatMap((repair) => repair.proposals);
    if (proposals.length > 0) {
      console.log(`  ${icon('warn')} ${at}${proposals.length} number position(s) with int proposed — not written; confirm by writing int, or write float:`);
      for (const proposal of proposals) console.log(`      ${proposal.kind} ${proposal.specId} ${proposal.path}: "${proposal.written}" → ${proposal.stored} (proposed)`);
    }
    const enumProposals = spellings.flatMap((repair) => repair.enumProposals);
    if (enumProposals.length > 0) {
      console.log(`  ${icon('warn')} ${at}${enumProposals.length} string-literal union(s) with an enum proposed — not written; define the enum (sdd_add_type kind enum), then write its id:`);
      for (const proposal of enumProposals) console.log(`      ${describeEnumProposal(proposal)}`);
    }
    const authorNeeded = spellings.flatMap((repair) => repair.authorNeeded);
    if (authorNeeded.length > 0) {
      console.log(`  ${icon('warn')} ${at}${authorNeeded.length} type position(s) need an author — no rewrite can settle them:`);
      for (const problem of authorNeeded) {
        console.log(`      ${problem.kind} ${problem.specId} ${problem.path ?? ''}: "${problem.written}" — ${problem.replacement ? `write ${problem.replacement}` : problem.detail}`);
      }
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Type-spelling repair failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Retire wairon 6's `technologies`: each implementation declaring them is
  // re-saved without them, gaining a reach of the catalogue entry each moved
  // technology becomes. Before the gate below, so its findings read the retired
  // tree. Reaches are design: the approval of each implementation rewritten
  // re-opens.
  try {
    const retirement = retireTechnologies(true);
    if (retirement.technologies.length > 0) {
      const n = retirement.technologies.length;
      console.log(`  ${icon('ok')} ${at}Retired ${n} technolog${n === 1 ? 'y' : 'ies'} from ${retirement.rewritten.length} implementation(s); the approval of each re-opens:`);
      for (const tech of retirement.technologies) {
        console.log(`      ${tech.name}: ${tech.message}${tech.proposal ? ` Entry: ${JSON.stringify(tech.proposal)}` : ''}`);
      }
      if (retirement.technologies.some((t) => t.outcome === 'moved')) {
        console.log(`  ${icon('warn')} ${at}Each proposed entry's kind is "library": confirm it (api, partner, tool or runtime) with sdd_set_external_system or in ${retirement.catalogueFolder}.`);
      }
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Technologies retirement failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Fold each write-path Registry into its Store: a Registry is no longer a
  // write path (7.0). Its methods move with their narratives and code linkage,
  // every reference follows, its specs go. Before the gate below, so its
  // findings read the folded tree. A design change: the approval of every spec
  // it touches re-opens. A Registry it refuses is named with why, never touched.
  try {
    const fold = foldWriteRegistries(true);
    if (fold.folded.length > 0) {
      console.log(`  ${icon('ok')} ${at}Folded ${fold.folded.length} write-path Registr${fold.folded.length === 1 ? 'y' : 'ies'} into ${fold.folded.length === 1 ? 'its Store' : 'their Stores'}; the approval of each spec touched re-opens:`);
      for (const f of fold.folded) {
        console.log(`      ${f.registry} -> ${f.store}: ${f.methods.length} method(s)${f.methods.length ? ` (${f.methods.join(', ')})` : ''}, ${f.retargeted.length} spec(s) retargeted${f.joined.length ? `, dependencies joined: ${f.joined.join(', ')}` : ''}; deleted ${f.deleted.join(', ')}`);
        if (f.mentions.length > 0) console.log(`        prose still naming "${f.registry}" (reword it): ${f.mentions.join(', ')}`);
      }
    }
    for (const r of fold.refused) console.log(`  ${icon('warn')} ${at}Registry not folded — ${r}`);
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Registry fold failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  // Move the component allows of UNUSED_METHOD onto the contract methods the
  // project's own gate reports it at (wairon 6.0.0 moved the code there and
  // nothing moved the allows), and retarget the allows whose code was recoded
  // (RuleCode.recodedFrom) to the code that fires at their site now. An allow
  // none of whose methods fires is left.
  try {
    const recoded = recodedCodes();
    // Nothing to move or retarget: skip the gate run, which is the slow part on a large tree.
    if (relocateAllows([], false, recoded).length === 0) return;
    const config = loadProjectConfig();
    const gate = validateProject({ rules: config?.rules, projectType: config?.projectType }, config?.projectType);
    const wanted = new Set(['UNUSED_METHOD', 'UNUSED_COMPONENT', ...recoded.map((rc) => rc.code)]);
    const relocations = relocateAllows(gate.issues.filter((i) => wanted.has(i.code)), true, recoded);
    const moved = relocations.filter((r) => !r.left && r.recodedTo === undefined);
    if (moved.length > 0) {
      console.log(`  ${icon('ok')} ${at}Moved ${moved.length} UNUSED_METHOD allow(s) from a component onto its contract methods:`);
      for (const r of moved) {
        for (const [contract, methods] of Object.entries(r.moves)) console.log(`      ${r.component}: UNUSED_METHOD allow → ${contract} at ${methods.join(', ')}`);
      }
    }
    const retargeted = relocations.filter((r) => r.recodedTo !== undefined);
    if (retargeted.length > 0) {
      console.log(`  ${icon('ok')} ${at}Retargeted ${retargeted.length} allow(s) or severity setting(s) whose code was recoded, keeping each reason:`);
      for (const r of retargeted) {
        console.log(r.severity !== undefined
          ? `      ${r.component}: ${r.code} severity ${r.severity} → ${r.recodedTo}`
          : `      ${r.component}: ${r.code} allow at ${r.at} → ${r.recodedTo}`);
      }
    }
    for (const r of relocations.filter((x) => x.left)) {
      const left = `${r.component}: UNUSED_METHOD allow${r.at ? ` at ${r.at}` : ''} left in place`;
      console.log(r.unreached
        ? `  ${icon('warn')} ${at}${left} — ${r.component} is itself unreached (UNUSED_COMPONENT reports it once and never its methods): model its caller, or retarget the allow to UNUSED_COMPONENT with its reason; keep the decision.`
        : `  ${icon('warn')} ${at}${left} — no method of its contracts fires; the allow can go.`);
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}UNUSED_METHOD allow relocation failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Move every group folder and grouped type, component, contract,
 * implementation or subsystem file that sits outside the folder its parent
 * chain or group names (TYPE_GROUP_MISPLACED, GROUP_MISPLACED) to that folder.
 * Shallowest groups first, so moving a parent carries its children along; a
 * group whose chain is broken, or whose destination is taken, is left for a
 * hand. Only file locations change: nothing resolves through a folder, so no
 * spec is rewritten and the approval is untouched.
 */
function repairGroupPlacement(who: string): void {
  const at = whoPrefix(who);
  try {
    const moves = placeGroupFiles();
    if (moves.length > 0) {
      console.log(`  ${icon('ok')} ${at}Moved ${moves.length} group and grouped file(s) to the folder their group chain names:`);
      for (const move of moves) console.log(`      ${move}`);
    }
  } catch (e) {
    console.log(`  ${icon('error')} ${at}Group placement repair failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The group placement repair's moves, made and described. */
function placeGroupFiles(): string[] {
  {
    const own = <T extends { id: string }>(spec: T): boolean => !spec.id.includes('::');
    const groups = loadGroupSpecs().filter(own);
    if (groups.length === 0) return [];
    const scan = scanAllSpecs();
    const paths = scan.paths;
    const typeGroups = groups.filter((g) => holdsOf(g) === 'types');
    const components = loadComponentSpecs().filter(own);
    const misplaced: Array<{ kind: string; id: string; file: string; expectedDir?: string; folder: boolean }> = [
      ...misplacedGroupFiles(typeGroups, paths.group, paths.type, loadTypeSpecs().filter(own)).map((m) => ({ ...m, folder: m.kind === 'group' })),
      ...misplacedGroupMembers({
        groups,
        groupFiles: paths.group,
        subsystems: loadSubsystemSpecs().filter(own),
        components,
        interfaces: scan.interfaces.filter(own),
        implementations: scan.implementations.filter(own),
        subsystemFiles: paths.subsystem,
        componentFiles: paths.component,
        interfaceFiles: paths.interface,
        implementationFiles: paths.implementation,
      }),
    ];
    if (misplaced.length === 0) return [];
    // Folders already renamed: a later path under one is remapped to where it went.
    const renamed: Array<[string, string]> = [];
    const remap = (p: string): string => {
      for (const [from, to] of renamed) {
        if (p === from || p.startsWith(from + path.sep)) return to + p.slice(from.length);
      }
      return p;
    };
    const depth = (id: string): number => {
      let n = 0;
      for (let g = groups.find((x) => x.id === id); g?.parent !== undefined && n < groups.length; g = groups.find((x) => x.id === g!.parent)) n++;
      return n;
    };
    // Groups first (shallowest first), then the folders of subsystems and components, then single files.
    const rank = (m: { kind: string; folder: boolean }): number => (m.kind === 'group' ? 0 : m.folder ? 1 : 2);
    const ordered = [...misplaced].sort((a, b) => (rank(a) !== rank(b) ? rank(a) - rank(b) : a.kind === 'group' ? depth(a.id) - depth(b.id) : 0));
    const moves: string[] = [];
    for (const m of ordered) {
      if (m.expectedDir === undefined) continue;
      // The folder it belongs in was computed from where its group or parent sat; if that moved first, so did this.
      const expected = remap(path.normalize(m.expectedDir));
      if (m.folder) {
        // A group, a nested subsystem or a nested component: the whole folder moves (a component's contract and implementation travel in it).
        const from = path.dirname(remap(path.normalize(m.file)));
        if (from === expected || pathExists(expected)) continue;
        ensureDir(path.dirname(expected));
        renamePath(from, expected);
        renamed.push([from, expected]);
        moves.push(`${m.kind} ${m.id}: ${path.relative(getProjectRoot(), from)} → ${path.relative(getProjectRoot(), expected)}`);
      } else {
        const from = remap(path.normalize(m.file));
        const to = path.join(expected, path.basename(from));
        if (path.dirname(from) === expected || pathExists(to)) continue;
        ensureDir(expected);
        renamePath(from, to);
        moves.push(`${m.kind} ${m.id}: ${path.relative(getProjectRoot(), from)} → ${path.relative(getProjectRoot(), to)}`);
        // A flat pattern takes the owned members that sat beside it along (their place is beside it).
        if (m.kind === 'component') {
          for (const memberId of components.find((c) => c.id === m.id)?.owns ?? []) {
            const memberFile = paths.component[memberId];
            if (memberFile === undefined || memberId === m.id || path.basename(memberFile) === '.index.yaml') continue;
            const mFrom = remap(path.normalize(memberFile));
            const mTo = path.join(expected, path.basename(mFrom));
            if (path.dirname(mFrom) !== path.dirname(from) || pathExists(mTo)) continue;
            renamePath(mFrom, mTo);
            moves.push(`component ${memberId}: ${path.relative(getProjectRoot(), mFrom)} → ${path.relative(getProjectRoot(), mTo)}`);
          }
        }
      }
    }
    return moves;
  }
}

/** A member project below the bound root: the alias it is declared under, its directory, and whether it lies inside the root. */
interface MemberProject {
  alias: string;
  directory: string;
  inside: boolean;
}

/** Every member project below the bound root, as the family the tree forms now lists them (nearest first). */
function memberProjects(): MemberProject[] {
  const root = getProjectRoot();
  return projectFamily().nodes
    .filter((node) => node.namespace !== '' && node.directory && pathExists(node.directory))
    .map((node) => ({ alias: node.mountAlias ?? node.namespace, directory: node.directory, inside: !isOutsideRoot(root, node.directory) }));
}

/**
 * --fix for the parts: a part keeps its spec write lock in its own .wai, which
 * the root's .wai/.gitignore does not cover, so each part inside the bound root
 * — of the bound project or of a member project below it — gets the same
 * ignore line. A part fetched from git is the fetch cache's and is not written.
 */
function repairPartIgnores(): void {
  const root = getProjectRoot();
  let nodes: ReturnType<typeof projectFamily>['nodes'];
  try {
    nodes = projectFamily().nodes;
  } catch {
    return; // repairMembers names the unreadable family
  }
  for (const node of nodes) {
    for (const part of node.parts ?? []) {
      if (part.storage === 'git' || !part.directory || isOutsideRoot(root, part.directory)) continue;
      const wai = aiPathsAt(part.directory).root();
      if (!pathExists(wai)) continue;
      if (ignoreWriteLock(wai)) console.log(`  ${icon('ok')} [${part.alias}] .wai/.gitignore now ignores the spec write lock`);
    }
  }
}

/** The member projects not yet handled, as the family lists them now; a family that cannot be read is said here and gives none. */
function unhandledMembers(handled: Set<string>): MemberProject[] {
  try {
    return memberProjects().filter((m) => !handled.has(m.directory));
  } catch (e) {
    console.log(`  ${icon('error')} Could not read the family's members: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/**
 * --fix's cascade: each member inside the bound root gets the per-project
 * repairs, bound to its own root, each line marked with the member. One that
 * cannot be repaired from here is named with the command for its own directory.
 * A member whose rules depth moved reads again, and the members it declares,
 * which the family could not list before, join the loop.
 */
function repairMembers(): void {
  const handled = new Set<string>();
  const waiting = unhandledMembers(handled);
  while (waiting.length > 0) {
    const member = waiting.shift()!;
    handled.add(member.directory);
    let readsNow = false;
    try {
      readsNow = runWithProjectRoot(member.directory, () => repairMember(member));
    } catch (e) {
      console.log(`  ${icon('error')} [${member.alias}] Could not be repaired: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!readsNow) continue;
    for (const found of unhandledMembers(handled)) if (!waiting.some((m) => m.directory === found.directory)) waiting.push(found);
  }
}

/** The command a member that is not repaired from here takes, by where its tree stands; null for a current one. */
function memberUpgrade(member: MemberProject, where: TreeStanding): string | null {
  if (where.state === 'current') return null;
  const written = `written by wairon ${where.writtenMajor}, the running major is ${where.runningMajor}`;
  if (where.state === 'older') return `${written}: run \`wairon upgrade\` in ${member.directory}`;
  return `${written} (${member.directory}): ${where.advice ?? 'install the release that can read it'}`;
}

/** One member's repairs, bound to its root. Answers whether its rules depth moved, so that the members it declares read now. */
function repairMember(member: MemberProject): boolean {
  if (!projectConfigExists()) return false;
  // Another major's member is its upgrade's, as the bound project is, wherever it lies.
  const upgrade = memberUpgrade(member, standing(member.directory));
  if (upgrade !== null) {
    console.log(`  ${icon('warn')} [${member.alias}] ${upgrade}.`);
    return false;
  }
  if (!member.inside) {
    console.log(`  ${icon('warn')} [${member.alias}] lies outside this project (${member.directory}): run \`wairon doctor --fix\` there to repair it.`);
    return false;
  }
  // A part's write lock lives in its own .wai: ignored like the root's, or it is committed.
  if (ignoreWriteLock(AI_PATHS.root())) console.log(`  ${icon('ok')} [${member.alias}] .wai/.gitignore now ignores the spec write lock`);
  // First, as for the bound project: its configuration may not read before.
  const moved = repairNarrativeDetail(member.alias);
  const { config, reason } = readConfiguration();
  if (!config) {
    console.log(`  ${icon('warn')} [${member.alias}] its .wai/project.yaml is invalid (${reason}): correct it first, its other repairs wait until then.`);
    return moved;
  }
  repairProjectSpecs(member.alias);
  repairGroupPlacement(member.alias);
  repairMemberSurfaces(member.alias);
  return moved;
}

/**
 * --fix's cascade, the agent surfaces of one member (bound to its root, inside
 * the parent's): the derived context documents, the skills, the injected guide
 * and the project-scoped .mcp.json, so an assistant opened in the member's own
 * folder has the wairon tools and a current guide. The same rules as the
 * parent's: only this project's own files are written, and the machine-wide
 * registrations (a global Antigravity config) stay the parent's one plan, so a
 * member never asks a second time for a write outside the project root. A
 * part has no agent surfaces of its own: its parent's serve it.
 */
function repairMemberSurfaces(alias: string): void {
  const who = whoPrefix(alias);
  try {
    const config = loadProjectConfig();
    if (!config || isPart(config)) return;
    const targets = activeTargetTypes(config);
    syncContextFiles();
    exportSddSkills(targets);
    const guides = reinjectLocalGuides(getProjectRoot(), targets);
    console.log(`  ${icon('ok')} ${who}Regenerated context files, skills, and ${guides.length} local guide(s).`);
    removePluginServedEntries(config);
    if (targets.includes('claude') && !pluginTargetTypes(config).includes('claude')) {
      const install: McpInstallOptions = { backend: 'claude', global: false };
      const writes = planMcpInstall(install);
      if (writes.some((w) => w.outsideProject)) return;
      if (writes.some((w) => !w.upToDate)) {
        runMcpInstall(install);
        console.log(`  ${icon('ok')} ${who}Registered the wairon MCP server in its .mcp.json.`);
      }
    }
  } catch (e) {
    console.log(`  ${icon('warn')} ${who}Could not repair its agent surfaces: ${e instanceof Error ? e.message : String(e)} — run \`wairon doctor --fix\` in ${getProjectRoot()}.`);
  }
}

/**
 * What an assistant opened in this project's own folder lacks, bound to the
 * project's root: the project-scoped .mcp.json entry, the injected guide, the
 * derived context documents, the skills. Read-only; none for a part.
 */
function memberSurfaceProblems(): string[] {
  const config = loadProjectConfig();
  if (!config || isPart(config)) return [];
  const targets = activeTargetTypes(config);
  const problems: string[] = [];
  const served = pluginTargetTypes(config);
  if (targets.includes('claude') && !served.includes('claude') && mcpEntryHealth(claudeMcpConfigPath(false), false).mark !== 'ok') problems.push('no working .mcp.json entry');
  if (served.includes('claude') && holdsWaironEntry(claudeMcpConfigPath(false))) problems.push('a .mcp.json entry the plugin already provides');
  const stale = new Set(staleDerivedDocs().map((f) => path.resolve(f)));
  if (derivedDocPaths().some((p) => !pathExists(p) || stampVerdict(readFileOrNull(p)).mark !== 'ok' || stale.has(path.resolve(p)))) problems.push('stale or missing context');
  const guides = targets.map((t) => localGuideFilePath(getProjectRoot(), t)).filter((g): g is string => g !== null);
  if (guides.some((g) => !pathExists(g) || stampVerdict(readFileOrNull(g)).mark !== 'ok')) problems.push('stale or missing guide');
  if (targets.some((t) => { const f = checkSkillFreshness(t); return f.dir && (f.stale.length > 0 || f.missing.length > 0 || f.duplicate.length > 0); })) problems.push('stale or missing skills');
  return problems;
}

/** The repairs one member with a configuration that reads has pending, bound to its root: each kind with how many. */
function memberRepairs(retirement: DetailRetirement | null): string[] {
  const spellings = repairTypeSpellings(false);
  const stepFields = repairForeignStepFields(false).length;
  const signatures = repairSignatures(false).length;
  const respell = spellings.reduce((n, r) => n + r.rewritten.length, 0);
  const proposals = spellings.reduce((n, r) => n + r.proposals.length + r.enumProposals.length, 0);
  const authorNeeded = spellings.reduce((n, r) => n + r.authorNeeded.length, 0);
  const technologies = retireTechnologies(false).technologies.length;
  const registries = foldWriteRegistries(false).folded.length;
  const detail = retirement ? retirement.rewritten.length + retirement.depthsMoved.length : 0;
  const surfaces = memberSurfaceProblems();
  return [
    stepFields ? `${stepFields} step(s) with foreign fields` : '',
    signatures ? `${signatures} spec(s) with stale signatures` : '',
    respell ? `${respell} type position(s) to respell` : '',
    proposals ? `${proposals} proposal(s)` : '',
    authorNeeded ? `${authorNeeded} position(s) needing an author` : '',
    technologies ? `${technologies} technolog${technologies === 1 ? 'y' : 'ies'} to retire` : '',
    detail ? `${detail} spec(s) declaring the retired narrative detail or design depth` : '',
    registries ? `${registries} write-path Registr${registries === 1 ? 'y' : 'ies'} to fold` : '',
    surfaces.length ? `agent surfaces: ${surfaces.join(', ')}` : '',
  ].filter(Boolean);
}

/**
 * What plain doctor says of one member, bound to its root: nothing, or one
 * line for each thing pending. Its narrative detail is planned first, since a
 * rules depth of `narratives` leaves its configuration unreadable, and what
 * reads that configuration is planned only once it reads.
 */
function memberPending(member: MemberProject): string[] {
  if (!projectConfigExists()) return [];
  const upgrade = memberUpgrade(member, standing(member.directory));
  if (upgrade !== null) return [upgrade];
  const fix = member.inside
    ? '`wairon doctor --fix` here cascades into it'
    : `run \`wairon doctor --fix\` in ${member.directory}`;
  const pending: string[] = [];
  let retirement: DetailRetirement | null = null;
  try {
    retirement = retireNarrativeDetail(false);
  } catch (e) {
    pending.push(`could not plan its narrative detail retirement: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (retirement?.rulesDepthNarratives) {
    pending.push(`${RETIRED_DEPTH_FIELD} "narratives" is retired and would become "implementations" — ${fix}; its other repairs are planned once its configuration reads`);
  }
  const { config, refused, reason } = readConfiguration();
  if (config) {
    const repairs = memberRepairs(retirement);
    return repairs.length > 0 ? [...pending, `${repairs.join(', ')} — ${fix}`] : pending;
  }
  const byHand = toCorrectByHand(refused, retirement);
  if (refused.length === 0 || byHand.length > 0) {
    pending.push(`its .wai/project.yaml is invalid (${byHand.length > 0 ? refusedFieldsText(byHand) : reason}): correct it in ${member.directory} first, no spec of it is repaired until then`);
  }
  return pending;
}

/** Plain doctor: what each member has pending, planned bound to its root; silent when none has anything. No member keeps the others from being planned. */
function reportMemberRepairs(tally: Tally): void {
  const pending: string[] = [];
  for (const member of memberProjects()) {
    try {
      for (const text of runWithProjectRoot(member.directory, () => memberPending(member))) pending.push(`member ${member.alias}: ${text}`);
    } catch (e) {
      pending.push(`member ${member.alias}: could not be planned: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (pending.length === 0) return;
  console.log(chalk.bold('Members'));
  for (const text of pending) line(tally, 'warn', text);
  logger.blank();
}

// ── writes outside the project root ─────────────────────────────────────────

/** One MCP install doctor makes, with what it would write. */
interface PlannedInstall {
  install: McpInstallOptions;
  writes: McpConfigWrite[];
}

/**
 * Steps 26-33 of --fix: register or repair the MCP server. Claude uses the
 * project's .mcp.json; Antigravity (agy) only reads its GLOBAL mcp_config.json,
 * so for it the registration is a write outside the project. Every install is
 * planned first: one that stays inside the project root runs at once, as it
 * always has; one that would replace a machine-wide file — and the legacy
 * global plugin's retirement — is printed as its own plan and made only once
 * confirmed (--yes counts only together with --global).
 */
async function repairMcpRegistration(options: DoctorOptions, targets: string[]): Promise<void> {
  const installs: McpInstallOptions[] = [];
  const config = loadProjectConfig();
  const served = config ? pluginTargetTypes(config) : [];
  // A target the wairon plugin serves gets no entry: the one a project file holds is taken out instead.
  if (config) removePluginServedEntries(config);
  if (targets.includes('claude') && !served.includes('claude')) installs.push({ backend: 'claude', global: false });
  const gemini = (targets.includes('gemini') || targets.includes('agy')) && !geminiPluginServed(targets, served);
  // Global for Antigravity (the file it reads); also fine for the Gemini CLI.
  if (gemini) installs.push({ backend: 'gemini', global: targets.includes('agy') });
  // An Antigravity install writes only the machine-wide file; a project
  // .gemini/settings.json that is already there is registered and reported by
  // doctor too, so --fix repairs it with the same install (the project-scoped one).
  if (targets.includes('agy') && files.exists(fromProjectRoot('.gemini', 'settings.json'))) {
    installs.push({ backend: 'gemini', global: false });
  }

  const outside: PlannedInstall[] = [];
  for (const install of installs) {
    let writes: McpConfigWrite[];
    try {
      writes = planMcpInstall(install);
    } catch (e) {
      console.log(`  ${icon('warn')} MCP install for ${install.backend} could not be planned: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    if (writes.some((w) => w.outsideProject && !w.upToDate)) outside.push({ install, writes });
    else installMcp(install);
  }

  // Cleanup/migration (belongs in --fix, not install): the legacy plugin whose
  // name collides with the wairon MCP server.
  const plugin = gemini ? findLegacyPlugin() : null;
  if (outside.length === 0 && !plugin) return;

  printOutsideWrites(outside, plugin);
  if (!(await confirmOutsideWrites(options))) return;
  for (const planned of outside) installMcp(planned.install);
  if (plugin) retireLegacyPlugin();
}

/**
 * Take the wairon entry out of the project files of the backends the wairon plugin serves: the plan
 * (no --backend named) marks each such write as a removal, and the install makes it. Nothing is
 * written for a project the plugin serves nowhere.
 */
function removePluginServedEntries(config: NonNullable<ReturnType<typeof loadProjectConfig>>): void {
  if (pluginTargetTypes(config).length === 0) return;
  try {
    if (planMcpInstall({}).some((w) => w.removes && !w.upToDate)) runMcpInstall({});
  } catch (e) {
    console.log('  ' + icon('warn') + ' Removing the project wairon MCP entry the plugin provides failed: ' + (e instanceof Error ? e.message : String(e)));
  }
}

/** One install, its failure reported as a warning rather than ending --fix. */
function installMcp(install: McpInstallOptions): void {
  try {
    runMcpInstall(install);
  } catch (e) {
    console.log(`  ${icon('warn')} MCP install for ${install.backend} failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Step 30: every write outside the project root, as its own plan — file, old value, new value. */
function printOutsideWrites(outside: PlannedInstall[], plugin: string | null): void {
  console.log(`  ${icon('warn')} ${chalk.bold('Writes outside this project')} — machine-wide state every project on this machine shares:`);
  for (const { writes } of outside) {
    for (const w of writes.filter((x) => x.outsideProject && !x.upToDate)) {
      console.log(`      ${w.path} (${w.backend} MCP registration)`);
      console.log(`        mcpServers.wairon now: ${describeMcpEntry(w.before)}`);
      console.log(`        mcpServers.wairon new: ${describeMcpEntry(w.after)}`);
      console.log('        the file is backed up beside itself before it is replaced');
    }
  }
  if (plugin) console.log(`      ${plugin} (legacy Antigravity plugin) — moved aside, not deleted`);
}

/** An MCP entry as the plan prints it: its JSON, any bearer credential redacted, summarised when large. */
function describeMcpEntry(entry: unknown): string {
  if (entry === undefined || entry === null) return '(none)';
  const text = JSON.stringify(entry, (key, value) =>
    (key === 'Authorization' && typeof value === 'string' ? value.replace(/^(\S+\s+).+$/, '$1***') : value));
  const LIMIT = 200;
  return text.length <= LIMIT ? text : `${text.slice(0, LIMIT)}… (${text.length} characters)`;
}

/**
 * Step 30's question: the writes outside the project root take their OWN
 * consent. --yes answers it only together with --global; a terminal asks; a run
 * with neither skips every one of them and says so.
 */
async function confirmOutsideWrites(options: DoctorOptions): Promise<boolean> {
  if (options.yes && options.global) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const why = options.global
      ? 'no terminal to confirm them'
      : (options.yes ? '--yes does not cover a write outside the project without --global' : 'no terminal to confirm them and no --global');
    console.log(`  ${icon('warn')} Skipped the writes outside this project: ${why}. Nothing outside the project was written — re-run with \`wairon doctor --fix --yes --global\` to apply them.`);
    return false;
  }
  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
    { type: 'confirm', name: 'confirmed', message: 'Apply the writes outside this project listed above?', default: false },
  ]);
  if (!confirmed) console.log(`  ${icon('warn')} Skipped the writes outside this project. Nothing outside the project was written.`);
  return confirmed;
}

// ── transaction recovery ────────────────────────────────────────────────────

/** doctor --fix, first: roll back (or clean up) every family migration a crash left unfinished under this root. */
function recoverTransactions(tally: Tally): void {
  let recovered: RecoveredTransaction[];
  try {
    recovered = migrations.recover(getProjectRoot(), true);
  } catch (e) {
    console.log(`  ${icon('error')} Could not recover unfinished family migrations: ${e instanceof Error ? e.message : String(e)}`);
    tally.error++;
    return;
  }
  for (const t of recovered) {
    const what = `the ${t.verb} migration ${t.id} (coordinator phase ${t.phase})`;
    if (t.action === 'rolled-back') console.log(`  ${icon('ok')} Rolled back ${what}: ${t.detail}.`);
    else if (t.action === 'cleaned') console.log(`  ${icon('ok')} Cleaned up ${what}: ${t.detail}.`);
    else {
      console.log(`  ${icon('error')} Could not resolve ${what}: ${t.detail}.`);
      tally.error++;
    }
  }
}

/** Plain doctor: where the tree stands against the running wairon major, or null when it cannot be told. */
function reportMajor(tally: Tally): TreeStanding | null {
  let where: TreeStanding;
  try {
    where = standing(getProjectRoot());
  } catch (e) {
    line(tally, 'warn', `Could not read where the tree stands: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (where.state === 'current') {
    line(tally, 'ok', `Major: written by wairon ${where.writtenMajor}, the running major`);
  } else if (where.state === 'older') {
    // An unstamped tree carries no major: it predates the stamp, so it was
    // written by wairon 6.0 or by wairon 5, which `wairon upgrade` tells apart.
    const written = where.stamped
      ? `written by wairon ${where.writtenMajor}`
      : `unstamped, written by wairon ${where.writtenMajor}.0 or earlier`;
    line(tally, 'error', `Major: ${written}, the running major is ${where.runningMajor} — run \`wairon upgrade\`; the fixes and the commands wait for it${where.stamped ? '' : ' (a wairon 5 tree is refused there with the way forward)'}`);
  } else {
    line(tally, 'error', `Major: written by wairon ${where.writtenMajor}, the running major is ${where.runningMajor} (${where.state === 'newer' ? 'newer' : 'out of the upgrade window'}) — ${where.advice ?? 'install the release that can read it'}`);
  }
  return where;
}

/** Plain doctor: each unfinished family migration under this root, as an error pointing at --fix. */
function reportPendingTransactions(tally: Tally): void {
  let pending: RecoveredTransaction[];
  try {
    pending = migrations.recover(getProjectRoot(), false);
  } catch (e) {
    line(tally, 'error', `Could not read the family-migration transactions: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  for (const t of pending) {
    line(tally, 'error', `Unfinished family migration ${t.id} (${t.verb}, coordinator phase ${t.phase}; owners: ${t.owners.map((o) => path.relative(getProjectRoot(), o) || '.').join(', ')}) — run \`wairon doctor --fix\` to roll it back`);
  }
}

/** Plain doctor: the spec tree's write lock, when a live generation is present in .wai/.spec-write.lock/ — who holds it, and whether the next write waits or breaks it. */
function reportTreeLock(tally: Tally): void {
  let lock: TreeLockState | null;
  try {
    lock = inspectLock();
  } catch {
    return;
  }
  if (!lock) return;
  const rel = path.relative(getProjectRoot(), lock.file).split(path.sep).join('/');
  const age = `${Math.round(lock.ageMs / 1000)}s old`;
  if (lock.holder === 'live' && !lock.breaks) {
    line(tally, 'warn', `${rel} is held by process ${lock.pid} (${age}): a spec write is under way, and every other write waits for it. Run doctor again once it finishes.`);
    return;
  }
  if (lock.holder === 'remote') {
    // Another host or PID namespace: its liveness cannot be probed from here, so only the stale age frees it.
    const where = [
      lock.identity?.host !== undefined && lock.identity.host !== '' ? `host ${lock.identity.host}` : '',
      lock.identity?.pidNamespace !== undefined ? `PID namespace ${lock.identity.pidNamespace}` : '',
    ].filter(Boolean).join(', ');
    line(tally, 'warn', `${rel} is present (${age}) and its holder is on another host or PID namespace${where ? ` (${where})` : ''}, so its liveness cannot be checked from here: it is taken over only once it is older than the stale age${lock.breaks ? ' (it is now, so the next spec write takes it over)' : ', until then every other write waits'}. Nothing is lost — it is a lock, not a spec.`);
    return;
  }
  const why = lock.holder === 'unreadable'
    ? 'no holder can be read from it (a foreign or truncated file)'
    : lock.holder === 'gone' ? `the process it names (${lock.pid}) is gone` : `process ${lock.pid} has held it longer than any write takes`;
  line(tally, 'warn', `${rel} is present (${age}) and ${why}: ${lock.breaks ? 'the next spec write breaks it and goes ahead' : 'the next spec write breaks it once it is 10s old'}. Nothing is lost — it is a lock, not a spec; deleting it by hand is safe when no wairon session is writing.`);
}

/** One signature repair in a line: the methods whose text is regenerated, and the restatements dropped. */
function describeSignatureRepair(repair: { regenerated: { method: string }[]; dropped: string[] }): string {
  const parts: string[] = [];
  if (repair.regenerated.length > 0) parts.push(`regenerates the text of ${repair.regenerated.map((s) => s.method).join(', ')}`);
  if (repair.dropped.length > 0) parts.push(`drops the restated signature of ${repair.dropped.join(', ')}`);
  return parts.join('; ');
}

/** A spec's planned respellings in a few words: the first ones, `written → stored`, and how many more. */
function describeRespellings(respellings: { written: string; stored: string }[]): string {
  const shown = respellings.slice(0, 3).map((r) => `${r.written} → ${r.stored}`);
  const more = respellings.length - shown.length;
  return more > 0 ? `${shown.join('; ')}; and ${more} more` : shown.join('; ');
}

function printSummary(tally: Tally): void {
  if (tally.error === 0 && tally.warn === 0) {
    logger.success('All checks passed — everything is current.');
  } else {
    const parts: string[] = [];
    if (tally.error > 0) parts.push(chalk.red(`${tally.error} error(s)`));
    if (tally.warn > 0) parts.push(chalk.yellow(`${tally.warn} warning(s)`));
    console.log(`${chalk.bold('Summary:')} ${parts.join(', ')}.`);
    if (tally.warn > 0 && tally.error === 0) {
      // Each warning line names its own remedy; a generic one (`wairon generate`) misled when
      // only, say, conformance warnings were left.
      logger.info('Each warning above names how to clear it.');
    }
  }
  logger.blank();
}
