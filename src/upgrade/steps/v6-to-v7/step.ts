import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as files from './files.js';
import type { V6LockRecord } from './files.js';
import * as core from '../../adapters/core.js';
import { getProjectRoot, runWithProjectRoot, userCacheDir } from '../../../utils/fs.js';
import { declaredExternals, declaredMembers } from '../../../models/project.js';
import type { InputsLock } from '../../../models/specs.js';
import type { LockRecord } from '../../../core/index.js';
import { WAIRON_VERSION } from '../../../config/defaults.js';
import { canonicalize, compareOrdinal } from '../../../utils/canonical-json.js';
import type { LoadedExtensions } from '../../../core/extensions.js';
import { PacksNotLoaded, WaironError, configRefusalText } from '../../../utils/errors.js';
import { StepRefused } from '../../types.js';
import type { StepPlan, UpgradeChange, UpgradeStep } from '../../types.js';

// ---------------------------------------------------------------------------
// v6_to_v7_tree_step — the one kept step of the chain: moves a project from
// wairon 6's forms to wairon 7's, one project at a time, planned and
// written onto the rehearsal root the orchestrator binds. It rewrites the lock
// files — and one spec form, `technologies` becoming `reaches`, through the
// core's retirement, after the lock files: the format-2/3 lock record becomes format 4, carrying the approval only when the
// per-spec design digests, the rules, composition and network parts and the
// packs part prove it unchanged — the pack selection included, which wairon 7
// approves (otherwise it keeps its old identity and reads stale until one
// re-lock); .wai/externals.lock.yaml becomes .wai/inputs.lock.yaml,
// dropping the pins of path producers (read live in v7) and recording the packs
// as they resolve. A tree still holding wairon 5 forms is refused.
//
// The comparison that decides whether an approval is carried runs in plan and
// again in write, on the same rehearsal content, so both answer alike.
// ---------------------------------------------------------------------------

const STEP: UpgradeStep = { from: 6, to: 7 };

/**
 * The approval parts a v6 record and a v7 identity share the projection of. The whole-tree design part is not one:
 * wairon 7 reads the same files differently (a method taking its signature from a source drops the params, returns and
 * signature text the source supplies), so it never equals wairon 6's; the per-spec digests prove the design instead.
 */
const SHARED_PARTS = ['rules', 'composition', 'network'];

/**
 * wairon 6's packs part, re-taken from the packs as they load now: the installed
 * packs (wairon's own shipped packs left out, which wairon 6 did not load) by
 * name, version and scope, with the doctrine they contributed folded in load
 * order, in wairon 6's projection (gate_identity.parts), digested. The one
 * piece of a v6 record that speaks for the pack selection its approval was
 * taken under: wairon 6 digested the selection and the content together, so
 * equal proves both unchanged, and anything else proves neither — a pack
 * selected, dropped or re-versioned, a content refreshed, or a projection this
 * release reads differently all look alike in one digest. Pure.
 */
function v6PacksPart(loaded: LoadedExtensions): string {
  const byKey = <T>(items: T[], key: (item: T) => string): T[] => [...items].sort((a, b) => compareOrdinal(key(a), key(b)));
  // The installed packs only, in load order, and what each contributed.
  const installed = loaded.packs.filter((p) => p.scope !== 'builtin');
  const names = new Set(installed.map((p) => p.name));
  const profiles: Record<string, unknown> = {};
  const languages: Record<string, { unsupportedFlow: Record<string, string> }> = {};
  const guarantees = new Set<string>();
  const rules: { name: string; codes: string[] }[] = [];
  // A pack two entries give is listed twice below, and its doctrine folded
  // once, at the later entry's place (its contribution holds both loads).
  const folded = installed.filter((p, i) => !installed.slice(i + 1).some((q) => q.name === p.name));
  for (const pack of folded) {
    const contribution = loaded.contributions[pack.name];
    if (!contribution) continue;
    // As wairon 6 merged them: a later pack's profile wins whole; a language
    // table is merged entry by entry (unsupportedFlow), a later pack's entry
    // winning, under its lower-cased name.
    Object.assign(profiles, contribution.profiles);
    for (const [lang, def] of Object.entries(contribution.languages)) {
      const key = lang.toLowerCase();
      languages[key] = { unsupportedFlow: { ...languages[key]?.unsupportedFlow, ...def.unsupportedFlow } };
    }
    for (const g of contribution.guarantees) guarantees.add(g);
    for (const r of contribution.rules) rules.push({ name: r.name, codes: r.codes.map((c) => c.code).sort() });
  }
  const projection = {
    packs: byKey(installed.map((p) => ({ name: p.name, version: p.version ?? null, scope: p.scope })), (p) => `${p.name}@${p.version ?? ''}#${p.scope}`),
    profiles,
    languages,
    patterns: byKey(
      loaded.patterns.filter((p) => names.has(p.pack)).map((p) => ({ id: p.id, version: p.version, pack: p.pack })),
      (p) => `${p.pack}/${p.id}@${p.version}`,
    ),
    guarantees: [...guarantees].sort(),
    assertions: byKey(loaded.assertions.filter((a) => names.has(a.pack)).map((a) => ({ ...a })), (a) => a.fullCode),
    rules: byKey(rules, (r) => r.name),
  };
  return crypto.createHash('sha256').update(canonicalize(projection)).digest('hex');
}

/** The packs as they load now at the project's live root: the rehearsal copy holds .wai alone. */
function packsAt(live: string): LoadedExtensions {
  return runWithProjectRoot(live, () => core.loadProjectExtensions());
}

/** A pack that does not load, as the step names it: its written name (or ref) and the loader's own reason. */
interface UnloadedPack {
  name: string;
  why: string;
}

/**
 * Each pack that does not load, a configured one or a machine-wide one the
 * project applies, as the loader recorded it.
 */
function unloadedPacks(loaded: LoadedExtensions): UnloadedPack[] {
  return loaded.failures.map((f) => ({ name: f.pack ?? 'the packs', why: f.reason }));
}

/** Why the pack selection a v6 record approved is not proven unchanged, or null when its packs part proves it. */
function packsUnproven(record: V6LockRecord, loaded: LoadedExtensions): string | null {
  const unloaded = unloadedPacks(loaded);
  if (unloaded.length > 0) {
    return `the pack selection: a pack does not load in wairon 7 (${unloaded.map((u) => `"${u.name}"`).join(', ')}), so it cannot be proven unchanged`;
  }
  const recorded = (record.gateParts ?? {}).packs;
  if (recorded === undefined) return 'the pack selection: the record holds no packs part to prove it by';
  if (v6PacksPart(loaded) === recorded) return null;
  return 'the pack selection could not be proven unchanged: wairon 6 recorded the loaded packs and their content in one digest, and the packs as they load now do not give it, so a pack selected, dropped or re-versioned since the approval cannot be told from a refreshed content (wairon 7 approves the selection and records the content as a build input)';
}

/** What each shared part covers, in words a reviewer can check. */
const PART_COVERS: Record<string, string> = {
  rules: "the project's rule configuration",
  composition: 'its composition settings',
  network: 'its declared network',
};

/** The lock record format this step writes. */
const FORMAT = 4;

const LOCK_CHANGE = 'lock.json';
const INPUTS_CHANGE = '.wai/externals.lock.yaml becomes .wai/inputs.lock.yaml';

/**
 * iv6_to_v7_tree_step.familyRoots — the roots of the family under a root, the top first: every project and every
 * part. A part is included: its own externals.lock.yaml and parent entry are converted with the rest, and its specs
 * are copied into the rehearsal with its declaring project. A part has no lock record of its own.
 */
export function familyRoots(root: string): string[] {
  // Step 1: the project graph under the root, through the core, parts included.
  const family = runWithProjectRoot(root, () => core.projectFamily());
  // Step 2: each project's root, then the root of each of its parts that is stored in reach (a git or hosted part is read from a cache).
  const roots = family.nodes.flatMap((n) => [
    n.directory,
    ...n.parts.filter((p) => p.directory !== undefined && p.storage !== 'git' && p.storage !== 'hosted').map((p) => p.directory!),
  ]);
  return [...new Set(roots)];
}

/** What the comparison of a v6 record with the tree decided. */
interface Verdict {
  carried: boolean;
  /** The identity and its parts a carried record writes. */
  now?: { algorithm: string; digest: string; parts: Record<string, string> };
  /** What was compared (carried), or what could not be compared or did not match (not carried). */
  compared: string[];
  /** What moved, one line each, for a record not carried. */
  moved: string[];
}

/** The record rewrite is owed only for a record of an earlier format. */
function rewritable(record: V6LockRecord | null): record is V6LockRecord {
  return record !== null && (record.format ?? 1) < FORMAT;
}

/** The own specs added, changed or removed since the record, named. */
function specsMoved(recorded: Record<string, string>, captured: Record<string, string>): string[] {
  const names = [...new Set([...Object.keys(recorded), ...Object.keys(captured)])].sort();
  const lines: string[] = [];
  for (const spec of names) {
    if (recorded[spec] === undefined) lines.push(`spec added: ${spec}`);
    else if (captured[spec] === undefined) lines.push(`spec removed: ${spec}`);
    else if (recorded[spec] !== captured[spec]) lines.push(`spec changed: ${spec}`);
  }
  return lines;
}

/** Whether a record's approval can be compared at all: a design reading of the specs and the gate parts beside it. */
function comparable(record: V6LockRecord): boolean {
  return record.format !== undefined && record.specsReading === 'design' && record.specs !== undefined && record.gateParts !== undefined;
}

/** The comparison of a record with the tree as it stands at the bound root. */
function compare(record: V6LockRecord, loaded: LoadedExtensions): Verdict {
  // Step 6 (plan) / the branch of write: nothing to compare without a design reading and gate parts.
  if (!comparable(record)) {
    return { carried: false, compared: ['specs', ...SHARED_PARTS, 'packs'], moved: ['its approval predates what wairon 6 recorded to prove it, so it cannot be compared'] };
  }
  // Step 7: one design digest per own spec of the tree now.
  const captured = core.captureApprovedSpecs();
  // Step 8: the approval identity now, with its parts.
  const identity = core.computeApprovalId();
  // Step 10: the digests and the three shared parts.
  const now = identity.parts ?? {};
  const moved = specsMoved(record.specs ?? {}, captured);
  const differing = SHARED_PARTS.filter((p) => (record.gateParts ?? {})[p] !== now[p]);
  // Steps 9-10: the pack selection, proven only by wairon 6's packs part re-taken from the packs as they load now.
  const packs = packsUnproven(record, loaded);
  const compared = [...(moved.length > 0 ? ['specs'] : []), ...differing, ...(packs !== null ? ['packs'] : [])];
  if (moved.length === 0 && differing.length === 0 && packs === null) {
    return { carried: true, now: { algorithm: identity.algorithm, digest: identity.digest, parts: now }, compared: ['specs', ...SHARED_PARTS, 'packs'], moved: [] };
  }
  return { carried: false, compared, moved: [...moved, ...differing.map((p) => `the ${p} part: ${PART_COVERS[p] ?? p} differs`), ...(packs !== null ? [packs] : [])] };
}

/** The format-4 record exactly as the verdict decided: carried, or the old identity kept with empty parts. */
function rewritten(record: V6LockRecord, verdict: Verdict): LockRecord {
  const { now } = verdict;
  const carried = verdict.carried && now !== undefined;
  const stateId = carried ? { algorithm: now.algorithm, digest: now.digest } : { algorithm: record.stateId.algorithm, digest: record.stateId.digest };
  const next = {
    stateId,
    lockedAt: record.lockedAt,
    lockedBy: record.lockedBy ?? { id: 'unknown', source: 'legacy' },
    validatorVersion: record.validatorVersion ?? 'unknown',
    validationResult: record.validationResult ?? { valid: true, errors: 0, warnings: 0 },
    status: 'ready',
    specs: record.specs ?? {},
    format: FORMAT,
    parts: carried ? { ...now.parts } : {},
    upgraded: { at: new Date().toISOString(), by: WAIRON_VERSION, fromFormat: record.format ?? 1, compared: verdict.compared, carried },
    ...(record.code ? { code: record.code } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
    ...(record.commitSha ? { commitSha: record.commitSha } : {}),
    ...(record.compareUrl ? { compareUrl: record.compareUrl } : {}),
  } as Record<string, unknown>;
  // The record keeps the order its keys had; the keys it gains follow them.
  const ordered: Record<string, unknown> = {};
  // The keys format 4 adds take the place of the first key it drops (parts and upgraded where gateParts stood).
  const added = Object.keys(next).filter((key) => !(record.keyOrder ?? []).includes(key));
  const placeAdded = (): void => { for (const key of added) ordered[key] = next[key]; };
  for (const key of record.keyOrder ?? []) {
    if (key in next) ordered[key] = next[key];
    else if (!(added[0] in ordered)) placeAdded();
  }
  placeAdded();
  return ordered as unknown as LockRecord;
}

/** What the pins of a v6 externals lock decide for the project at the bound root. */
interface PinDecisions {
  /** The pins dropped with their snapshots: a path producer's, a member's, and a bare external given its source. */
  dropped: { alias: string; snapshot: string }[];
  /** The bare externals restated with the relative path of their family project. */
  restated: { alias: string; source: string }[];
  /** The bare externals whose pin stays, each with why the family could not give it a source. */
  kept: { alias: string; why: string }[];
}

/** Whether a directory is a folder on disk and not a git cache checkout. */
function liveFolder(dir: string): boolean {
  // A git or hosted member is read from wairon's user cache: no path a declaration could keep.
  const cache = path.resolve(userCacheDir());
  const rel = path.relative(cache, path.resolve(dir));
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return false;
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

/** The pins of a v6 externals lock decided: path producers dropped, bare externals bound through the family (steps 15-20 of plan). */
function decide(pins: InputsLock): PinDecisions {
  const out: PinDecisions = { dropped: [], restated: [], kept: [] };
  const config = core.loadProjectConfig();
  if (!config) return out;
  const externals = declaredExternals(config);
  const members = declaredMembers(config);
  const bare = (e: { sourcePath?: string; sourceGit?: string; sourceHosted?: string }): boolean => e.sourcePath === undefined && e.sourceGit === undefined && e.sourceHosted === undefined;
  const bound = externals.some(bare) ? core.resolveExternals(true) : [];
  const root = getProjectRoot();
  for (const [alias, entry] of Object.entries(pins.externals)) {
    if (entry.role === 'member') {
      if (members.some((m) => m.alias === alias && (m.storage === 'contained' || m.storage === 'path'))) out.dropped.push({ alias, snapshot: entry.snapshot });
      continue;
    }
    const declared = externals.find((e) => e.alias === alias);
    if (!declared || declared.sourceGit !== undefined || declared.sourceHosted !== undefined) continue;
    if (declared.sourcePath !== undefined) { out.dropped.push({ alias, snapshot: entry.snapshot }); continue; }
    const binding = bound.find((x) => x.external.alias === alias)?.external;
    if (binding?.sourceKind === 'family' && binding.directory !== undefined && liveFolder(binding.directory)) {
      const rel = path.relative(root, binding.directory).split(path.sep).join('/');
      out.restated.push({ alias, source: rel.startsWith('.') ? rel : './' + rel });
      out.dropped.push({ alias, snapshot: entry.snapshot });
    } else {
      out.kept.push({ alias, why: binding?.problem ?? 'the family answers with no project folder on disk for it' });
    }
  }
  return out;
}

/** The inputs lock the v6 pins and the packs make: the hosted and git entries and a part's parent kept, the path producers dropped. */
function inputsOf(pins: InputsLock | null, dropped: { alias: string }[], live: string): InputsLock {
  const gone = new Set(dropped.map((d) => d.alias));
  const externals = Object.fromEntries(Object.entries(pins?.externals ?? {}).filter(([alias]) => !gone.has(alias)));
  return { externals, ...(pins?.parent ? { parent: pins.parent } : {}), packs: packsAsResolved(live) };
}

/**
 * The entries `wairon lock` would record at the live root. A load that failed as
 * a whole ends the upgrade with its reason, nothing written.
 */
function packsAsResolved(live: string): InputsLock['packs'] {
  try {
    return runWithProjectRoot(live, () => core.resolvedPacks());
  } catch (e) {
    if (e instanceof PacksNotLoaded) throw new StepRefused(e.message);
    throw e;
  }
}

/** Whether the inputs lock this plan makes holds anything to write. */
function holdsEntries(lock: InputsLock): boolean {
  return Object.keys(lock.externals).length > 0 || lock.parent !== undefined || Object.keys(lock.packs).length > 0;
}

/** The planned changes for the record and what is reported for an author. */
function recordChanges(record: V6LockRecord | null, loaded: LoadedExtensions, changes: UpgradeChange[], reported: string[]): void {
  if (!rewritable(record)) return;
  const verdict = compare(record, loaded);
  const from = record.format ?? 1;
  if (verdict.carried) {
    changes.push({ description: `${LOCK_CHANGE}: format ${from} becomes 4, the approval carried (every spec's design digest, the rules, composition and network, and the pack selection proven unchanged; who approved it, and when, are kept)`, design: false });
    return;
  }
  changes.push({ description: `${LOCK_CHANGE}: format ${from} becomes 4, the old record kept as history (its identity with no parts, who approved it and when), so the approval reads stale until \`wairon lock\` approves the design again`, design: true });
  reported.push(`${LOCK_CHANGE}: the approval was not carried — ${verdict.moved.join('; ')}. One \`wairon lock\` approves the design again.`);
}

/** The planned changes for the inputs: the pins converted, each dropped pin with its snapshot, the packs recorded. */
function inputChanges(pins: InputsLock | null, live: string, changes: UpgradeChange[], reported: string[]): void {
  const decided = decide(pins ?? { externals: {}, packs: {} });
  const lock = inputsOf(pins, decided.dropped, live);
  if (pins !== null) changes.push({ description: INPUTS_CHANGE, design: false });
  else if (holdsEntries(lock)) changes.push({ description: 'record the packs in .wai/inputs.lock.yaml', design: false });
  const given = new Map(decided.restated.map((r) => [r.alias, r.source]));
  for (const d of decided.dropped) {
    const source = given.get(d.alias);
    changes.push({
      description: source === undefined
        ? `${d.alias}: a path producer is read live and never pinned, so its pin and snapshot ${d.snapshot} are dropped`
        : `${d.alias}: given its source \`${source}\` (the relative path to its family project), read live like a path dependency; its pin and snapshot ${d.snapshot} are dropped`,
      design: false,
    });
  }
  for (const k of decided.kept) {
    reported.push(`${k.alias}: an external with no source that the family could not resolve to a project folder (${k.why}), so its pin and declaration are kept. Give it a source with \`sdd_update_external\` (\`source\`) or \`wairon externals use --source\`.`);
  }
}

/** Each pack that does not load in wairon 7, named for its author, whether or not there is a record to compare. */
function packReports(loaded: LoadedExtensions, reported: string[]): void {
  for (const u of unloadedPacks(loaded)) {
    reported.push(`packs: "${u.name}" does not load in wairon 7: ${u.why.replace(/[.\s]+$/, '')}. The pack is its author's to change; no upgrade rewrites one.`);
  }
}

/**
 * The planned changes for wairon 6's `technologies`: each becomes a reach of a
 * catalogue entry or is dropped (own code, a language, a platform capability),
 * each named. A design change, so a project whose implementations declared any
 * reads stale until one re-lock.
 */
function technologyChanges(changes: UpgradeChange[], reported: string[]): void {
  const retirement = core.retireTechnologies(false);
  for (const tech of retirement.technologies) {
    changes.push({
      spec: tech.implementations[0],
      description: `technologies: ${tech.message} (implementations: ${tech.implementations.join(', ')})`,
      design: true,
    });
    if (tech.outcome === 'moved') {
      reported.push(`technologies: "${tech.name}" becomes the catalogue entry "${tech.entryId}" with kind library, which only its author can confirm (api, partner, tool or runtime): set it with \`sdd_set_external_system\`${retirement.sharedCatalogue ? ` — the shared catalogue "${retirement.catalogueFolder}" is its owner's to change` : ` or in ${retirement.catalogueFolder}`}.`);
    }
  }
}

/** Why a tree still holding a wairon 5 form is refused, and what upgrades it. */
const V5_REFUSAL = 'this tree was written by wairon 5, which this release no longer reads: upgrade it with wairon 6 first (`npx @wairon/cli@6 upgrade`), then run `wairon upgrade` again';

/**
 * Why the bound root's configuration, which everything below is judged by,
 * cannot be read in wairon 7: each field it refuses with what it takes, or the
 * file's own fault when it is no YAML, its live root named. Null when it reads.
 */
function configurationRefusal(root: string, live: string): string | null {
  try {
    core.loadProjectConfig();
    return null;
  } catch (e) {
    const why = configRefusalText(e).split(root).join(live);
    return `wairon 7 cannot read its .wai/project.yaml — ${why}. Correct it there, then run \`wairon upgrade\` again (wairon 6 ignored a key it did not know, so one written by hand under a name wairon 7 now reads, such as \`stages\`, \`history\` or \`catalogue\`, can hold anything)`;
  }
}

/**
 * The planned changes for the narrative `detail` dial: each implementation
 * declaring it is rewritten without it, which is no design change (the approved
 * digest reads only the keys the schema knows, and `detail` is none of them);
 * each subsystem at designDepth `narratives`, and a rules.designDepth of
 * `narratives` in project.yaml, moves to `implementations`, which is one: the
 * approval covers the project's rules too. The methods whose steps become
 * binding are reported for their author in one entry, never rewritten.
 */
function detailChanges(changes: UpgradeChange[], reported: string[]): void {
  const retirement = core.retireNarrativeDetail(false);
  for (const id of retirement.rewritten) {
    changes.push({ spec: id, description: 'detail: the narrative detail dial is retired, so it is removed from this implementation and its methods', design: false });
  }
  for (const id of retirement.depthsMoved) {
    changes.push({ spec: id, description: 'designDepth: narratives becomes implementations, which now means the same', design: true });
  }
  if (retirement.rulesDepthNarratives) {
    changes.push({ description: 'project.yaml: rules.designDepth: narratives becomes implementations, which now means the same', design: true });
  }
  if (retirement.nowBinding.length > 0) reported.push(nowBindingReport(retirement.nowBinding));
}

/** One entry for every method whose written steps become binding, listed by implementation. */
function nowBindingReport(methods: string[]): string {
  const byImplementation = new Map<string, string[]>();
  for (const entry of methods) {
    const cut = entry.lastIndexOf('.');
    const implementation = entry.slice(0, cut);
    byImplementation.set(implementation, [...(byImplementation.get(implementation) ?? []), entry.slice(cut + 1)]);
  }
  const listed = [...byImplementation].map(([implementation, names]) => `${implementation} (${names.join(', ')})`).join('; ');
  return `narratives: the written steps of ${methods.length} method(s) are now binding, the whole list of what each calls, where wairon 6 left its other calls open. In TypeScript, JavaScript, Python and Rust, \`wairon validate\` names each one whose code calls more (UNNARRATED_CALL): add the missing step, or delete the steps to leave the method open. The methods: ${listed}.`;
}

/**
 * The planned changes for the Registry as a write path, retired in 7.0: each
 * write-path Registry folds into its Store, a design change; each one the fold
 * refuses is reported for its author, since it stays REGISTRY_WRITE_PATH.
 */
function registryChanges(changes: UpgradeChange[], reported: string[]): void {
  const fold = core.foldWriteRegistries(false);
  for (const f of fold.folded) {
    changes.push({ spec: f.registry, description: `registry: a Registry is no longer a write path, so "${f.registry}" folds into its Store "${f.store}" (methods ${f.methods.join(', ') || 'none'}; every reference retargeted; its specs deleted)`, design: true });
  }
  for (const r of fold.refused) {
    reported.push(`registry: ${r}. It stays REGISTRY_WRITE_PATH, which the gate refuses: resolve it, then run \`wairon doctor --fix\` to fold it.`);
  }
}

/** The built-in practice every project selects by default, and the plan entry that names its selection. */
const DEFAULT_PRACTICE = 'yagni-by-phase';
const PRACTICE_CHANGE = `select the built-in ${DEFAULT_PRACTICE} practice for the whole project (practices.use): design for change, build exactly the design`;

/**
 * The planned change selecting the built-in default practice for the whole project, unless the
 * selection already names it at the project scope or drops it there, and only at the top of its family. Process, never a design
 * change: it moves no approval.
 */
function practiceChanges(changes: UpgradeChange[]): void {
  const config = core.loadProjectConfig();
  if (!config) return;
  // Only the top project of the family being upgraded (the first root familyRoots answers) or a standalone
  // project: a member below it inherits the family's selection, so selecting it there too would turn the
  // inherited default into an override the family root can no longer change. The rehearsal lays the family
  // out as it stands, so a root some project of it declares as a member is not the top.
  if (core.findChainingParent(getProjectRoot()) !== null) return;
  const use = config.practices?.use ?? [];
  if (use.includes(DEFAULT_PRACTICE) || use.includes(`!${DEFAULT_PRACTICE}`)) return;
  changes.push({ description: PRACTICE_CHANGE, design: false });
}

/**
 * iv6_to_v7_tree_step.plan — what moving the project at the bound root from v6
 * to v7 rewrites, without writing anything. The packs are read at the project's
 * live root, both to prove the selection and to record it; everything else is
 * read at the bound root. The plan names the live root as its project.
 */
export function plan(root: string, live: string): StepPlan {
  return runWithProjectRoot(root, () => {
    const changes: UpgradeChange[] = [];
    const reported: string[] = [];
    // Steps 1-5: a tree still holding a wairon 5 form is refused, and one whose configuration wairon 7 cannot read.
    const legacy = core.findLegacySpecFiles();
    const issues = core.getLoaderIssues();
    const refusal = legacy.length > 0 || issues.some((i) => /wairon 5 form/.test(i.message)) ? V5_REFUSAL : configurationRefusal(root, live);
    if (refusal !== null) {
      throw new StepRefused(refusal);
    }
    // Step 7: the packs as they load at the live root, each that does not load named.
    const loaded = packsAt(live);
    packReports(loaded, reported);
    // Steps 6-15: the lock record.
    recordChanges(files.readRecord(root), loaded, changes, reported);
    // Steps 17-20: the inputs.
    inputChanges(files.readExternalsLock(root), live, changes, reported);
    // Step 20: the technologies retirement, planned.
    technologyChanges(changes, reported);
    // Step 22: the retirement of the narrative detail and of the `narratives` design depth, planned.
    detailChanges(changes, reported);
    // Step 23: the fold of each write-path Registry into its Store, planned.
    registryChanges(changes, reported);
    // Steps 24-25: the default practice, selected as visible configuration.
    practiceChanges(changes);
    // Step 26: the live root names the project.
    return { step: { ...STEP }, project: live, changes, reported };
  });
}

/** Write the format-4 record onto the bound root (steps 1-6 of write), the packs read at the live root. */
function writeRecord(root: string, live: string): void {
  // Step 1: the record as wairon 6 wrote it.
  const record = files.readRecord(root);
  // Step 2: none to rewrite when there is no record (or it is format 4 already).
  if (!rewritable(record)) return;
  // Steps 3-5: the comparison, and the record assembled as plan decided.
  const next = rewritten(record, compare(record, packsAt(live)));
  // Step 6.
  core.writeLockRecord(next);
}

/** Write the inputs lock and remove the v6 pins file and the dropped snapshots (steps 7-14 of write). */
function writeInputs(root: string, live: string): void {
  // Steps 7-9.
  const pins = files.readExternalsLock(root);
  const decided = decide(pins ?? { externals: {}, packs: {} });
  const { dropped } = decided;
  // Steps 10-13: each restated external is taken out and declared again with its source, every other field kept.
  const declarations = core.loadProjectConfig()?.externals ?? {};
  for (const r of decided.restated) {
    const declaration = declarations[r.alias] ?? {};
    core.removeExternal(r.alias);
    core.declareExternal(r.alias, { ...declaration, source: r.source });
  }
  // Steps 14-15.
  files.writeInputsLock(root, inputsOf(pins, dropped, live));
  // Steps 16-18: the v6 pins file and each dropped snapshot go.
  const gone = pins === null ? [] : ['.wai/externals.lock.yaml', ...dropped.map((d) => d.snapshot)];
  for (const file of gone) files.removeFile(root, file);
}

/** iv6_to_v7_tree_step.write — write a step plan onto the bound root (a rehearsal copy, never a live tree). */
export function write(plan: StepPlan): void {
  const root = getProjectRoot();
  writeRecord(root, plan.project);
  writeInputs(root, plan.project);
  // Step 18: the technologies retired after the lock files, so the approval comparison read the tree as wairon 6 left it.
  core.retireTechnologies(true);
  // Step 20: the narrative detail dial and the `narratives` design depth, project.yaml's included, for the same reason.
  retireDetail(root, plan.project);
  // Step 21: the write-path Registries folded into their Stores, for the same reason.
  core.foldWriteRegistries(true);
  // Step 22: the default practice, when plan selected it.
  if (plan.changes.some((c) => c.description === PRACTICE_CHANGE)) core.reviseProject({ usePractices: [DEFAULT_PRACTICE] }, false);
  // Step 23.
}

/** Write the detail retirement; a depth it cannot move alone (reached through an alias, say) refuses the step, naming the live root. */
function retireDetail(root: string, live: string): void {
  try {
    core.retireNarrativeDetail(true);
  } catch (e) {
    if (!(e instanceof WaironError)) throw e;
    throw new StepRefused(e.message.split(root).join(live));
  }
}

/** iv6_to_v7_tree_step.whatChanged — the short, user-facing account of what moving to v7 changes for a project. */
export function whatChanged(): string[] {
  // Steps 1-2.
  return [
    'The approval covers the project\'s own design and policy only, so a release, a re-pin or a member\'s re-lock never re-opens it, except where it changes an effect a contract inherits from another project\'s method.',
    '.wai/inputs.lock.yaml replaces .wai/externals.lock.yaml and also records the packs.',
    'Path externals are read live and are no longer pinned, and an external with no source is given the relative path of its family project, so the project\'s own gate reads it live too.',
    'An external left with neither a source nor a pin cannot be judged, so every reference to it is a warning naming that missing input, not a design fault, until it is given a source or pinned.',
    'A reference that becomes judgeable can show findings that were hidden while it could not be judged: the upgrade revealed them rather than caused them.',
    'An implementation\'s `technologies` become `reaches` naming entries of a catalogue of external systems (.wai/catalogue); a technology that is the project\'s own code, a language or a platform capability is dropped.',
    'A member\'s approval is its own lock: its parent never records it.',
    'A lock record whose approval could not be proven unchanged needs one `wairon lock`.',
    `The built-in ${DEFAULT_PRACTICE} practice is selected for the whole project (design for change, build exactly the design): remove it from practices.use, or drop it per scope with !${DEFAULT_PRACTICE}.`,
    "A pack skill that extended a built-in skill (`extends`) no longer loads: its pack moves that text into a practice that fills the skill's slots.",
    'A Registry is no longer a write path to a Store: each write-path Registry is folded into its Store (its methods, narratives and code linkage moved, every reference retargeted), and one the fold refuses is named for its author.',
  ];
}

/**
 * iv6_to_v7_tree_step.unfinished — the roots whose tree still holds a wairon 6
 * lock form (a lock record before format 4, or a .wai/externals.lock.yaml): an
 * upgrade an earlier run committed without finishing, which the step runs again.
 */
export function unfinished(roots: string[]): string[] {
  const kept: string[] = [];
  // Step 1.
  for (const root of roots) {
    // Steps 2-4.
    const record = files.readRecord(root);
    const pins = files.readExternalsLock(root);
    if (rewritable(record) || pins !== null) kept.push(root);
  }
  // Step 5.
  return kept;
}

// Test seam: the descriptions of the lock and inputs changes.
export { INPUTS_CHANGE, LOCK_CHANGE };
