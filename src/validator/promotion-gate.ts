import * as os from 'os';
import * as path from 'path';
import { files, gitHead, gitHistory } from '../io/index.js';
import * as core from '../core/adapters/validator-core.js';
import * as surfaces from '../core/adapters/validator-surfaces.js';
import { projectApprovals } from '../core/family-validation.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import { lockRatified, parseLockRecord, type LockRecord, type ProjectApproval } from '../models/lock.js';
import { ProjectConfigSchema, declaredMembers, isPart, liveExternals, stageBelow, stageLadder, type ProjectConfig, type StageDeclaration } from '../models/project.js';
import type { SurfaceSnapshot } from '../models/specs.js';
import { StageOverrideSchema, releaseKeyId, type PromotionOutcome, type PromotionRequest, type PromotionRun, type ReleaseKey, type StageConsumerImpact, type StageOverride } from '../models/stages.js';
import { getHostedRecordListing, getProjectRoot } from '../utils/fs.js';
import { parseYaml } from '../utils/yaml.js';
import { StageGate, type StageCheck, type StageImpact } from './stages.js';

// ---------------------------------------------------------------------------
// Promotion Gate (promotion_gate_impl) — src/validator/promotion-gate.ts
//
// The gates on a promotion into a stage: the CI gate on a git stage branch
// (`wairon stage check <stage>`), the one gated promotion into a stage store
// every writer of one takes (the CLI's git-less `wairon promote`, the hosted
// promotion), and the consumer impact step both share. It asks the stage gate
// the release questions (held at a commit, held below), the family validator
// for the project's own approval and input debts, and the surfaces adapter for
// the consumers a release would break (in the searched folders, or on a hosted
// request the records the hosting server bound). Kept apart from the stage
// gate, which the family validator itself asks. A gate is
// built per run and remembers each first-parent walk for that run only.
// ---------------------------------------------------------------------------

/** What `impact` writes into its temporary folder: each file's blob id, by its path relative to the project's root. */
type ReleasedFiles = { blobs: Record<string, string> } | { why: string };

/** The promotion gate of one run: the check and the impact step. Build one per run; its memo is dropped with it. */
export class PromotionGate {
  private readonly root: string;
  private readonly stages: StageGate;
  private prefixMemo: string | undefined;
  private readonly histories = new Map<string, string[]>();

  constructor(root: string = getProjectRoot()) {
    this.root = path.resolve(root);
    this.stages = new StageGate(this.root);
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
    const at = ladder.findIndex((s) => s.name === stage);
    const cannot = cannotRun(stage, ladder, at, isPart(config), head === undefined || commit === '');
    if (cannot.length > 0) return failed(stage, commit, cannot);
    const branches = ladder as Array<StageDeclaration & { branch: string }>;
    // Step 5: fetch every stage branch with its whole first-parent history.
    const refs = this.fetchStageBranches(branches, at);
    if (typeof refs === 'string') return failed(stage, commit, [refs]);
    // Step 6: the first-parent history of every stage branch that exists.
    const fps = refs.map((ref) => (ref === null ? null : this.firstParents(ref)));
    // Steps 7-8: the fast-forward guard.
    const fastForward = fastForwardProblem(commit, branches, fps, at);
    if (fastForward !== null) return failed(stage, commit, [fastForward]);
    // Steps 9-10: dev's check is the guard alone.
    if (at === 0) return { stage, commit, passed: true, problems: [], leftovers: [] };
    // Step 11: the lock at the checked commit, from git objects.
    const verdict = this.stages.heldAt(commit);
    // Steps 12-13: no holding lock.
    if (!verdict.holds || verdict.key === undefined) {
      return {
        ...failed(stage, commit, [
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
      problems.push(`the external "${alias}" is a path external that reads dev live: a release pins everything it consumes — declare it from a pinned source (\`wairon externals pin\`) or name the stage it pins`);
    }
    // Step 16: what held the key below, reverts counted.
    const held = this.stages.heldBelow(stage, commit, key, true);
    // Steps 17-18: a hotfix's leftovers.
    const hotfix = held !== null ? /^hotfix (\S+),/.exec(held)?.[1] : undefined;
    const leftovers = hotfix !== undefined ? this.leftovers(commit, hotfix) : [];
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
    const override = readOverride(gitHistory.fileAt(this.root, commit, overridePath), overridePath, problems);
    // Step 23: the consumer impact, with the checked commit.
    const impact = this.impact(stage, key, override, search, commit);
    // Step 24: the report.
    return { stage, commit, passed: problems.length === 0 && impact.overridden, key, ...(held !== null ? { heldBy: held } : {}), problems, leftovers, impact };
  }

  /**
   * The one gated promotion into a stage store, for every caller that writes
   * one (the CLI's git-less `wairon promote`, the hosted promotion): from dev,
   * dev's design must be releasable and no path external may read dev live,
   * and dev's snapshot is taken; the store answers a dry run first; the
   * consumer impact is judged with the request's reason as the override; a dry
   * run asked for, or an agent's promotion under a human approver, answers
   * there; otherwise the store writes it. Never locks, re-digests or changes dev.
   */
  promote(run: PromotionRun): PromotionOutcome {
    const { surface: _caller, ...request } = run.request;
    const stage = request.stage;
    // Step 1: the ladder and the externals.
    const config = core.loadProjectConfig() ?? {};
    let asked: PromotionRequest = request;
    // Step 2: a new version from dev?
    if (stageBelow(config, stage)?.name === 'dev' && request.version === undefined) {
      // Step 3: the bound project's own approval entry.
      const own = projectApprovals(0).find((a) => a.key === '');
      // Step 4: its lock record: whether a human locked the design it approves.
      const record = core.readLockRecord();
      // Steps 5-6: dev's design must be releasable.
      const notReleasable = notReleasableWhy(own, record, run.requireHuman);
      if (notReleasable !== null) return { stage, refusal: `dev's design is not releasable: ${notReleasable}` };
      // Steps 7-8: a release pins everything it consumes.
      const live = liveExternals(config);
      if (live.length > 0) return { stage, refusal: liveRefusal(live) };
      // Step 9: dev's surface snapshot at project audience, which the new version releases.
      asked = { ...request, surface: surfaces.exportSurface('project', 'native').snapshot as PromotionRequest['surface'] };
    }
    // Step 10: the stage store's answer as a dry run.
    const planned = core.promoteStage(asked, true);
    // Steps 11-12: refused, or the stage already holds the key — nothing more to do.
    if (planned.refusal !== undefined || planned.held === true || planned.version === undefined) {
      return { stage, promotion: planned, ...(planned.refusal !== undefined ? { refusal: planned.refusal } : {}) };
    }
    // Step 13: the consumer impact of the version's key, the request's reason as the override.
    const override: StageOverride | null = request.reason !== undefined ? { reason: request.reason, consumers: [] } : null;
    const impact = this.impact(stage, planned.version.key, override, run.search, undefined, planned.version.surface);
    // Steps 14-15: broken consumers no override covers refuse it.
    if (!impact.overridden) return { stage, promotion: planned, impact, refusal: brokenRefusal(impact) };
    // Steps 16-17: answer only — asked for, or an agent's promotion under a human approver.
    const only = answeredOnly(run);
    if (only !== null) return { stage, promotion: planned, impact, answeredOnly: only };
    // Step 18: write it through the stage store.
    const done = core.promoteStage(asked, false);
    // Step 19: the store's promotion (its refusal when it refused at the write), with the impact.
    return { stage, promotion: done, impact, ...(done.refusal !== undefined ? { refusal: done.refusal } : {}) };
  }

  /** The one impact step of a promotion to a stage: the consumers it would break, and whether an override covers them. */
  impact(stage: string, _key: ReleaseKey, override: StageOverride | null, search?: string[], commit?: string, surface?: SurfaceSnapshot): StageImpact {
    const reason = override?.reason !== undefined ? { overrideReason: override.reason } : {};
    // Steps 1-2: no consumer to search (no folder, and no hosted record listing) — nothing is looked for.
    const listing = getHostedRecordListing();
    if ((search === undefined || search.length === 0) && listing === null) {
      return { lookedFor: false, searched: [], broken: [], consumers: [], overridden: true, ...reason, note: 'no consumer was looked for (locally, impact covers only the folders passed as --search)' };
    }
    const where: Searched = search !== undefined && search.length > 0
      ? { searched: [...search], scope: search.map((s) => `"${s}"`).join(', ') }
      : { searched: (listing ?? []).map((r) => r.id), scope: `the ${(listing ?? []).length} hosted record(s)` };
    let folder: string | undefined;
    let consumers: StageConsumerImpact[];
    try {
      // Step 3: is the release a commit (with git)?
      if (commit !== undefined) {
        // Steps 4-6: the released design's files at the commit, or why it cannot be read whole.
        const released = this.releasedFiles(commit);
        if ('why' in released) return notCovered(where, reason, released.why);
        // Step 7: read them in one batch.
        const objects = gitHistory.readObjects(this.root, [...new Set(Object.values(released.blobs))]);
        // Step 8: a temporary folder outside the checkout.
        folder = files.makeTempDir(path.join(os.tmpdir(), 'wairon-release-'));
        // Step 9: the released design, written as the commit has it.
        writeReleased(folder, released.blobs, objects);
      }
      // Step 10: the consumers pinning this project at the stage, judged against the release.
      consumers = surfaces.stageConsumers(stage, search ?? [], folder, folder === undefined ? surface : undefined);
    } finally {
      // Step 11: the temporary folder goes, whatever the judgement answered.
      if (folder !== undefined) files.remove(folder);
    }
    // Step 12: the broken ones, and whether the override covers them.
    const brokenConsumers = consumers.filter((c) => c.broken.length > 0);
    const broken = brokenNames(brokenConsumers);
    const overridden = brokenConsumers.length === 0
      || (override !== null && (commit === undefined || brokenConsumers.every((c) => override.consumers.includes(c.project))));
    // Step 13: the impact.
    return { lookedFor: true, searched: where.searched, broken, consumers, overridden, ...reason, note: impactNote(stage, where, consumers, broken) };
  }

  /**
   * impact steps 4-6: the files of the project's own .wai and of each contained
   * part's .wai at the commit, by path relative to the project's root, or why
   * the released design cannot be read whole from this repository.
   */
  private releasedFiles(commit: string): ReleasedFiles {
    let own: Record<string, string>;
    const prefix = this.prefix();
    const wai = `${prefix}.wai`;
    try {
      // Step 4: the own .wai at the commit.
      own = gitHistory.blobsAt(this.root, commit, wai);
    } catch (e) {
      return { why: `the released commit ${commit} cannot be read: ${e instanceof Error ? e.message : String(e)}` };
    }
    const blobs: Record<string, string> = {};
    const add = (listing: Record<string, string>): void => {
      for (const [file, blob] of Object.entries(listing)) if (file.startsWith(prefix)) blobs[file.slice(prefix.length)] = blob;
    };
    add(own);
    // The contained parts are the commit's configuration's (with its lock, to tell a part from a project).
    const named = [own[`${wai}/project.yaml`], own[`${wai}/lock.json`]].filter((b): b is string => b !== undefined);
    const read = gitHistory.readObjects(this.root, named);
    const config = configOf(read[own[`${wai}/project.yaml`]]);
    const record = lockRecordOf(read[own[`${wai}/lock.json`]], `${wai}/lock.json`);
    for (const member of declaredMembers(config ?? {})) {
      if (member.problem !== undefined || member.storage === 'hosted' || member.as === 'project') continue;
      if (member.storage !== 'contained') {
        // Steps 5-6: a part stored outside the repository cannot be read at a commit.
        const approved = Object.keys(record?.specs ?? {}).some((k) => k.startsWith(`members/${member.alias}/`));
        if (member.as === 'part' || approved) {
          return { why: `the part "${member.alias}" is stored outside the repository, so the release at ${commit} cannot be read whole (the held test's known limit) and cannot be projected` };
        }
        continue;
      }
      const dir = path.posix.normalize((member.path ?? '').replace(/\\/g, '/')).replace(/^\.\/?/, '').replace(/\/+$/, '');
      const listing = gitHistory.blobsAt(this.root, commit, `${prefix}${dir}/.wai`);
      if (member.as !== 'part' && this.isContainedProject(`${prefix}${dir}/.wai`, listing)) continue;
      add(listing);
    }
    return { blobs };
  }

  /** Whether a contained member is a project by its content at the commit: lock.json, specs/.index.yaml or a project.yaml with an id. */
  private isContainedProject(git: string, listing: Record<string, string>): boolean {
    if (listing[`${git}/lock.json`] !== undefined || listing[`${git}/specs/.index.yaml`] !== undefined) return true;
    const blob = listing[`${git}/project.yaml`];
    if (blob === undefined) return false;
    return declaresId(gitHistory.readObjects(this.root, [blob])[blob]);
  }

  /** check step 5: origin/<branch> of every stage branch, null for a higher one not cut yet; or the problem that fails the check. */
  private fetchStageBranches(branches: Array<StageDeclaration & { branch: string }>, at: number): Array<string | null> | string {
    const refs: Array<string | null> = [];
    for (let j = 0; j < branches.length; j++) {
      const branch = branches[j].branch;
      let fetched: boolean;
      try {
        fetched = gitHistory.fetchBranch(this.root, branch);
      } catch (e) {
        return `${e instanceof Error ? e.message : String(e)}: the stage check needs an origin remote holding the stage branches`;
      }
      if (fetched) {
        refs.push(`origin/${branch}`);
      } else if (j <= at) {
        const whose = j === at ? 'the checked stage\'s own branch' : `the branch of the lower stage "${branches[j].name}", which the held tests read`;
        return `origin has no branch "${branch}" (${whose}): push it first`;
      } else {
        // A higher stage branch origin does not have is not cut yet: it has no own history and is skipped.
        refs.push(null);
      }
    }
    return refs;
  }

  /** check step 18: the .wai files the checked commit has that the hotfix parent does not. */
  private leftovers(commit: string, hotfix: string): string[] {
    const folder = `${this.prefix()}.wai`;
    const theirs = new Set(gitHistory.filesAt(this.root, hotfix, folder));
    return gitHistory.filesAt(this.root, commit, folder).filter((file) => !theirs.has(file));
  }

  /** The project's folder in the repository, read once per run. */
  private prefix(): string {
    if (this.prefixMemo === undefined) this.prefixMemo = gitHistory.pathInRepository(this.root);
    return this.prefixMemo;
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

/** check steps 3-4: why a check cannot run — a part, an unknown stage, a stage without a branch, no git. */
/**
 * promote steps 5-6: why dev's design is not releasable, or null — its own
 * approval entry not approved or changed since, an agent's unratified lock
 * (by its lock record) when a human is required, or an input debt, as
 * lock-check counts them.
 */
function notReleasableWhy(own: ProjectApproval | undefined, record: LockRecord | null, requireHuman: boolean): string | null {
  if (own === undefined || own.state === 'never') return 'dev holds no approved design: lock dev first (`wairon lock`)';
  if (own.state !== 'approved') return `dev's design changed since its approval${own.owed !== undefined ? ` (${own.owed})` : ''}: approve and lock it again`;
  if (requireHuman && record !== null && !lockRatified(record)) {
    return 'the lock is an agent\'s and is not ratified: under a human approver a human runs `wairon lock` on the same design';
  }
  const debts = own.inputs.map((d) => d.sentence);
  return debts.length > 0 ? `${debts.join('; ')} (\`wairon externals pin\`, \`wairon pack sync\`)` : null;
}

function cannotRun(stage: string, ladder: readonly StageDeclaration[], at: number, part: boolean, noGit: boolean): string[] {
  const cannot: string[] = [];
  if (part) cannot.push('this project is a part: a part shares its parent\'s stages, so its parent\'s stage check judges it');
  if (at < 0) cannot.push(`the ladder has no stage "${stage}": its stages are ${ladder.map((s) => `"${s.name}"`).join(', ')}`);
  for (const s of ladder) {
    if (s.branch === undefined) cannot.push(`the stage "${s.name}" names no branch: a git ladder names one for every stage (.wai/project.yaml \`stages\`)`);
  }
  if (noGit) cannot.push('this folder is no git checkout with a commit: a project without git promotes with `wairon promote <stage>`');
  return cannot;
}

/** check steps 7-8: the fast-forward guard's problem, or null when the checked commit passes it. */
function fastForwardProblem(commit: string, branches: Array<StageDeclaration & { branch: string }>, fps: Array<string[] | null>, at: number): string | null {
  for (let j = 0; j < at; j++) {
    if (fps[j]?.includes(commit)) {
      return `${commit} lies on the first-parent history of ${branches[j].branch} (stage "${branches[j].name}"): a fast-forward promotes nothing; merge with --no-ff or squash (if this push created the stage branch, nothing is released until its first promotion)`;
    }
  }
  for (let j = at + 1; j < branches.length; j++) {
    const fp = fps[j];
    if (fp === null) continue;
    const lower = fps.slice(0, j).filter((h, k): h is string[] => h !== null && k !== at);
    if (ownOf(fp, lower).includes(commit)) {
      const branch = branches[at].branch;
      return `${branch} fast-forwarded onto ${branches[j].name}'s release ${commit}: back-merge with --no-ff; reset ${branch} to before the fast-forward and re-merge (a new stage's branch is cut from the stage below it, never from a higher release)`;
    }
  }
  return null;
}

/** A failed report naming its problems; the check ended before the impact, so it carries none. */
function failed(stage: string, commit: string, problems: string[]): StageCheck {
  return { stage, commit, passed: false, problems, leftovers: [] };
}

/** check step 22: the committed override, or null; an unreadable one records its problem. */
function readOverride(bytes: Uint8Array | null, file: string, problems: string[]): StageOverride | null {
  if (bytes === null) return null;
  try {
    const parsed = StageOverrideSchema.safeParse(parseYaml(textOf(bytes)));
    if (parsed.success) return parsed.data;
    problems.push(`the override ${file} is not an override (reason and consumers): fix or remove it`);
  } catch {
    problems.push(`the override ${file} is not valid YAML: fix or remove it`);
  }
  return null;
}

/** impact step 9: each released file written into the folder at its path relative to the project's root. */
function writeReleased(folder: string, blobs: Record<string, string>, objects: Record<string, Uint8Array>): void {
  for (const [file, blob] of Object.entries(blobs)) {
    const bytes = objects[blob];
    if (bytes === undefined) continue;
    const target = path.join(folder, ...file.split('/'));
    files.ensureDir(path.dirname(target));
    files.writeBytes(target, bytes);
  }
}

/** What an impact searched: the folders (or hosted record ids) it reports, and how its note names them. */
interface Searched {
  searched: string[];
  scope: string;
}

/** promote steps 6-7: the refusal naming each path external that reads dev live. */
function liveRefusal(live: string[]): string {
  return `a path external reads dev live: ${live.join(', ')}. A release pins everything it consumes, so a reset to it later is judged against the contracts it was released with: pin ${live.length === 1 ? 'it' : 'them'} (\`wairon externals pin\`) or read a released version`;
}

/** promote step 14: the refusal naming the broken consumers (or why the impact is not covered). */
function brokenRefusal(impact: StageImpact): string {
  if (impact.broken.length === 0) return impact.note;
  return `the promotion breaks consumers: ${impact.broken.join(', ')}. A reason (--reason <text>) promotes past them, kept with the promotion`;
}

/** promote step 15: why only the dry run is answered, or null when the promotion is written. */
function answeredOnly(run: PromotionRun): string | null {
  if (run.dryRun) return 'a dry run was asked for';
  if (run.requireHuman && run.request.via !== undefined) {
    return `the approval setting makes an agent's promotion a dry run (approver human): a human promotes ${run.request.stage} (\`wairon promote ${run.request.stage}\`)`;
  }
  return null;
}

/** An impact not covered: the released design could not be read, so no consumer was judged — never a pass. */
function notCovered(where: Searched, reason: { overrideReason?: string }, why: string): StageImpact {
  return {
    lookedFor: true,
    searched: [],
    broken: [],
    consumers: [],
    overridden: false,
    ...reason,
    note: `the impact is not covered: ${why}; no consumer in ${where.scope} was judged`,
  };
}

/**
 * The broken consumers' names, one per consumer: a project id two broken
 * consumers share is told apart by their folder, never collapsed into one.
 */
function brokenNames(brokenConsumers: StageConsumerImpact[]): string[] {
  const dirsById = new Map<string, Set<string>>();
  for (const c of brokenConsumers) dirsById.set(c.project, (dirsById.get(c.project) ?? new Set()).add(c.directory));
  const names = brokenConsumers.map((c) => ((dirsById.get(c.project)?.size ?? 0) > 1 ? `${c.project} (${c.directory})` : c.project));
  return [...new Set(names)];
}

/** impact step 13's note: what was read (the folders, or the hosted records), the consumers found and the broken ones. */
function impactNote(stage: string, where: Searched, consumers: StageConsumerImpact[], broken: string[]): string {
  const read = `read ${where.scope}`;
  if (consumers.length === 0) return `${read}: no consumer there pins this project at "${stage}"`;
  const found = `${consumers.length} consumer(s) pin this project at "${stage}" (${consumers.map((c) => `"${c.project}"`).join(', ')})`;
  return `${read}: ${found}; ${broken.length === 0 ? 'none breaks' : `${broken.length} break (${broken.map((b) => `"${b}"`).join(', ')})`}`;
}

// The pure readings of git object bytes this gate shares in shape with the stage gate (kept module-private to each).

/** A blob's bytes as UTF-8 text. */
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

/** The commits of a first-parent history on none of the lower histories, newest first. */
function ownOf(history: readonly string[], lower: ReadonlyArray<readonly string[]>): string[] {
  const below = new Set<string>();
  for (const fp of lower) for (const c of fp) below.add(c);
  return history.filter((c) => !below.has(c));
}
