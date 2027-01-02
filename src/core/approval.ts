import * as crypto from 'crypto';
import * as path from 'path';
import { getProjectRoot, runWithProjectRoot } from '../utils/fs.js';
import { snapshotSpecFiles, graph, scanAllSpecs, specChanges, type SpecChange, type WritableSpecKind } from './specs.js';
import type { SpecDigest } from '../models/clone-origin.js';
import { ApprovedViewStore } from './approved-views.js';
import { lastCommitOf, fileAt, isShallow } from './adapters/git-source.js';
import { ReviewStore } from './review-store.js';
import { readLockRecordAt } from './lockfile.js';
import { approvalStamp, describeApprovalParts, upgradeLine, type ProjectApproval } from '../models/lock.js';
import { parseYaml } from '../utils/yaml.js';
import { canonicalize } from '../utils/canonical-json.js';
import {
  asSchemaReads, componentDesignView, implementationDesignView, interfaceDesignView, subsystemDesignView, typeDesignView,
} from '../models/specs.js';
import { approvalKeyIn } from '../models/project-family.js';
import type { LockRecord } from './lockfile.js';

// ---------------------------------------------------------------------------
// The approval — what the human last said yes to
//
// A review needs two things: the current tree, and the tree as it stood when
// someone approved it. wairon had the first and only a whole-tree HASH of the
// second, so the only question it could answer was "did anything move?" —
// surfaced as `Lock: STALE` on a tree that validates clean, which tells a human
// nothing about what to look at.
//
// The answer is one digest PER SPEC FILE, carried in the committed lock record
// (`LockRecord.specs`). That is enough for every question anything actually
// asks — which specs moved, which are still settled, which are new — because no
// consumer ever needed the approved CONTENT, only whether it still matches. For
// the content itself there is already git: the lock is committed, so
// `git diff <lock commit> -- .wai/specs` is the real diff, and better.
//
// Three properties fall out, and all three are the point:
//
//  1. It is COMMITTED, so a teammate, a fresh clone and CI all see the same
//     approval the approver saw. A machine-local record could not.
//  2. It is ~90 KB for a 786-spec tree instead of ~2 MB of content, and it is
//     written with sorted keys — so a re-lock's diff is one line per spec that
//     was actually re-approved, which is a good signal in a PR rather than
//     noise. That is categorically different from the ratchet this replaced,
//     which rewrote hundreds of SPEC files for a decision that changed no
//     design.
//  3. It is per PROJECT ROOT, because each `.wai` has its own lock — including
//     every member. A parent approval never freezes a member's in-flight work;
//     the parent records nothing about a member, and a member's state is the
//     validator's to compute, since it needs an approval identity
//     (validator_portal.familyApprovals).
// ---------------------------------------------------------------------------

/** Why the copies the approval was committed with cannot be read in this checkout (history_gap). */
export type HistoryGap = 'shallow' | 'absent';

export interface ApprovalDiff {
  /** Specs that exist now and did not at approval. */
  added: string[];
  /** Specs whose content differs from the approved copy. */
  changed: string[];
  /** Specs that existed at approval and are gone now. */
  removed: string[];
  /** Specs that still match the approved copy exactly. */
  unchangedPaths: string[];
  /**
   * Specs whose storage moved with their content unchanged — a part's folder
   * relocating them — each `<approved path> -> <path now>`. No design change:
   * in none of the three change lists, the new path among unchangedPaths, and
   * left out of diffSize, so `lock` and `lock-check` agree on a storage move.
   */
  moved: string[];
  /**
   * Specs whose storage moved AND whose content changed — a component regrouped
   * into another group's folder, its own `group` edited — each
   * `<approved path> -> <path now>`, followed by ` (group <before> -> <after>)`
   * when its group is what changed. One spec is one entry: it is in none of
   * added, changed and removed, and diffSize counts it once. Paired by kind and
   * id from the approved view kept under the removed path's digest; a removed
   * path whose view is not kept stays removed beside its added twin.
   */
  movedAndChanged: string[];
  /**
   * The changed specs whose file is the lock commit's copy (line endings aside):
   * no one edited them since the approval, yet their digest moved, because this
   * build reads keys the approving build ignored. Each stays in changed.
   * Empty against a review's digests and when the lock commit cannot be read.
   */
  rereadOnly: string[];
  /** Why the lock commit cannot be read here, or null when it can. */
  historyGap: HistoryGap | null;
}

/** One movedAndChanged entry as a line: `<path now> (moved from <approved path>)`, with its group change when it has one. */
function describeMovedAndChanged(entry: string): string {
  const group = / \(group (.*) -> (.*)\)$/.exec(entry);
  const pair = (group ? entry.slice(0, group.index) : entry).split(' -> ');
  const groupText = group ? ` (group ${group[1]} -> ${group[2]})` : '';
  return `${pair[1] ?? entry} (moved from ${pair[0]})${groupText}`;
}

/**
 * Total number of specs that differ from the approved tree.
 *
 * Arithmetic over the diff's own fields, so it belongs to the VALUE rather than
 * to the component that builds one — a caller holding a diff should not have to
 * reach for a service to count it. It stays a free function taking the value
 * because `ApprovalDiff` is plain data: it is built as an object literal, read
 * back out of nothing, and compared field-by-field in tests. Making the count a
 * real method would mean a class, and a class would buy nothing but the dot.
 */
export function diffSize(d: ApprovalDiff): number {
  return d.added.length + d.changed.length + d.removed.length + d.movedAndChanged.length;
}

/**
 * The digest a spec's approved state is recorded as.
 *
 * Line endings are normalized first, and that is load-bearing rather than
 * tidiness: this record is COMMITTED, so the machine that approves and the
 * machine that reads it back are routinely different ones. Git rewrites line
 * endings on checkout (`core.autocrlf`), so an approval taken on Windows and
 * read on a Linux CI runner would otherwise differ in EVERY spec — the feature
 * would report a fully drifted tree on a tree nobody touched.
 *
 * Note what this digest is NOT: the gate StateId, which hashes the PARSED tree
 * and so ignores formatting entirely. They answer different questions — "has
 * this file changed since you approved it" versus "has the design changed" — so
 * a whitespace-only edit legitimately moves one and not the other.
 */
function digest(content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** The spec kinds whose design view drops more than the timestamps: code linkage, readiness, or both. */
type LinkedKind = 'implementation' | 'type' | 'component' | 'subsystem' | 'interface';

/**
 * Design digests already taken, keyed by kind and the sha256 of the content
 * (never the content itself, so a key costs a fixed few bytes): a tree is
 * digested on every status and validate. Bounded at DESIGN_DIGEST_MEMO_BOUND
 * entries, the oldest dropped first (a Map keeps insertion order; a hit is
 * set again, so it becomes the newest).
 */
const designDigestMemo = new Map<string, string>();
/** The memo's bound: a large tree's whole pass stays warm (this repository holds about 2,100 spec files). */
const DESIGN_DIGEST_MEMO_BOUND = 8192;

/** The memo key of one spec text: its kind and the sha256 of its content. */
function memoKey(kind: string | undefined, content: string): string {
  return `${kind ?? ''}\u0000${crypto.createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/** The memo's digest under a key, or undefined; a hit becomes the newest entry. */
function memoGet(key: string): string | undefined {
  const out = designDigestMemo.get(key);
  if (out === undefined) return undefined;
  designDigestMemo.delete(key);
  designDigestMemo.set(key, out);
  return out;
}

/** Hold a digest under a key as the newest entry, dropping the oldest past the bound. */
function memoSet(key: string, out: string): void {
  designDigestMemo.delete(key);
  designDigestMemo.set(key, out);
  while (designDigestMemo.size > DESIGN_DIGEST_MEMO_BOUND) {
    const oldest = designDigestMemo.keys().next().value as string;
    designDigestMemo.delete(oldest);
  }
}

/** Test seam: how many design digests the memo holds, and whether it holds this kind and content's. */
export function designDigestMemoHolds(kind: string | undefined, content: string): { size: number; held: boolean } {
  return { size: designDigestMemo.size, held: designDigestMemo.has(memoKey(kind, content)) };
}

/**
 * The DESIGN digest of one spec file (lock format 3): the parsed spec
 * projected to its design view — an implementation, type or component through
 * its type's designView, every other kind with its timestamps dropped (which
 * canonicalize does at every depth) — canonicalized and digested. Code linkage,
 * whitespace, key order and a no-op re-save never move it. A file that does not
 * parse is digested in the content reading instead, so it is still recorded
 * and any edit to it still shows.
 */
function designDigest(kind: LinkedKind | undefined, content: string): string {
  const key = memoKey(kind, content);
  const memo = memoGet(key);
  if (memo !== undefined) return memo;
  const view = designViewIn(kind, content);
  if (!view) return digest(content);
  const out = viewDigest(view);
  memoSet(key, out);
  return out;
}

/** Remember a design digest under its kind and content, and answer it. */
function memoizedDigest(kind: LinkedKind | undefined, content: string, out: string): string {
  memoSet(memoKey(kind, content), out);
  return out;
}

/** The design view of one spec file's content, or null when the file does not parse. */
function designViewIn(kind: LinkedKind | undefined, content: string): object | null {
  const parsed = parsedSpec(content);
  return parsed ? designViewOf(kind, schemaRead(kind, parsed)) : null;
}

/** A design view as it is kept and compared: canonical (timestamps dropped, keys sorted), as plain data. */
function keptForm(view: object): Record<string, unknown> {
  return JSON.parse(canonicalize(view)) as Record<string, unknown>;
}

/**
 * A parsed spec file as the loader reads it — the keys its kind's schema reads,
 * none it drops — so a key that means nothing to the loaded tree (and so to the
 * gate identity) moves no approval digest either. A kind with no view as it is.
 */
function schemaRead(kind: LinkedKind | undefined, parsed: Record<string, unknown>): Record<string, unknown> {
  return kind ? asSchemaReads(kind, parsed) : parsed;
}

/** A parsed spec file projected to the design view of its kind; a kind with no view (the L0, a group) as it is. */
function designViewOf(kind: LinkedKind | undefined, parsed: object): object {
  switch (kind) {
    case 'implementation': return implementationDesignView(parsed);
    case 'type': return typeDesignView(parsed);
    case 'component': return componentDesignView(parsed);
    case 'subsystem': return subsystemDesignView(parsed);
    case 'interface': return interfaceDesignView(parsed);
    default: return parsed;
  }
}

/** A spec file's content parsed into an object, or null when it does not parse into one. */
function parsedSpec(content: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

/** sha256 of a projected spec's canonical form, in hex. */
function viewDigest(view: object): string {
  return crypto.createHash('sha256').update(canonicalize(view), 'utf8').digest('hex');
}

/** Each scanned spec file of a linked kind, by its resolved path. */
function linkedKindsByFile(): Map<string, LinkedKind> {
  const paths = scanAllSpecs().paths;
  const kinds = new Map<string, LinkedKind>();
  for (const kind of ['implementation', 'type', 'component', 'subsystem', 'interface'] as const) {
    for (const file of Object.values(paths[kind])) kinds.set(path.resolve(file), kind);
  }
  return kinds;
}

/**
 * The current spec tree as relative-path → content digest: the shape an
 * approval records.
 *
 * `snapshotSpecFiles` federates recursively (`scanAll` defaults to
 * `recursive: true`), so it returns every chained child's specs too. A parent
 * approval must not contain them: the trees are approved separately, so
 * capturing a child's specs here would mean a parent approval silently freezes
 * work the parent does not own — and every child edit would dirty the parent's
 * diff, which is exactly what the child PIN exists to replace.
 */
export function currentSpecDigests(root: string = getProjectRoot()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of ownSpecFiles(root)) out[file.key] = designDigest(file.kind, file.content);
  return out;
}

/**
 * approval_comparison.designDigests — the project's own spec files as they
 * stand, each by its approval key with its kind, its id and its design
 * digest: the keys and digests captureApprovedSpecs would record, read
 * without capturing anything. With a root, read with that root bound (the
 * caller's binding restored after).
 */
export function designDigests(root?: string): Record<string, SpecDigest> {
  return withRootBound(root, (bound) => {
    // Step 1: every own spec file, with its approval key and kind.
    const kinds = writableKindsByFile();
    const out: Record<string, SpecDigest> = {};
    for (const file of ownSpecFiles(bound)) {
      // Step 2: its id parsed (the L0's name for the system), its design view digested.
      const kind = kinds.get(path.resolve(file.abs)) ?? 'system';
      out[file.key] = { kind, id: specIdIn(kind, file.content), digest: designDigest(file.kind, file.content) };
    }
    // Step 3: the digests by approval key.
    return out;
  });
}

/** The spec kinds a key's folder names (`.wai/specs/<folder>/…`, a part's under `members/<alias>/`). */
const KIND_OF_FOLDER: Readonly<Record<string, LinkedKind>> = {
  subsystems: 'subsystem',
  components: 'component',
  interfaces: 'interface',
  implementations: 'implementation',
  types: 'type',
};

/**
 * The kind of a spec text by its approval key: the flat layout names it by its
 * folder (specs/interfaces/...); the nested layout (a component's .index.yaml,
 * .interface.yaml and .implementation.yaml) by its file name, an .index.yaml
 * by the field the loader tells its level by. Undefined for the L0, a group
 * and any other file.
 */
function kindOfKey(key: string, parsed: Record<string, unknown>): LinkedKind | undefined {
  const folder = /(?:^|\/)specs\/([^/]+)\//.exec(key)?.[1];
  const named = folder === undefined ? undefined : KIND_OF_FOLDER[folder];
  if (named) return named;
  const base = key.slice(key.lastIndexOf('/') + 1);
  if (base === '.interface.yaml') return 'interface';
  if (base === '.implementation.yaml') return 'implementation';
  if (base !== '.index.yaml') return undefined;
  if ('componentType' in parsed) return 'component';
  if ('parentSystem' in parsed) return 'subsystem';
  return 'kind' in parsed ? 'type' : undefined;
}

/**
 * approval_comparison.digestsOf — the design digest of each spec text handed
 * in, by its approval key: the arithmetic captureApprovedSpecs applies to the
 * files on disk (each text parsed and projected to its design view by the kind
 * its key's folder names, canonical form, sha256), applied to texts the caller
 * read elsewhere, such as a commit's objects. A text that does not parse is
 * absent from the answer, which the caller reads as a spec that does not hold.
 * Reads no file.
 */
export function digestsOf(files: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, content] of Object.entries(files)) {
    const parsed = parsedSpec(content);
    if (parsed === null) continue;
    out[key] = designDigest(kindOfKey(key, parsed), content);
  }
  return out;
}

/**
 * approval_comparison.designViews — the design view of each named spec as it
 * stands, by approval key, in the kept form the field diff compares. A key the
 * project does not hold, or whose file does not parse, is absent.
 */
export function designViews(keys: string[], root?: string): Record<string, unknown> {
  return withRootBound(root, (bound) => {
    // Step 1: every own spec file, as designDigests reads them.
    const wanted = new Set(keys);
    const out: Record<string, unknown> = {};
    for (const file of ownSpecFiles(bound)) {
      if (!wanted.has(file.key)) continue;
      // Step 2: its design view in kept form; a file that does not parse is left out.
      const view = designViewIn(file.kind, file.content);
      if (view) out[file.key] = keptForm(view);
    }
    // Step 3: the views by approval key.
    return out;
  });
}

/** Run a read with `root` bound as the project root (the bound root as it is when omitted). */
function withRootBound<T>(root: string | undefined, read: (bound: string) => T): T {
  if (root === undefined) return read(getProjectRoot());
  const bound = path.resolve(root);
  return runWithProjectRoot(bound, () => read(bound));
}

/** Each scanned spec file of the bound tree by its resolved path, with its kind; the L0 is the one file none names. */
function writableKindsByFile(): Map<string, WritableSpecKind> {
  const paths = scanAllSpecs().paths;
  const kinds = new Map<string, WritableSpecKind>();
  for (const kind of ['subsystem', 'component', 'interface', 'implementation', 'type', 'group'] as const) {
    for (const file of Object.values(paths[kind])) kinds.set(path.resolve(file), kind);
  }
  return kinds;
}

/** A spec file's id as the file declares it — the L0's name for the system — or '' when it names none. */
function specIdIn(kind: WritableSpecKind, content: string): string {
  const parsed = parsedSpec(content);
  const id = kind === 'system' ? parsed?.name : parsed?.id;
  return typeof id === 'string' ? id : '';
}

/** The bound project's own spec files (its parts' included, a member project's never): key, kind and content. */
function ownSpecFiles(root: string): Array<{ key: string; abs: string; kind: LinkedKind | undefined; content: string }> {
  // Every member the scan read, in either declaration form (stage 3: a member is
  // a project of its own, never a subsystem of this one).
  const nodes = graph().nodes;
  // A file is the project's whose folder holds it most closely: a project read
  // above the bound root (a parent reached through a path external, which a
  // member using its parent declares) holds the bound root's files too, and
  // they stay the bound root's own.
  const dirOf = (n: { directory: string }): string => `${path.resolve(n.directory).split(path.sep).join('/')}/`;
  const nodeDirs = nodes.map((n) => ({ dir: dirOf(n), own: n.namespace === '' }));
  /** Whether the node folder holding a file most closely is another project's. */
  const othersFile = (file: string): boolean => {
    let closest: { dir: string; own: boolean } | undefined;
    for (const node of nodeDirs) {
      if (file.startsWith(node.dir) && (!closest || node.dir.length > closest.dir.length)) closest = node;
    }
    return closest !== undefined && !closest.own;
  };
  // A part's files ARE this project's own (stage 8), keyed `members/<alias>/…`.
  const parts = nodes.find((n) => n.namespace === '')?.parts ?? [];

  const kinds = linkedKindsByFile();
  const out: Array<{ key: string; abs: string; kind: LinkedKind | undefined; content: string }> = [];
  for (const [abs, content] of snapshotSpecFiles()) {
    const normalized = path.resolve(abs).split(path.sep).join('/');
    if (othersFile(normalized)) continue;
    out.push({ key: approvalKeyIn(abs, root, parts), abs, kind: kinds.get(path.resolve(abs)), content });
  }
  return out;
}

/**
 * The `specs` map to record as approved. The caller is responsible for having
 * gated the tree — this describes a decision, it does not make one.
 */
export function captureApprovedSpecs(root: string = getProjectRoot()): Record<string, string> {
  // Steps 1-2: every own spec file, digested as its design view. A view the store
  // already holds under its digest is never rewritten, so it is not built again;
  // a file read for its view is parsed once, for its digest and its view alike.
  const store = new ApprovedViewStore();
  const out: Record<string, string> = {};
  const views: Record<string, object> = {};
  for (const file of ownSpecFiles(root)) {
    const memo = memoGet(memoKey(file.kind, file.content));
    if (memo !== undefined && store.holds(memo)) {
      out[file.key] = memo;
      continue;
    }
    const view = designViewIn(file.kind, file.content);
    out[file.key] = memo ?? (view ? memoizedDigest(file.kind, file.content, viewDigest(view)) : digest(file.content));
    if (view) views[out[file.key]] = keptForm(view);
  }
  // Step 3: keep each view under its digest.
  store.keep(views);
  // Steps 4-5: the baselines the views still serve: the record's and the human approval's.
  const named = new Set<string>(Object.values(out));
  for (const d of baselineDigests(root)) named.add(d);
  // Step 6: drop the views none of them names.
  store.prune(named);
  return out;
}

/** The digests the approval record and the latest human approval carry (each none when absent or unreadable). */
function baselineDigests(root: string): string[] {
  const digests: string[] = [];
  try {
    digests.push(...Object.values(readLockRecordAt(root)?.specs ?? {}));
  } catch { /* an unreadable record names nothing */ }
  try {
    digests.push(...Object.values(new ReviewStore().latest('human')?.specs ?? {}));
  } catch { /* none */ }
  return digests;
}

/**
 * The commit that last wrote .wai/lock.json under a root, or why there is none
 * here: a shallow clone's cut is never named as the lock commit (lastCommitOf).
 */
function lockCommitIn(root: string): { commit: string | null; gap: HistoryGap | null } {
  const commit = lastCommitOf(root, '.wai/lock.json');
  if (commit) return { commit, gap: null };
  return { commit: null, gap: isShallow(root) ? 'shallow' : 'absent' };
}

/** A spec file's text with line endings made one form, so a work tree's CRLF matches the committed LF. */
const sameText = (a: string, b: string): boolean => a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n');

/**
 * The approved view of a spec read from the lock commit's copy of its file, kept
 * in the store when that copy is the approved one (it parses and its design
 * digest equals the approved digest); null otherwise.
 */
function viewFromCommit(
  root: string, commit: string, file: { abs: string; kind: LinkedKind | undefined }, approvedDigest: string, store: ApprovedViewStore,
): Record<string, unknown> | null {
  const rel = path.relative(root, file.abs).split(path.sep).join('/');
  const content = fileAt(root, commit, rel);
  if (content === null) return null;
  const view = designViewIn(file.kind, content);
  if (!view || designDigest(file.kind, content) !== approvedDigest) return null;
  const kept = keptForm(view);
  store.keep({ [approvedDigest]: kept });
  return kept;
}

/**
 * Which fields of each changed spec moved since the approved digests: for each
 * spec whose design digest now differs and whose approved view is kept, the
 * field changes from the approved view to the one now. Added and removed specs,
 * and a spec with no kept view, are absent.
 */
export function fieldChanges(approved: Record<string, string>, root: string = getProjectRoot()): Record<string, SpecChange[]> {
  const store = new ApprovedViewStore();
  const out: Record<string, SpecChange[]> = {};
  // The commit that last changed the lock record: what the approval was committed with.
  const lockCommit = lastCommitOf(root, '.wai/lock.json');
  for (const file of ownSpecFiles(root)) {
    const before = approved[file.key];
    if (before === undefined || before === designDigest(file.kind, file.content)) continue;
    let approvedView = store.view(before);
    if (!approvedView && lockCommit) approvedView = viewFromCommit(root, lockCommit, file, before, store);
    const now = designViewIn(file.kind, file.content);
    if (!approvedView || !now) continue;
    const changes = specChanges(approvedView, keptForm(now), '', true);
    if (changes.length > 0) out[file.key] = changes;
  }
  return out;
}

/**
 * What changed since approval. Returns null when nothing was ever approved —
 * a different state from "approved and unchanged", and one the caller must be
 * able to tell apart.
 *
 * Also null for a lock written before the per-spec record existed: such a lock
 * proves the tree validated, but cannot say WHICH specs moved. Reporting
 * surfaces say so and point at re-locking rather than inventing an answer.
 */
export function diffAgainstApproval(root: string = getProjectRoot()): ApprovalDiff | null {
  const record = approvalRecord(root);
  const approved = record?.specs ?? null;
  if (!approved) return null;
  // Steps 4-9: the comparison, the lock commit and the pairing.
  const diff = diffAgainstSpecs(approved, root);
  const { commit } = lockCommitIn(root);
  // While the record carries `upgraded`, the lock commit may hold specs the upgrade itself
  // rewrote, so a file unchanged since it proves nothing about the approval.
  if (!commit || diff.changed.length === 0 || record?.upgraded) return diff;
  // Steps 10-12: a changed spec whose file is the lock commit's copy was not edited; only this build's reading moved it.
  const files = new Map(ownSpecFiles(root).map((f) => [f.key, f]));
  for (const rel of diff.changed) {
    const file = files.get(rel);
    if (!file) continue;
    const committed = fileAt(root, commit, path.relative(root, file.abs).split(path.sep).join('/'));
    if (committed !== null && sameText(committed, file.content)) diff.rereadOnly.push(rel);
  }
  return diff;
}

/**
 * What differs between the tree and a given per-spec digest map (a review's),
 * compared exactly as diffAgainstApproval compares against the record's.
 */
export function diffAgainstSpecs(approved: Record<string, string>, root: string = getProjectRoot()): ApprovalDiff {
  // Compared as design digests: the one reading a format-4 record carries.
  const current = currentSpecDigests(root);
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  const unchangedPaths: string[] = [];

  for (const [rel, d] of Object.entries(current)) {
    const before = approved[rel];
    if (before === undefined) added.push(rel);
    else if (before !== d) changed.push(rel);
    else unchangedPaths.push(rel);
  }
  for (const rel of Object.keys(approved)) {
    if (current[rel] === undefined) removed.push(rel);
  }

  // A spec whose storage moved and whose content did not is one spec, not an
  // addition and a removal: pair each added path with a removed one carrying
  // the same digest, in path order, each used once.
  const moved: string[] = [];
  const unpaired = [...removed].sort();
  for (const rel of [...added].sort()) {
    const at = unpaired.findIndex((old) => approved[old] === current[rel]);
    if (at < 0) continue;
    const [old] = unpaired.splice(at, 1);
    moved.push(`${old} -> ${rel}`);
    added.splice(added.indexOf(rel), 1);
    removed.splice(removed.indexOf(old), 1);
    unchangedPaths.push(rel);
  }

  // What is still added and still removed may be one spec moved AND changed (a
  // regroup): pair them by kind and id, read from the approved view kept, else
  // from the lock commit's copy; without a lock commit, say why.
  // The lock commit is looked for only when something differs: a clean tree costs no git call.
  const lock = added.length + removed.length + changed.length > 0 ? lockCommitIn(root) : { commit: null, gap: null };
  const movedAndChanged = pairMovedAndChanged(approved, added, removed, root, lock.commit);

  return {
    added: added.sort(),
    changed: changed.sort(),
    removed: removed.sort(),
    unchangedPaths: unchangedPaths.sort(),
    moved,
    movedAndChanged,
    rereadOnly: [],
    historyGap: lock.gap,
  };
}

/** The folder word of a spec kind in a path (the last one the path names), as the kind's plural. */
const KIND_FOLDERS: Record<LinkedKind, string> = {
  implementation: 'implementations', type: 'types', component: 'components', subsystem: 'subsystems', interface: 'interfaces',
};

/**
 * Whether a spec path can hold a spec of this kind: a component's folder names
 * its files `.index.yaml`, `.interface.yaml` and `.implementation.yaml` (an
 * index may be a component's, a subsystem's or a type's); the flat layout names
 * the kind's folder.
 */
function pathCanHold(rel: string, kind: LinkedKind): boolean {
  const parts = rel.replace(/\\/g, '/').split('/');
  const base = parts[parts.length - 1];
  if (base === '.interface.yaml') return kind === 'interface';
  if (base === '.implementation.yaml') return kind === 'implementation';
  if (base === '.index.yaml') return kind === 'component' || kind === 'subsystem' || kind === 'type';
  const folders = parts.slice(0, -1);
  for (let i = folders.length - 1; i >= 0; i--) {
    const named = (Object.keys(KIND_FOLDERS) as LinkedKind[]).find((k) => KIND_FOLDERS[k] === folders[i]);
    if (named) return named === kind;
  }
  return false;
}

/**
 * Pair the still-added with the still-removed paths by spec identity (kind and
 * id): both leave their lists, and each pair is one `<approved path> -> <path
 * now>` entry, with ` (group <before> -> <after>)` when the group differs. A
 * removed path whose approved view is not kept is never paired.
 */
function pairMovedAndChanged(approved: Record<string, string>, added: string[], removed: string[], root: string, lockCommit: string | null): string[] {
  if (added.length === 0 || removed.length === 0) return [];
  const store = new ApprovedViewStore();
  // A removed path's approved view: kept here, else the lock commit's copy when it digests to the approved digest.
  const committed = new Map<string, Record<string, unknown> | null>();
  const approvedView = (old: string, kind: LinkedKind): Record<string, unknown> | null => {
    const kept = store.view(approved[old]);
    if (kept) return kept;
    if (!lockCommit) return null;
    if (!committed.has(old)) {
      const content = fileAt(root, lockCommit, old);
      const parsed = content !== null && designDigest(kind, content) === approved[old] ? parsedSpec(content) : null;
      committed.set(old, parsed);
    }
    return committed.get(old) ?? null;
  };
  const files = new Map(ownSpecFiles(root).map((f) => [f.key, f]));
  const out: string[] = [];
  for (const rel of [...added].sort()) {
    const file = files.get(rel);
    const now = file?.kind ? parsedSpec(file.content) : null;
    if (!file?.kind || !now || typeof now.id !== 'string') continue;
    const at = [...removed].sort().find((old) => {
      if (!pathCanHold(old, file.kind!)) return false;
      const view = approvedView(old, file.kind!);
      return view !== null && view.id === now.id;
    });
    if (at === undefined) continue;
    const before = approvedView(at, file.kind)?.group;
    const after = now.group;
    const change = before !== after ? ` (group ${String(before ?? 'none')} -> ${String(after ?? 'none')})` : '';
    out.push(`${at} -> ${rel}${change}`);
    added.splice(added.indexOf(rel), 1);
    removed.splice(removed.indexOf(at), 1);
  }
  return out;
}

/** The lock record governing a root. Always resolved from the root itself, so a
 *  parent reading a child's approval takes the same path as reading its own. */
export function approvalRecord(root: string = getProjectRoot()): LockRecord | null {
  return readLockRecordAt(root);
}

/**
 * The spec paths a human has approved AND that have not moved since.
 *
 * This is what replaces the on-disk `status: draft → complete` ratchet. The
 * ratchet existed so that, after approval, ordinary `validate` would stop
 * relaxing completeness findings for specs the human had signed off — but it
 * bought that by rewriting every spec file in the tree, and it was ONE-WAY:
 * editing an approved spec left it marked complete, so the rules kept judging
 * in-flux work at full strictness with no way back short of a manual demotion.
 *
 * Derived settledness is strictly better on both counts. Nothing is written
 * into the tree, and a spec that drifts after approval returns to draft context
 * by itself.
 *
 * null when the tree was never approved — then the authored status stands,
 * which is the behaviour a project has before anyone has gated it.
 */
export function settledSpecPaths(root: string = getProjectRoot()): Set<string> | null {
  const diff = diffAgainstApproval(root);
  return diff ? new Set(diff.unchangedPaths) : null;
}

/**
 * What the lock says about the tree as it stands: the sentence to show, and
 * whether it is drift.
 *
 * The two are separate on purpose. A caller picks its severity from the FACT
 * rather than by matching this module's wording — the terminal warns in yellow,
 * an MCP client may do nothing at all, and neither should have to parse prose to
 * decide.
 */
export interface ApprovalVerdict {
  /** The verdict as a line to show; empty for a project that was never approved. */
  text: string;
  /** Whether the tree has actually moved since it was approved. */
  drifted: boolean;
  /** Every own spec that moved since the approval, prefixed `~` changed, `+` added, `-` removed; absent when none moved. */
  moved?: string[];
}

/**
 * What has changed since the human last approved this tree.
 *
 * This used to report the lock's StateId verdict, which could only ever say
 * `STALE` — a banner that fired on a tree validating 0 errors / 0 warnings,
 * named nothing to look at, and asked for work that produced no new
 * information. With a digest per spec in the lock record, the same line can
 * name the specs that actually moved, which is the only form a human can act
 * on.
 *
 * Silent for a project that was never approved: absence of an approval is the
 * normal state of a tree still being designed, not news.
 *
 * Answers whether it IS drift alongside the text — so the caller picks its
 * severity from the fact rather than by matching this function's own wording.
 */
export function approvalVerdict(approvals?: ProjectApproval[]): ApprovalVerdict {
  const quiet = { text: '', drifted: false };
  try {
    // Steps 1-3: the approval on record; a project never approved is silence, not drift.
    const approval = approvalRecord();
    if (!approval) return quiet;
    // Step 4: who approved it and when.
    const stamp = approvalStamp(approval);
    // Step 5: the root's own entry, and the members that owe their own lock.
    const own = (approvals ?? []).find((a) => a.key === '');
    const notes = memberNotes(approvals ?? [], approval);
    // Step 6: the tree against what was approved.
    const diff = diffAgainstApproval();
    // Steps 7-8: a record that holds no per-spec digests cannot say which specs moved.
    if (!diff) {
      return {
        text: `\nApproved: ${stamp} — this lock holds no per-spec approval, so `
          + `drift is only visible at whole-tree level. Re-lock to record it.${notes}\n`,
        drifted: own?.state === 'drifted',
      };
    }
    // Step 9: the verdict.
    const inputs = inputsLine(own);
    if (diffSize(diff) === 0) {
      // No own spec moved — but when the root's own entry is drifted, the
      // approval still owes something, and "no spec has changed" never stands
      // alone: say what moved, else the entry's own sentence.
      const owes = own?.state === 'drifted'
        ? (own.partsMoved && own.partsMoved.length > 0
          ? ` But what it was approved under did change: ${describeApprovalParts(own.partsMoved)}. \`wairon lock\` re-approves the unchanged design under it.`
          : own.owed !== undefined
            ? ` But the approval does not cover this project: ${own.owed}. \`wairon lock\` re-approves the unchanged design.`
            : ' But the approval does not cover this project any more. `wairon lock` re-approves the unchanged design.')
        : '';
      return {
        text: `\nApproved: ${stamp} — no spec has changed since.${owes}${ignoredNotice(own)}${inputs}${notes}\n`,
        drifted: own?.state === 'drifted',
      };
    }

    const parts: string[] = [];
    if (diff.changed.length) parts.push(`${diff.changed.length} changed`);
    if (diff.added.length) parts.push(`${diff.added.length} added`);
    if (diff.removed.length) parts.push(`${diff.removed.length} removed`);
    if (diff.movedAndChanged.length) parts.push(`${diff.movedAndChanged.length} moved and changed`);

    // Name every one up to VERDICT_LIST_LIMIT; past it the first ones, the
    // count of the rest and the command that lists them — never a cut list
    // that reads as the whole account.
    const changedLine = (p: string): string => (diff.rereadOnly.includes(p)
      ? `~ ${p} (not edited since the approval: this build reads it differently than ${approval.validatorVersion ?? 'the release'}, which approved it)`
      : `~ ${p}`);
    const marked = [...diff.changed.map(changedLine), ...diff.movedAndChanged.map((p) => `~ ${describeMovedAndChanged(p)}`), ...diff.added.map((p) => `+ ${p}`), ...diff.removed.map((p) => `- ${p}`)];
    const named = marked.slice(0, VERDICT_LIST_LIMIT);
    const rest = diffSize(diff) - named.length;

    // One category needs no breakdown: "1 spec changed since approval (1
    // changed)" says the same thing twice. The parenthetical earns its place
    // only when the diff actually mixes kinds.
    const n = diffSize(diff);
    const noun = `${n} spec${n === 1 ? '' : 's'}`;
    // The specs above ARE the design part: only what moved beside them is news.
    const policyMoved = (own?.partsMoved ?? []).filter((part) => part !== 'design');
    const headline = parts.length === 1
      ? `${noun} ${parts[0].slice(String(diffSize(diff)).length + 1)} since approval`
      : `${noun} changed since approval (${parts.join(', ')})`;

    return {
      text: `\n${headline} — approved ${stamp}:\n`
        + named.map((p) => `  ${p}`).join('\n')
        + (rest > 0 ? `\n  … and ${rest} more — \`wairon status --all\` lists every one` : '')
        + (policyMoved.length > 0 ? `\nThe approval policy also moved: ${describeApprovalParts(policyMoved)}.` : '')
        + (own?.owed !== undefined ? `\nThe approval also owes: ${own.owed}.` : '')
        + historyGapLine(diff)
        + ignoredNotice(own)
        + inputs
        + notes
        + '\n',
      drifted: true,
      moved: [...diff.changed.map(changedLine), ...diff.movedAndChanged.map((p) => `~ ${describeMovedAndChanged(p)}`), ...diff.added.map((p) => `+ ${p}`), ...diff.removed.map((p) => `- ${p}`)],
    };
  } catch {
    return quiet; // never let a report line break the report
  }
}

/** The line saying why added and removed specs may be unpaired regroups; empty when the lock commit was read or nothing is both added and removed. */
function historyGapLine(diff: ApprovalDiff): string {
  if (!diff.historyGap || diff.added.length === 0 || diff.removed.length === 0) return '';
  return diff.historyGap === 'shallow'
    ? '\nSome added and removed specs may be one spec moved and changed (a regroup) that cannot be paired here: this checkout\'s history is cut before the commit that wrote .wai/lock.json. Fetch the full history (`fetch-depth: 0` on a CI checkout) to pair them.'
    : '\nSome added and removed specs may be one spec moved and changed (a regroup) that cannot be paired here: no commit of .wai/lock.json is in this checkout.';
}

/** How many moved specs the verdict names before it counts the rest. */
const VERDICT_LIST_LIMIT = 40;

/** The notice for parts that do not break down the record's identity; empty when there is none. */
function ignoredNotice(own: ProjectApproval | undefined): string {
  return own?.partsIgnored !== undefined
    ? ` Notice: the record's parts are ignored — ${own.partsIgnored}; \`wairon lock\` rewrites them.`
    : '';
}

/**
 * The line beside an approval that names what the build inputs owe: each
 * debt's sentence with the command that clears it. Never drift, and never
 * phrased as a change of the design.
 */
function inputsLine(own: ProjectApproval | undefined): string {
  const debts = own?.inputs ?? [];
  if (debts.length === 0) return '';
  return `\nThe approval holds; the build inputs owe: ${debts.map((d) => d.sentence).join(' ')}`;
}

/**
 * The upgrade and member lines of the verdict, from the approvals: whether
 * `wairon upgrade` carried the record over, and which direct members are
 * drifted or never approved — each the member's to lock, named so this
 * project knows, never this project's drift.
 */
function memberNotes(approvals: ProjectApproval[], record: LockRecord): string {
  // A part has no approval of its own: this project's is its approval.
  const direct = approvals.filter((a) => a.parent === '' && a.as !== 'part');
  const unapproved = direct.filter((a) => a.state !== 'approved');
  const lines: string[] = [];
  if (record.upgraded) {
    lines.push(upgradeLine(record.upgraded.fromFormat, record.upgraded.carried));
  }
  if (unapproved.length) {
    lines.push(`Member(s) not approved at their own root: ${unapproved.map((a) => `${a.alias ?? a.key} (${a.state === 'never' ? 'not locked yet' : a.state}${a.partsMoved && a.partsMoved.length > 0 ? `: ${describeApprovalParts(a.partsMoved)} moved` : ''})`).join(', ')}.`);
  }
  return lines.map((l) => `\n${l}`).join('');
}
