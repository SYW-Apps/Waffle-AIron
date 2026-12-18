import * as path from 'path';
import { gitHead, gitHistory } from '../io/index.js';
import * as core from '../core/adapters/validator-core.js';
import { policyPartsOf } from '../core/spec-validator.js';
import { projectApprovals } from '../core/family-validation.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import { heldBy, lockRatified, parseLockRecord, releaseKey, type LockRecord } from '../models/lock.js';
import {
  ProjectConfigSchema,
  declaredMembers,
  isPart,
  liveExternals,
  stageLadder,
  type ProjectConfig,
  type StageDeclaration,
} from '../models/project.js';
import { InputsLockSchema, type InputsLock } from '../models/specs.js';
import { StageOverrideSchema, releaseKeyId, type HeldVerdict, type ReleaseKey, type StageConsumerImpact, type StageOverride, type StageVersion } from '../models/stages.js';
import { canonicalize } from '../utils/canonical-json.js';
import { getProjectRoot } from '../utils/fs.js';
import { parseYaml } from '../utils/yaml.js';

// ---------------------------------------------------------------------------
// Stage Gate (stage_gate_impl) — src/validator/stages.ts
//
// Judges releases. With git a stage is a branch and wairon only gates: the
// stage check decides whether the checked commit may be (or rightly was)
// merged into a stage's branch, and the versions listing recomputes what
// every stage holds. Git objects are read through the git history adapter
// (tree listings with blob ids, batched object reads); the configuration,
// digests and git-less stage store through the core adapter. A gate is built
// per run and remembers each commit's key and held verdict for that run only.
// ---------------------------------------------------------------------------

/** stage_impact — what a promotion to a stage does to the consumers that pin this project at that stage. */
export interface StageImpact {
  /** Whether any consumer was looked for; false while consumers cannot pin a stage. */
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

function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8');
}

/** A lock record's bytes read as a format-4 lock record (lock_record's own parse), or null when they are none. */
function lockRecordOf(bytes: Uint8Array | undefined, file: string): LockRecord | null {
  if (bytes === undefined) return null;
  try {
    return parseLockRecord(textOf(bytes), file);
  } catch {
    return null;
  }
}

/** Whether a member's project.yaml bytes declare a project id. */
function declaresId(bytes: Uint8Array | undefined): boolean {
  if (bytes === undefined) return false;
  try {
    const raw = parseYaml(textOf(bytes)) as { id?: unknown } | null;
    return typeof raw?.id === 'string' && raw.id.trim() !== '';
  } catch {
    return false;
  }
}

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

/** A project.yaml's bytes read as a configuration, or null when absent or unreadable. */
function configOf(bytes: Uint8Array | undefined): ProjectConfig | null {
  if (bytes === undefined) return null;
  try {
    const parsed = ProjectConfigSchema.safeParse(parseYaml(textOf(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function sameKey(a: ReleaseKey | undefined, b: ReleaseKey | undefined): boolean {
  return a !== undefined && b !== undefined && releaseKeyId(a) === releaseKeyId(b);
}

/** The commits of a first-parent history on none of the lower histories, newest first. */
function ownOf(history: readonly string[], lower: ReadonlyArray<readonly string[]>): string[] {
  const below = new Set<string>();
  for (const fp of lower) for (const c of fp) below.add(c);
  return history.filter((c) => !below.has(c));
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
 * The stage gate of one run: the check, the versions listing, the held tests
 * and the impact step. Build one per run; its memo is dropped with it.
 */
export class StageGate {
  private readonly root: string;
  private prefixMemo: string | undefined;
  private readonly verdicts = new Map<string, HeldVerdict>();
  private readonly keys = new Map<string, ReleaseKey | null>();
  private readonly histories = new Map<string, string[]>();

  constructor(root: string = getProjectRoot()) {
    this.root = path.resolve(root);
  }

  /** `wairon stage check <stage>`: whether the checked commit may be (or rightly was) merged into the stage's branch. */
  check(stage: string, by: ApprovalApprover, search?: string[]): StageCheck {
    // Step 1: the ladder and the externals.
    const config = core.loadProjectConfig();
    const ladder = stageLadder(config ?? {});
    // Step 2: the checked commit.
    const head = gitHead.head(this.root);
    const commit = head?.commit ?? '';
    // Steps 3-4: a check that cannot run.
    const cannot: string[] = [];
    if (isPart(config)) cannot.push('this project is a part: a part shares its parent\'s stages, so its parent\'s stage check judges it');
    const at = ladder.findIndex((s) => s.name === stage);
    if (at < 0) cannot.push(`the ladder has no stage "${stage}": its stages are ${ladder.map((s) => `"${s.name}"`).join(', ')}`);
    for (const s of ladder) {
      if (s.branch === undefined) cannot.push(`the stage "${s.name}" names no branch: a git ladder names one for every stage (.wai/project.yaml \`stages\`)`);
    }
    if (head === undefined || commit === '') {
      cannot.push('this folder is no git checkout with a commit: a project without git promotes with `wairon promote <stage>`');
    }
    if (cannot.length > 0) return this.failed(stage, commit, cannot);
    const branches = ladder as Array<StageDeclaration & { branch: string }>;

    // Step 5: fetch every stage branch with its whole first-parent history.
    const refs: Array<string | null> = [];
    for (let j = 0; j < branches.length; j++) {
      const branch = branches[j].branch;
      let fetched: boolean;
      try {
        fetched = gitHistory.fetchBranch(this.root, branch);
      } catch (e) {
        return this.failed(stage, commit, [`${e instanceof Error ? e.message : String(e)}: the stage check needs an origin remote holding the stage branches`]);
      }
      if (fetched) {
        refs.push(`origin/${branch}`);
      } else if (j <= at) {
        const whose = j === at ? 'the checked stage\'s own branch' : `the branch of the lower stage "${branches[j].name}", which the held tests read`;
        return this.failed(stage, commit, [`origin has no branch "${branch}" (${whose}): push it first`]);
      } else {
        // A higher stage branch origin does not have is not cut yet: it has no own history and is skipped.
        refs.push(null);
      }
    }

    // Step 6: the first-parent history of every stage branch that exists.
    const fps = refs.map((ref) => (ref === null ? null : this.firstParents(ref)));
    // Steps 7-8: the fast-forward guard.
    for (let j = 0; j < at; j++) {
      if (fps[j]?.includes(commit)) {
        return this.failed(stage, commit, [
          `${commit} lies on the first-parent history of ${branches[j].branch} (stage "${branches[j].name}"): a fast-forward promotes nothing; merge with --no-ff or squash (if this push created the stage branch, nothing is released until its first promotion)`,
        ]);
      }
    }
    for (let j = at + 1; j < branches.length; j++) {
      const fp = fps[j];
      if (fp === null) continue;
      const lower = fps.slice(0, j).filter((h, k): h is string[] => h !== null && k !== at);
      if (ownOf(fp, lower).includes(commit)) {
        const branch = branches[at].branch;
        return this.failed(stage, commit, [
          `${branch} fast-forwarded onto ${branches[j].name}'s release ${commit}: back-merge with --no-ff; reset ${branch} to before the fast-forward and re-merge (a new stage's branch is cut from the stage below it, never from a higher release)`,
        ]);
      }
    }
    // Steps 9-10: dev's check is the guard alone.
    if (at === 0) {
      return { stage, commit, passed: true, problems: [], leftovers: [] };
    }

    // Step 11: the lock at the checked commit, from git objects.
    const verdict = this.heldAt(commit);
    // Steps 12-13: no holding lock.
    if (!verdict.holds || verdict.key === undefined) {
      return {
        ...this.failed(stage, commit, [
          ...verdict.problems.map((p) => `the lock does not hold at ${commit}: ${p}`),
          'lock dev and merge the locked design (a spec edit and lock made directly on a stage branch is never held below, and `wairon lock` refuses there)',
        ]),
        ...(verdict.key !== undefined ? { key: verdict.key } : {}),
      };
    }
    const key = verdict.key;
    const problems: string[] = [];
    // Step 14: the bound project's own input debts.
    const own = projectApprovals(0).find((a) => a.key === '');
    // Step 15: finality, input debts, live externals.
    if (by === 'human' && !verdict.ratified) {
      problems.push('the lock is an agent\'s and is not ratified: under --by human a human runs `wairon lock` on the same design (as `wairon lock-check --require-human` asks)');
    }
    for (const debt of own?.inputs ?? []) problems.push(debt.sentence);
    for (const alias of liveExternals(config ?? {})) {
      problems.push(`the external "${alias}" is a path external that reads dev live: a release pins everything it consumes — declare it from a pinned source (\`wairon externals pin\`)`);
    }
    // Step 16: what held the key below, reverts counted.
    const held = this.heldBelow(stage, commit, key, true);
    // Steps 17-18: a hotfix's leftovers.
    const leftovers: string[] = [];
    const hotfix = held !== null ? /^hotfix (\S+),/.exec(held)?.[1] : undefined;
    if (hotfix !== undefined) {
      const folder = `${this.prefix()}.wai`;
      const theirs = new Set(gitHistory.filesAt(this.root, hotfix, folder));
      for (const file of gitHistory.filesAt(this.root, commit, folder)) if (!theirs.has(file)) leftovers.push(file);
    }
    // Steps 19-21: nothing held it below.
    if (held === null) {
      const parents = gitHistory.parents(this.root, commit);
      const below = branches[at - 1];
      problems.push(`no lower branch holds the release key ${releaseKeyId(key)}: promote it through ${below.branch} (stage "${below.name}") first`);
      if (parents.length === 1 && at === 1) {
        problems.push(`${commit} has a single parent: a hotfix needs a true merge commit (--no-ff) into ${branches[at].branch}, since only the merged branch holds its key`);
      }
    }
    // Step 22: the override committed for this promotion.
    const overridePath = `${this.prefix()}.wai/overrides/${stage}-${releaseKeyId(key)}.yaml`;
    const overrideBytes = gitHistory.fileAt(this.root, commit, overridePath);
    let override: StageOverride | null = null;
    if (overrideBytes !== null) {
      try {
        const parsed = StageOverrideSchema.safeParse(parseYaml(textOf(overrideBytes)));
        if (parsed.success) override = parsed.data;
        else problems.push(`the override ${overridePath} is not an override (reason and consumers): fix or remove it`);
      } catch {
        problems.push(`the override ${overridePath} is not valid YAML: fix or remove it`);
      }
    }
    // Step 23: the consumer impact.
    const impact = this.impact(stage, key, override, search);
    // Step 24: the report.
    return {
      stage,
      commit,
      passed: problems.length === 0 && impact.overridden,
      key,
      ...(held !== null ? { heldBy: held } : {}),
      problems,
      leftovers,
      impact,
    };
  }

  /** Every stage of the ladder with what it holds now and its versions, newest first. */
  versions(full: boolean): StageHolding[] {
    // Step 1: the ladder in force.
    const ladder = stageLadder(core.loadProjectConfig() ?? {});
    // Step 2: a git checkout?
    const head = gitHead.head(this.root);
    const dev = ladder[0];
    const out: StageHolding[] = [{ stage: dev.name, ...(head !== undefined && dev.branch !== undefined ? { branch: dev.branch } : {}), versions: [], problems: [] }];
    // Step 3: git-less.
    if (head === undefined) {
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
      // Step 9: origin/<branch>, else the local branch, for it and each lower one.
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

  /** The one impact step of a promotion to a stage. */
  impact(_stage: string, _key: ReleaseKey, override: StageOverride | null, search?: string[]): StageImpact {
    const reason = override?.reason !== undefined ? { overrideReason: override.reason } : {};
    // Steps 1-2: folders given.
    if (search !== undefined && search.length > 0) {
      return {
        lookedFor: false,
        searched: [],
        broken: [],
        consumers: [],
        overridden: true,
        ...reason,
        note: 'the --search folders were not read: no project can pin a stage yet, so no consumer can break',
      };
    }
    // Step 3: none looked for.
    return {
      lookedFor: false,
      searched: [],
      broken: [],
      consumers: [],
      overridden: true,
      ...reason,
      note: 'no consumer was looked for (locally, impact covers only the folders passed as --search)',
    };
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
    // Steps 5-6: no readable lock.
    if (writer === null || record === null) {
      const why = read[names[0]] === undefined || writer === null
        ? 'the commit records no lock (.wai/lock.json is absent)'
        : 'its .wai/lock.json is no readable format-4 lock record';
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
            problems: [`the part "${member.alias}" is stored outside the repository, so its specs are not in this commit's objects (a known limit until families arrive)`],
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
    // Step 12: compare blob ids.
    const isSpec = (key: string): boolean => key.endsWith('.yaml') && roots.some((r) => key.startsWith(`${r.key}/specs/`));
    const unchanged = new Set<string>();
    const changed: string[] = [];
    for (const [key, blob] of Object.entries(atCommit)) {
      if (!isSpec(key)) continue;
      if (atWriter[key] === blob) unchanged.add(key);
      else changed.push(key);
    }
    const catalogue = config?.catalogue === undefined ? '.wai/catalogue/' : null;
    const isCatalogue = (key: string): boolean => catalogue !== null && key.startsWith(catalogue) && key.endsWith('.yaml') && !key.slice(catalogue.length).includes('/');
    const catalogueKeys = new Set([...Object.keys(atCommit), ...Object.keys(atWriter)].filter(isCatalogue));
    const catalogueSame = [...catalogueKeys].every((k) => atCommit[k] === atWriter[k]);
    const projectSame = atCommit['.wai/project.yaml'] === atWriter['.wai/project.yaml'];
    const policyChanged = !projectSame || !catalogueSame;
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
      const objects = gitHistory.readObjects(this.root, policyChanged ? [...blobNames, writerProject] : blobNames);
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
        const before = configOf(objects[writerProject]);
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

  /** The release key each commit records, read in one batch; a commit without a readable lock record is absent. */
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
    const ladder = stageLadder(core.loadProjectConfig() ?? {});
    const at = ladder.findIndex((s) => s.name === stage);
    if (at <= 0) return null;
    // Step 2: the refs of the stage below, every lower stage and every stage above.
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
    const ladder = stageLadder(core.loadProjectConfig() ?? {});
    const at = ladder.findIndex((s) => s.name === stage);
    if (at < 0 || ladder[at].branch === undefined) return null;
    // Step 2: origin/<branch>, else the local branch, of the stage and of every lower stage.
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

  /** A failed report naming its problems; the check ended before the impact, so it carries none. */
  private failed(stage: string, commit: string, problems: string[]): StageCheck {
    return { stage, commit, passed: false, problems, leftovers: [] };
  }

  /** The project's folder in the repository, read once per run. */
  private prefix(): string {
    if (this.prefixMemo === undefined) this.prefixMemo = gitHistory.pathInRepository(this.root);
    return this.prefixMemo;
  }

  /** origin/<branch>, else the local branch, else null. */
  private resolve(branch: string): string | null {
    if (gitHistory.resolveRef(this.root, `origin/${branch}`) !== null) return `origin/${branch}`;
    return gitHistory.resolveRef(this.root, branch) !== null ? branch : null;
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
