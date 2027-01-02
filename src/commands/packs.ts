import { files } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { scaffoldPack, buildPack as sdkBuildPack, extractPack, inspectArchive, packContentDigest } from '@wairon/sdk';
import type { PackScaffoldRequest, PackBuildResult, PackExtractionResult } from '@wairon/sdk';
import { logger } from '../utils/logger.js';
import { getProjectRoot, readFileOrNull } from '../utils/fs.js';
import { downloadFile } from '../utils/download.js';
import { PacksNotLoaded, ProjectNotInitializedError } from '../utils/errors.js';
import type { PackSelection } from '../models/project.js';
import { isNewerVersion } from '../utils/version.js';
import { withFileLock } from '../utils/file-lock.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import * as registry from './registry.js';
import type { RegistryResolution } from './registry.js';
// validator_portal: the pack impact every pack-selecting command shows before it writes.
import { measurePackImpact, resolvedPacks } from '../core/validation.js';
// surface_portal: the inputs lock's packs section, which a sync records.
import { recordPacks } from '../core/surface-portal.js';
import type { PackCandidate, PackImpact } from '../models/pack-impact.js';
import {
  discoverPacks,
  globalPacksDir,
  packInstallLockFile,
  findPackDeclaring,
  loadExtensionPacks,
  packDirEntry,
  packEntryLabel,
  packEntryRef,
  globalPacksEnabled,
  type PackScope,
} from '../core/index.js';
// The pack store and the project configuration reached through sdd_core's
// PUBLISHED surface (the core barrel is core_portal's realization) rather than by
// importing the store or configuration modules — same shape as every other cli_*
// adapter's hop into core.
import {
  packStoreDir,
  listInstalledPacks,
  resolveInstalledPack,
  installPackFromDirectory,
  uninstallPack,
  type InstalledPack,
  projectConfigExists,
  loadProjectConfig,
  registerPackRef,
  deregisterPackRef,
  upsertPackSelection,
  removePackSelection,
  markSelectionsBundled,
  packManifest,
} from '../core/index.js';

/** The flags of the `wairon pack` subcommands, as the CLI
 *  hands them to the runner; each subcommand reads only the ones it takes. */
export interface PackCommandOptions {
  /** Act on the global pack store instead of the project's. */
  global?: boolean;
  /** init: declarative (default) or code. */
  kind?: string;
  /** init: the directory to scaffold into. */
  dir?: string;
  /** init: scaffold a skill too. */
  skill?: boolean;
  /** build: where to write the archive. */
  out?: string;
  /** use: where to take the pack from. */
  source?: string;
  /** use: vendor the pack into the project bundle. */
  bundle?: boolean;
  /** use: pin the resolved version. */
  pin?: boolean;
  /** bundle: every selection the project declares. */
  all?: boolean;
  /** Apply without showing the impact report first. `init` accepts it too and
   *  ignores it: scaffolding never prompts, and a script passing -y to every
   *  pack command must not be refused. */
  yes?: boolean;
  /** install: read the source as a registry name even when a path of that name exists. */
  registry?: boolean;
  /** install, sync: consent to a code pack whose publisher is not verified (--yes is not this consent). */
  allowUnverifiedCode?: boolean;
}

/** pack_install_options — the switches of `wairon pack install` that concern the registry. */
export interface PackInstallOptions {
  /** Read the source as a registry name even when a path of that name exists (--registry). */
  registry?: boolean;
  /** Consent, given up front, to install a code pack whose publisher is not verified (--allow-unverified-code). */
  allowUnverifiedCode?: boolean;
}

// ---------------------------------------------------------------------------
// pack command family — author, install, inspect, and remove extension packs.
//
// A pack is a plain file (or directory with a pack entry file) providing
// profiles, language tables, and rules; wairon just reads and imports it.
// Authoring goes through the @wairon/sdk portal: `pack init` scaffolds a pack
// project, `pack build` emits an installable `.wpack` archive.
//
// `pack add` INSTALLS a pack. A .wpack/.zip source is safely extracted (via the
// SDK) into .wai/packs/<name>/ and the directory registered; a plain file/dir
// source is VENDORED as before: project scope copies it into .wai/packs/ and
// registers it in project.yaml (committed → CI and every clone enforce it);
// --global copies it into ~/.wairon/packs (WAIRON_PACKS_DIR), which is
// auto-loaded for every project on this machine. A wrapper product's installer
// is just one `wairon pack add <file.wpack>` — these commands are equally
// usable by hand.
// ---------------------------------------------------------------------------

interface PackProbe {
  name?: string;
  profiles: number;
  languages: number;
  rules: number;
  skills: number;
  patterns: number;
  error?: string;
}

/** Load a single pack ref in isolation to learn its name/contents. */
function probePack(ref: string, baseRoot: string, scope: PackScope): PackProbe {
  const loaded = loadExtensionPacks([{ ref, scope }], baseRoot);
  if (loaded.errors.length) return { profiles: 0, languages: 0, rules: 0, skills: 0, patterns: 0, error: loaded.errors[0] };
  return {
    name: loaded.packNames[0],
    profiles: Object.keys(loaded.profiles).length,
    languages: Object.keys(loaded.languages).length,
    rules: loaded.rules.length,
    skills: loaded.skills.length,
    patterns: loaded.patterns.length,
  };
}

function describe(probe: PackProbe): string {
  const parts = [`${probe.profiles} profile(s)`, `${probe.languages} language(s)`, `${probe.rules} rule(s)`];
  if (probe.skills) parts.push(`${probe.skills} skill(s)`);
  if (probe.patterns) parts.push(`${probe.patterns} pattern(s)`);
  return parts.join(', ');
}

/** The unit to vendor: the file itself, or the whole directory of a directory pack. */
function resolveSourceUnit(source: string): { abs: string; isDir: boolean } {
  const abs = path.resolve(source);
  if (!files.exists(abs)) {
    throw new Error(`Pack source "${source}" does not exist.`);
  }
  const isDir = files.stat(abs).isDirectory();
  if (isDir && !packDirEntry(abs)) {
    throw new Error(`"${source}" is a directory without a pack entry file (pack.yaml | pack.cjs | index.cjs | ...).`);
  }
  return { abs, isDir };
}

/**
 * Write a pack into `packsDir` holding the folder's install lock, the one the
 * hosted server and every other installer take, so two installs take turns.
 * Under the lock, a pack declaring a name another pack there already declares
 * is refused, naming that pack: both would list under one name. A ref at or
 * under one of `except` (the install's own target, its source) is no clash.
 */
function writeUnderInstallLock(packsDir: string, scope: PackScope, declared: string | undefined, except: string[], write: () => void, selectedNames?: Array<string | undefined>): void {
  const lockFile = packInstallLockFile(packsDir, scope);
  files.ensureDir(path.dirname(lockFile));
  withFileLock(lockFile, () => {
    // A name the project selects is the more precise refusal: checked first.
    if (selectedNames) refuseSelectedName(selectedNames);
    const installed = declared ? findPackDeclaring(packsDir, declared, except) : null;
    if (installed !== null) {
      const remove = `wairon pack remove ${installed}${scope === 'global' ? ' --global' : ''}`;
      throw new Error(
        `A pack declaring the name "${declared}" is already installed as "${installed}" in ${packsDir}. `
        + `Remove it first (\`${remove}\`), or install from a source named "${installed}" to replace it.`,
      );
    }
    write();
  });
}

/**
 * Refuse a pack added by path into the project's .wai/packs under a name the
 * project selects from the pack store (`pack use`): its folder is the
 * selection's bundle folder, and the project would register the pack twice.
 * `names` are the name the pack declares and its folder's name.
 */
function refuseSelectedName(names: Array<string | undefined>): void {
  const selected = (loadProjectConfig()?.extensions?.packs ?? [])
    .filter((e): e is PackSelection => typeof e !== 'string')
    .map((s) => s.name);
  const name = names.find((n) => n !== undefined && selected.includes(n));
  if (name !== undefined) {
    throw new Error(
      `This project selects the pack "${name}" from the pack store (\`wairon pack use\`), so a pack added by path under that name would register it twice. `
      + `Drop the selection first (\`wairon pack unuse ${name}\`).`,
    );
  }
}

/** Run an install step, reporting a refusal or failure as the command's error. */
function reported(step: () => void): boolean {
  try {
    step();
    return true;
  } catch (e) {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
    return false;
  }
}

/** A .wpack / .zip archive source is installed via the SDK, not vendored verbatim. */
function isArchiveRef(source: string): boolean {
  return /\.(wpack|zip)$/i.test(source);
}

export async function addPack(source: string, global?: boolean, yes?: boolean): Promise<void> {
  const options = { global, yes };
  // ZIP-aware: a .wpack/.zip source is inspected + safely extracted via the SDK
  // and its DIRECTORY registered; a plain file/dir source falls through to the
  // unchanged vendoring path below.
  if (isArchiveRef(source)) {
    await addPackFromArchive(source, options);
    return;
  }

  const { abs } = resolveSourceUnit(source);

  // Verify the pack loads BEFORE vendoring it anywhere.
  const scope: PackScope = options.global ? 'global' : 'project';
  const probe = probePack(abs, path.dirname(abs), scope);
  if (probe.error) {
    logger.error(probe.error);
    process.exitCode = 1;
    return;
  }

  if (options.global) {
    const destDir = globalPacksDir();
    const dest = path.join(destDir, path.basename(abs));
    files.ensureDir(destDir);
    const placed = reported(() => writeUnderInstallLock(destDir, 'global', probe.name, [dest], () => {
      if (path.resolve(dest) !== abs) files.copy(abs, dest, { recursive: true, force: true });
    }));
    if (!placed) return;
    logger.success(`Installed pack "${probe.name}" globally: ${dest}`);
    logger.info(`${describe(probe)} — auto-loaded for every project on this machine (WAIRON_PACKS_DIR / ~/.wairon/packs).`);
    logger.info('Note: repo-defining doctrine belongs in project packs (committed); use `wairon pack add <source>` inside the project for that.');
    return;
  }

  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first, or use --global for a machine-wide install.');
    process.exitCode = 1;
    return;
  }

  const root = getProjectRoot();
  const relRef = `.wai/packs/${path.basename(abs)}`;
  // Steps 11-15: the impact before anything is vendored or registered — the
  // probed manifest supplied as the candidate, since nothing is on disk yet.
  if (!unattended(options.yes) && !(await confirmPackWrite({ entry: relRef }, abs, `Apply the pack "${probe.name}" to this project?`))) return;
  const packsDir = path.join(root, '.wai', 'packs');
  const dest = path.join(packsDir, path.basename(abs));
  files.ensureDir(packsDir);
  let registered = false;
  const placed = reported(() => writeUnderInstallLock(packsDir, 'project', probe.name, [dest], () => {
    if (path.resolve(dest) !== abs) files.copy(abs, dest, { recursive: true, force: true });
    // Registered under the same lock, so a `pack use` of this name takes turns with it.
    registered = registerPackRef(relRef);
  }, [probe.name, path.basename(dest)]));
  if (!placed) return;

  if (registered) {
    logger.success(`Vendored pack "${probe.name}" into ${relRef} and registered it in .wai/project.yaml.`);
  } else {
    // The locked write above already refreshed the vendored copy.
    logger.success(`Pack "${probe.name}" already registered — refreshed ${relRef} from the source.`);
  }
  logger.info(`${describe(probe)} — commit .wai/ so CI and every clone enforce it.`);
  if (unattended(options.yes)) sayAppliedUnseen(probe.name ?? path.basename(abs), relRef);
}

/**
 * Install a `.wpack`/`.zip` archive: read its bytes, safely extract it via the
 * SDK into .wai/packs/<name>/ (project) or <globalPacksDir>/<name>/ (--global)
 * — the pack name comes from the extraction result's manifest — then register
 * the resulting DIRECTORY ref exactly like vendoring does. The pack is probe-
 * loaded before anything is registered, so a malformed/unsafe archive fails
 * cleanly and leaves no partial registration.
 */
async function addPackFromArchive(source: string, options: { global?: boolean; yes?: boolean }): Promise<void> {
  const abs = path.resolve(source);
  if (!files.exists(abs) || !files.stat(abs).isFile()) {
    logger.error(`Pack archive "${source}" does not exist.`);
    process.exitCode = 1;
    return;
  }

  const scope: PackScope = options.global ? 'global' : 'project';

  // Resolve the base packs directory (project scope requires a project).
  let baseDir: string;
  if (options.global) {
    baseDir = globalPacksDir();
  } else {
    if (!projectConfigExists()) {
      logger.error('Not inside a wairon project — run `wairon init` first, or use --global for a machine-wide install.');
      process.exitCode = 1;
      return;
    }
    baseDir = path.join(getProjectRoot(), '.wai', 'packs');
  }

  // Extract into a staging directory OUTSIDE the project first: the pack's own
  // name (and thus its final directory) is only known from the extraction
  // result's manifest, and nothing may land in the project before the impact
  // was shown and accepted.
  const bytes = files.readBytes(abs);
  const staging = files.makeTempDir(path.join(os.tmpdir(), 'wairon-wpack-staging-'));
  const dropStaging = (): void => { try { files.remove(staging); } catch { /* temp */ } };
  let result: PackExtractionResult;
  try {
    result = extractPack(bytes, staging);
  } catch (err) {
    dropStaging();
    logger.error(`Failed to extract pack archive "${path.basename(abs)}": ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  // Probe-verify the extracted pack loads BEFORE placing or registering anything.
  const name = result.name;
  const probe = probePack(staging, path.dirname(staging), scope);
  if (probe.error) {
    dropStaging();
    logger.error(probe.error);
    process.exitCode = 1;
    return;
  }

  // The impact before anything is placed or registered, for a project.
  const relRef = `.wai/packs/${name}`;
  if (!options.global && !unattended(options.yes)
    && !(await confirmPackWrite({ entry: relRef }, staging, `Apply the pack "${probe.name ?? name}" to this project?`))) {
    dropStaging();
    return;
  }

  // Relocate the extracted tree to <name>/ (replacing any prior copy).
  const destDir = path.join(baseDir, name);
  files.ensureDir(baseDir);
  let registered = false;
  const placed = reported(() => writeUnderInstallLock(baseDir, scope, probe.name, [destDir, staging], () => {
    if (files.exists(destDir)) files.remove(destDir);
    files.copy(staging, destDir, { recursive: true });
    // A project registers the folder under the same lock, so a `pack use` of
    // this name takes turns with it.
    if (!options.global) registered = registerPackRef(relRef);
  }, options.global ? undefined : [probe.name, name]));
  dropStaging();
  if (!placed) return;

  if (options.global) {
    logger.success(`Installed pack "${probe.name ?? name}" globally: ${destDir}`);
    logger.info(`${describe(probe)} — auto-loaded for every project on this machine (WAIRON_PACKS_DIR / ~/.wairon/packs).`);
    return;
  }

  // Register the DIRECTORY ref, exactly like vendoring registers a ref.
  if (unattended(options.yes)) sayAppliedUnseen(probe.name ?? name, relRef);
  if (registered) {
    logger.success(`Installed pack "${probe.name ?? name}" into ${relRef} and registered it in .wai/project.yaml.`);
  } else {
    logger.success(`Pack "${probe.name ?? name}" already registered — refreshed ${relRef} from ${path.basename(abs)}.`);
  }
  logger.info(`${describe(probe)} — commit .wai/ so CI and every clone enforce it.`);
}

/** The two kinds of extension pack: declarative content only, or code built against @wairon/sdk. */
export type PackKind = 'declarative' | 'code';

/**
 * `wairon pack init <name>` — scaffold a new pack project (declarative or code
 * variant, optional skill stub) via the SDK portal, then print the created
 * files and next steps. A code pack's package.json pins @wairon/sdk to the
 * running SDK version so it builds against a matching contract.
 */
export function initPack(
  name: string,
  options: { kind?: PackKind; dir?: string; skill?: boolean } = {},
): void {
  const kind = options.kind === 'code' ? 'code' : 'declarative';
  const targetDir = options.dir ?? `./${name}`;
  const request: PackScaffoldRequest = { name, kind, targetDir };
  if (options.skill) request.withSkill = true;

  // Step 1: scaffold the pack project via the SDK portal.
  const created = scaffoldPack(request);

  // Step 2: print the created file paths and next-step guidance.
  logger.success(`Scaffolded ${kind} pack "${name}" into ${targetDir}`);
  for (const file of created) {
    console.log(`  ${chalk.green('+')} ${chalk.dim(file)}`);
  }
  logger.blank();
  logger.info(`Next: cd ${targetDir} && wairon pack build`);
}

/**
 * `wairon pack build [source]` — build an installable `.wpack` archive from a
 * pack directory via the SDK portal, write it to <name>-<version>.wpack (or
 * --out), and report the path + size. The SDK seals integrity and validates the
 * envelope against the inner pack manifest before emitting the archive.
 */
export function buildPack(source: string, options: { out?: string } = {}): void {
  const sourceDir = source && source.length > 0 ? source : '.';

  // Step 1: build the archive via the SDK portal.
  const result: PackBuildResult = sdkBuildPack(sourceDir);

  // Step 2: write the archive bytes to --out (or the suggested file name) and report.
  const outPath = options.out ?? result.suggestedFileName;
  files.writeBytes(outPath, result.archive);
  logger.success(`Built pack "${result.info.name}" v${result.info.version} → ${outPath} (${result.archive.byteLength} bytes)`);
  logger.info(`Install it with \`wairon pack add ${outPath}\`, or upload it to a hosted instance.`);
}

// ---------------------------------------------------------------------------
// The pack STORE — install / uninstall / which.
//
// `pack install` puts a pack into this wairon install's store and applies it to
// NOTHING: a project opts in by selecting it. That is the split `pack add
// --global` never made — installing there also granted the pack authority over
// every project on the machine, so the gate differed per developer and CI
// disagreed with every local run. See docs/design/pack-scoping.md.
// ---------------------------------------------------------------------------

/** A source wairon can fetch, as opposed to a path on this machine. */
function isUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

/**
 * Expand a recorded `source` into a concrete URL: `{version}` becomes the pinned
 * version, and `${VAR}` reads the environment so a private URL can carry a token
 * from a CI secret without it ever being committed.
 */
export function expandSource(source: string, version?: string): string {
  return source
    .replace(/\{version\}/g, version ?? '')
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => process.env[name] ?? '');
}

/** Fetch a remote .wpack into a temp file, returning its path. */
async function fetchArchive(url: string): Promise<string> {
  const dir = files.makeTempDir(path.join(os.tmpdir(), 'wairon-packdl-'));
  const dest = path.join(dir, 'pack.wpack');
  await downloadFile(url, dest);
  return dest;
}

/** A registry reference: a pack name and the range asked for (`*` when none). */
interface RegistryRef {
  name: string;
  range: string;
}

/** Split `name@range` (a scoped name keeps its leading `@`). */
function splitNameRange(source: string): RegistryRef {
  const at = source.indexOf('@', source.startsWith('@') ? 1 : 0);
  return at < 0 ? { name: source, range: '*' } : { name: source.slice(0, at), range: source.slice(at + 1) || '*' };
}

/**
 * installPack steps 1-2: read an install source as a registry reference, or
 * null for a path or URL. `--registry` forces a registry name. A scoped name
 * (`@scope/pack[@range]`) is a registry name despite its `/`; otherwise a
 * scheme, a `/` or `\`, a leading `.` or a .wpack/.zip suffix is a path or URL,
 * and a name that exists on disk stays a path, with a hint.
 */
function registryReference(source: string, force?: boolean): RegistryRef | null {
  if (force) return splitNameRange(source);
  if (/^@[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*(@\S+)?$/i.test(source)) return splitNameRange(source);
  if (isUrl(source) || isArchiveRef(source) || /[\\/]/.test(source) || source.startsWith('.')) return null;
  if (files.exists(path.resolve(source))) {
    if (/^[a-z][a-z0-9-]*(@\S+)?$/.test(source)) {
      logger.info(`Installing the local folder "${source}". To install the registry pack of that name, add ${chalk.cyan('--registry')}.`);
    }
    return null;
  }
  return /^[a-z][a-z0-9-]*(@\S+)?$/.test(source) ? splitNameRange(source) : null;
}

/**
 * installPack steps 4-6 (and syncPacks' trust rule): report a resolution and
 * decide whether it may be installed. A code pack whose publisher is not
 * verified both at publish time and now needs explicit consent:
 * --allow-unverified-code, or a yes to an interactive question. --yes is not
 * consent, and a run with no terminal and no flag refuses.
 */
async function consentTo(resolution: RegistryResolution, allowUnverifiedCode?: boolean): Promise<boolean> {
  const label = `${resolution.name}@${resolution.version}`;
  logger.info(`Resolved ${resolution.name}${resolution.range && resolution.range !== '*' ? `@${resolution.range}` : ''} to ${label} (${resolution.kind}).`);
  if (resolution.yanked) logger.warn(`${label} is yanked${resolution.yankReason ? `: ${resolution.yankReason}` : '.'}`);
  if (resolution.newerIncompatible) logger.info(`A newer version, ${resolution.newerIncompatible}, needs a later wairon than ${WAIRON_VERSION}.`);
  if (resolution.kind !== 'code') return true;
  const trusted = resolution.verifiedAtPublish && resolution.publisher.verified;
  if (trusted) {
    logger.info(`${label} runs code; it is published by the verified publisher ${resolution.publisher.handle}.`);
    return true;
  }
  logger.warn(
    `${label} RUNS CODE inside wairon, with full access to this machine, and its publisher "${resolution.publisher.handle}" is not verified ` +
    `(verified when it published: ${resolution.verifiedAtPublish ? 'yes' : 'no'}; verified now: ${resolution.publisher.verified ? 'yes' : 'no'}).`,
  );
  if (allowUnverifiedCode) return true;
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    logger.error(`Not installed: a code pack from an unverified publisher needs ${chalk.cyan('--allow-unverified-code')} when there is no terminal to ask (--yes is not that consent).`);
    return false;
  }
  const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
    { type: 'confirm', name: 'proceed', message: `Install ${label}, which runs code from an unverified publisher?`, default: false },
  ]);
  if (!proceed) logger.info('Nothing was installed.');
  return proceed;
}

/** installPack steps 3-21 for a registry reference. */
async function installFromRegistry(ref: RegistryRef, yes: boolean | undefined, options: PackInstallOptions): Promise<void> {
  // Step 3: one exact version.
  let resolution: RegistryResolution;
  try {
    resolution = await registry.resolve(ref.name, ref.range, WAIRON_VERSION);
  } catch (e) {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
    return;
  }
  // Steps 4-6: the report and the consent a code pack needs.
  if (!(await consentTo(resolution, options.allowUnverifiedCode))) {
    process.exitCode = 1;
    return;
  }
  // Step 7: download, then the identical archive path.
  let archive: string;
  try {
    archive = await fetchArchive(resolution.archiveUrl);
  } catch (e) {
    logger.error(`Could not download ${resolution.name}@${resolution.version}: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }
  const extracted = extractArchiveToTemp(archive);
  try { files.remove(path.dirname(archive)); } catch { /* temp */ }
  if (!extracted) return;
  try {
    const update = await confirmFloatingUpdate(extracted.dir, yes);
    if (update === 'declined') return;
    // Step 17: recorded under the registry's source template.
    const installed = installPackFromDirectory(extracted.dir, resolution.source);
    // Step 18: the content must be the pack the registry describes.
    if (installed.digest !== resolution.integrity) {
      uninstallPack(installed.name, installed.version);
      logger.error(`Not installed: the downloaded ${resolution.name}@${resolution.version} hashes to ${installed.digest}, but the registry reports ${resolution.integrity}.`);
      process.exitCode = 1;
      return;
    }
    reportInstalled(installed, resolution.source, update, yes);
  } catch (e) {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    try { files.remove(extracted.root); } catch { /* temp */ }
  }
}

/** `wairon pack install <source>` — install into the store; applies to nothing until selected. */
export async function installPack(source: string, yes?: boolean, options: PackInstallOptions = {}): Promise<void> {
  // Steps 1-2: a registry name goes through the registry first.
  const ref = registryReference(source, options.registry);
  if (ref) {
    await installFromRegistry(ref, yes, options);
    return;
  }
  let sourceDir: string;
  let origin: string;
  let cleanup: string | null = null;

  // A URL is fetched first, then follows the identical archive path — so a remote
  // pack gets exactly the same envelope inspection and extraction limits as a
  // local one, with no second code path to diverge.
  if (isUrl(source)) {
    let archive: string;
    try {
      archive = await fetchArchive(source);
    } catch (e) {
      logger.error(`Could not download "${source}": ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
      return;
    }
    const extracted = extractArchiveToTemp(archive);
    try { files.remove(path.dirname(archive)); } catch { /* temp */ }
    if (!extracted) return;
    try {
      const update = await confirmFloatingUpdate(extracted.dir, yes);
      if (update === 'declined') return;
      const installed = installPackFromDirectory(extracted.dir, source);
      reportInstalled(installed, source, update, yes);
    } catch (e) {
      logger.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    } finally {
      try { files.remove(extracted.root); } catch { /* temp */ }
    }
    return;
  }

  if (isArchiveRef(source)) {
    // Archives go through the SDK's hardened path (envelope inspection, code-pack
    // refusal, extraction limits) exactly as `pack add` does — the store adapter
    // never parses untrusted bytes.
    const extracted = extractArchiveToTemp(source);
    if (!extracted) return;
    sourceDir = extracted.dir;
    cleanup = extracted.root;
    origin = path.resolve(source);
  } else {
    let unit;
    try {
      unit = resolveSourceUnit(source);
    } catch (e) {
      logger.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
      return;
    }
    if (!unit.isDir) {
      logger.error(`"${source}" is a single pack file. Install a pack DIRECTORY or a .wpack archive, so the store can version it.`);
      process.exitCode = 1;
      return;
    }
    sourceDir = unit.abs;
    origin = unit.abs;
  }

  try {
    const update = await confirmFloatingUpdate(sourceDir, yes);
    if (update === 'declined') return;
    reportInstalled(installPackFromDirectory(sourceDir, origin), origin, update, yes);
  } catch (e) {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (cleanup) { try { files.remove(cleanup); } catch { /* temp dir */ } }
  }
}

/**
 * Steps 3-9 of installPack: an install is an update in disguise when this
 * project's selection of the same name floats and the new version would become
 * the latest installed — then this project's doctrine changes. Shows that
 * impact (the extracted manifest supplied for the floating selection) and asks,
 * unless the run is unattended. Answers whether the install moves this
 * project's floating selection, or 'declined'.
 */
async function confirmFloatingUpdate(sourceDir: string, yes?: boolean): Promise<boolean | 'declined'> {
  if (!projectConfigExists()) return false;
  const manifest = packManifest(sourceDir);
  if (!manifest) return false;
  // Step 3: does this project select the name floating?
  const floating = (loadProjectConfig()?.extensions?.packs ?? [])
    .find((e): e is PackSelection => typeof e !== 'string' && e.name === manifest.name && !e.version);
  // Step 4: the version a floating selection resolves to today.
  const latest = resolveInstalledPack(manifest.name);
  const becomesLatest = !latest || !manifest.version || latest.version === manifest.version || isNewerVersion(latest.version, manifest.version);
  // Step 5: only an install that moves this project's floating selection is an update.
  if (!floating || !becomesLatest) return false;
  if (unattended(yes)) return true;
  // Steps 6-9: measured before the store write, and asked.
  const impact = measureOrReport({ entry: floating, manifest });
  if (!impact) return 'declined';
  printImpact(impact);
  if (await askToApply(`Install ${manifest.name}${manifest.version ? ` v${manifest.version}` : ''}? This project's floating selection would resolve to it.`)) return true;
  logger.info('Nothing was installed.');
  return 'declined';
}

/** Report a successful store install, and whether it can be reproduced elsewhere. */
function reportInstalled(installed: InstalledPack, origin: string, movedFloating: boolean = false, yes?: boolean): void {
  logger.success(`Installed ${installed.name} v${installed.version} into the pack store.`);
  console.log(`  ${chalk.dim(installed.path)}`);
  console.log(`  ${chalk.dim(installed.digest)}`);
  logger.blank();
  if (movedFloating) {
    logger.info(`This project selects "${installed.name}" without a version pin, so its selection now resolves to v${installed.version}.`);
    if (unattended(yes)) logger.info(`Applied without showing the impact — see it with ${chalk.cyan(`wairon pack impact ${installed.name}`)}.`);
  } else {
    logger.info(`This applies to NOTHING yet — a project opts in with: ${chalk.cyan(`wairon pack use ${installed.name}`)}`);
  }
  if (!isUrl(origin)) {
    logger.warn('Installed from a local path, so no fetchable source was recorded — CI and a fresh clone cannot obtain it. Bundle it into the project, or record a URL when selecting it.');
  }
}

/**
 * Extract a .wpack/.zip via the SDK into a fresh temporary folder, or null on
 * failure. The pack is held two levels down (<root>/held/pack): a packs folder
 * lists a folder holding a pack entry, or one holding such a folder, never
 * deeper, so the extraction is never an entry of a packs folder, even one that
 * is the temporary folder itself. Remove `root` when done.
 */
function extractArchiveToTemp(source: string): { dir: string; root: string } | null {
  const abs = path.resolve(source);
  if (!files.exists(abs)) {
    logger.error(`Pack archive "${source}" does not exist.`);
    process.exitCode = 1;
    return null;
  }
  const tempDir = files.makeTempDir(path.join(os.tmpdir(), 'wairon-packinstall-'));
  const held = path.join(tempDir, 'held', 'pack');
  try {
    files.ensureDir(held);
    const result: PackExtractionResult = extractPack(new Uint8Array(files.readBytes(abs)), held);
    void result;
    return { dir: held, root: tempDir };
  } catch (e) {
    try { files.remove(tempDir); } catch { /* temp dir */ }
    logger.error(`Could not extract "${source}": ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return null;
  }
}

/** `wairon pack uninstall <name>[@version]` — remove from the store. */
export function uninstallStorePack(spec: string): void {
  const { name, version } = parseNameAtVersion(spec);
  if (!uninstallPack(name, version)) {
    logger.error(`No pack "${spec}" is installed in the store (${packStoreDir()}).`);
    process.exitCode = 1;
    return;
  }
  logger.success(`Uninstalled ${version ? `${name} v${version}` : `every version of ${name}`} from the pack store.`);
  logger.info('A project that still SELECTS it will now fail its gate with PACK_NOT_INSTALLED — reinstall it or drop the selection.');
}

/** `wairon pack which <name>[@version]` — identify exactly which pack resolves. */
export function whichPack(spec: string): void {
  const { name, version } = parseNameAtVersion(spec);
  const resolved = resolveInstalledPack(name, version);
  // A project resolves a selection to its committed bundle FIRST — answer what
  // this project actually loads, as validate and `pack list` do.
  const bundled = bundledSelectionRef(name, version);
  if (bundled) {
    console.log(`${chalk.bold(name)} ${chalk.cyan(`v${bundled.version ?? '?'}`)}  ${chalk.dim('(bundled in this project — .wai/packs/)')}`);
    console.log(`  path     ${chalk.dim(bundled.ref)}`);
    console.log(`  store    ${resolved ? chalk.dim(`also installed: v${resolved.version} at ${resolved.path} (the bundle applies here)`) : chalk.dim('not installed in the store — the bundle is all this project needs')}`);
    return;
  }
  if (!resolved) {
    logger.error(`No pack "${spec}" is installed in the store (${packStoreDir()}).`);
    const names = [...new Set(listInstalledPacks().map((p) => p.name))];
    if (names.length) logger.info(`Installed: ${names.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  printInstalled(resolved, version === undefined);
}

/** This project's selection of a pack, when it resolves to a bundled copy under .wai/packs/; null outside a project or when not bundled. */
function bundledSelectionRef(name: string, version: string | undefined): { ref: string; version?: string } | null {
  try {
    if (!projectConfigExists()) return null;
    const root = getProjectRoot();
    for (const entry of loadProjectConfig()?.extensions?.packs ?? []) {
      if (typeof entry === 'string' || entry.name !== name) continue;
      if (version !== undefined && entry.version !== undefined && entry.version !== version) continue;
      const ref = packEntryRef(entry, root);
      if (!ref) continue;
      const rel = path.relative(path.join(root, '.wai', 'packs'), path.resolve(root, ref));
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const segments = rel.split(path.sep);
      return { ref, version: entry.version ?? (segments.length > 1 ? segments[1] : undefined) };
    }
  } catch { /* a configuration that cannot be read selects nothing */ }
  return null;
}

function printInstalled(pack: InstalledPack, latestByDefault: boolean): void {
  console.log(`${chalk.bold(pack.name)} ${chalk.cyan(`v${pack.version}`)}${latestByDefault ? chalk.dim('  (latest installed)') : ''}`);
  console.log(`  path     ${chalk.dim(pack.path)}`);
  console.log(`  digest   ${chalk.dim(pack.digest)}`);
  console.log(`  origin   ${pack.origin ? chalk.dim(pack.origin) : chalk.yellow('(not recorded)')}`);
  if (pack.installedAt) console.log(`  installed ${chalk.dim(pack.installedAt)}`);
  if (pack.waironVersion) console.log(`  by wairon ${chalk.dim(pack.waironVersion)}`);
}

/**
 * `wairon pack use <name>[@version]` — SELECT an installed pack for this project.
 *
 * The selection is recorded by name in project.yaml, and the `source` is copied
 * from the store's install record so the project self-describes how a fresh
 * machine or CI runner obtains the same doctrine. Omitting a version means
 * "latest installed"; `--pin` freezes the resolved version and its digest.
 */
export async function usePack(
  spec: string,
  options: { source?: string; bundle?: boolean; pin?: boolean; yes?: boolean } = {},
): Promise<void> {
  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first.');
    process.exitCode = 1;
    return;
  }
  const { name, version } = parseNameAtVersion(spec);
  const resolved = resolveInstalledPack(name, version);
  if (!resolved) {
    logger.error(`No pack "${spec}" is installed in the store (${packStoreDir()}). Install it first: wairon pack install <source>`);
    const names = [...new Set(listInstalledPacks().map((p) => p.name))];
    if (names.length) logger.info(`Installed: ${names.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  // The project may already have this pack added by path: selecting it too would
  // register it twice, and a bundle could never land in its folder.
  const added = pathAddedPack(resolved.name);
  if (added !== null) {
    logger.error(pathAddedRefusal(resolved.name, added));
    process.exitCode = 1;
    return;
  }

  // Step 7: the selection to record.
  const recorded = options.source ?? resolved.origin;
  const selection = buildSelection(resolved, { ...options, pinVersion: version !== undefined });
  // Steps 8-12: the impact before anything is written, and the question.
  if (!unattended(options.yes)) {
    const impact = measureOrReport({ entry: selection });
    if (!impact) return;
    printImpact(impact);
    if (!(await askToApply(`Apply the pack "${resolved.name}" to this project?`))) {
      logger.info('Nothing was written.');
      return;
    }
  }
  // Step 19: recorded — project_config.withPack's reading, the one the report
  // measured — holding the install lock of the project's .wai/packs, which
  // `pack add` holds while it adds a pack by path, and checking again there for
  // a pack added by path in the meantime.
  let reselected = false;
  const recordedOk = reported(() => writeUnderInstallLock(path.join(getProjectRoot(), '.wai', 'packs'), 'project', undefined, [], () => {
    const addedMeanwhile = pathAddedPack(resolved.name);
    if (addedMeanwhile !== null) throw new Error(pathAddedRefusal(resolved.name, addedMeanwhile));
    reselected = upsertPackSelection(selection);
  }));
  if (!recordedOk) return;

  // Step 14.
  logger.success(`${reselected ? 'Re-selected' : 'Selected'} pack "${resolved.name}"${selection.version ? ` v${selection.version}` : ' (latest installed)'} for this project.`);
  if (unattended(options.yes)) logger.info(`Applied without showing the impact — see it with ${chalk.cyan(`wairon pack impact ${resolved.name}`)}.`);
  if (options.bundle) {
    logger.info('Marked for bundling — run `wairon pack bundle` to commit a copy under .wai/packs/ so the repo needs no machine setup.');
  }
  warnIfUnobtainable(selection, recorded, options.bundle === true);
  logger.info('Commit .wai/project.yaml so every clone applies the same doctrine.');
}

/** Why `pack use` refuses a pack the project already has added by path. */
function pathAddedRefusal(name: string, ref: string): string {
  return `This project already has the pack "${name}" added by path (${ref}), so selecting it from the pack store would register it twice. `
    + `Remove it first (\`wairon pack remove ${name}\`).`;
}

/** The path reference this project registers for a pack named `name` (by the
 *  name it declares, or its file or folder name), or null when there is none. */
function pathAddedPack(name: string): string | null {
  const root = getProjectRoot();
  for (const entry of loadProjectConfig()?.extensions?.packs ?? []) {
    if (typeof entry !== 'string') continue;
    if (path.basename(entry).replace(/\.(ya?ml|cjs|js)$/i, '') === name) return entry;
    if (probePack(entry, root, 'project').name === name) return entry;
  }
  return null;
}

/** True for a source a fresh machine or CI runner could actually fetch. */
function isFetchableSource(source: string | undefined): source is string {
  return source !== undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(source);
}

/**
 * Compose the selection to record. The version is written only when the user
 * asked for one (explicit `@version` or `--pin`); otherwise the selection tracks
 * latest-installed. The source is carried over from the store's install record —
 * so the user never types a URL — but only when it is actually fetchable.
 */
function buildSelection(
  resolved: InstalledPack,
  options: { source?: string; bundle?: boolean; pin?: boolean; pinVersion: boolean },
): PackSelection {
  const source = options.source ?? resolved.origin;
  const selection: PackSelection = { name: resolved.name };
  if (options.pinVersion || options.pin) selection.version = resolved.version;
  if (options.pin) selection.integrity = resolved.digest;
  if (isFetchableSource(source)) selection.source = source;
  if (options.bundle) selection.bundle = true;
  return selection;
}

/** A selection with neither a fetchable source nor a bundle cannot be resolved by CI or a clone. */
function warnIfUnobtainable(selection: PackSelection, recorded: string | undefined, bundled: boolean): void {
  if (selection.source !== undefined || bundled) return;
  logger.warn(
    recorded
      ? `The recorded origin (${recorded}) is not a fetchable URL, so no source was written. CI and a fresh clone cannot obtain this pack — re-run with --source <url>, or --bundle to commit a copy.`
      : 'No source is recorded for this pack, so CI and a fresh clone cannot obtain it — re-run with --source <url>, or --bundle to commit a copy.',
  );
}

/**
 * `wairon pack bundle [name] [--all]` — commit a copy of a selected pack under
 * `.wai/packs/<name>/<version>/`.
 *
 * This is what makes a repository self-sufficient: a bundled pack resolves BEFORE
 * the store, so a clone and CI apply the doctrine with an empty store and no
 * network. The version is pinned in the selection at the same time, because a
 * bundle is a copy of one specific version — leaving the selection floating would
 * let the committed bytes and the declared intent drift apart.
 */
/**
 * `wairon pack sync` — install every declared-but-missing pack from the source its
 * selection records.
 *
 * This is the one command a fresh machine or CI runner needs, and it takes no
 * arguments: each selection carries its own source, recorded when the pack was
 * selected. Nothing here is implicit — resolution never fetches, so `sync` is the
 * only place the network is touched.
 */
export async function syncPacks(allowUnverifiedCode?: boolean): Promise<void> {
  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first.');
    process.exitCode = 1;
    return;
  }
  const root = getProjectRoot();
  const config = loadProjectConfig();
  if (!config) throw new ProjectNotInitializedError();
  const selections = (config.extensions?.packs ?? [])
    .filter((e): e is PackSelection => typeof e !== 'string');

  // Already resolvable (installed or bundled) selections are left alone.
  const missing = selections.filter((s) => packEntryRef(s, root) === null);
  if (selections.length === 0) {
    logger.info('This project selects no packs — nothing to sync.');
    recordSyncedPacks();
    return;
  }
  if (missing.length === 0) {
    logger.success(`All ${selections.length} selected pack(s) are already available.`);
    recordSyncedPacks();
    return;
  }

  let installed = 0;
  for (const selection of missing) {
    const label = packEntryLabel(selection);
    const blocker = syncBlocker(selection);
    if (blocker) {
      logger.error(`"${label}" ${blocker}`);
      process.exitCode = 1;
      continue;
    }
    const url = expandSource(selection.source!, selection.version);
    // Step 13 (trust) and step 14: a registry source is resolved for its exact
    // version. Without an integrity pin, a code pack from an unverified publisher
    // needs the consent an install does; a pin is the consent.
    if (selection.version && registry.isRegistrySource(selection.source!)) {
      let resolution: RegistryResolution | null = null;
      try {
        resolution = await registry.resolve(selection.name, selection.version, WAIRON_VERSION);
      } catch (e) {
        if (!selection.integrity) {
          logger.error(`Could not sync "${label}": ${e instanceof Error ? e.message : String(e)}`);
          process.exitCode = 1;
          continue;
        }
      }
      if (resolution) {
        if (selection.integrity) {
          if (resolution.yanked) logger.warn(`${label} is yanked${resolution.yankReason ? `: ${resolution.yankReason}` : '.'} Its pin still fetches it.`);
        } else if (!(await consentTo(resolution, allowUnverifiedCode))) {
          process.exitCode = 1;
          continue;
        }
      }
    }
    try {
      const pack = await fetchAndInstall(selection, url);
      if (!pack) continue;
      console.log(`  ${chalk.green('+')} ${pack.name} v${pack.version} ${chalk.dim(`← ${url}`)}`);
      installed++;
    } catch (e) {
      logger.error(`Could not sync "${label}" from ${url}: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    }
  }

  if (installed > 0) logger.success(`Synced ${installed} pack(s) into the pack store.`);
  recordSyncedPacks();
}

/**
 * syncPacks steps 18-20: record the selected packs as they load now in the
 * inputs lock's packs section (a no-op when it already says exactly this) and
 * say whether it moved. A sync refreshes a build input; it never moves the approval.
 */
function recordSyncedPacks(): void {
  const file = path.join(getProjectRoot(), '.wai', 'inputs.lock.yaml');
  const before = readFileOrNull(file);
  // Packs that could not be loaded at all: the sync fails, the recorded ones stay.
  try {
    recordPacks(resolvedPacks());
  } catch (e) {
    if (!(e instanceof PacksNotLoaded)) throw e;
    logger.error(e.message);
    process.exitCode = 1;
    return;
  }
  if (readFileOrNull(file) !== before) logger.info('Recorded the selected packs in .wai/inputs.lock.yaml — commit it.');
}

/**
 * `wairon pack publish [source]` — publish a pack directory (built first) or a
 * .wpack archive to the wairon pack registry with WAIRON_REGISTRY_TOKEN.
 */
export async function publishPack(source: string = '.'): Promise<void> {
  // Step 1: the token.
  const token = process.env.WAIRON_REGISTRY_TOKEN?.trim();
  if (!token) {
    logger.error(`Publishing needs a registry token in WAIRON_REGISTRY_TOKEN. Create one on your account page in the wairon pack registry.`);
    process.exitCode = 1;
    return;
  }
  // Steps 2-4: a directory is built in memory; either way the envelope is read first.
  let archive: Uint8Array;
  let name: string;
  let version: string;
  try {
    const abs = path.resolve(source);
    if (files.exists(abs) && files.stat(abs).isDirectory()) {
      archive = sdkBuildPack(abs).archive;
    } else {
      archive = new Uint8Array(files.readBytes(abs));
    }
    const info = inspectArchive(archive);
    name = info.name;
    version = info.version;
  } catch (e) {
    logger.error(`Cannot publish "${source}": ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
    return;
  }
  // Step 5: send it.
  let result;
  try {
    result = await registry.publish(name, version, archive, token);
  } catch (e) {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
    return;
  }
  // Step 6: the report.
  if (result.status === 'published') {
    logger.success(`Published ${name}@${version}.${result.url ? ` ${result.url}` : ''}`);
    if (result.integrity) console.log(`  ${chalk.dim(result.integrity)}`);
    return;
  }
  if (result.status === 'exists') {
    const ours = sdkContentDigestOf(archive);
    const same = result.integrity !== undefined && ours !== null && result.integrity === ours;
    logger.error(same
      ? `${name}@${version} is already published with this same content. Nothing to do.`
      : `${name}@${version} is already published${result.integrity ? ` with different content (${result.integrity}; a rebuilt archive differs by its build time)` : ''}. A version is never reused: publish this as a new version.`);
    if (!same) process.exitCode = 1;
    return;
  }
  logger.error(`The registry refused ${name}@${version} (${result.code}): ${result.message}`);
  process.exitCode = 1;
}

/** The content integrity of an archive as the registry computes it, or null when it cannot be read. */
function sdkContentDigestOf(archive: Uint8Array): string | null {
  const root = files.makeTempDir(path.join(os.tmpdir(), 'wairon-packpub-'));
  try {
    const held = path.join(root, 'held', 'pack');
    files.ensureDir(held);
    extractPack(archive, held);
    return packContentDigest(filesUnder(held));
  } catch {
    return null;
  } finally {
    try { files.remove(root); } catch { /* temp */ }
  }
}

/** Every regular file under a directory as SDK pack files (forward-slash paths relative to it). */
function filesUnder(dir: string, prefix = ''): { path: string; contents: Uint8Array }[] {
  const out: { path: string; contents: Uint8Array }[] = [];
  for (const entry of files.listEntries(dir)) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(full, rel));
    else if (entry.isFile()) out.push({ path: rel, contents: new Uint8Array(files.readBytes(full)) });
  }
  return out;
}

/** Why a selection cannot be synced (a sentence completing `"<label>" …`), or null when it can. */
function syncBlocker(selection: PackSelection): string | null {
  if (!selection.source) {
    return 'records no source, so it cannot be fetched. Install it manually (`wairon pack install <source>`) and re-select it, or bundle it into the repository.';
  }
  if (selection.source.includes('{version}') && !selection.version) {
    return `has a {version} placeholder in its source but pins no version. Pin one (\`wairon pack use ${selection.name}@<version>\`) so the URL can be resolved.`;
  }
  const url = expandSource(selection.source, selection.version);
  if (!isUrl(url)) return `has a source that is not a fetchable URL (${url}).`;
  return null;
}

/**
 * Fetch one selection's archive and install it into the store, recording the
 * ORIGINAL source template (not the expanded URL) so a later sync re-expands it.
 * A pinned integrity digest is verified here, at install time, rather than being
 * discovered later by the gate. Throws on download failure; returns null when
 * extraction failed (already reported).
 */
async function fetchAndInstall(selection: PackSelection, url: string): Promise<InstalledPack | null> {
  const archive = await fetchArchive(url);
  const extracted = extractArchiveToTemp(archive);
  try { files.remove(path.dirname(archive)); } catch { /* temp */ }
  if (!extracted) return null;
  try {
    const pack = installPackFromDirectory(extracted.dir, selection.source);
    if (selection.integrity && selection.integrity !== pack.digest) {
      throw new Error(`downloaded content does not match its pinned integrity (expected ${selection.integrity}, got ${pack.digest}). Left installed for inspection; fix the pin or the source.`);
    }
    return pack;
  } finally {
    try { files.remove(extracted.root); } catch { /* temp */ }
  }
}

/** Which selections to bundle: the named one, all of them, or those already marked. */
function bundleTargets(selections: PackSelection[], name: string | undefined, all: boolean): PackSelection[] {
  if (all) return selections;
  if (name) return selections.filter((s) => s.name === name);
  return selections.filter((s) => s.bundle === true);
}

/** Replace the committed copy of one pack, returning where it was written. */
function writeBundle(root: string, resolved: InstalledPack): string {
  const dest = path.join(root, '.wai', 'packs', resolved.name, resolved.version);
  files.remove(dest);
  files.ensureDir(path.dirname(dest));
  if (files.stat(resolved.path).isFile()) {
    // A legacy single-file pack (a bare .yaml/.cjs in the machine-wide folder):
    // the bundle is a pack DIRECTORY, so the file becomes its entry file.
    files.ensureDir(dest);
    files.copyFile(resolved.path, path.join(dest, `pack${path.extname(resolved.path).toLowerCase()}`));
  } else {
    files.copy(resolved.path, dest, { recursive: true });
  }
  return dest;
}

export function bundlePack(name?: string, options: { all?: boolean } = {}): void {
  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first.');
    process.exitCode = 1;
    return;
  }
  const root = getProjectRoot();
  const config = loadProjectConfig();
  if (!config) throw new ProjectNotInitializedError();
  const selections = (config.extensions?.packs ?? []).filter((e): e is PackSelection => typeof e !== 'string');

  const targets = bundleTargets(selections, name, options.all === true);
  if (targets.length === 0) {
    logger.error(name
      ? `This project does not select a pack named "${name}".`
      : 'No pack selections are marked for bundling. Pass a name, use --all, or select with `wairon pack use <name> --bundle`.');
    process.exitCode = 1;
    return;
  }

  const bundled: string[] = [];
  const bundledSelections: PackSelection[] = [];
  for (const selection of targets) {
    const resolved = resolveInstalledPack(selection.name, selection.version);
    if (!resolved) {
      logger.error(`Cannot bundle "${packEntryLabel(selection)}": it is not installed in the store (${packStoreDir()}). Install it first.`);
      process.exitCode = 1;
      continue;
    }
    // The bundle goes into the project's .wai/packs under its install lock. Its
    // own name folder (every version of it) is a refresh, never a clash.
    const packsDir = path.join(root, '.wai', 'packs');
    let dest = '';
    const written = reported(() => writeUnderInstallLock(packsDir, 'project', resolved.name, [path.join(packsDir, resolved.name)], () => {
      // A pack added by path (`pack add`, a hosted upload) keeps its entry in the
      // name folder itself, where the loader would never see a bundled version.
      if (packDirEntry(path.join(packsDir, resolved.name))) {
        throw new Error(
          `.wai/packs/${resolved.name} holds a pack added by path (\`wairon pack add\` or a hosted upload), so a bundle there would never load. `
          + `Remove it first (\`wairon pack remove ${resolved.name}\`).`,
        );
      }
      dest = writeBundle(root, resolved);
    }));
    if (!written) continue;

    // Pin what was actually committed, and record the bundle so resolution and
    // a later `pack bundle` (no args) both know this pack travels with the repo.
    bundledSelections.push({ name: selection.name, version: resolved.version });
    bundled.push(`${resolved.name}@${resolved.version}`);
    console.log(`  ${chalk.green('+')} ${chalk.dim(path.relative(root, dest).replace(/\\/g, '/'))}`);
  }

  if (bundled.length === 0) return;
  markSelectionsBundled(bundledSelections);
  logger.success(`Bundled ${bundled.length} pack(s) into .wai/packs/: ${bundled.join(', ')}.`);
  logger.info('Commit .wai/ — a clone and CI now apply this doctrine with no pack store and no network.');
}

/** `wairon pack unuse <name>` — deselect a pack for this project (it stays installed). */
export async function unusePack(name: string, yes?: boolean): Promise<void> {
  // Steps 1-3: inside a project.
  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first.');
    process.exitCode = 1;
    return;
  }
  // Step 4: does it select a pack of that name?
  const stored = (loadProjectConfig()?.extensions?.packs ?? []).find((e): e is PackSelection => typeof e !== 'string' && e.name === name);
  // Steps 5-9: the removal's impact, and the question — unless nothing is selected or the run is unattended.
  if (stored && !unattended(yes)) {
    const impact = measureOrReport({ entry: stored, remove: true });
    if (!impact) return;
    printImpact(impact);
    if (!(await askToApply(`Stop applying the pack "${name}" to this project?`))) {
      logger.info('Nothing was written.');
      return;
    }
  }
  // Steps 10-12: deselect.
  if (!removePackSelection(name)) {
    logger.error(`This project does not select a pack named "${name}".`);
    process.exitCode = 1;
    return;
  }
  // Step 13.
  logger.success(`Deselected pack "${name}" — it remains installed in the store.`);
  logger.info('Its profiles, rules, and assertions no longer apply to this project; re-validate to see the change.');
  if (unattended(yes)) logger.info(`Applied without showing the impact — see what the pack accounted for with ${chalk.cyan(`wairon pack impact ${name}`)} before deselecting next time.`);
}

/** Split `name` or `name@version`. */
function parseNameAtVersion(spec: string): { name: string; version?: string } {
  const at = spec.lastIndexOf('@');
  if (at <= 0) return { name: spec };
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

export function listPacks(): void {
  const inProject = projectConfigExists();
  const config = inProject ? loadProjectConfig() : null;
  if (inProject && !config) throw new ProjectNotInitializedError();
  const useGlobal = globalPacksEnabled(config ?? {});
  const root = inProject ? getProjectRoot() : process.cwd();

  console.log(chalk.bold('\nExtension packs\n'));

  const globalRefs = discoverPacks(globalPacksDir());
  console.log(chalk.bold.cyan(`■ Global (${globalPacksDir()})${useGlobal ? '' : chalk.yellow('  [disabled: extensions.useGlobalPacks: false]')}`));
  if (globalRefs.length === 0) console.log(chalk.dim('  (none)'));
  for (const ref of globalRefs) {
    const probe = probePack(ref, path.dirname(ref), 'global');
    if (probe.error) console.log(`  ${chalk.red('✖')} ${path.basename(ref)} — ${chalk.red(probe.error)}`);
    else console.log(`  ${chalk.green('●')} ${chalk.bold(probe.name ?? path.basename(ref))}  ${chalk.dim(describe(probe))}`);
  }

  console.log('');
  if (!inProject) {
    console.log(chalk.dim('Not inside a wairon project — project packs not shown.'));
    return;
  }
  console.log(chalk.bold.cyan('■ Project (.wai/project.yaml → extensions.packs)'));
  const projectEntries = config?.extensions?.packs ?? [];
  if (projectEntries.length === 0) console.log(chalk.dim('  (none)'));
  for (const entry of projectEntries) {
    // A by-name SELECTION is listed under its declared label and probed at
    // wherever it resolves (bundle, then store); an unresolvable one is shown as
    // the error it is, because the project declared doctrine it is not getting.
    const label = packEntryLabel(entry);
    const ref = packEntryRef(entry, root);
    if (!ref) {
      console.log(`  ${chalk.red('✖')} ${label} — ${chalk.red('declared but not installed or bundled')}`);
      continue;
    }
    const probe = probePack(ref, root, 'project');
    const origin = typeof entry === 'string' ? ref : `selected → ${ref}`;
    if (probe.error) console.log(`  ${chalk.red('✖')} ${label} — ${chalk.red(probe.error)}`);
    else console.log(`  ${chalk.green('●')} ${chalk.bold(probe.name ?? label)}  ${chalk.dim(origin)}  ${chalk.dim(describe(probe))}`);
  }
  console.log('');
  logger.info('Rules from packs show up in `wairon rules list`; add packs with `wairon pack add <source> [--global]`.');
}

export async function removePack(name: string, global?: boolean, yes?: boolean): Promise<void> {
  const options = { global, yes };
  if (options.global) {
    for (const ref of discoverPacks(globalPacksDir())) {
      const probe = probePack(ref, path.dirname(ref), 'global');
      if (probe.name === name || path.basename(ref) === name) {
        files.remove(ref);
        logger.success(`Removed global pack "${probe.name ?? name}" (${ref}).`);
        return;
      }
    }
    logger.error(`No global pack named "${name}" found in ${globalPacksDir()}.`);
    process.exitCode = 1;
    return;
  }

  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — use --global to remove a machine-wide pack.');
    process.exitCode = 1;
    return;
  }
  const root = getProjectRoot();
  const config = loadProjectConfig();
  if (!config) throw new ProjectNotInitializedError();
  for (const entry of config.extensions?.packs ?? []) {
    // `pack remove` is the LEGACY vendored-pack command; a by-name selection is
    // dropped with `pack unuse` (which leaves the pack installed), so skip those.
    if (typeof entry !== 'string') continue;
    const ref = entry;
    const probe = probePack(ref, root, 'project');
    if (probe.name === name || ref === name || path.basename(ref) === name) {
      // Steps 13-17: removing a pack is as intentional as adding one.
      if (!unattended(options.yes)) {
        const impact = measureOrReport({ entry: ref, remove: true });
        if (!impact) return;
        printImpact(impact);
        if (!(await askToApply(`Remove the pack "${probe.name ?? name}" from this project?`))) {
          logger.info('Nothing was deregistered or deleted.');
          return;
        }
      }
      deregisterPackRef(ref);
      if (unattended(options.yes)) sayAppliedUnseen(probe.name ?? name, ref, true);
      // Delete vendored files, but never paths outside .wai/packs (the ref
      // may point at a location the user owns).
      const resolved = path.resolve(root, ref);
      const vendorDir = path.resolve(root, '.wai', 'packs');
      if (resolved.startsWith(vendorDir + path.sep)) {
        files.remove(resolved);
        logger.success(`Deregistered pack "${probe.name ?? name}" and deleted ${ref}.`);
      } else {
        logger.success(`Deregistered pack "${probe.name ?? name}" (files at ${ref} left in place).`);
      }
      return;
    }
  }
  logger.error(`No project pack named "${name}" registered. See \`wairon packs list\`.`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// Pack impact — what a pack write would change, shown before it happens.
//
// Installing a pack is intentional and its impact must be understood, so every
// command that selects, updates or removes a project's pack shows the report
// first and asks. `--yes`, or a run with no terminal to ask on, applies without
// it and says so. The report states changes and never judges them: a pack that
// loosens wairon's checks is a change like any other, never a finding.
// ---------------------------------------------------------------------------

/** An unattended run: --yes, or no terminal to ask on. */
function unattended(yes?: boolean): boolean {
  return yes === true || !process.stdin.isTTY || !process.stdout.isTTY;
}

/** Ask whether to apply; anything but yes is no. */
async function askToApply(message: string): Promise<boolean> {
  const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
    { type: 'confirm', name: 'confirmed', message, default: false },
  ]);
  return confirmed === true;
}

/** Measure a candidate through the validator portal; a failure is reported and answers null (nothing is written). */
function measureOrReport(candidate: PackCandidate): PackImpact | null {
  try {
    return measurePackImpact(candidate);
  } catch (e) {
    logger.error(`${e instanceof Error ? e.message : String(e)} Nothing was written.`);
    process.exitCode = 1;
    return null;
  }
}

/** Measure a pack whose manifest is not in the project yet (read from `source`), print the report and ask. */
async function confirmPackWrite(candidate: PackCandidate, source: string, question: string): Promise<boolean> {
  const manifest = packManifest(source);
  if (!manifest) {
    logger.error(`Could not read the pack at ${source} to measure its impact. Nothing was written.`);
    process.exitCode = 1;
    return false;
  }
  const impact = measureOrReport({ ...candidate, manifest });
  if (!impact) return false;
  printImpact(impact);
  if (await askToApply(question)) return true;
  logger.info('Nothing was vendored or registered.');
  return false;
}

/** The line an unattended legacy pack write ends with. */
function sayAppliedUnseen(name: string, ref: string, removed = false): void {
  logger.info(`${removed ? 'Removed' : 'Applied'} ${ref} without showing the impact (--yes, or no terminal) — ${removed ? 'it no longer applies here' : `see it with ${chalk.cyan(`wairon pack impact`)} on a selection, or re-run \`wairon pack add ${name}\` in a terminal`}.`);
}

const SEVERITY_COLOR: Record<string, (s: string) => string> = { error: chalk.red, warning: chalk.yellow, notice: chalk.cyan };

/** One doctrine change as a report line. */
function changeLine(c: PackImpact['doctrine'][number]): string {
  const range = c.from !== undefined || c.to !== undefined ? chalk.dim(` (${c.from ?? '—'} → ${c.to ?? '—'})`) : '';
  return `    ${c.axis} ${chalk.bold(c.change)}: ${c.subject}${range}${c.reason ? chalk.dim(` — ${c.reason}`) : ''}`;
}

/** The doctrine changes grouped by the profile carrying them (pack-wide first). */
function printDoctrine(changes: PackImpact['doctrine']): void {
  if (changes.length === 0) console.log(chalk.dim('    (no changes against wairon\'s defaults)'));
  const groups = new Map<string, PackImpact['doctrine']>();
  for (const c of changes) groups.set(c.profile ?? '', [...(groups.get(c.profile ?? '') ?? []), c]);
  for (const [profile, list] of groups) {
    console.log(`  ${profile === '' ? 'pack-wide' : `profile ${chalk.bold(profile)}`}`);
    for (const c of list) console.log(changeLine(c));
  }
}

/** The report: the doctrine against wairon's defaults, the governing profiles, the finding changes and both totals. */
function printImpact(impact: PackImpact): void {
  const removal = impact.direction === 'remove';
  logger.blank();
  console.log(chalk.bold(`Pack impact — ${impact.pack}${impact.version ? ` v${impact.version}` : ''}${impact.replaces ? ` (replaces v${impact.replaces})` : ''}`));
  console.log(chalk.dim(removal
    ? '  Measured as removed: the findings below are what the pack accounts for on this project now.'
    : '  Measured as applied. Nothing has been written. Changes are stated, never judged.'));
  console.log(chalk.bold('\n  What it changes against wairon\'s defaults'));
  printDoctrine(impact.doctrine);
  if (impact.previousDoctrine) {
    console.log(chalk.bold(`\n  What the replaced version${impact.replaces ? ` v${impact.replaces}` : ''} changed`));
    printDoctrine(impact.previousDoctrine);
  }
  console.log(`\n  Governs here: ${impact.governing.length > 0 ? impact.governing.join(', ') : chalk.dim('none of its profiles')}`);
  const f = impact.findings;
  console.log(chalk.bold(`\n  Findings on this project${removal ? ' once it no longer applies' : ''}: ${f.introduced.length} introduced, ${f.resolved.length} resolved, ${f.regraded.length} regraded`));
  const line = (mark: string, severity: string, code: string, specId: string | undefined, message: string): void =>
    console.log(`    ${mark} ${(SEVERITY_COLOR[severity] ?? chalk.white)(severity)} [${code}]${specId ? chalk.dim(` ${specId}`) : ''} ${message}`);
  for (const i of f.introduced) line('+', i.severity, i.code, i.specId, i.message);
  for (const i of f.resolved) line('-', i.severity, i.code, i.specId, i.message);
  for (const r of f.regraded) line('~', r.finding.severity, r.finding.code, r.finding.specId, chalk.dim(`was ${r.from}`));
  const totals = (v: PackImpact['before']): string => `${v.errors} error(s), ${v.warnings} warning(s), ${v.notices} notice(s)`;
  console.log(`\n  Before: ${totals(impact.before)}\n  After:  ${totals(impact.after)}`);
  logger.blank();
}

/**
 * `wairon pack impact <name>[@version]` — show, on demand and writing nothing,
 * what a pack changes: its doctrine against wairon's defaults, which of its
 * profiles would govern this project, and the findings that change here. For a
 * pack this project does not apply (or applies at another version) it measures
 * applying the requested one as `pack use` would record it; for one it applies
 * exactly as asked, it measures removing it: what the pack accounts for now.
 */
export function impactPack(spec: string): void {
  // Steps 1-3: an impact is measured on a project.
  if (!projectConfigExists()) {
    logger.error('Not inside a wairon project — run `wairon init` first.');
    process.exitCode = 1;
    return;
  }
  // Steps 4-6: only an installed pack can be measured.
  const { name, version } = parseNameAtVersion(spec);
  const resolved = resolveInstalledPack(name, version);
  if (!resolved) {
    logger.error(`No pack "${spec}" is installed in the store (${packStoreDir()}). Install it first: wairon pack install <source>`);
    const names = [...new Set(listInstalledPacks().map((p) => p.name))];
    if (names.length) logger.info(`Installed: ${names.join(', ')}`);
    process.exitCode = 1;
    return;
  }
  // Step 7: does this project apply it exactly as asked?
  const stored = (loadProjectConfig()?.extensions?.packs ?? []).find((e): e is PackSelection => typeof e !== 'string' && e.name === name);
  const exact = stored !== undefined && (stored.version ?? '') === (version ?? '');
  // Step 8: the stored entry removed, or the selection `pack use` would record.
  const candidate: PackCandidate = exact
    ? { entry: stored, remove: true }
    : { entry: buildSelection(resolved, { pinVersion: version !== undefined }) };
  // Step 9: measured, writing nothing.
  const impact = measureOrReport(candidate);
  if (!impact) return;
  // Step 10.
  printImpact(impact);
}
