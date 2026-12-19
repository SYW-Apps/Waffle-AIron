import * as os from 'os';
import * as path from 'path';
import { files, gitHead, gitHistory } from '../io/index.js';
import * as core from '../core/adapters/validator-core.js';
import * as surfaces from '../core/adapters/validator-surfaces.js';
import { projectApprovals } from '../core/family-validation.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import { lockRatified, type LockRecord, type ProjectApproval } from '../models/lock.js';
import { declaredMembers, effectiveProjectId, isPart, liveExternals, stageBelow, stageLadder, type DeclaredMember, type MemberStorage, type ProjectConfig, type StageDeclaration } from '../models/project.js';
import type { ProjectFamily, ProjectNode } from '../models/project-family.js';
import type { SurfaceSnapshot } from '../models/specs.js';
import {
  StageOverrideSchema, releaseKeyId,
  type FamilyJudgement, type MemberPromotion, type PromotionOutcome, type PromotionRequest, type PromotionRun, type ReleaseKey, type StageConsumerImpact, type StageOverride, type StagePromotion, type StageRecord,
} from '../models/stages.js';
import { getHostedLookup, getHostedRecordListing, getProjectRoot, runWithProjectBinding, runWithProjectRoot, stagesPlaced } from '../utils/fs.js';
import { parseYaml } from '../utils/yaml.js';
import { configOf, declaresId, lockRecordOf, ownOf, textOf } from './committed-files.js';
import { StageGate, type StageCheck, type StageImpact } from './stages.js';

// ---------------------------------------------------------------------------
// Promotion Gate (promotion_gate_impl) — src/validator/promotion-gate.ts
//
// The gates on a promotion into a stage: the CI gate on a git stage branch
// (`wairon stage check <stage>`, with a family root's members verified at the
// checked commit), the one gated promotion into a stage store every writer of
// one takes (the CLI's git-less `wairon promote`, the hosted promotion), and
// the consumer impact step both share. It asks the stage gate the release
// questions (held at a commit, held below, what a member's own stage holds),
// the core where a member keeps its stages (memberSource), the family
// validator for the project's own approval and input debts, and the surfaces
// adapter for the consumers a release would break (in the searched folders, or
// on a hosted request the records the hosting server bound). Kept apart from
// the stage gate, which the family validator itself asks.
//
// The gate holds no state between its calls: a family walk's order and
// answers are locals of the method walking it (family, familyAt, drift); each
// member is handed its first parent's judged entry (its root, how and where it
// was verified); a moving member's entry carries what write needs (its root,
// its depth, the request its dry run took); the root's configuration, ladder
// and asked request are handed on as parameters or in the run. Only
// rebuildable caches (each ref's first-parent history, the repository prefix,
// the stage gate's own per-run memo) are kept for a run.
// ---------------------------------------------------------------------------

/** What `impact` writes into its temporary folder: each file's blob id, by its path relative to the project's root. */
type ReleasedFiles = { blobs: Record<string, string> } | { why: string };

/** A member declaration a project makes that cannot be opened, with why. */
interface Unreadable {
  alias: string;
  reason: string;
}

/** One project member of the family a walk reads (a local of the method walking it). */
interface FamilyMember {
  /** Its alias in its parent's `members`. */
  alias: string;
  /** Its effective project id, read at its own root. */
  projectId?: string;
  /** The root it is opened at; absent when it cannot be located. */
  directory?: string;
  /** Why it cannot be opened. */
  problem?: string;
  /** How its parent stores it. */
  storage: MemberStorage;
  /** Its first parent's index in the walk (the one it is judged under); -1 for a direct member of the promoted root. */
  parent: number;
  /** Every parent declaring it, the first one first (a member several projects of the family declare is walked once). */
  parents: number[];
  /** 1 for a direct member of the root, by its first parent. */
  depth: number;
  /** Its deepest occurrence in the family: the longest chain of parents above it (the write order). */
  deepest: number;
  /** Its node (a graph node, or one made for a referenced member). */
  node: ProjectNode;
  /** The project ids of its own direct project members. */
  direct: string[];
  /** The member declarations it makes that cannot be opened. */
  unreadable: Unreadable[];
  /** The aliases of the git-source and `../` members and parts it declares. */
  foreign: string[];
}

/** The family walk of one call: every project member below the root, and what the root itself declares that cannot be opened. */
interface Walked {
  members: FamilyMember[];
  rootUnreadable: Unreadable[];
  rootForeign: string[];
}

/** One member as member, memberAt, judgeSource and travel read it: its node, its parent's declaration of it, and where it is opened. */
interface Placed {
  alias: string;
  projectId?: string;
  directory?: string;
  problem?: string;
  storage: MemberStorage;
  /** The path its parent declares it at (a contained or `../` member), as written; empty for any other storage. */
  declaredPath: string;
}

/** The promotion gate of one run: the check and the impact step. Build one per run; its caches are dropped with it. */
export class PromotionGate {
  private readonly root: string;
  /** The stage gate producer versions are judged with (sourceVersion builds its own view per source). */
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
    // Step 5: fetch every stage branch with its whole first-parent history; the run's stage gate then reads origin/<branch> only.
    const refs = this.fetchStageBranches(branches, at);
    if (typeof refs === 'string') return failed(stage, commit, [refs]);
    const stages = new StageGate(this.root, { prefix: null, ladder: null, mirror: false, fetched: true });
    // Step 6: the first-parent history of every stage branch that exists.
    const fps = refs.map((ref) => (ref === null ? null : this.firstParents(ref)));
    // Steps 7-8: the fast-forward guard.
    const fastForward = fastForwardProblem(commit, branches, fps, at);
    if (fastForward !== null) return failed(stage, commit, [fastForward]);
    // Steps 9-10: dev's check is the guard alone.
    if (at === 0) return { stage, commit, passed: true, problems: [], leftovers: [] };
    // Step 11: the lock at the checked commit, from git objects.
    const verdict = stages.heldAt(commit);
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
    const held = stages.heldBelow(stage, commit, key, true);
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
    // Step 22: on a family root, each project member verified at the stage; the family's refusal and each refusing member are problems.
    const family = this.familyAt(stage, commit, key, ladder);
    if (family.refusal !== undefined) problems.push(family.refusal);
    for (const m of family.members) if (m.refusal !== undefined) problems.push(`member "${m.alias}"${m.parent !== undefined ? ` (of "${m.parent}")` : ''}: ${m.refusal}`);
    const members = family.members.length > 0 ? { members: family.members.map(withoutWalkFields) } : {};
    // Step 23: the override committed for this promotion.
    const overridePath = `${this.prefix()}.wai/overrides/${stage}-${releaseKeyId(key)}.yaml`;
    const override = readOverride(gitHistory.fileAt(this.root, commit, overridePath), overridePath, problems);
    // Step 24: the consumer impact, with the checked commit.
    const impact = this.impact(stage, key, override, search, commit);
    // Step 25: the report, every member entry's walk-internal fields taken out.
    return { stage, commit, passed: problems.length === 0 && impact.overridden, key, ...(held !== null ? { heldBy: held } : {}), problems, leftovers, impact, ...members };
  }

  /**
   * The one gated promotion into a stage store, for every caller that writes
   * one (the CLI's git-less `wairon promote`, the hosted promotion): a
   * contained member alone, or on a hosting server a family holding a
   * git-source or `../` member or part, refuses first; from dev, dev's design
   * must be releasable and dev's snapshot is taken; the store answers a dry
   * run first (a stage already holding the key reports each member's drift as
   * notes); the family is judged; the consumer impact is judged with the
   * request's reason as the override; a dry run asked for, or an agent's
   * promotion under a human approver, answers there; otherwise the family is
   * written, all or none. Never locks, re-digests or changes dev. No answer
   * carries a member entry's walk-internal fields.
   */
  promote(run: PromotionRun): PromotionOutcome {
    const { surface: _caller, ...request } = run.request;
    const stage = request.stage;
    // Step 1: the ladder, the externals and the members; handed to the family, never kept.
    const config = core.loadProjectConfig() ?? {};
    // Step 2: a parent declaring this root as a member inside its own root (the walk up the folders).
    const parent = core.resolveChainingParent();
    // Step 3: the bound root's project graph, every member below it with how its parent stores it.
    const walked = parent === null ? this.walk() : null;
    // Steps 4-5: not promotable here — a contained member alone, or a family a hosting server cannot read.
    if (parent !== null) {
      return {
        stage,
        refusal: `this project is the contained member "${parent.alias}" of the project at ${parent.parentRoot}: a contained member promotes only with its root — promote the root (a \`../\`, git or hosted member may promote alone)`,
      };
    }
    const foreign = getHostedLookup() !== null ? foreignOf(walked!) : [];
    if (foreign.length > 0) {
      return {
        stage,
        refusal: `the family holds ${foreign.map((a) => `"${a}"`).join(', ')}, a git-source or \`../\` member or part, which a hosting server can neither read nor move, nor archive a part it cannot read (a hosted family reaches another root only by a \`hosted:\` source): promote it where it lives, or declare it as a hosted record (\`hosted:<record id>\`)`,
      };
    }
    let asked: PromotionRequest = request;
    // Step 6: a new version from dev?
    if (stageBelow(config, stage)?.name === 'dev' && request.version === undefined) {
      // Step 7: the bound project's own approval entry.
      const own = projectApprovals(0).find((a) => a.key === '');
      // Step 8: its lock record: whether a human locked the design it approves.
      const record = core.readLockRecord();
      // Steps 9-10: dev's design must be releasable, and a release pins everything it consumes.
      const notReleasable = notReleasableWhy(own, record, run.requireHuman);
      if (notReleasable !== null) return { stage, refusal: `dev's design is not releasable: ${notReleasable}` };
      const live = liveExternals(config);
      if (live.length > 0) return { stage, refusal: liveRefusal(live) };
      // Step 11: dev's surface snapshot at project audience onto the request the run hands on.
      asked = { ...request, surface: surfaces.exportSurface('project', 'native').snapshot as PromotionRequest['surface'] };
    }
    // Step 12: the stage store's answer as a dry run.
    const planned = core.promoteStage(asked, true);
    // Steps 13-15: refused, or the stage already holds the key — nothing more to do; each member's drift is a note.
    if (planned.refusal !== undefined || planned.held === true || planned.version === undefined) {
      const notes = this.drift(run, planned);
      return { stage, promotion: planned, ...(planned.refusal !== undefined ? { refusal: planned.refusal } : {}), ...(notes.length > 0 ? { notes } : {}) };
    }
    // Step 16: the family below the root, matched by the key the version releases, the root's configuration handed in.
    const judgement = this.family(run, planned.version.key, config);
    const members = judgement.members;
    const withMembers = members.length > 0 ? { members } : {};
    // Steps 17-18: the root's family refusing, or any member refusing, refuses the whole promotion, writing nothing.
    const refusing = members.filter((m) => m.refusal !== undefined);
    if (judgement.refusal !== undefined || refusing.length > 0) {
      return answered({ stage, promotion: planned, ...withMembers, refusal: memberRefusal(judgement.refusal, refusing, run.members) });
    }
    // Step 19: the consumer impact of the version's key, the request's reason as the override.
    const impact = this.impact(stage, planned.version.key, overrideOf(request.reason), run.search, undefined, planned.version.surface);
    // Steps 20-21: broken consumers no override covers, the root's or a moving member's, refuse it.
    const uncovered = [
      ...(impact.overridden ? [] : [brokenRefusal(impact)]),
      ...members.filter((m) => m.impact !== undefined && !m.impact.overridden).map((m) => `"${m.alias}": ${brokenRefusal(m.impact!)}`),
    ];
    if (uncovered.length > 0) return answered({ stage, promotion: planned, impact, ...withMembers, refusal: uncovered.join('; ') });
    // Steps 22-23: answer only — asked for, or an agent's promotion under a human approver.
    const only = answeredOnly(run);
    if (only !== null) return answered({ stage, promotion: planned, impact, ...withMembers, answeredOnly: only });
    // Step 24: write the family, all or none, the run carrying the root's request as its dry run took it.
    const written = this.write({ ...run, request: asked }, { stage, promotion: planned, impact, ...withMembers });
    // Step 25: the written outcome (its refusal when a write failed and the family was put back), walk fields taken out.
    return answered(written);
  }

  /**
   * A family root's PROJECT members at every depth judged for one promotion,
   * in walk order (a parent before its members), each matched by the release
   * key its parent's version records for its project id. The root's family
   * refuses as a whole (the judgement's refusal) when a hosted request's
   * authorized members differ from the family, when a declaration of the root
   * cannot be opened (members unreadable), or when the root's version records
   * another set of direct project members than it now declares. Entries exist
   * only for declarations. On a hosted request every project id no
   * declaration stands for is counted in the text, never named. Writes
   * nothing but the cache's mirrors and a sibling's remote-tracking refs.
   */
  family(run: PromotionRun, key: ReleaseKey, config: ProjectConfig | Partial<ProjectConfig>): FamilyJudgement {
    const stage = run.request.stage;
    const hosted = run.members !== undefined;
    // Step 1: every project member below the bound root, at every depth, in walk order (this call's own walk).
    const { members: walked, rootUnreadable } = this.walk();
    const recordedTop = key.members ?? {};
    // Steps 2-3: no project member, and none recorded.
    if (walked.length === 0 && rootUnreadable.length === 0 && Object.keys(recordedTop).length === 0) return { members: [] };
    // Step 4: every member's own approval entry at its own root.
    const entries = walked.map((m) => (m.directory !== undefined ? bindAt(m.directory, () => projectApprovals(0).find((a) => a.key === '') ?? null) : null));
    walked.forEach((m, i) => {
      const id = entries[i]?.projectId ?? m.projectId;
      if (id !== undefined) m.projectId = id;
    });
    directOf(walked);
    // Steps 5-6: not the family the caller authorized (a hosted request).
    if (run.members !== undefined) {
      const authorized = new Set(run.members);
      const present = new Set(walked.map((m) => m.projectId).filter((id): id is string => id !== undefined));
      const outside = walked.filter((m) => m.projectId === undefined || !authorized.has(m.projectId));
      const gone = [...authorized].filter((id) => !present.has(id));
      if (outside.length > 0 || gone.length > 0) {
        return {
          members: outside.map((m) => ({ ...headOf(m, walked), refusal: `"${m.alias}" is a project member this promotion would move, which the caller was neither authorized for nor holds the tree write lock of` })),
          refusal: `the family changed since the promotion was authorized — ask again${gone.length > 0 ? `: ${idsPhrase(gone, hosted)} ${gone.length === 1 ? 'was' : 'were'} authorized but ${gone.length === 1 ? 'is' : 'are'} no longer in the family` : ''}`,
        };
      }
    }
    // Steps 7-8: a declaration of the root that cannot be opened.
    if (rootUnreadable.length > 0) return unreadableJudgement(rootUnreadable, recordedTop, walked.filter((m) => m.parents.includes(-1)), 'the version', hosted);
    // Steps 9-10: did the root's family change since its version? Where it comes from, from the configuration handed in.
    const fromDev = run.request.version === undefined && stageBelow(config, stage)?.name === 'dev';
    const changed = familyChange(walked, recordedTop, hosted);
    if (changed !== null) {
      return {
        members: changed.unrecorded.map((m) => ({ ...headOf(m, walked), refusal: `"${m.alias}" is a project member the version does not record` })),
        refusal: familyChanged(fromDev, run.request.version, changed.what),
      };
    }
    // Steps 11-13: each member in walk order, a parent before its members; the answers are this call's.
    const judged: MemberPromotion[] = [];
    for (let i = 0; i < walked.length; i++) {
      const m = walked[i];
      const above = m.parent >= 0 ? judged[m.parent] : undefined;
      // Step 12: what its parent's version records for it; below a refusing parent it is not judged.
      if (above?.refusal !== undefined) {
        judged.push({ ...headOf(m, walked), refusal: `not judged: skipped by its parent "${walked[m.parent].alias}"'s refusal` });
        continue;
      }
      const recorded = m.projectId === undefined ? undefined : m.parent === -1 ? recordedTop[m.projectId] : above?.members?.[m.projectId];
      // Step 13: judge it, handed its first parent's entry and its deepest occurrence.
      let answer = this.member(run, m.node, entries[i], recorded ?? null, above ?? null, m.deepest);
      // A parent at any depth with a declaration it cannot open has its family refused as the root's would be.
      if (m.unreadable.length > 0 && answer.refusal === undefined) answer = refused(answer, unreadableText(m.unreadable, answer.members ?? {}, walked.filter((c) => c.parents.includes(i)), 'its version', hosted));
      judged.push(answer);
    }
    // Step 14: a member several projects declare was judged once, under its first parent.
    sharedCheck(walked, judged, recordedTop, '(`wairon lock`) and promote from dev');
    // Step 15: the members in walk order, one entry per declaration.
    return { members: entriesOf(walked, judged) };
  }

  /**
   * One project member below a family root, at any depth, judged for the
   * root's promotion: refused, verified on its own git branches (never
   * moved), travelling with its parent, left as it is (its stage already holds
   * the recorded key), or its stage store's dry run of the move with the
   * consumer impact of its key. Its entry carries its root and, when it
   * moves, its depth and the request its dry run took. Writes nothing but the
   * cache's mirrors and a sibling's remote-tracking refs.
   */
  member(run: PromotionRun, node: ProjectNode, entry: ProjectApproval | null, recorded: string | null, parent: MemberPromotion | null, depth: number): MemberPromotion {
    const stage = run.request.stage;
    const m = this.placed(node, parent, entry);
    const head = headFor(m, parent);
    // Steps 1-2: no key recorded for it.
    if (recorded === null) return { ...head, refusal: noKeyRefusal(m.alias) };
    const keyed = { ...head, key: recorded };
    // Step 3: one rule everywhere: every contained, `../` and git member is classified by the core (never on a hosting server).
    if (!stagesPlaced() && m.storage !== 'hosted') {
      // Step 4: where it keeps its stages, its parent's entry handed on.
      const judged = this.judgeSource(stage, node, recorded, parent);
      // Steps 5-6: kept anywhere but its own stage store — never moved by this promotion.
      if (judged !== null) return { ...judged, ...head };
    }
    if (m.directory === undefined) return { ...keyed, refusal: `"${m.alias}" cannot be read: ${m.problem ?? 'its root could not be located'}` };
    // Step 7: the member's own root bound for the calls below; the caller's binding restored after.
    return bindAt(m.directory, () => this.memberStore(run, m, entry, { ...keyed, root: m.directory! }, depth));
  }

  /** member steps 8-23: a member judged with its own root bound, through its own stage store. */
  private memberStore(run: PromotionRun, m: Placed, entry: ProjectApproval | null, keyed: MemberPromotion & { key: string }, depth: number): MemberPromotion {
    const stage = run.request.stage;
    const { alias } = m;
    const recorded = keyed.key;
    // Step 8: its configuration.
    const config = core.loadProjectConfig() ?? {};
    const ladder = stageLadder(config);
    // Steps 9-10: no such stage.
    if (!ladder.some((s) => s.name === stage)) {
      return { ...keyed, refusal: `"${alias}" has no stage ${stage} (its stages are ${ladder.map((s) => s.name).join(', ')}): a member declares every stage its root promotes through` };
    }
    // Step 11: the member's record of the stage.
    const record = core.stageHolding(stage);
    // Steps 12-13: already holding the recorded key — left as it is, before anything else is judged of it.
    if (record !== null && releaseKeyId(record.holds.key) === recorded) {
      return { ...keyed, promotion: { stage, version: record.holds, held: true, wrote: false }, ...membersOf(record.holds.key) };
    }
    const { surface: _s, version: _v, ...base } = run.request;
    let asked: PromotionRequest = base;
    const below = stageBelow(config, stage);
    // Step 14: where its version comes from.
    const where: 'revert' | 'dev' | 'below' = run.request.version !== undefined ? 'revert' : below?.name === 'dev' ? 'dev' : 'below';
    if (where === 'dev') {
      // Step 15: its lock record.
      const lock = core.readLockRecord();
      // Steps 16-17: not releasable.
      const why = memberNotReleasable(entry, lock, recorded, run.requireHuman, liveExternals(config));
      if (why !== null) {
        return { ...keyed, refusal: `"${alias}" is not releasable: ${why} — lock "${alias}" at its own root (a human ratifies an agent's lock; \`wairon externals pin\`, \`wairon pack sync\` for a debt), re-lock its parent and every project above it, then promote from dev` };
      }
      // Step 18: its surface snapshot at project audience.
      asked = { ...base, surface: surfaces.exportSurface('project', 'native').snapshot as PromotionRequest['surface'] };
    } else if (where === 'revert') {
      // Step 19 (on a revert): the newest version the stage held before, from the record read above, with the recorded key.
      const number = record === null ? undefined : [...record.entries].reverse().find((e) => e.number !== record.holds.number && releaseKeyId(e.key) === recorded)?.number;
      if (number === undefined) return { ...keyed, refusal: `"${alias}"'s stage ${stage} held no version before with the release key ${recorded} its parent's version records: nothing to put back` };
      asked = { ...base, version: number };
    }
    // Step 19: the member's stage store's dry run of the move.
    const planned = core.promoteStage(asked, true);
    // Steps 20-21: nothing to move — refused, another key, or another family (its direct members read at its own root).
    const refusal = moveRefusal(alias, planned, recorded, where, below?.name, directIds(), run.members);
    if (refusal !== null) return { ...keyed, refusal };
    const version = planned.version!;
    if (planned.held === true) return { ...keyed, promotion: planned, ...membersOf(version.key) };
    // Step 22: the consumer impact of its key against its own consumers.
    const impact = this.impact(stage, version.key, overrideOf(run.request.reason), run.search, undefined, version.surface);
    // Step 23: it moves with its parent; its entry carries what write needs (root, depth, asked).
    return { ...keyed, promotion: planned, impact, ...membersOf(version.key), depth, asked };
  }

  /**
   * Write a family promotion already judged and dry-run: each member that
   * moves, by its deepest occurrence in the family, the deepest first, then
   * the root, each through its own stage store with its root bound — all read
   * from the outcome's entries and the run (the root's request as its dry run
   * took it). Every record is read before the first write. All or none: a
   * failed write puts back every stage record already moved, the last first,
   * each with its own project's root bound and each on its own, and answers
   * the promotion refused naming the project that failed.
   */
  write(run: PromotionRun, outcome: PromotionOutcome): PromotionOutcome {
    const stage = run.request.stage;
    const members = outcome.members ?? [];
    // Step 1: the moving members by their deepest occurrence, the deepest first, then the root last.
    const plan = members
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.asked !== undefined && m.root !== undefined && m.refusal === undefined && m.verified !== true && m.promotion?.held !== true)
      .sort((a, b) => (b.m.depth ?? 0) - (a.m.depth ?? 0) || a.i - b.i)
      .map(({ m, i }) => ({ index: i as number | null, directory: m.root!, request: m.asked!, name: `"${m.alias}"` }));
    plan.push({ index: null, directory: this.root, request: run.request, name: 'the root' });
    // Steps 2-3: every project's stage record as it is now, read before the first write, kept to put back.
    const previous = plan.map((p) => bindAt(p.directory, () => core.stageHolding(stage)));
    const moved: Array<{ directory: string; previous: StageRecord | null; name: string }> = [];
    const written = [...members];
    let rootDone: StagePromotion | undefined;
    // Step 4: each project in the same order.
    for (const [n, p] of plan.entries()) {
      try {
        // Steps 5-7: the write, guarded, its root bound.
        const done = bindAt(p.directory, () => core.promoteStage(p.request, false));
        if (done.refusal !== undefined) throw new Error(done.refusal);
        // Step 8: counted as moved.
        moved.push({ directory: p.directory, previous: previous[n], name: p.name });
        if (p.index === null) rootDone = done;
        else written[p.index] = { ...written[p.index], promotion: done };
      } catch (e) {
        // Steps 10-15: put back the failing project's record and every one already moved, the last first, each
        // with its own root bound and each on its own: one that fails never stops the others, and is named.
        const unrestored: string[] = [];
        for (const back of [{ directory: p.directory, previous: previous[n], name: p.name }, ...[...moved].reverse()]) {
          try {
            bindAt(back.directory, () => core.restoreStage(stage, back.previous));
          } catch (r) {
            unrestored.push(`${back.name} (${r instanceof Error ? r.message : String(r)})`);
          }
        }
        // Step 16: refused, naming the project whose write failed (and every record that could not be put back).
        const { answeredOnly: _a, ...rest } = outcome;
        return { ...rest, refusal: writeFailed(stage, p.name, e, unrestored) };
      }
    }
    // Step 9: the outcome with each promotion as written.
    return { ...outcome, ...(rootDone !== undefined ? { promotion: rootDone } : {}), ...(members.length > 0 ? { members: written } : {}) };
  }

  /**
   * With git, a family root's PROJECT members at every depth verified at the
   * checked commit for `wairon stage check <stage>`, in walk order, each
   * matched by the id of the release key its parent records for its project
   * id. The root's family refuses as a whole when a declaration of the root
   * cannot be opened or its key records another set of direct project members
   * than it declares at the commit. Writes nothing but the cache's mirrors and
   * a sibling's remote-tracking refs.
   */
  familyAt(stage: string, commit: string, key: ReleaseKey, ladder: StageDeclaration[]): FamilyJudgement {
    // Step 1: every project member below the bound root as the checkout holds it, in walk order (this call's own walk).
    const { members: walked, rootUnreadable } = this.walk();
    const recordedTop = key.members ?? {};
    // Steps 2-3: no project member, and none recorded.
    if (walked.length === 0 && rootUnreadable.length === 0 && Object.keys(recordedTop).length === 0) return { members: [] };
    directOf(walked);
    // Steps 4-5: a declaration of the root that cannot be opened.
    if (rootUnreadable.length > 0) return unreadableJudgement(rootUnreadable, recordedTop, walked.filter((m) => m.parents.includes(-1)), 'the checked key', false);
    // Steps 6-7: does the lock record another family than the root declares?
    const changed = familyChange(walked, recordedTop, false);
    if (changed !== null) {
      return {
        members: changed.unrecorded.map((m) => ({ ...headOf(m, walked), refusal: `"${m.alias}" is a project member the root's lock does not record` })),
        refusal: `${changed.what}: the root's lock records another family than it declares — lock each member at its own root, re-lock the root on dev and merge again`,
      };
    }
    // Steps 8-10: each member in walk order, verified at the checked commit; the answers are this call's.
    const judged: MemberPromotion[] = [];
    for (let i = 0; i < walked.length; i++) {
      const m = walked[i];
      const above = m.parent >= 0 ? judged[m.parent] : undefined;
      // Step 9: what its parent records for it; below a refusing parent it is not judged.
      if (above?.refusal !== undefined) {
        judged.push({ ...headOf(m, walked), refusal: `not judged: skipped by its parent "${walked[m.parent].alias}"'s refusal` });
        continue;
      }
      const recorded = m.projectId === undefined ? undefined : m.parent === -1 ? recordedTop[m.projectId] : above?.members?.[m.projectId];
      // Step 10: verify it, handed its first parent's entry and the root's ladder.
      let answer = this.memberAt(stage, commit, m.node, recorded ?? null, above ?? null, ladder);
      if (m.unreadable.length > 0 && answer.refusal === undefined) answer = refused(answer, unreadableText(m.unreadable, answer.members ?? {}, walked.filter((c) => c.parents.includes(i)), 'its key', false));
      judged.push(answer);
    }
    // Step 11: a member several projects declare was verified once, against every parent's recorded key.
    sharedCheck(walked, judged, recordedTop, 'on dev, merge again');
    // Step 12: the members in walk order, one entry per declaration.
    return { members: entriesOf(walked, judged) };
  }

  /**
   * One project member below a family root, at any depth, verified for
   * `wairon stage check <stage>` at the checked commit: in its parent's own
   * repository under a parent verified there, by its ladder, its lock at the
   * commit and its key there; travelling under a parent verified on its own
   * branches; in a repository of its own (a `../` sibling's, a git source's
   * mirror), by what its own stage holds; a hosted member is refused. Never
   * passes a member it has not read.
   */
  memberAt(stage: string, commit: string, node: ProjectNode, recorded: string | null, parent: MemberPromotion | null, ladder: StageDeclaration[]): MemberPromotion {
    const m = this.placed(node, parent);
    const alias = m.alias;
    const head = headFor(m, parent);
    // Steps 1-2: no key recorded for it.
    if (recorded === null) return { ...head, refusal: `its parent records no release key for "${alias}" (it held no lock or had no usable id when its parent locked, or became a project member since): lock "${alias}" at its own root, re-lock its parent and every project above it on dev, then merge again` };
    const keyed = { ...head, key: recorded };
    // Step 3: a hosted member's stages live on its hosting server.
    if (m.storage === 'hosted') {
      // Step 19.
      return { ...keyed, refusal: `"${alias}" is a hosted member: its stages live on its hosting server, which a local stage check does not read, so it cannot be verified here — promote the family on the hosting server, or declare the member by a \`../\` or git source` };
    }
    // Step 4: where it keeps its stages, classified relative to its parent's repository, its parent's root bound.
    const source = bindAt(parent?.root ?? this.root, () => core.memberSource(alias, stage));
    // Step 5: in its parent's own repository?
    if (source.inParentRepository === true) {
      // Step 6: its parent the root, or verified at the checked commit: verified there as a contained member (steps 11-18).
      if (parent === null || parent.verifiedBy === 'commit') return this.containedAt(m, commit, keyed, ladder);
      // Steps 7-8: under a parent verified on its own branches (or travelling) it travels with that parent.
      return this.travel(node, recorded, parent);
    }
    // Step 9: what its own stage holds now, read-only.
    const version = this.stages.sourceVersion(source);
    // Step 10: verified when that version's key is the recorded one; otherwise refused naming why.
    if (version.key !== undefined && releaseKeyId(version.key) === recorded) return { ...keyed, ...branchesVerified(m, version) };
    return { ...keyed, refusal: ownStageRefusal(alias, stage, recorded, version) };
  }

  /** memberAt steps 11-18: a member in the checked tree, under a parent verified at the commit. */
  private containedAt(m: Placed, commit: string, keyed: MemberPromotion & { key: string }, rootLadder: StageDeclaration[]): MemberPromotion {
    if (m.directory === undefined) return { ...keyed, refusal: `"${m.alias}" cannot be read: ${m.problem ?? 'its root could not be located'}` };
    const directory = m.directory;
    // Step 11: its ladder, read from the checkout (the checked commit).
    const ladder = bindAt(directory, () => stageLadder(core.loadProjectConfig() ?? {}));
    // Steps 12-13: its ladder must map every stage of the root's to the same branch.
    const differences = ladderDifferences(rootLadder, ladder);
    if (differences.length > 0) {
      return { ...keyed, refusal: `"${m.alias}"'s ladder differs from the root's (${differences.join('; ')}): a member in its parent's own repository, contained or \`../\`, moves with the root's merge, so it declares the root's stages on the same branches — align its ladder with the root's` };
    }
    // Step 14: its lock at the checked commit, judged by a gate over its folder.
    const gate = new StageGate(directory);
    const verdict = gate.heldAt(commit);
    // Step 15: the release key its lock records at the commit.
    const key = gate.keysAt([commit])[commit];
    // Steps 16-17: not verified.
    if (!verdict.holds || key === undefined) {
      return { ...keyed, refusal: `the lock of "${m.alias}" does not hold at ${commit} (${verdict.problems.join('; ') || 'no readable lock'}): lock it at its own root on dev and merge again` };
    }
    if (releaseKeyId(key) !== keyed.key) {
      return { ...keyed, refusal: `"${m.alias}"'s release key at ${commit} is ${releaseKeyId(key)}, not the ${keyed.key} its parent records: re-lock its parent and every project above it on dev, merge again` };
    }
    // Step 18: verified, with the members its key records, its root and where (the root's repository, the commit, its folder).
    const folder = gitHistory.pathInRepository(directory).replace(/\/+$/, '');
    return { ...keyed, verified: true, verifiedBy: 'commit', ...membersOf(key), root: directory, repository: this.root, commit, folder };
  }

  /**
   * Where one project member keeps its stages, when anywhere but its own
   * stage store, for a local promotion: travelling on its parent's branches
   * (below a parent verified on its own branches), verified on its own git
   * branches, or refused (a submodule, a member that cannot be read); none for
   * a member outside git, which moves through its own stage store.
   */
  judgeSource(stage: string, node: ProjectNode, recorded: string, parent: MemberPromotion | null): MemberPromotion | null {
    const m = this.placed(node, parent);
    const keyed = { ...headFor(m, parent), key: recorded };
    // Step 1: where it keeps its stages, its parent's root bound.
    const source = bindAt(parent?.root ?? this.root, () => core.memberSource(m.alias, stage));
    // Step 2: in its parent's own repository or pinned commit? Under a git-less root's walk that is only
    // below a parent verified on its own branches (a parent outside git shares no repository).
    if (source.inParentRepository === true) {
      if (parent === null || parent.verified !== true) return null;
      // Steps 3-4: it travels on its parent's branches.
      return this.travel(node, recorded, parent);
    }
    // Step 5: a repository of its own, a mirror, or a problem — else a member outside git (step 8).
    if (source.repository === undefined && source.problem === undefined && m.storage !== 'git') return null;
    // Step 6: what its stage holds now, read-only.
    const version = this.stages.sourceVersion(source);
    // Step 7: verified, never moved, when that version's key is the recorded one; otherwise refused naming why.
    if (version.key !== undefined && releaseKeyId(version.key) === recorded) return { ...keyed, ...branchesVerified(m, version) };
    return { ...keyed, refusal: ownStageRefusal(m.alias, stage, recorded, version) };
  }

  /**
   * One project member in its parent's own repository or pinned commit, below
   * a parent verified on its own git branches (or travelling with one):
   * verified with the release key its lock records at the commit its parent
   * was verified or travelled at, read in that repository at its own folder
   * (its parent's folder joined with the path its parent declares it at).
   */
  travel(node: ProjectNode, recorded: string, parent: MemberPromotion): MemberPromotion {
    const m = this.placed(node, parent);
    const keyed = { ...headFor(m, parent), key: recorded };
    const fix = `lock "${m.alias}" at its own root, re-lock its parent and promote it in its own repository again, re-lock every project above it, then promote from dev (on a stage check: merge again)`;
    // Step 1: where its parent was verified or travelled at, and its own folder there.
    const folder = path.posix.normalize(path.posix.join(parent.folder ?? '', m.declaredPath.replace(/\\/g, '/'))).replace(/\/+$/, '').replace(/^\.$/, '');
    if (parent.repository === undefined || parent.commit === undefined || folder.startsWith('..')) {
      return { ...keyed, refusal: `"${m.alias}" travels with its parent, whose version was not read where it lives, so its lock cannot be read at its parent's commit: ${fix}` };
    }
    // Step 2: the release key its lock records at that commit, read with a gate over that repository and its folder.
    const gate = new StageGate(parent.repository, { prefix: folder === '' ? '' : `${folder}/`, ladder: null, mirror: false, fetched: true });
    const key = gate.keysAt([parent.commit])[parent.commit];
    // Steps 3-4: verified, travelling with its parent, carrying the members its key records.
    if (key !== undefined && releaseKeyId(key) === recorded) {
      return { ...keyed, verified: true, verifiedBy: 'travel', ...membersOf(key), ...(m.directory !== undefined ? { root: m.directory } : {}), repository: parent.repository, commit: parent.commit, folder };
    }
    // Step 5: refused naming why.
    const found = key === undefined ? 'records no release key' : `records the release key ${releaseKeyId(key)}, not the ${recorded} its parent records`;
    return { ...keyed, refusal: `"${m.alias}" travels with its parent, and its lock at its parent's commit ${parent.commit} ${found}: ${fix}` };
  }

  /**
   * When a git-less promotion finds the stage already holding the root's key,
   * each project member below the root, at every depth, whose stage does not
   * hold the release key the held version records for it, as a note naming
   * it with the fix. Never a refusal. Writes nothing but the cache's mirrors.
   */
  drift(run: PromotionRun, promotion: StagePromotion): string[] {
    const stage = run.request.stage;
    const hosted = run.members !== undefined;
    // Steps 1-2: nothing held.
    if (promotion.refusal !== undefined || promotion.held !== true || promotion.version === undefined) return [];
    // Step 3: every project member below the bound root, in walk order (this call's own walk).
    const { members: walked, rootUnreadable } = this.walk();
    const recordedTop = promotion.version.key.members ?? {};
    directOf(walked);
    if (rootUnreadable.length > 0) return [`the root's members are not compared: ${unreadableText(rootUnreadable, recordedTop, walked.filter((m) => m.parents.includes(-1)), 'the held version', hosted)}`];
    const notes: string[] = [];
    /** Each member's key members when it matched; null when its members are not compared. */
    const matched: Array<Record<string, string> | null> = [];
    // Step 4: each project member in walk order.
    for (const m of walked) {
      // Step 5: what its parent's held version records for it; below a parent that drifted, travelled or could not be read, not compared.
      const above = m.parent === -1 ? recordedTop : matched[m.parent];
      if (above === null || above === undefined) {
        matched.push(null);
        continue;
      }
      const recorded = m.projectId !== undefined ? above[m.projectId] : undefined;
      let held: { key?: ReleaseKey; problem?: string };
      // Step 6: the one rule: every contained, `../` and git member asks the core (never on a hosting server).
      if (!stagesPlaced() && m.storage !== 'hosted') {
        // Step 7: where it keeps its stages, its parent's root as this walk opened it bound.
        const parentRoot = m.parent >= 0 ? walked[m.parent].directory ?? this.root : this.root;
        const source = bindAt(parentRoot, () => core.memberSource(m.alias, stage));
        // Step 8: in its parent's own repository it travels with its parent: no note, its members not compared.
        if (source.inParentRepository === true) {
          matched.push(null);
          continue;
        }
        // Steps 9-10: what its stage holds now, read-only.
        const version = this.stages.sourceVersion(source);
        held = version.key !== undefined ? { key: version.key } : { ...(version.problem !== undefined ? { problem: version.problem } : {}) };
      } else if (m.directory === undefined) {
        held = { problem: m.problem ?? 'its root could not be located' };
      } else {
        // Step 11: what its stage store holds, its own root bound.
        try {
          const record = bindAt(m.directory, () => core.stageHolding(stage));
          held = record !== null ? { key: record.holds.key } : {};
        } catch (e) {
          held = { problem: e instanceof Error ? e.message : String(e) };
        }
      }
      // Step 12: a member holding another key than recorded, none, or unreadable is a note.
      if (held.key !== undefined && recorded !== undefined && releaseKeyId(held.key) === recorded) {
        if (m.unreadable.length > 0) {
          notes.push(`"${m.alias}"'s members are not compared: ${unreadableText(m.unreadable, held.key.members ?? {}, walked.filter((c) => c.parents.includes(walked.indexOf(m))), 'its held version', hosted)}`);
          matched.push(null);
          continue;
        }
        matched.push(held.key.members ?? {});
        continue;
      }
      notes.push(driftNote(m.alias, stage, recorded, held));
      matched.push(null);
    }
    // Step 13: the notes in walk order.
    return notes;
  }

  /**
   * One member as its parent declares it: its alias and node, its storage and
   * declared path read from its parent's declaration (the parent entry's root,
   * else the bound root), its project id (its approval entry's, else its
   * node's) and the root it is opened at.
   */
  private placed(node: ProjectNode, parent: MemberPromotion | null, entry?: ProjectApproval | null): Placed {
    const alias = node.mountAlias ?? node.namespace;
    const declared = bindAt(parent?.root ?? this.root, () => declaredMembers(core.loadProjectConfig() ?? {}).find((d) => d.alias === alias));
    const storage = declared?.storage ?? 'contained';
    const directory = node.directory !== '' ? node.directory : undefined;
    const projectId = entry?.projectId ?? node.id;
    return {
      alias, storage,
      declaredPath: storage === 'contained' || storage === 'path' ? declared?.source.path ?? declared?.path ?? '' : '',
      ...(projectId !== undefined ? { projectId } : {}),
      ...(directory !== undefined ? { directory } : { problem: rootProblem(alias, declared) }),
    };
  }

  /**
   * family step 1 (and familyAt's, promote's step 3, drift's step 3): every
   * PROJECT member below the bound root, at every depth, in walk order (a
   * parent before its members), each with the root it is opened at and what
   * each project declares that cannot be opened. Parts and path externals are
   * no members. A local of the caller: nothing is kept on the gate.
   */
  private walk(): Walked {
    const out: FamilyMember[] = [];
    const rootKey = dirKey(this.root);
    // Each member root walked once: a member several projects declare is one entry, judged once, with every parent kept.
    const byDir = new Map<string, number>();
    const visit = (directory: string, parent: number, depth: number): Pick<Walked, 'rootUnreadable' | 'rootForeign'> => {
      const read = bindAt(directory, () => directMembers());
      for (const child of read.members) {
        const key = child.directory !== undefined ? dirKey(child.directory) : undefined;
        const known = key !== undefined ? byDir.get(key) : undefined;
        if (known !== undefined) {
          if (!out[known].parents.includes(parent)) out[known].parents.push(parent);
          continue;
        }
        const index = out.length;
        const member: FamilyMember = { ...child, parent, parents: [parent], depth, deepest: depth, direct: [], unreadable: [], foreign: [] };
        out.push(member);
        if (key !== undefined && key !== rootKey) {
          byDir.set(key, index);
          const own = visit(member.directory!, index, depth + 1);
          member.unreadable = own.rootUnreadable;
          member.foreign = own.rootForeign;
        }
      }
      return { rootUnreadable: read.unreadable, rootForeign: read.foreign };
    };
    const root = visit(this.root, -1, 1);
    const ordered = preOrder(out);
    deepestOf(ordered);
    return { members: ordered, rootUnreadable: root.rootUnreadable, rootForeign: root.rootForeign };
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
        // Steps 4-9: the released design's files at the commit, or why it cannot be read whole.
        const released = this.releasedFiles(commit);
        if ('why' in released) return notCovered(where, reason, released.why);
        // Step 10: read them in one batch.
        const objects = gitHistory.readObjects(this.root, [...new Set(Object.values(released.blobs))]);
        // Step 11: a temporary folder outside the checkout.
        folder = files.makeTempDir(path.join(os.tmpdir(), 'wairon-release-'));
        // Step 12: the released design, written as the commit has it.
        writeReleased(folder, released.blobs, objects);
      }
      // Step 13: the consumers pinning this project at the stage, judged against the release.
      consumers = surfaces.stageConsumers(stage, search ?? [], folder, folder === undefined ? surface : undefined);
    } finally {
      // Step 14: the temporary folder goes, whatever the judgement answered.
      if (folder !== undefined) files.remove(folder);
    }
    // Step 15: the broken ones, and whether the override covers them.
    const brokenConsumers = consumers.filter((c) => c.broken.length > 0);
    const broken = brokenNames(brokenConsumers);
    const overridden = brokenConsumers.length === 0
      || (override !== null && (commit === undefined || brokenConsumers.every((c) => override.consumers.includes(c.project))));
    // Step 16: the impact.
    return { lookedFor: true, searched: where.searched, broken, consumers, overridden, ...reason, note: impactNote(stage, where, consumers, broken) };
  }

  /**
   * impact steps 4-9: the files of the project's own .wai and of each contained
   * part's .wai at the commit, by path relative to the project's root, or why
   * the released design cannot be read whole from this repository. The part
   * list is the commit's own project.yaml and lock (step 5), read before the
   * step-6 branch.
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
    // Step 5: the commit's project.yaml and lock in one batch: its members, and its lock to tell a part from a project.
    const named = [own[`${wai}/project.yaml`], own[`${wai}/lock.json`]].filter((b): b is string => b !== undefined);
    const read = gitHistory.readObjects(this.root, named);
    const config = configOf(read[own[`${wai}/project.yaml`]]);
    const record = lockRecordOf(read[own[`${wai}/lock.json`]], `${wai}/lock.json`);
    for (const member of declaredMembers(config ?? {})) {
      if (member.problem !== undefined || member.storage === 'hosted' || member.as === 'project') continue;
      if (member.storage !== 'contained') {
        // Steps 6-7: a part stored outside the repository cannot be read at a commit.
        const approved = Object.keys(record?.specs ?? {}).some((k) => k.startsWith(`members/${member.alias}/`));
        if (member.as === 'part' || approved) {
          return { why: `the part "${member.alias}" is stored outside the repository, so the release at ${commit} cannot be read whole (the held test's known limit) and cannot be projected` };
        }
        continue;
      }
      const dir = path.posix.normalize((member.path ?? '').replace(/\\/g, '/')).replace(/^\.\/?/, '').replace(/\/+$/, '');
      // Steps 8-9: a contained member's .wai at the commit; a project by its content there is left out.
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
        refs.push(`refs/remotes/origin/${branch}`);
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

/** A walked member's answer head: its alias, project id and its first parent's project id, read from the walk. */
function headOf(m: FamilyMember, walked: FamilyMember[]): MemberPromotion {
  const parentId = m.parent >= 0 ? walked[m.parent]?.projectId : undefined;
  return { alias: m.alias, ...(m.projectId !== undefined ? { projectId: m.projectId } : {}), ...(parentId !== undefined ? { parent: parentId } : {}) };
}

/** A placed member's answer head: its alias, project id and its first parent's project id, read from the parent entry handed in. */
function headFor(m: Placed, parent: MemberPromotion | null): MemberPromotion {
  const parentId = parent?.projectId;
  return { alias: m.alias, ...(m.projectId !== undefined ? { projectId: m.projectId } : {}), ...(parentId !== undefined ? { parent: parentId } : {}) };
}

/** Why a member has no root here: a hosted member read without its hosting server, or a root that could not be located. */
function rootProblem(alias: string, declared: DeclaredMember | undefined): string {
  if (declared?.storage !== 'hosted') return 'its root could not be located';
  const lookup = getHostedLookup();
  return `the hosted member \`${declared.source.hosted ?? alias}\` is ${lookup !== null ? 'unknown or outside this request\'s reach' : 'available only through the hosting server'}`;
}

/** A member verified on its own branches: the members its key records, its root and where (the version's repository, commit and folder). */
function branchesVerified(m: Placed, version: { key?: ReleaseKey; repository?: string; commit?: string; dir?: string }): MemberPromotion {
  return {
    alias: m.alias,
    verified: true,
    verifiedBy: 'branches',
    ...membersOf(version.key!),
    ...(m.directory !== undefined ? { root: m.directory } : {}),
    ...(version.repository !== undefined ? { repository: version.repository } : {}),
    ...(version.commit !== undefined ? { commit: version.commit } : {}),
    ...(version.repository !== undefined ? { folder: (version.dir ?? '').replace(/\/+$/, '') } : {}),
  };
}

/** The bound project's direct project members' ids, as it declares them now (an id-less one named by its alias). */
function directIds(): string[] {
  return directMembers().members.map((c) => c.projectId ?? `(${c.alias}: no project id)`);
}

/** An answer turned into a refusal: it no longer moves and is no longer verified. */
function refused(answer: MemberPromotion, refusal: string): MemberPromotion {
  const { verified: _v, verifiedBy: _b, asked: _a, depth: _d, repository: _r, commit: _c, folder: _f, ...rest } = answer;
  return { ...rest, refusal };
}

/** A member entry without the walk-internal fields (root, repository, folder, asked): no answer to a caller carries a disk path of the walk. */
function withoutWalkFields(entry: MemberPromotion): MemberPromotion {
  const { root: _r, repository: _p, folder: _f, asked: _a, ...rest } = entry;
  return rest;
}

/** An outcome as promote answers it: every member entry's walk-internal fields taken out. */
function answered(outcome: PromotionOutcome): PromotionOutcome {
  return outcome.members !== undefined ? { ...outcome, members: outcome.members.map(withoutWalkFields) } : outcome;
}

/**
 * family step 14 / familyAt step 11: a member several projects declare was
 * judged once, under its first parent; unless refused, it is refused when
 * another of its parents (not refusing itself) records no key for it, or
 * another key than its first parent did.
 */
function sharedCheck(walked: FamilyMember[], judged: MemberPromotion[], recordedTop: Record<string, string>, then: string): void {
  walked.forEach((m, i) => {
    const answer = judged[i];
    if (answer.refusal !== undefined || m.projectId === undefined) return;
    for (const p of m.parents.slice(1)) {
      if (p >= 0 && judged[p].refusal !== undefined) continue;
      const expected = p === -1 ? recordedTop[m.projectId] : judged[p].members?.[m.projectId];
      if (expected === answer.key) continue;
      const other = p === -1 ? 'the root' : `"${walked[p].alias}"`;
      const fix = `lock "${m.alias}" at its own root, re-lock every project declaring it and every project above them ${then}`;
      judged[i] = refused(answer, expected === undefined
        ? `${other}, which also declares "${m.alias}", records no release key for it: ${fix}`
        : `the projects declaring "${m.alias}" record different release keys for it (${other} records ${expected}, its first parent ${answer.key ?? '(none)'}): ${fix}`);
      return;
    }
  });
}

/** The entries of a judged walk, in walk order: each member, then an entry per declaration it makes that cannot be opened. */
function entriesOf(walked: FamilyMember[], judged: MemberPromotion[]): MemberPromotion[] {
  const out: MemberPromotion[] = [];
  walked.forEach((m, i) => {
    out.push(judged[i]);
    for (const u of m.unreadable) out.push({ alias: u.alias, ...(m.projectId !== undefined ? { parent: m.projectId } : {}), refusal: u.reason });
  });
  return out;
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

/**
 * Run with a project's own root bound, the caller's binding restored after:
 * on a hosted request a member root is read with its own root as ceiling and
 * the request's record lookup kept; locally the root alone. The bound root
 * itself runs unchanged.
 */
function bindAt<T>(directory: string, fn: () => T): T {
  if (dirKey(directory) === dirKey(getProjectRoot())) return fn();
  const lookup = getHostedLookup();
  if (lookup === null) return runWithProjectRoot(directory, fn);
  return runWithProjectBinding(directory, { topRoot: directory, parentReach: true, narrowed: true, hostedLookup: lookup }, fn);
}

/** A folder as a comparison key: resolved, and case-folded on Windows. */
function dirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** What the bound project declares: its direct PROJECT members, the declarations it cannot open, and its git-source and `../` members and parts. */
interface DirectRead {
  members: Array<Pick<FamilyMember, 'alias' | 'directory' | 'problem' | 'storage' | 'node' | 'projectId'>>;
  unreadable: Unreadable[];
  foreign: string[];
}

/**
 * The bound project's direct PROJECT members, in declaration order: a
 * contained or `../` member as its graph node, a git or hosted member as its
 * referenced member (its root the fetch cache's, or the hosted record's).
 * Parts and path externals are none. With them, every declaration it makes
 * that cannot be opened, read from its graph (ProjectFamily.problems of kind
 * member-absent, part-unavailable or member-refused, its unavailable parts,
 * its referenced members carrying a problem), and the aliases of its
 * git-source and `../` members and parts.
 */
function directMembers(): DirectRead {
  const family = core.projectFamily();
  const self = family.nodes.find((n) => n.namespace === '');
  const config = core.loadProjectConfig() ?? {};
  const declared = declaredMembers(config);
  const unreadable = unreadableOf(family, self, declared.filter((d) => d.storage === 'hosted').map((d) => d.alias));
  const skipped = new Set(unreadable.map((u) => u.alias));
  const parts = new Set((self?.parts ?? []).map((p) => p.alias));
  const members: DirectRead['members'] = [];
  for (const d of declared) {
    if (d.problem !== undefined || parts.has(d.alias) || skipped.has(d.alias)) continue;
    const node = family.nodes.find((n) => n.parent === '' && n.mountAlias === d.alias && n.pathExternal !== true);
    if (node !== undefined) {
      members.push({ alias: d.alias, directory: node.directory, storage: d.storage, node, ...(node.id !== undefined ? { projectId: node.id } : {}) });
      continue;
    }
    const referenced = self?.externals.find((e) => e.role === 'member' && e.alias === d.alias);
    if (referenced === undefined) continue;
    members.push(referencedMember(d.alias, d.storage, referenced));
  }
  const foreign = declared.filter((d) => d.storage === 'git' || d.storage === 'path').map((d) => d.alias);
  return { members, unreadable, foreign };
}

/** A referenced project member (git or hosted) as a walked member: its root the fetch cache's or the hosted record's, its project id read there. */
function referencedMember(alias: string, storage: MemberStorage, referenced: ProjectNode['externals'][number]): DirectRead['members'][number] {
  let directory = referenced.directory;
  let problem = referenced.problem;
  if (referenced.sourceKind === 'hosted') {
    const lookup = getHostedLookup();
    const root = lookup !== null && referenced.hosted !== undefined ? lookup(referenced.hosted) : null;
    if (root !== null) directory = path.resolve(root);
    else problem = `the hosted member \`${referenced.hosted ?? alias}\` is ${lookup !== null ? 'unknown or outside this request\'s reach' : 'available only through the hosting server'}`;
  }
  // Its project id read at its root; a member with no root here (a hosted record locally) by the id its declaration names.
  const projectId = directory !== undefined ? bindAt(directory, () => {
    const config = core.loadProjectConfig();
    return config ? effectiveProjectId(config) ?? undefined : undefined;
  }) : referenced.project;
  const made: ProjectNode = {
    namespace: alias, idSource: 'none', hasSystem: false, directory: directory ?? '', parent: '', mountAlias: alias,
    members: [], aliases: new Map(), externals: [], imports: [], parts: [],
    ...(projectId !== undefined ? { id: projectId } : {}),
  };
  return {
    alias, storage, node: made,
    ...(directory !== undefined ? { directory } : {}),
    ...(problem !== undefined && directory === undefined ? { problem } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  };
}

/**
 * The bound project's member declarations that cannot be opened, each with
 * why: absent from this checkout, an unavailable part or member, refused or
 * skipped by the loader, or a referenced member carrying a problem. A hosted
 * member read without its hosting server is no such declaration: the check
 * and the promotion refuse it for what it is.
 */
function unreadableOf(family: ProjectFamily, self: ProjectNode | undefined, hosted: string[]): Unreadable[] {
  const out = new Map<string, string>();
  for (const p of family.problems) {
    if (p.id === undefined || !p.projects.includes('') || out.has(p.id)) continue;
    if (p.kind === 'member-absent') out.set(p.id, `"${p.id}" is not present in this checkout (${p.detail}): check out the whole tree`);
    else if (p.kind === 'part-unavailable') out.set(p.id, `"${p.id}" cannot be read: ${p.detail}`);
    else if (p.kind === 'member-refused') out.set(p.id, `"${p.id}" is refused by the loader${p.loaderCode !== undefined ? ` (${p.loaderCode})` : ''}: ${p.detail}`);
  }
  for (const part of self?.parts ?? []) {
    if (part.availability === 'unavailable' && !out.has(part.alias)) out.set(part.alias, `"${part.alias}" cannot be read: ${part.reason ?? 'its folder cannot be read'}`);
  }
  for (const e of self?.externals ?? []) {
    if (e.role !== 'member' || e.problem === undefined || e.directory !== undefined || hosted.includes(e.alias) || out.has(e.alias)) continue;
    out.set(e.alias, `"${e.alias}" cannot be read: ${e.problem}`);
  }
  return [...out].map(([alias, reason]) => ({ alias, reason }));
}

/** promote step 4: the git-source and `../` members and parts the family declares at every depth, by alias. */
function foreignOf(walked: Walked): string[] {
  return [...new Set([...walked.rootForeign, ...walked.members.flatMap((m) => m.foreign)])];
}

/** Each walked member's direct project members' ids (the ones it declares now). */
function directOf(walked: FamilyMember[]): void {
  walked.forEach((m, i) => {
    m.direct = walked.filter((c) => c.parents.includes(i)).map((c) => c.projectId ?? `(${c.alias}: no project id)`);
  });
}

/** The members in walk order: a parent before its members (pre-order), parents re-indexed into the ordered list. */
function preOrder(out: FamilyMember[]): FamilyMember[] {
  const ordered: FamilyMember[] = [];
  const place = (parent: number): void => {
    for (let i = 0; i < out.length; i++) {
      if (out[i].parent !== parent) continue;
      ordered.push(out[i]);
      place(i);
    }
  };
  place(-1);
  const at = new Map(out.map((m, i) => [i, ordered.indexOf(m)] as const));
  for (const m of ordered) {
    if (m.parent >= 0) m.parent = at.get(m.parent)!;
    m.parents = m.parents.map((p) => (p >= 0 ? at.get(p)! : p));
  }
  return ordered;
}

/** Each member's deepest occurrence: one more than its deepest parent's (the root at 0), so a shared member is written before every project declaring it. */
function deepestOf(ordered: FamilyMember[]): void {
  for (let pass = 0; pass < ordered.length; pass++) {
    let moved = false;
    for (const m of ordered) {
      const deepest = 1 + Math.max(...m.parents.map((p) => (p === -1 ? 0 : ordered[p].deepest)));
      if (deepest > m.deepest) {
        m.deepest = deepest;
        moved = true;
      }
    }
    if (!moved) return;
  }
}

/**
 * Project ids no declaration stands for, as a refusal names them: listed
 * locally; on a hosted request (the run names its authorized members)
 * counted, never named, by the hosted naming rule.
 */
function idsPhrase(ids: string[], hosted: boolean): string {
  if (hosted) return `${ids.length} member project(s) you cannot read`;
  return `${ids.length === 1 ? 'project id' : 'project ids'} ${ids.map((id) => `"${id}"`).join(', ')}`;
}

/** A project's family refused as members unreadable: what cannot be opened, and the recorded ids its readable members do not account for. */
function unreadableText(unreadable: Unreadable[], recorded: Record<string, string>, readable: FamilyMember[], whose: string, hosted: boolean): string {
  const accounted = new Set(readable.map((m) => m.projectId).filter((id): id is string => id !== undefined));
  const unaccounted = Object.keys(recorded).filter((id) => !accounted.has(id));
  const what = unreadable.map((u) => `"${u.alias}"`).join(', ');
  return `members unreadable: ${unreadable.length === 1 ? 'the declaration' : 'the declarations'} ${what} cannot be opened, so its family cannot be judged${unaccounted.length > 0 ? `; ${whose} also records ${idsPhrase(unaccounted, hosted)}, which no readable member accounts for` : ''} — check out the whole tree, or fix each declaration named`;
}

/** family steps 7-8 / familyAt steps 4-5: the root's family refused as members unreadable, one entry per declaration that cannot be opened. */
function unreadableJudgement(unreadable: Unreadable[], recorded: Record<string, string>, readable: FamilyMember[], whose: string, hosted: boolean): FamilyJudgement {
  return {
    members: unreadable.map((u) => ({ alias: u.alias, refusal: u.reason })),
    refusal: `the root's ${unreadableText(unreadable, recorded, readable, whose, hosted)}`,
  };
}

/** family steps 9-10 / familyAt steps 6-7: whether the recorded direct members differ from the declared ones — the declared not recorded, and the words naming the recorded no longer declared. */
function familyChange(walked: FamilyMember[], recorded: Record<string, string>, hosted: boolean): { unrecorded: FamilyMember[]; what: string } | null {
  const direct = walked.filter((m) => m.parents.includes(-1));
  const unrecorded = direct.filter((m) => m.projectId === undefined || recorded[m.projectId] === undefined);
  const gone = Object.keys(recorded).filter((id) => !direct.some((m) => m.projectId === id));
  if (unrecorded.length === 0 && gone.length === 0) return null;
  const words = [
    ...(unrecorded.length > 0 ? [`${unrecorded.map((m) => `"${m.alias}"`).join(', ')} ${unrecorded.length === 1 ? 'is a project member' : 'are project members'} it does not record`] : []),
    ...(gone.length > 0 ? [`it records ${idsPhrase(gone, hosted)}, no longer ${gone.length === 1 ? 'a project member' : 'project members'} of the root`] : []),
  ];
  return { unrecorded, what: `the root's family changed: ${words.join('; ')}` };
}

/** member step 8 / memberAt step 9: why a member on its own stages is not verified, naming the fix. */
function ownStageRefusal(alias: string, stage: string, recorded: string, version: { key?: ReleaseKey; commit?: string; number?: number; problem?: string }): string {
  if (version.key !== undefined) {
    return `promote "${alias}" in its own repository first: its stage ${stage} holds another version (${version.commit ?? version.number ?? '?'}, release key ${releaseKeyId(version.key)}), not the release key ${recorded} its parent records`;
  }
  return `"${alias}" cannot be verified at its stage ${stage}: ${version.problem ?? 'its stage holds no version'} — promote "${alias}" in its own repository first; nothing is assumed of a member that was not read`;
}

/**
 * member steps 20-21: why the member's dry run moves nothing it may, or null
 * (direct: the project ids it declares now). On a hosted request (authorized:
 * the run's authorized members) a recorded id neither declared now nor
 * authorized is counted, never named, by the hosted naming rule.
 */
function moveRefusal(alias: string, planned: StagePromotion, recorded: string, where: 'revert' | 'dev' | 'below', below: string | undefined, direct: string[], authorized?: string[]): string | null {
  if (planned.refusal !== undefined) return `"${alias}": ${planned.refusal}`;
  const version = planned.version;
  if (version === undefined || releaseKeyId(version.key) !== recorded) {
    return where === 'below'
      ? `"${alias}"'s ${below ?? 'stage below'} holds another version than its parent recorded: promote it there first`
      : `"${alias}"'s version carries another release key than its parent recorded: ${relockFix(alias)}`;
  }
  const recordedMembers = Object.keys(version.key.members ?? {}).sort();
  const declared = [...direct].sort();
  if (recordedMembers.join('\n') === declared.join('\n')) return null;
  const fix = where === 'dev'
    ? `its lock records another family than it now declares: lock each of its members at its own root, lock "${alias}", re-lock its parent and every project above it, then promote from dev`
    : `the family changed since version ${version.number} (it keeps the family it was released with): promote from dev`;
  const nameable = authorized === undefined ? null : new Set([...authorized, ...direct]);
  const named = nameable === null ? recordedMembers : recordedMembers.filter((id) => nameable.has(id));
  const counted = recordedMembers.filter((id) => !named.includes(id));
  const recordedText = [...named, ...(counted.length > 0 ? [idsPhrase(counted, true)] : [])].join(', ') || 'none';
  return `"${alias}"'s version records other project members (${recordedText}) than it now declares (${declared.join(', ') || 'none'}): ${fix}`;
}

/** write step 16: the refusal naming the project whose write failed, and every record that could not be put back. */
function writeFailed(stage: string, name: string, e: unknown, unrestored: string[]): string {
  const why = e instanceof Error ? e.message : String(e);
  const putBackText = unrestored.length === 0
    ? 'Every stage record the promotion had moved was put back, so nothing is released (the versions written stay in their folders, held by no stage)'
    : `The stage records it had moved were put back except ${unrestored.join('; ')}: ${unrestored.length === 1 ? 'that stage record' : 'those stage records'} may still hold the new version — check ${stage} there and put it back by hand (the versions written stay in their folders)`;
  return `the write of ${name} failed: ${why}. ${putBackText}`;
}

/** memberAt steps 11-12: each stage of the root's ladder the member lacks or maps to another branch. */
function ladderDifferences(root: readonly StageDeclaration[], member: readonly StageDeclaration[]): string[] {
  const out: string[] = [];
  for (const s of root) {
    const own = member.find((m) => m.name === s.name);
    if (own === undefined) out.push(`it has no stage "${s.name}"`);
    else if (own.branch !== s.branch) out.push(`its stage "${s.name}" is on ${own.branch ?? 'no branch'}, the root's on ${s.branch ?? 'no branch'}`);
  }
  return out;
}

/** drift step 12: the note for a member whose stage does not hold the key its parent's held version records for it. */
function driftNote(alias: string, stage: string, recorded: string | undefined, held: { key?: ReleaseKey; problem?: string }): string {
  const found = held.problem !== undefined
    ? `its stage ${stage} could not be read (${held.problem})`
    : held.key !== undefined ? `its stage ${stage} holds the release key ${releaseKeyId(held.key)}` : `its stage ${stage} holds no version`;
  const want = recorded !== undefined ? `the release key ${recorded}` : 'a release key';
  return `"${alias}": ${found}, not ${want} the held version records for it — it promoted alone since, ahead of its root, or could not be read; to release them together, re-lock the root over the members as they are and promote from dev`;
}

/**
 * promote step 18: the refusal naming the root's family refusal and each
 * refusing member with its fix. On a hosted request (authorized: the run's
 * authorized members) an entry for a member outside them — a project id the
 * set lacks — is left out of the text and counted, never named; an entry with
 * no project id (a declaration that cannot be opened, an id-less member) is
 * the caller's own declaration and stays named by its alias.
 */
function memberRefusal(familyRefusal: string | undefined, refusing: MemberPromotion[], authorized: string[] | undefined): string {
  const allowed = authorized !== undefined ? new Set(authorized) : null;
  const shown = allowed === null ? refusing : refusing.filter((m) => m.projectId === undefined || allowed.has(m.projectId));
  const hidden = refusing.length - shown.length;
  const parts = [
    ...(familyRefusal !== undefined ? [familyRefusal] : []),
    ...shown.map((m) => `"${m.alias}": ${m.refusal}`),
    ...(hidden > 0 ? [`and ${hidden} member project(s) not authorized`] : []),
  ];
  return `a project member refuses, so nothing is promoted and no member moves: ${parts.join('; ')}`;
}

/** The lock chain a member's missing or moved key is fixed by. */
function relockFix(alias: string): string {
  return `lock "${alias}" at its own root, re-lock its parent and every project above it (\`wairon lock\`) and promote from dev`;
}

/** member steps 1-2 (and a contained member below a verified parent): its parent's version records no key for it. */
function noKeyRefusal(alias: string): string {
  return `the version of its parent records no release key for "${alias}" (it held no lock or had no usable id when its parent locked, or became a project member since): ${relockFix(alias)}`;
}

/** family step 8: the family-changed refusal, its fix by where the version comes from. */
function familyChanged(fromDev: boolean, version: number | undefined, what: string): string {
  if (fromDev) return `${what}: the root's lock records another family than it now declares — lock each member at its own root, re-lock the root, then promote from dev`;
  return `${what}: the family changed since ${version !== undefined ? `version ${version}` : 'the version moved up'} (it keeps the family it was released with) — promote from dev`;
}

/** The request's reason as the override (no consumers named), or none. */
function overrideOf(reason: string | undefined): StageOverride | null {
  return reason !== undefined ? { reason, consumers: [] } : null;
}

/** The members of a release key, onto a member's answer. */
function membersOf(key: ReleaseKey): Pick<MemberPromotion, 'members'> {
  return key.members !== undefined ? { members: { ...key.members } } : {};
}

/**
 * member steps 12-13: why a member's dev is not releasable, or null: its
 * entry not approved or changed since, its own key no longer the recorded
 * one, an unratified lock under a human approver, an input debt, or a path
 * external reading dev live.
 */
function memberNotReleasable(entry: ProjectApproval | null, record: LockRecord | null, recorded: string, requireHuman: boolean, live: string[]): string | null {
  if (entry === null || entry.state === 'never') return 'it holds no approved design';
  if (entry.state !== 'approved') return `its design changed since its approval${entry.owed !== undefined ? ` (${entry.owed})` : ''}`;
  if (entry.releaseKey !== recorded) return `its release key ${entry.releaseKey ?? '(none)'} is not the ${recorded} its parent's version records (it re-locked or its inputs moved since its parent locked)`;
  if (requireHuman && record !== null && !lockRatified(record)) return 'its lock is an agent\'s and is not ratified under a human approver';
  if (entry.inputs.length > 0) return entry.inputs.map((d) => d.sentence).join('; ');
  if (live.length > 0) return `a path external reads dev live: ${live.join(', ')}`;
  return null;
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
