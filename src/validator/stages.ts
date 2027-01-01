import * as path from 'path';
import { gitHead, gitHistory } from '../io/index.js';
import * as core from '../core/adapters/validator-core.js';
import { policyPartsOf } from '../core/spec-validator.js';
import { heldBy, lockRatified, releaseKey } from '../models/lock.js';
import {
  declaredMembers,
  stageLadder,
  type ProjectConfig,
  type StageDeclaration,
} from '../models/project.js';
import { InputsLockSchema, type InputsLock } from '../models/specs.js';
import {
  StageOverrideSchema,
  releaseKeyId,
  type HeldVerdict,
  type MemberPromotion,
  type ProducerStageVersion,
  type ReleaseKey,
  type StageConsumerImpact,
  type StagedSource,
  type StageVersion,
} from '../models/stages.js';
import { canonicalize } from '../utils/canonical-json.js';
import { getProjectRoot, stagesPlaced } from '../utils/fs.js';
import { parseYaml } from '../utils/yaml.js';
import { configOf, declaresId, lockRecordOf, ownOf, textOf } from './committed-files.js';

// ---------------------------------------------------------------------------
// Stage Gate (stage_gate_impl) — src/validator/stages.ts
//
// Judges releases. With git a stage is a branch and wairon only gates: the
// held tests judge whether a commit's lock holds there and whether its key was
// held below, the versions listing recomputes what every stage holds, and the
// producer versions resolve which version a staged external's producer holds
// at its stage. Git objects are read through the git history adapter (tree
// listings with blob ids, batched object reads); the configuration, digests,
// git-less stage store and staged sources through the core adapter. A gate is
// built per run over one repository view (the bound checkout, or a producer's
// repository with its folder and ladder) and remembers each commit's key and
// held verdict for that run only. The CI check on a promotion is the promotion
// gate's (src/validator/promotion-gate.ts), which asks these questions.
// ---------------------------------------------------------------------------

/** stage_impact — what a promotion to a stage does to the consumers that pin this project at that stage. */
export interface StageImpact {
  /** Whether any consumer was looked for: false when no --search folder was given. */
  lookedFor: boolean;
  /** The folders read for consumers; empty when none was. */
  searched: string[];
  /** The consumers found broken by the promoted snapshot. */
  broken: string[];
  /** Whether an override names every broken consumer (true when none is broken). */
  overridden: boolean;
  /** The reason of the override that covers it, when one does. */
  overrideReason?: string;
  /** One sentence saying what was and was not looked at. */
  note: string;
  /** Every consumer found pinning this project at the stage, each with its incompatible uses; empty when none was looked for or found. */
  consumers: StageConsumerImpact[];
  /** On a hosted answer: how many consumers were left out of consumers because the caller may not read their record; absent elsewhere and when none was. */
  hiddenConsumers?: number;
  /** On a hosted answer: how many broken consumers were left out of broken because the caller may not read their record; absent elsewhere and when none was. */
  hiddenBroken?: number;
}

/** stage_check — the verdict of `wairon stage check <stage>` on the checked commit. */
export interface StageCheck {
  /** The stage checked. */
  stage: string;
  /** The checked commit (the checkout's HEAD). */
  commit: string;
  /** Whether the check passes: no problem and the impact covered. */
  passed: boolean;
  /** The release key the checked tree records. */
  key?: ReleaseKey;
  /** What held the key below; absent when nothing did. */
  heldBy?: string;
  /** Every reason it fails, each with its fix. */
  problems: string[];
  /** After a hotfix merge, the .wai files the checked tree has that the hotfix branch does not. */
  leftovers: string[];
  /** The consumer impact of promoting the key to the stage; absent when the check ended before the impact was judged. */
  impact?: StageImpact;
  /** On a family root, each project member below it, verified at the stage or refusing; absent when none or not judged. */
  members?: MemberPromotion[];
}

/** released_version — one version of a stage as the listings show it. */
export interface ReleasedVersion {
  /** The stage branch commit (git) or the version's number (git-less). */
  version: string;
  /** What it releases. */
  key: ReleaseKey;
  /** The commit time (git) or when it was promoted (git-less), ISO 8601. */
  at?: string;
  /** The commit author (git) or who promoted it (git-less). */
  by?: string;
  /** Git: whether it passes the lock and held tests; git-less: always true. */
  passes: boolean;
  /** Why it does not pass; empty when it passes. */
  problems: string[];
}

/** stage_holding — one stage of the ladder with what it holds and its versions, newest first. */
export interface StageHolding {
  /** The stage's name. */
  stage: string;
  /** The branch the stage is, in a git repository. */
  branch?: string;
  /** The version it holds now; absent when none. */
  holds?: string;
  /** Its versions, newest first; empty for dev. */
  versions: ReleasedVersion[];
  /** What could not be read, each named. */
  problems: string[];
}

/**
 * repository_view — the one repository view a stage gate is built over for
 * its run, handed in by whoever builds it: the bound checkout (prefix and
 * ladder none: read from the checkout) or a producer's repository (its folder
 * as a path prefix, '' or 'dir/', and its ladder). It says how a stage branch
 * resolves: in a mirror its own refs; fetched, origin/<branch> only, never a
 * local branch; otherwise origin/<branch>, else the local branch.
 */
export interface RepositoryView {
  prefix: string | null;
  ladder: StageDeclaration[] | null;
  mirror: boolean;
  fetched: boolean;
}

/** The bound checkout read in place: nothing fetched, so a local branch stands in for an absent origin/<branch>. */
const BOUND_CHECKOUT: RepositoryView = { prefix: null, ladder: null, mirror: false, fetched: false };

/** An inputs lock's bytes read, or undefined when absent or unreadable (read as no inputs). */
function inputsOf(bytes: Uint8Array | undefined): InputsLock | undefined {
  if (bytes === undefined) return undefined;
  try {
    const parsed = InputsLockSchema.safeParse(parseYaml(textOf(bytes)) ?? {});
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function sameKey(a: ReleaseKey | undefined, b: ReleaseKey | undefined): boolean {
  return a !== undefined && b !== undefined && releaseKeyId(a) === releaseKeyId(b);
}

/** The first parent of each commit of a first-parent history: the next one in it. */
function firstParentIn(history: readonly string[], commit: string): string | undefined {
  const at = history.indexOf(commit);
  return at >= 0 ? history[at + 1] : undefined;
}

/** One own root of specs read at a commit: its folder in the repository and the approval-key prefix of its files. */
interface SpecRoot {
  git: string;
  key: string;
}

/**
 * The stage gate of one run: the versions listing, the held tests and the
 * producer versions. Build one per run; its memo is dropped with it. By
 * default it reads the bound checkout in place with its ladder; given a view,
 * it reads as the view says (the bound checkout as fetched, or a producer's
 * repository with the producer's folder and ladder).
 */
export class StageGate {
  private readonly root: string;
  private readonly view: RepositoryView;
  private prefixMemo: string | undefined;
  private readonly verdicts = new Map<string, HeldVerdict>();
  private readonly keys = new Map<string, ReleaseKey | null>();
  private readonly histories = new Map<string, string[]>();

  constructor(root: string = getProjectRoot(), view: RepositoryView = BOUND_CHECKOUT) {
    this.root = path.resolve(root);
    this.view = view;
    if (view.prefix !== null) this.prefixMemo = view.prefix;
  }

  /** Every stage of the ladder with what it holds now and its versions, newest first. */
  versions(full: boolean): StageHolding[] {
    // Step 1: the ladder in force.
    const ladder = this.ladder();
    // Step 2: a git checkout? (a producer's repository always is one)
    const producer = this.view.ladder !== null;
    const checkout = producer || gitHead.head(this.root) !== undefined;
    // Step 3: stages in a stage store? Without git, or when the binding carries a stage
    // placement (a hosting server's record, git-backed or not; `wairon dev` places nothing).
    const git = producer || (checkout && !stagesPlaced());
    const dev = ladder[0];
    const out: StageHolding[] = [{ stage: dev.name, ...(git && dev.branch !== undefined ? { branch: dev.branch } : {}), versions: [], problems: [] }];
    if (!git) {
      // Steps 4-6: each stage's record and, with full, its folder's versions.
      for (const s of ladder.slice(1)) {
        const record = core.stageHolding(s.name);
        const listed = full ? core.stageVersions(s.name) : record ? [record.holds] : [];
        out.push({
          stage: s.name,
          ...(record ? { holds: String(record.holds.number) } : {}),
          versions: [...listed].sort((a, b) => b.number - a.number).map(storedVersion),
          problems: [],
        });
      }
      // Step 7.
      return out;
    }
    // Step 8: each stage branch.
    for (let i = 1; i < ladder.length; i++) {
      const s = ladder[i];
      if (s.branch === undefined) {
        out.push({ stage: s.name, versions: [], problems: [`the stage "${s.name}" names no branch: a git ladder names one for every stage`] });
        continue;
      }
      // Step 9: each branch as the view resolves it (fetched: origin/<branch> only), it and each lower one.
      const ref = this.resolve(s.branch);
      if (ref === null) {
        out.push({ stage: s.name, branch: s.branch, versions: [], problems: [] });
        continue;
      }
      const lowerRefs = ladder.slice(0, i).map((l) => (l.branch !== undefined ? this.resolve(l.branch) : null)).filter((r): r is string => r !== null);
      // Step 10: its own history.
      const history = this.firstParents(ref);
      const own = ownOf(history, lowerRefs.map((r) => this.firstParents(r)));
      // Step 11: the keys of its own commits and their first parents, in one batch.
      const { versionCommits, keys } = this.versionsIn(history, own);
      // Step 12: judge the version commits newest first.
      const versions: ReleasedVersion[] = [];
      let holds: string | undefined;
      for (const c of versionCommits) {
        const key = keys[c];
        // Step 13: its author and time.
        const who = gitHistory.describe(this.root, c);
        // Step 14: the lock test.
        const verdict = this.heldAt(c);
        // Step 15: the held test.
        const below = this.heldBelow(s.name, c, key, true);
        const problems = [...verdict.problems];
        if (below === null) problems.push(`no lower branch held its release key ${releaseKeyId(key)}`);
        const passes = verdict.holds && below !== null;
        versions.push({ version: c, key, at: who.at, by: who.author, passes, problems: passes ? [] : problems });
        if (passes && holds === undefined) holds = c;
        // Step 16: go on only with full, or past a version that does not pass.
        if (!(full || !passes)) break;
      }
      out.push({ stage: s.name, branch: s.branch, ...(holds !== undefined ? { holds } : {}), versions, problems: [] });
    }
    // Step 17.
    return out;
  }

  /** Whether the lock recorded at a commit holds at that commit, judged from git objects. */
  heldAt(commit: string): HeldVerdict {
    // Step 1: this run's verdict.
    const known = this.verdicts.get(commit);
    if (known !== undefined) return known;
    const remember = (verdict: HeldVerdict): HeldVerdict => {
      this.verdicts.set(commit, verdict);
      return verdict;
    };
    // Step 2: the project's folder in the repository.
    const prefix = this.prefix();
    const wai = `${prefix}.wai`;
    // Step 3: the writer.
    const writer = gitHistory.lastChange(this.root, commit, `${wai}/lock.json`);
    // Step 4: lock, inputs and project.yaml in one batch.
    const names = [`${commit}:${wai}/lock.json`, `${commit}:${wai}/inputs.lock.yaml`, `${commit}:${wai}/project.yaml`];
    const read = gitHistory.readObjects(this.root, names);
    const record = lockRecordOf(read[names[0]], `${wai}/lock.json`);
    // Steps 5-6: no lock record that can hold — absent, unreadable, or one an upgrade rewrote
    // without carrying its approval.
    if (writer === null || record === null || record.upgraded?.carried === false) {
      const why = read[names[0]] === undefined || writer === null
        ? 'the commit records no lock (.wai/lock.json is absent)'
        : record === null
          ? 'its .wai/lock.json is no readable format-4 lock record'
          : `\`wairon upgrade\` rewrote its .wai/lock.json and could not carry the approval, so it holds nothing: one \`wairon lock\` gives the approval again`;
      return remember({ holds: false, commit, ratified: false, allowed: [], problems: [why] });
    }
    const inputs = inputsOf(read[names[1]]);
    const projectBytes = read[names[2]];
    const config = configOf(projectBytes);
    // Steps 7-8: a part the commit cannot show; the contained parts are roots of own specs.
    const roots: SpecRoot[] = [{ git: wai, key: '.wai' }];
    const listings = new Map<string, Record<string, string>>();
    for (const member of declaredMembers(config ?? {})) {
      if (member.problem !== undefined || member.storage === 'hosted' || member.as === 'project') continue;
      if (member.storage !== 'contained') {
        const approved = Object.keys(record.specs).some((k) => k.startsWith(`members/${member.alias}/`));
        if (member.as === 'part' || approved) {
          return remember({
            holds: false,
            commit,
            key: releaseKey(record, inputs),
            ratified: lockRatified(record),
            allowed: [],
            problems: [`the part "${member.alias}" is stored outside the repository, so its specs are not in this commit's objects and the lock cannot be judged at the commit: nothing is assumed of it. Store it inside the repository, or make it a project member (\`wairon member promote\`), whose own lock and stages the family check verifies by the release key the root records`],
          });
        }
        continue;
      }
      const dir = path.posix.normalize((member.path ?? '').replace(/\\/g, '/')).replace(/^\.\/?/, '').replace(/\/+$/, '');
      const git = `${prefix}${dir}/.wai`;
      const listing = gitHistory.blobsAt(this.root, commit, git);
      if (member.as !== 'part' && this.isContainedProject(git, listing)) continue;
      listings.set(git, listing);
      roots.push({ git, key: `members/${member.alias}/.wai` });
    }
    // Steps 9-11: each own root listed at the commit and at the writer.
    const atCommit: Record<string, string> = {};
    const atWriter: Record<string, string> = {};
    const keyed = (root: SpecRoot, listing: Record<string, string>, into: Record<string, string>): void => {
      for (const [file, blob] of Object.entries(listing)) {
        if (file.startsWith(`${root.git}/`)) into[`${root.key}${file.slice(root.git.length)}`] = blob;
      }
    };
    for (const root of roots) {
      keyed(root, listings.get(root.git) ?? gitHistory.blobsAt(this.root, commit, root.git), atCommit);
      keyed(root, gitHistory.blobsAt(this.root, writer, root.git), atWriter);
    }
    // Step 12: compare blob ids. A record carrying `upgraded` is given none of this: the writer
    // may hold specs the upgrade itself rewrote, so every spec and policy file counts as changed.
    const upgraded = record.upgraded !== undefined;
    const isSpec = (key: string): boolean => key.endsWith('.yaml') && roots.some((r) => key.startsWith(`${r.key}/specs/`));
    const unchanged = new Set<string>();
    const changed: string[] = [];
    for (const [key, blob] of Object.entries(atCommit)) {
      if (!isSpec(key)) continue;
      if (!upgraded && atWriter[key] === blob) unchanged.add(key);
      else changed.push(key);
    }
    const catalogue = config?.catalogue === undefined ? '.wai/catalogue/' : null;
    const isCatalogue = (key: string): boolean => catalogue !== null && key.startsWith(catalogue) && key.endsWith('.yaml') && !key.slice(catalogue.length).includes('/');
    const catalogueKeys = new Set([...Object.keys(atCommit), ...Object.keys(atWriter)].filter(isCatalogue));
    const catalogueSame = [...catalogueKeys].every((k) => atCommit[k] === atWriter[k]);
    const projectSame = atCommit['.wai/project.yaml'] === atWriter['.wai/project.yaml'];
    const policyChanged = upgraded || !projectSame || !catalogueSame;
    const approvedParts = Object.keys(record.parts).filter((p) => p !== 'design');
    let digests: Record<string, string> = {};
    let policy: Record<string, string> = {};
    let policyUnchanged = new Set<string>(approvedParts);
    // Steps 13-14: nothing to read — judge on the blob comparison alone.
    if (changed.length > 0 || policyChanged) {
      // Step 15: the changed spec blobs and, when a policy file changed, the policy files.
      const implementations = Object.keys(atCommit).filter((k) => isSpec(k) && /\/specs\/implementations\//.test(k));
      const wanted = new Set<string>(changed);
      if (policyChanged) {
        for (const k of implementations) wanted.add(k);
        for (const k of catalogueKeys) if (atCommit[k] !== undefined) wanted.add(k);
      }
      const blobNames = [...new Set([...wanted].map((k) => atCommit[k]))];
      const writerProject = `${writer}:${wai}/project.yaml`;
      // The writer's configuration only where a part may be allowed as unchanged.
      const compare = policyChanged && !upgraded;
      const objects = gitHistory.readObjects(this.root, compare ? [...blobNames, writerProject] : blobNames);
      const texts: Record<string, string> = {};
      for (const k of wanted) {
        const bytes = objects[atCommit[k]];
        if (bytes !== undefined) texts[k] = textOf(bytes);
      }
      // Step 16: digest the changed spec texts.
      digests = core.designDigestsOf(Object.fromEntries(changed.filter((k) => texts[k] !== undefined).map((k) => [k, texts[k]])));
      // Steps 17-18: the policy parts at the commit.
      if (policyChanged) {
        const files: Record<string, string> = {};
        if (projectBytes !== undefined) files['.wai/project.yaml'] = textOf(projectBytes);
        for (const [k, text] of Object.entries(texts)) if (k !== '.wai/project.yaml' && (isCatalogue(k) || implementations.includes(k))) files[k] = text;
        policy = policyPartsOf(files);
        policyUnchanged = new Set<string>();
        const before = compare ? configOf(objects[writerProject]) : null;
        if (config !== null && before !== null) {
          const same = (a: unknown, b: unknown): boolean => canonicalize(a ?? null) === canonicalize(b ?? null);
          if (same({ projectType: config.projectType, rules: config.rules }, { projectType: before.projectType, rules: before.rules })) policyUnchanged.add('rules');
          if (same(config.composition, before.composition)) policyUnchanged.add('composition');
          if (same(config.network, before.network)) policyUnchanged.add('network');
          if (same(config.extensions, before.extensions)) policyUnchanged.add('selections');
          if (catalogueSame && same(config.catalogue, before.catalogue)) policyUnchanged.add('catalogue');
        }
      }
    }
    // Steps 19-20: judge and remember.
    return remember(heldBy(record, commit, digests, unchanged, policy, policyUnchanged, inputs));
  }

  /**
   * The release key each commit records (LockRecord.releaseKey: its lock
   * record's stateId with its inputs lock's releaseDigest and, on a family
   * root, the members its lock record keeps), read in one batch; a commit
   * without a readable lock record is absent.
   */
  keysAt(commits: string[]): Record<string, ReleaseKey> {
    // Step 1: the keys this run already read.
    const unread = [...new Set(commits)].filter((c) => !this.keys.has(c));
    if (unread.length > 0) {
      // Step 2: the project's folder.
      const wai = `${this.prefix()}.wai`;
      // Step 3: every lock record and inputs lock in one batch.
      const names = unread.flatMap((c) => [`${c}:${wai}/lock.json`, `${c}:${wai}/inputs.lock.yaml`]);
      const objects = gitHistory.readObjects(this.root, names);
      // Step 4: each key, remembered for the run.
      for (const c of unread) {
        const record = lockRecordOf(objects[`${c}:${wai}/lock.json`], `${wai}/lock.json`);
        this.keys.set(c, record === null ? null : releaseKey(record, inputsOf(objects[`${c}:${wai}/inputs.lock.yaml`])));
      }
    }
    // Step 5.
    const out: Record<string, ReleaseKey> = {};
    for (const c of commits) {
      const key = this.keys.get(c);
      if (key) out[c] = key;
    }
    return out;
  }

  /** The newest commit in a ref's first-parent history that records the key and whose lock holds there, or null. */
  holder(ref: string, key: ReleaseKey): string | null {
    // Step 1: the first-parent history, newest first.
    const history = this.firstParents(ref);
    // Step 2: the keys of the whole history in one batch.
    const keys = this.keysAt(history);
    // Steps 3-7: the candidates newest first; the first that holds ends the walk.
    for (const c of history) {
      if (!sameKey(keys[c], key)) continue;
      if (this.heldAt(c).holds) return c;
    }
    // Step 8.
    return null;
  }

  /** What held a key below for a commit of (or merging into) a stage's branch, as one line, or null. */
  heldBelow(stage: string, commit: string, key: ReleaseKey, revert: boolean): string | null {
    // Step 1: the ladder.
    const ladder = this.ladder();
    const at = ladder.findIndex((s) => s.name === stage);
    if (at <= 0) return null;
    // Step 2: as versions resolves them, the refs of the stage below, every lower stage and every stage above.
    const refOf = (s: StageDeclaration): string | null => (s.branch !== undefined ? this.resolve(s.branch) : null);
    const lowerRefs = ladder.slice(0, at).map(refOf);
    const aboveRefs = ladder.slice(at + 1).map(refOf);
    const below = ladder[at - 1];
    // Step 3: which commit of the branch below released the key.
    const released = this.releasedAt(below.name, key);
    // Steps 4-5: held by the branch below.
    if (released !== null) return `${below.branch ?? below.name} at ${released}`;
    // Step 6: the commit's parents; the first is the branch as it was before it.
    const parents = gitHistory.parents(this.root, commit);
    const first = parents[0];
    if (first === undefined) return null;
    // Step 7: the first-parent histories and the own histories they make.
    const lowerFps = lowerRefs.filter((r): r is string => r !== null).map((r) => this.firstParents(r));
    const targetHistory = this.firstParents(first);
    const targetOwn = ownOf(targetHistory, lowerFps);
    const targetRef = refOf(ladder[at]);
    const aboveOwn: Array<{ branch: string; history: string[]; own: string[] }> = [];
    aboveRefs.forEach((ref, k) => {
      if (ref === null) return;
      const j = at + 1 + k;
      const lower = [...lowerFps, targetHistory];
      if (targetRef !== null) lower.push(this.firstParents(targetRef));
      for (const between of ladder.slice(at + 1, j)) {
        const r = refOf(between);
        if (r !== null) lower.push(this.firstParents(r));
      }
      const history = this.firstParents(ref);
      aboveOwn.push({ branch: ladder[j].branch ?? ladder[j].name, history, own: ownOf(history, lower) });
    });
    // Step 8: only the stage above dev takes a hotfix.
    if (at === 1) {
      const targetOwnSet = new Set(targetOwn);
      const aboveSets = aboveOwn.map((a) => ({ ...a, set: new Set(a.own) }));
      // Step 9: each merged branch.
      for (const h of parents.slice(1)) {
        // Step 10: H's first-parent history.
        const hHistory = this.firstParents(h);
        // Step 11: H's fork point and whether it is a version commit.
        let fork: { commit: string; parent: string | undefined; branch: string } | undefined;
        for (let n = 0; n < hHistory.length && fork === undefined; n++) {
          const c = hHistory[n];
          if (targetOwnSet.has(c)) fork = { commit: c, parent: firstParentIn(targetHistory, c), branch: ladder[at].branch ?? stage };
          else {
            const above = aboveSets.find((a) => a.set.has(c));
            if (above) fork = { commit: c, parent: firstParentIn(above.history, c), branch: above.branch };
          }
        }
        let version = false;
        if (fork !== undefined) {
          const keys = this.keysAt(fork.parent !== undefined ? [fork.commit, fork.parent] : [fork.commit]);
          const forkKey = keys[fork.commit];
          version = forkKey !== undefined && (fork.parent === undefined || !sameKey(forkKey, keys[fork.parent]));
        }
        // Steps 12-13: a version-commit fork point, and H's history holds the key.
        const isHotfix = fork !== undefined && version && this.holder(h, key) !== null;
        // Step 14: not a hotfix — the next parent.
        if (!isHotfix || fork === undefined) continue;
        // Step 15.
        return `hotfix ${h}, forked at ${fork.commit} on ${fork.branch}`;
      }
    }
    // Step 16: a revert.
    if (revert) {
      // Step 17: the keys of the target's own history before this commit and of their first parents.
      const firsts = targetOwn.map((c) => firstParentIn(targetHistory, c)).filter((c): c is string => c !== undefined);
      const keys = this.keysAt([...new Set([...targetOwn, ...firsts])]);
      // Step 18: each earlier own version commit recording the key, newest first.
      for (const c of targetOwn) {
        if (!sameKey(keys[c], key)) continue;
        const parent = firstParentIn(targetHistory, c);
        if (parent !== undefined && sameKey(keys[parent], key)) continue;
        // Steps 19-21: itself held below by the branch below or a hotfix.
        if (this.heldBelow(stage, c, key, false) === null) continue;
        // Step 22.
        return `revert of ${c}`;
      }
    }
    // Step 23.
    return null;
  }

  /** The commit of a stage's branch that released the key into the stage, or null. */
  releasedAt(stage: string, key: ReleaseKey): string | null {
    // Step 1: the ladder: the stage's branch and every lower stage's branch.
    const ladder = this.ladder();
    const at = ladder.findIndex((s) => s.name === stage);
    if (at < 0 || ladder[at].branch === undefined) return null;
    // Step 2: as versions resolves them, the stage's branch and every lower stage's.
    const ref = this.resolve(ladder[at].branch);
    const lowerRefs = ladder.slice(0, at).map((s) => (s.branch !== undefined ? this.resolve(s.branch) : null));
    if (ref === null) return null;
    // Steps 3-5: dev releases the newest commit of its first-parent history recording the key with its lock holding.
    if (at === 0) return this.holder(ref, key);
    // Step 6: the stage's own history: its first-parent commits on no lower stage branch's.
    const history = this.firstParents(ref);
    const own = ownOf(history, lowerRefs.filter((r): r is string => r !== null).map((r) => this.firstParents(r)));
    // Step 7: the keys of the own commits and of each one's first parent, in one batch.
    const { versionCommits, keys } = this.versionsIn(history, own);
    // Steps 8-11: the version commits recording the key, newest first; the first whose lock holds released it.
    for (const c of versionCommits) {
      if (!sameKey(keys[c], key)) continue;
      // Step 12.
      if (this.heldAt(c).holds) return c;
    }
    // Step 13: no own version commit records the key with its lock holding.
    return null;
  }

  /**
   * The version each staged external of the bound project holds at its stage
   * now, in declaration order, for the pin and the live comparison to take.
   */
  producerVersions(offline?: boolean): ProducerStageVersion[] {
    // Step 1: where each staged external's producer keeps its stages.
    const sources = core.stagedSources(offline);
    // Steps 2-3: each staged external, in declaration order, judged by sourceVersion.
    const out = sources.map((source) => this.sourceVersion(source));
    // Step 4.
    return out;
  }

  /**
   * istage_gate.sourceVersion — the version one stage holds now where a
   * project keeps its stages (a staged external's producer, or a `../` or git
   * family member), judged as `versions` judges a stage: with git the newest
   * own version commit of the stage branch that passes the held tests, with its
   * release key and the override's reason; without git the record's current
   * version. Fetches nothing itself; a source carrying a problem answers it.
   */
  sourceVersion(source: StagedSource): ProducerStageVersion {
    // Steps 1-2: a source carrying a problem answers it.
    if (source.problem !== undefined) return { alias: source.alias, stage: source.stage, problem: source.problem };
    // Step 3: with git, or without (step 4).
    return source.repository === undefined ? gitlessVersion(source) : this.repositoryVersion(source, source.repository);
  }

  /** sourceVersion steps 5-12: the version a stage branch holds, judged in its own repository. */
  private repositoryVersion(source: StagedSource, repository: string): ProducerStageVersion {
    const head = { alias: source.alias, stage: source.stage };
    const dir = source.dir ?? '';
    const prefix = dir === '' ? '' : `${dir.replace(/\/+$/, '')}/`;
    const projectYaml = `${prefix}.wai/project.yaml`;
    // Step 5: the ladder — the source's, else the mirror's at its default branch.
    const ladder = source.ladder ?? ladderOf(gitHistory.fileAt(repository, 'HEAD', projectYaml));
    if (ladder === null) return { ...head, problem: `the producer of "${source.alias}" holds no readable ${projectYaml} at its default branch, so its stages cannot be read` };
    // Steps 6-7: the stage, with a branch.
    const declared = ladder.find((s) => s.name === source.stage);
    if (declared === undefined || declared.branch === undefined) return { ...head, unknownStage: true, problem: unknownStage(source.alias, source.stage, ladder, declared !== undefined) };
    const branch = declared.branch;
    // Step 8: the stage branch's tip: a mirror's own branch; fetched, origin/<branch> only; read in place, else the local branch.
    const mirror = source.mirror === true;
    const fetched = mirror || source.fetched === true;
    // Full ref names: a bare `origin/<branch>` or `<branch>` is resolved by git's DWIM, where a local branch named origin/<branch> or a tag can win.
    const refs = mirror ? [`refs/heads/${branch}`] : fetched ? [`refs/remotes/origin/${branch}`] : [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`];
    const ref = refs.find((r) => gitHistory.resolveRef(repository, r) !== null);
    if (ref === undefined) return { ...head, branch, problem: `the stage branch "${branch}" of "${source.alias}" is not cut yet: nothing is released` };
    // Step 9: the branch's own configuration maps the stage to it.
    const own = configOf(gitHistory.fileAt(repository, ref, projectYaml));
    const mapped = own === null ? undefined : stageLadder(own).find((s) => s.name === source.stage)?.branch;
    if (mapped !== branch) return { ...head, branch, problem: notDeclared(source.alias, source.stage, branch, own) };
    // Step 10: what the stage holds, by the held tests, over the source's view.
    const holding = new StageGate(repository, { prefix, ladder, mirror, fetched }).versions(false).find((h) => h.stage === source.stage);
    const held = holding?.versions.find((v) => v.version === holding.holds && v.passes);
    if (holding === undefined || held === undefined) return { ...head, branch, problem: holdsNothing(source.alias, source.stage, holding) };
    // Step 11: the override committed for that promotion, for its reason.
    const reason = overrideReasonOf(gitHistory.fileAt(repository, held.version, `${prefix}.wai/overrides/${source.stage}-${releaseKeyId(held.key)}.yaml`));
    // Step 12: the version, with its release key.
    return { ...head, branch, commit: held.version, key: held.key, repository, dir, ...(reason !== undefined ? { overrideReason: reason } : {}) };
  }

  /**
   * The version commits of an own history, newest first (each records a key
   * its first parent in `history` does not), with the keys read in one batch.
   */
  private versionsIn(history: string[], own: string[]): { versionCommits: string[]; keys: Record<string, ReleaseKey> } {
    const firsts = own.map((c) => firstParentIn(history, c)).filter((c): c is string => c !== undefined);
    const keys = this.keysAt([...new Set([...own, ...firsts])]);
    const versionCommits = own.filter((c) => {
      const k = keys[c];
      if (k === undefined) return false;
      const parent = firstParentIn(history, c);
      return parent === undefined || !sameKey(k, keys[parent]);
    });
    return { versionCommits, keys };
  }

  /**
   * Whether a member stored in the repository is a project by its content: its
   * .wai at the commit holds lock.json, specs/.index.yaml or a project.yaml with an id.
   */
  private isContainedProject(git: string, listing: Record<string, string>): boolean {
    if (listing[`${git}/lock.json`] !== undefined || listing[`${git}/specs/.index.yaml`] !== undefined) return true;
    const blob = listing[`${git}/project.yaml`];
    if (blob === undefined) return false;
    return declaresId(gitHistory.readObjects(this.root, [blob])[blob]);
  }

  /** The project's folder in the repository, read once per run. */
  private prefix(): string {
    if (this.prefixMemo === undefined) this.prefixMemo = gitHistory.pathInRepository(this.root);
    return this.prefixMemo;
  }

  /** The ladder in force: the view's (a producer's), else the bound project's configuration's. */
  private ladder(): StageDeclaration[] {
    return this.view.ladder ?? stageLadder(core.loadProjectConfig() ?? {});
  }

  /**
   * In a mirror, its own branch; fetched, origin/<branch> only; else origin/<branch>, else the local branch; else null.
   * Each by its full ref name: git's DWIM of a bare name lets a local branch named origin/<branch>, or a tag, win.
   */
  private resolve(branch: string): string | null {
    const local = `refs/heads/${branch}`;
    if (this.view.mirror) return gitHistory.resolveRef(this.root, local) !== null ? local : null;
    const remote = `refs/remotes/origin/${branch}`;
    if (gitHistory.resolveRef(this.root, remote) !== null) return remote;
    if (this.view.fetched) return null;
    return gitHistory.resolveRef(this.root, local) !== null ? local : null;
  }

  /** A ref's first-parent history, newest first, walked once per run. */
  private firstParents(ref: string): string[] {
    const known = this.histories.get(ref);
    if (known !== undefined) return known;
    const history = gitHistory.firstParents(this.root, ref);
    this.histories.set(ref, history);
    return history;
  }
}

/** A git-less stage version as the listings show it: the store is trusted as the lock is. */
function storedVersion(version: StageVersion): ReleasedVersion {
  return { version: String(version.number), key: version.key, at: version.promotedAt, by: version.promotedBy, passes: true, problems: [] };
}

/** sourceVersion step 4: a git-less version, from the source's ladder and its stage store's record, with its release key. */
function gitlessVersion(source: StagedSource): ProducerStageVersion {
  const head = { alias: source.alias, stage: source.stage };
  const ladder = source.ladder ?? stageLadder({});
  if (!ladder.some((s) => s.name === source.stage)) return { ...head, unknownStage: true, problem: unknownStage(source.alias, source.stage, ladder, false) };
  if (source.record === undefined) return { ...head, problem: `the stage "${source.stage}" of "${source.alias}" holds no version yet: nothing is released there until its first promotion` };
  const version = source.record.holds;
  return { ...head, number: version.number, surface: version.surface, key: version.key, ...(version.overrideReason !== undefined ? { overrideReason: version.overrideReason } : {}) };
}

/** A project.yaml's bytes read as its ladder, or null when absent or unreadable. */
function ladderOf(bytes: Uint8Array | null): StageDeclaration[] | null {
  const config = configOf(bytes);
  return config === null ? null : stageLadder(config);
}

/** EXTERNAL_STAGE_UNKNOWN's sentence: the producer has no such stage (naming the ones it has), or it names no branch in a git ladder. */
function unknownStage(alias: string, stage: string, ladder: readonly StageDeclaration[], noBranch: boolean): string {
  if (noBranch) return `the stage "${stage}" of "${alias}" names no branch in its producer's ladder, and a git ladder names one for every stage`;
  return `the producer of "${alias}" has no stage "${stage}": its stages are ${ladder.map((s) => `"${s.name}"`).join(', ')} — name one of them, or none to read its dev design`;
}

/** Why a stage branch's own configuration does not answer for the stage: it maps it to another branch, or to none. */
function notDeclared(alias: string, stage: string, branch: string, own: ProjectConfig | null): string {
  if (own === null) return `${branch} of "${alias}" holds no readable .wai/project.yaml, so it does not declare itself the "${stage}" branch`;
  const says = stageLadder(own).map((s) => `"${s.name}"${s.branch !== undefined ? ` → ${s.branch}` : ''}`).join(', ');
  return `${branch} of "${alias}" does not declare itself the "${stage}" branch: its ladder there says ${says}`;
}

/** Why a stage holds no version a consumer can pin: none passes its tests (the newest one's problems named), or it holds none yet. */
function holdsNothing(alias: string, stage: string, holding: StageHolding | undefined): string {
  const newest = holding?.versions[0];
  if (newest !== undefined) {
    return `the stage "${stage}" of "${alias}" holds no version that passes its tests: ${newest.version} ${newest.problems.join('; ') || 'does not pass'}`;
  }
  return `the stage "${stage}" of "${alias}" holds no version yet: nothing to pin until its first promotion`;
}

/** A committed override's reason; an absent or unreadable one gives none (its own check reported it). */
function overrideReasonOf(bytes: Uint8Array | null): string | undefined {
  if (bytes === null) return undefined;
  try {
    const parsed = StageOverrideSchema.safeParse(parseYaml(textOf(bytes)));
    return parsed.success ? parsed.data.reason : undefined;
  } catch {
    return undefined;
  }
}
