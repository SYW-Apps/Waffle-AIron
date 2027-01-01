// ---------------------------------------------------------------------------
// validation_memo + validation_memo_cache + validation_result_file (sdd_validator).
//
// The owner's gate takes tens of seconds on a large tree, and a dev page view,
// a live refresh or an agent's repeated sdd_validate_tree asks for the same run
// again and again. The memo answers an earlier run with the same options while
// nothing the gate reads has changed in content: the project's .wai/ files
// (its local-state folder .wai/.local left out), each declared member's .wai/
// files, the source files the gate's code model reads, and everything else
// the run itself looked at — each file and folder it read or listed, wherever
// it lies (a specs folder outside .wai, a shared catalogue, a part's or a git
// member's folder), with each path it found absent. A run that started a
// program, whose reads no trace sees, is not remembered. It looks in this
// process's memory first, then in the result file a process before it left in
// the user cache, and otherwise runs the gate and remembers the result in both.
//
// Fingerprints are of content, not modification times, so a branch switched
// away and back is recognised. Both caches are loss-safe: an absent entry only
// costs one validation run.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { createHash } from 'crypto';
import type { RulesConfig } from '../models/project.js';
import {
  scanAllSpecs,
  scanInputs,
  loadProjectConfig,
  loadImplementationSpecs,
  loadTypeSpecs,
  loadProjectExtensions,
} from './adapters/validator-core.js';
import * as files from '../io/files.js';
import * as contentFingerprint from './content-fingerprint.js';
import * as codeModelLoader from './lookup/code-model-loader.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import { getProjectRoot, declaredMemberDirs, userCacheDir } from '../utils/fs.js';
import { validateProjectFresh, validateAsCompleteFresh } from './spec-validator.js';
import type { ValidationOptions, ValidationResult } from './validation.js';
import type { RootRelease } from '../utils/root-release.js';

/** One remembered gate run: its options, the fingerprints of what it read, what else it looked at, its result. */
export interface ValidationMemoEntry {
  optionsKey: string;
  treeFingerprint: string;
  codeFingerprint: string;
  /** What the run looked at beyond the two fingerprints, by absolute path. */
  inputs: contentFingerprint.ReadSet;
  /** The fingerprint of those inputs when the run read them. */
  inputsFingerprint: string;
  result: ValidationResult;
}

const MEMO_ENTRIES = 8;

// ---------------------------------------------------------------------------
// validation_memo_cache — the last few entries per project root and options key.
// ---------------------------------------------------------------------------

const held = new Map<string, Map<string, ValidationMemoEntry[]>>();

/** The entry held for this project root and options with exactly these fingerprints, or none. */
export function get(root: string, optionsKey: string, treeFingerprint: string, codeFingerprint: string): ValidationMemoEntry | undefined {
  return held.get(root)?.get(optionsKey)?.find((e) => e.treeFingerprint === treeFingerprint && e.codeFingerprint === codeFingerprint);
}

/** Hold this entry under its options key, newest first, replacing an entry with the same fingerprints and dropping the oldest past eight. */
export function put(root: string, entry: ValidationMemoEntry): void {
  let byOptions = held.get(root);
  if (!byOptions) {
    byOptions = new Map();
    held.set(root, byOptions);
  }
  const kept = (byOptions.get(entry.optionsKey) ?? []).filter(
    (e) => e.treeFingerprint !== entry.treeFingerprint || e.codeFingerprint !== entry.codeFingerprint,
  );
  byOptions.set(entry.optionsKey, [entry, ...kept].slice(0, MEMO_ENTRIES));
}

/** validation_memo_cache.releaseRoot — drop every entry held for each root to release, under every options key. */
function releaseHeldRuns(release: RootRelease): void {
  // Step 1: delete the entries of each root to release under every options key from the held map.
  const released = new Set(release.roots.map((r) => path.resolve(r)));
  for (const root of [...held.keys()]) if (released.has(path.resolve(root))) held.delete(root);
  // Step 2: done.
}

/**
 * validation_memo.releaseRoot (releaseRemembered: the file realizes validation_memo_cache too,
 * whose own releaseRoot is releaseHeldRuns) — give back the remembered runs this process (or
 * this validation thread) holds for each root to release; the shared result
 * file on disk stays, so a later run may still answer from it.
 */
export function releaseRemembered(release: RootRelease): void {
  // Step 1: drop the root's remembered runs.
  releaseHeldRuns(release);
  // Step 2: done.
}

// ---------------------------------------------------------------------------
// validation_result_file — one JSON file per project root in the user cache.
// ---------------------------------------------------------------------------

/** What the file holds per entry: the memo entry with the build key of the build that wrote it. */
interface ResultFileEntry extends ValidationMemoEntry {
  release: string;
}

let buildKeyHeld: string | undefined;

/**
 * The key of the build running this code: the release plus the modification time
 * and size of the module file it was loaded from, computed once per process.
 * A file that cannot be stat'd leaves the release alone.
 */
function buildKey(): string {
  if (buildKeyHeld !== undefined) return buildKeyHeld;
  try {
    const s = files.stat(__filename);
    buildKeyHeld = `${WAIRON_VERSION}|${s.mtimeMs}|${s.size}`;
  } catch {
    buildKeyHeld = WAIRON_VERSION;
  }
  return buildKeyHeld;
}

/** The folder the result files of every project lie in. */
function resultsFolder(): string {
  return path.join(userCacheDir(), 'validation-results');
}

/** The result file of one project root, named by the sha256 of the resolved root. */
function resultFilePath(root: string): string {
  const name = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 32);
  return path.join(resultsFolder(), `${name}.json`);
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a result file may go unwritten before a later process removes it. */
const RESULT_AGE_MS = 30 * DAY_MS;
let oldResultsRemoved = false;

/** Remove, once per process, each result file last written more than 30 days ago; nothing else. */
function removeOldResults(): void {
  if (oldResultsRemoved) return;
  oldResultsRemoved = true;
  try {
    const folder = resultsFolder();
    for (const name of files.list(folder)) {
      if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
      const file = path.join(folder, name);
      const stat = files.statOrNull(file);
      if (stat?.isFile() && Date.now() - stat.mtimeMs > RESULT_AGE_MS) files.removeFileLater(file);
    }
  } catch { /* left for a later process */ }
}

/**
 * validation_result_file.renew — keep the root's results from counting as old:
 * a file last written more than a day ago gets its own text written back. A
 * root with no file is left without one. Never fails.
 */
export function renew(root: string): void {
  try {
    const file = resultFilePath(root);
    const stat = files.statOrNull(file);
    if (stat && Date.now() - stat.mtimeMs > DAY_MS) files.writeText(file, files.readText(file));
  } catch { /* it ages */ }
}

/** The entries on the root file; a missing, unreadable or malformed file is none. */
function readResultFile(root: string): ResultFileEntry[] {
  try {
    const parsed = JSON.parse(files.readText(resultFilePath(root))) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((e): e is ResultFileEntry => {
      const r = e as Partial<ResultFileEntry> | null;
      return !!r && typeof r === 'object'
        && typeof r.release === 'string' && typeof r.optionsKey === 'string'
        && typeof r.treeFingerprint === 'string' && typeof r.codeFingerprint === 'string'
        && typeof r.inputsFingerprint === 'string' && !!r.inputs && Array.isArray(r.inputs.paths) && Array.isArray(r.inputs.listed)
        && !!r.result && typeof r.result === 'object';
    });
  } catch {
    return [];
  }
}

/** The entry on disk for this root, options and fingerprints written by this wairon build, or none. */
export function fileGet(root: string, optionsKey: string, treeFingerprint: string, codeFingerprint: string): ValidationMemoEntry | undefined {
  const found = readResultFile(root).find((e) =>
    e.release === buildKey() && e.optionsKey === optionsKey
    && e.treeFingerprint === treeFingerprint && e.codeFingerprint === codeFingerprint);
  return found && { optionsKey, treeFingerprint, codeFingerprint, inputs: found.inputs, inputsFingerprint: found.inputsFingerprint, result: found.result };
}

/** Hold this entry on disk for the root under this build, newest first, keeping eight. Any failure is ignored. */
export function filePut(root: string, entry: ValidationMemoEntry): void {
  try {
    const kept = readResultFile(root).filter((e) =>
      e.release === buildKey()
      && !(e.optionsKey === entry.optionsKey && e.treeFingerprint === entry.treeFingerprint && e.codeFingerprint === entry.codeFingerprint));
    const file = resultFilePath(root);
    files.ensureDir(path.dirname(file));
    files.writeText(file, JSON.stringify([{ ...entry, release: buildKey() }, ...kept].slice(0, MEMO_ENTRIES)));
    removeOldResults();
  } catch { /* the next process validates */ }
}

// ---------------------------------------------------------------------------
// validation_memo — answer the remembered run, or run the gate and remember it.
// ---------------------------------------------------------------------------

/**
 * The owner gate, answered from an earlier run with the same options while
 * nothing it reads has changed. Takes the same arguments as the gate.
 */
export function validateProject(
  options?: RulesConfig | ValidationOptions,
  projectType: string = 'backend',
): ValidationResult {
  return remembered('owner', normalizeOptions(options, projectType), () => validateProjectFresh(options, projectType));
}

/**
 * The as-complete gate, answered from an earlier as-complete run with the same
 * options while nothing it reads has changed; remembered apart from the owner gate.
 */
export function validateAsComplete(options?: ValidationOptions): ValidationResult {
  return remembered('as-complete', { ...(options ?? {}) }, () => validateAsCompleteFresh(options));
}

/** Either gate, inside one read window: a rehearsal run at once, any other looked up first. */
function remembered(gate: string, normalized: ValidationOptions, run: () => ValidationResult): ValidationResult {
  let result!: ValidationResult;
  // Step 1: the gate, its fingerprints and its look-ups ask the disk about a file or a folder once.
  files.withReadWindow(() => {
    // Steps 2-4: a rehearsal's root is a private copy thrown away after the run, so nothing is
    // fingerprinted, looked up or remembered for it.
    result = normalized.rehearsal ? run() : lookedUpOrRun(gate, normalized, run);
  });
  return result;
}

/** Fingerprint what the gate reads, answer the remembered run (memory, then disk) or run it. */
function lookedUpOrRun(gate: string, normalized: ValidationOptions, run: () => ValidationResult): ValidationResult {
  // Steps 5-16, under one read trace: scan the specs, so the loader issues are this tree issues
  // whether or not the gate runs; read the project configuration for its source roots and
  // exclusions (a configuration the loader refuses leaves them unset: the gate reports it, the memo
  // never fails where the gate would not); and take the tree and code fingerprints. The trace notes
  // what every file and folder those fingerprints read was at that moment, so the proof after the
  // run holds the fingerprints to the same read-time identities as the run's own reads.
  const headTrace = files.openReadTrace();
  let config: ReturnType<typeof loadProjectConfig> = null;
  const root = path.resolve(getProjectRoot());
  let treeFingerprint: string;
  let covered: string[];
  let codeFingerprint: string;
  try {
    scanAllSpecs();
    try {
      config = loadProjectConfig();
    } catch {
      config = null;
    }
    // Steps 8-9: every file under .wai/ (local state left out) and each declared member, by content.
    ({ fingerprint: treeFingerprint, covered } = fingerprintTree(root));
    // Steps 10-15: the code fingerprint.
    codeFingerprint = codeFingerprintOf(root, normalized, config);
  } finally {
    files.closeReadTrace(headTrace);
  }
  // Step 17: results still in use do not count as old.
  renew(root);
  // The options as a stable key, marked with the gate it answers.
  const optionsKey = `${gate}:${keyOf(normalized)}`;
  // Steps 18-21: this process memory.
  // An entry stands only while everything else its run looked at is as it was read.
  const inMemory = get(root, optionsKey, treeFingerprint, codeFingerprint);
  if (inMemory && inputsStand(inMemory)) return structuredClone(inMemory.result);
  // Steps 22-26: the result file a process before this one left.
  const onDisk = fileGet(root, optionsKey, treeFingerprint, codeFingerprint);
  if (onDisk && inputsStand(onDisk)) {
    put(root, onDisk);
    return structuredClone(onDisk.result);
  }
  // Steps 27-29: run the gate with its reads traced.
  const runTrace = files.openReadTrace();
  let result: ValidationResult;
  try {
    result = run();
  } finally {
    files.closeReadTrace(runTrace);
  }
  // Steps 30-33: what the run looked at beyond the two fingerprints, digested
  // FIRST. The proof below runs after the digest, so a write landing before the
  // digest is seen by it, and one landing after it leaves the digest naming the
  // content the run read: the next run's inputs then differ, and it runs again.
  const inputs = inputsOf([headTrace, runTrace], covered);
  const inputsFingerprint = contentFingerprint.digestReads(inputs);
  // Step 34: the proofs that follow see the disk as it stands now, not as the window looked at it.
  files.refreshReadWindow();
  // Steps 35-37 (41): a run that started a program cannot be traced, and one any
  // of whose inputs — the fingerprints' reads included — moved since it was first
  // looked at answers for content no fingerprint names: either is answered, never
  // remembered. The identity proof comes last, after every digest.
  if (!rememberable([headTrace, runTrace])) return result;
  // Steps 38-40: remember it in memory and on disk.
  const fresh: ValidationMemoEntry = {
    optionsKey, treeFingerprint, codeFingerprint, inputs, inputsFingerprint, result: structuredClone(result),
  };
  put(root, fresh);
  filePut(root, fresh);
  return result;
}

/**
 * Whether a fresh run may be remembered, judged after every digest it is to be
 * remembered under: it ran no program its traces could not see, the spec scan
 * it was answered from still stands, and — last — every path and folder its
 * traces looked at (the tree and code fingerprints' reads and the run's own)
 * still has the identity it had when first looked at (files_adapter.movedSince).
 * An identity moves on every write, a write undone included, so a write landing
 * anywhere from the first fingerprint to this proof fails it; one landing after
 * the proof changes what the next run fingerprints, and it runs again.
 */
function rememberable(traces: files.ReadTrace[]): boolean {
  if (traces.some((t) => t.untraceable !== undefined)) return false;
  if (!scanInputs().standing) return false;
  return traces.every((t) => files.movedSince(t) === undefined);
}

/** Whether every input an entry's run looked at beyond its fingerprints still has the content it was read with. */
function inputsStand(entry: ValidationMemoEntry): boolean {
  return contentFingerprint.digestReads(entry.inputs) === entry.inputsFingerprint;
}

/**
 * What a run looked at beyond the tree and code fingerprints: each path its
 * traces noted and each folder they listed, with every spec folder and input
 * file the spec scan read (an index the loader still held does no reads of its
 * own) — leaving out what the tree fingerprint already covers (each fingerprinted
 * project's .wai/ outside .wai/.local) and the result files themselves.
 */
function inputsOf(traces: files.ReadTrace[], covered: string[]): contentFingerprint.ReadSet {
  const paths = new Set<string>();
  const listed = new Set<string>();
  for (const trace of traces) {
    for (const p of trace.paths.keys()) paths.add(p);
    for (const d of trace.listed.keys()) listed.add(d);
  }
  const scanned = scanInputs();
  for (const file of scanned.files) paths.add(path.resolve(file));
  for (const dir of scanned.dirs) walkAbsolute(path.resolve(dir), paths, listed);
  const results = path.join(userCacheDir(), 'validation-results');
  const keep = (p: string): boolean => !inside(p, results) && !covered.some((wai) => inside(p, wai) && !inside(p, path.join(wai, '.local')));
  return { paths: [...paths].filter(keep).sort(), listed: [...listed].filter(keep).sort() };
}

/** Every folder and file under a folder, by absolute path (an absent folder is its own path). */
function walkAbsolute(dir: string, paths: Set<string>, listed: Set<string>): void {
  listed.add(dir);
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) walkAbsolute(child, paths, listed);
    else paths.add(child);
  }
}

/** Whether a path is the folder or lies inside it (case-insensitively, as Windows paths compare). */
function inside(p: string, dir: string): boolean {
  const rel = path.relative(dir.toLowerCase(), p.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Steps 10-15: the source files the gate's code model reads, with the
 * implementation claims, and what the gate reads outside the tree and the code
 * model — the binding modules and the loaded packs — folded into one digest.
 */
function codeFingerprintOf(root: string, normalized: ValidationOptions, config: ReturnType<typeof loadProjectConfig>): string {
  const implementations = loadImplementationSpecs();
  const types = loadTypeSpecs();
  const conformance = (normalized.rules ?? config?.rules)?.conformance;
  const modelFingerprint = codeModelLoader.fingerprint(
    implementations,
    types,
    getProjectRoot(),
    conformance?.sourceRoots ?? [],
    conformance?.exclude ?? [],
  );
  return createHash('sha256')
    .update(JSON.stringify([modelFingerprint, outsideFingerprint(root, implementations, normalized)]))
    .digest('hex');
}

/**
 * Steps 13-15: the binding modules the implementations name and each loaded
 * pack's files inside the project root, by content; a pack outside the root
 * (a global or installed pack) by its name, version and location.
 */
function outsideFingerprint(root: string, implementations: ReturnType<typeof loadImplementationSpecs>, options: ValidationOptions): string {
  let packs: { name: string; ref: string; version?: string }[] = [];
  try {
    packs = (options.extensions ?? loadProjectExtensions()).packs ?? [];
  } catch {
    packs = [];
  }
  const inside: string[] = [];
  const outside: string[] = [];
  for (const impl of implementations) {
    if (impl.id.includes('::')) continue;
    for (const binding of impl.bindings ?? []) inside.push(binding.replace(/\\/g, '/'));
  }
  for (const pack of packs) {
    const ref = path.resolve(root, pack.ref);
    const rel = path.relative(root, ref);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) packFiles(root, rel, inside);
    else outside.push(`${pack.name}@${pack.version ?? ''}:${ref}`);
  }
  inside.sort();
  outside.sort();
  return `${contentFingerprint.digest(root, inside)}|${outside.join(',')}`;
}

/** A pack's files under the project root: the file itself, or every file of its folder (dependencies and git data left out). */
function packFiles(root: string, relative: string, found: string[]): void {
  const stat = files.statOrNull(path.join(root, relative));
  if (!stat) {
    found.push(relative);
    return;
  }
  if (!stat.isDirectory()) {
    found.push(relative);
    return;
  }
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(path.join(root, relative));
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) packFiles(root, child, found);
    else found.push(child);
  }
}

/** The two argument forms the gate takes, read as one options object (as the gate reads them). */
function normalizeOptions(options: RulesConfig | ValidationOptions | undefined, projectType: string): ValidationOptions {
  const keys = ['scopeSubsystem', 'memberDepth', 'rules', 'projectType', 'extensions', 'treatAllAsComplete', 'family', 'packSelections', 'rehearsal'];
  if (options && keys.some((k) => k in options)) {
    const opts = options as ValidationOptions;
    return { ...opts, projectType: opts.projectType ?? projectType };
  }
  return { rules: options as RulesConfig | undefined, projectType };
}

// Loaded extensions are an in-memory object: a run passed the same object keys
// the same, a different object never matches an earlier run.
const extensionIds = new WeakMap<object, number>();
let nextExtensionId = 1;

/** The options in a stable spelling: rules, project type, scope, strictness, member depth, family, packs. */
function keyOf(options: ValidationOptions): string {
  let extensions: number | null = null;
  if (options.extensions) {
    extensions = extensionIds.get(options.extensions) ?? nextExtensionId++;
    extensionIds.set(options.extensions, extensions);
  }
  return stableJson({
    rules: options.rules ?? null,
    projectType: options.projectType ?? null,
    scopeSubsystem: options.scopeSubsystem ?? null,
    memberDepth: options.memberDepth ?? null,
    treatAllAsComplete: options.treatAllAsComplete ?? false,
    family: options.family ?? false,
    packSelections: options.packSelections ?? null,
    extensions,
  });
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** The .wai/ files of the root and of every member folder it declares (members' members too), by content, with the .wai/ folders it covered. */
function fingerprintTree(root: string): { fingerprint: string; covered: string[] } {
  const parts: string[] = [];
  const covered: string[] = [];
  const seen = new Set<string>();
  const visit = (projectRoot: string): void => {
    const key = path.resolve(projectRoot);
    if (seen.has(key)) return;
    seen.add(key);
    covered.push(path.join(key, '.wai'));
    const found: string[] = [];
    walk(key, '.wai', found);
    parts.push(`${path.relative(root, key) || '.'} ${contentFingerprint.digest(key, found)}`);
    for (const member of declaredMemberDirs(key)) visit(member);
  };
  visit(root);
  parts.sort();
  return { fingerprint: createHash('sha256').update(parts.join('\n')).digest('hex'), covered };
}

/** The files under a project .wai/ folder, relative to the project, leaving out the local-state folder. */
function walk(projectRoot: string, relative: string, found: string[]): void {
  let entries: files.DirEntry[];
  try {
    entries = files.listEntries(path.join(projectRoot, relative));
  } catch {
    found.push(`${relative}/(absent)`);
    return;
  }
  for (const entry of entries) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (relative === '.wai' && entry.name === '.local') continue;
      walk(projectRoot, child, found);
    } else {
      found.push(child);
    }
  }
}
