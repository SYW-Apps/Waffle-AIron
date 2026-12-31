import { files } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { readYamlFile } from '../utils/yaml.js';
import { isNewerVersion } from '../utils/version.js';
import { compareOrdinal } from '../utils/canonical-json.js';
import type { SddRule } from './rules/types.js';
import { DeclarativePackSchema, packDirEntry, packDirEntryNames } from './packs-shared.js';
import type { DeclarativePack, ExtensionPack, PackScope } from './extensions.js';

// ---------------------------------------------------------------------------
// pack_source_adapter — filesystem/module reads for extension packs. Pure I/O
// leaves, no cross-component calls (moved out of extensions.ts, whose
// extension_orchestrator is their caller).
// ---------------------------------------------------------------------------

/**
 * pack_source_adapter.builtinPacksDir — the directory holding the packs wairon
 * ships: dist/packs beside the running build when it exists, otherwise packs/ at
 * the package root (a source checkout), the way the built-in skill templates are
 * found. Pure path resolution that never fails.
 */
export function builtinPacksDir(): string {
  const packaged = path.resolve(__dirname, '..', 'packs');
  if (files.exists(packaged)) return packaged;
  return path.resolve(__dirname, '..', '..', 'packs');
}

/**
 * The global packs directory: WAIRON_PACKS_DIR or ~/.wairon/packs (same
 * convention as global templates). Every pack found here is loaded for every
 * project on this machine, BEFORE the project's own packs (so project packs
 * win on collision). A project can opt out via
 * `extensions.useGlobalPacks: false`. Note: repo-defining doctrine belongs
 * in project packs (committed, so CI and every clone enforce it); the global
 * folder is for personal/org-wide additions on this machine.
 */
export function globalPacksDir(): string {
  return process.env.WAIRON_PACKS_DIR ?? path.join(os.homedir(), '.wairon', 'packs');
}

/**
 * The newest `<name>/<version>/` subdirectory of a versioned store entry, or null
 * when the directory holds no version subdirectory with a pack entry file.
 */
function latestVersionDir(nameDir: string): string | null {
  let versions: files.DirEntry[];
  try {
    versions = files.listEntries(nameDir);
  } catch {
    return null;
  }
  let best: { version: string; dir: string } | null = null;
  for (const v of versions) {
    if (!v.isDirectory()) continue;
    const dir = path.join(nameDir, v.name);
    if (!packDirEntry(dir)) continue;
    if (!best || isNewerVersion(best.version, v.name)) best = { version: v.name, dir };
  }
  return best?.dir ?? null;
}

/**
 * Pack refs discovered in a directory (used for the global packs folder):
 * *.yaml/*.yml/*.cjs/*.js files, and subdirectories containing a pack entry
 * file. Sorted for deterministic load order.
 *
 * Also understands the pack store's VERSIONED layout (`<name>/<version>/`,
 * see core/packstore.ts), resolving such an entry to its newest installed
 * version. Without this, a pack installed through `wairon pack install` would be
 * invisible to the legacy auto-load path — the doctrine would silently stop
 * applying, which is the one failure direction that must never happen quietly.
 *
 * The sort is ORDINAL, because this order is load order and load order decides
 * which pack wins a collision — so it reaches both the verdict and the gate
 * identity that digests the merged doctrine. A locale-aware comparison here
 * would make the winner a property of the machine.
 */
export function discoverPacks(dir: string): string[] {
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(dir);
  } catch {
    return [];
  }
  const refs: string[] = [];
  for (const e of entries.sort((a, b) => compareOrdinal(a.name, b.name))) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && e.name.startsWith('@')) {
      // A scope folder (`@scope/pack/<version>/`): each pack in it, latest version.
      refs.push(...discoverPacks(full).filter((ref) => !/\.(ya?ml|cjs|js)$/i.test(ref)));
    } else if (e.isDirectory()) {
      if (packDirEntry(full)) refs.push(full);
      else {
        const latest = latestVersionDir(full);
        if (latest) refs.push(latest);
      }
    } else if (/\.(ya?ml|cjs|js)$/i.test(e.name)) {
      refs.push(full);
    }
  }
  return refs;
}

/**
 * The lock file every install into one packs folder holds from its name check
 * through its write, whoever installs (the hosted server, `wairon host packs`,
 * `wairon pack add`/`install`): inside the folder for a machine-wide packs
 * folder, and for a project's .wai/packs inside the project's lock folder,
 * which its .wai/.gitignore already keeps out of git. Hold it with the shared
 * generation lock primitive (src/utils/file-lock.ts).
 */
export function packInstallLockFile(packsDir: string, scope: PackScope): string {
  return scope === 'project'
    ? path.join(path.dirname(packsDir), '.spec-write.lock', 'packs-install')
    : path.join(packsDir, '.install');
}

function isRuleShaped(r: unknown): r is SddRule {
  if (!r || typeof r !== 'object') return false;
  const c = r as Record<string, unknown>;
  return typeof c.name === 'string' && Array.isArray(c.codes) && typeof c.check === 'function';
}

const isYamlPath = (p: string): boolean => /\.ya?ml$/i.test(p);

/**
 * Resolve a ref to a concrete load target: a path-like ref (relative, absolute,
 * or *.yaml) against the project root — a directory resolving to its pack entry
 * file (throwing when it has none) — otherwise a Node module id returned as-is
 * for resolution from the project root.
 */
export function resolvePackRef(ref: string, projectRoot: string): string {
  const pathLike = ref.startsWith('.') || path.isAbsolute(ref) || isYamlPath(ref);
  if (!pathLike) return ref;
  const resolved = path.resolve(projectRoot, ref);
  if (files.exists(resolved) && files.stat(resolved).isDirectory()) {
    const entry = packDirEntry(resolved);
    if (!entry) throw new Error(`directory pack has no entry file (${packDirEntryNames().join(' | ')})`);
    return entry;
  }
  return resolved;
}

/**
 * A manifest read through its schema. One it refuses is propagated as each
 * refused field's path and reason on one line, so the pack's author knows what
 * to change; never the schema's issue list.
 */
function parseManifest(raw: unknown): DeclarativePack {
  const result = DeclarativePackSchema.safeParse(raw);
  if (result.success) return result.data;
  throw new Error(result.error.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; '));
}

/**
 * Read a resolved target's pack manifest, deserializing it into a DeclarativePack
 * (with any programmatic rules attached): a *.yaml/*.yml target is parsed as YAML
 * (throwing on a missing/empty file); any other target is required as a CommonJS
 * module resolved from `resolveFrom` (the directory a relative module target is
 * resolved against) and its default/module export used. A read/require/
 * parse failure propagates to the caller, which records an EXTENSION_LOAD_ERROR.
 */
export function readManifest(target: string, resolveFrom: string): ExtensionPack {
  if (isYamlPath(target)) {
    const raw = readYamlFile(target);
    if (raw == null) throw new Error('file not found or empty');
    return { ...parseManifest(raw), rules: [] };
  }
  const req = createRequire(path.join(resolveFrom, 'package.json'));
  const modRaw: unknown = req(target);
  const mod = ((modRaw as { default?: unknown })?.default ?? modRaw) as Record<string, unknown>;
  const parsed = parseManifest({
    name: mod.name ?? target,
    version: mod.version,
    description: mod.description,
    homepage: mod.homepage,
    repository: mod.repository,
    license: mod.license,
    profiles: mod.profiles ?? {},
    languages: mod.languages ?? {},
    skills: mod.skills ?? [],
    patterns: mod.patterns ?? [],
    practices: mod.practices ?? [],
    guarantees: mod.guarantees ?? [],
    externalSystemPackages: mod.externalSystemPackages ?? {},
    assertions: mod.assertions ?? [],
    instructions: mod.instructions ?? [],
    applyByDefault: mod.applyByDefault ?? false,
  });
  const rules: SddRule[] = [];
  for (const r of (mod.rules as unknown[] | undefined) ?? []) {
    if (!isRuleShaped(r)) throw new Error('each entry of `rules` must be an SddRule ({ name, description, codes, check })');
    rules.push(r);
  }
  return { ...parsed, rules };
}

/** The name the pack at a discovered ref declares, or undefined when it does not load. */
function declaredPackName(ref: string): string | undefined {
  try {
    const entry = files.stat(ref).isDirectory() ? packDirEntry(ref) : ref;
    if (!entry) return undefined;
    return readManifest(entry, path.dirname(entry)).name;
  } catch {
    return undefined;
  }
}

/**
 * The install entry (the file or folder directly in `packsDir`) of a pack there
 * that declares `name`, or null when none does. A ref at or under one of
 * `except` (the install's own target, its staging folder) is skipped, so a
 * reinstall over the same file or folder, a versioned folder's versions
 * included, is a refresh and not a clash.
 */
export function findPackDeclaring(packsDir: string, name: string, except: string[]): string | null {
  const skipped = except.map((p) => path.resolve(p));
  for (const ref of discoverPacks(packsDir)) {
    const at = path.resolve(ref);
    if (skipped.some((s) => at === s || at.startsWith(s + path.sep))) continue;
    if (declaredPackName(ref) === name) return path.relative(packsDir, ref).split(path.sep)[0];
  }
  return null;
}
