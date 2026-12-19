import * as os from 'os';
import * as path from 'path';
import { files, gitHead, gitHistory } from '../io/index.js';
import * as core from '../core/adapters/validator-core.js';
import * as surfaces from '../core/adapters/validator-surfaces.js';
import { projectApprovals } from '../core/family-validation.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import { lockRatified, parseLockRecord, type LockRecord, type ProjectApproval } from '../models/lock.js';
import { ProjectConfigSchema, declaredMembers, isPart, liveExternals, stageBelow, stageLadder, type MemberStorage, type ProjectConfig, type StageDeclaration } from '../models/project.js';
import type { ProjectNode } from '../models/project-family.js';
import type { SurfaceSnapshot } from '../models/specs.js';
import {
  StageOverrideSchema, releaseKeyId,
  type MemberPromotion, type PromotionOutcome, type PromotionRequest, type PromotionRun, type ReleaseKey, type StageConsumerImpact, type StageOverride, type StagePromotion, type StageRecord,
} from '../models/stages.js';
import { getHostedLookup, getHostedRecordListing, getProjectRoot, runWithProjectBinding, runWithProjectRoot, stagesPlaced } from '../utils/fs.js';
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

/** One project member of the family the promotion walks. */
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
  /** 1 for a direct member of the root. */
  depth: number;
  /** Its node (a graph node, or one made for a referenced member). */
  node: ProjectNode;
  /** The project ids of its own direct project members. */
  direct: string[];
}

/** One moving project's write, as its dry run took it. */
interface MemberMove {
  directory: string;
  request: PromotionRequest;
  depth: number;
  name: string;
}

/** The promotion gate of one run: the check and the impact step. Build one per run; its memo is dropped with it. */
export class PromotionGate {
  private readonly root: string;
  private readonly stages: StageGate;
  private prefixMemo: string | undefined;
  private readonly histories = new Map<string, string[]>();
  /** This run's family walk: each member by its node, and the walk in order. */
  private readonly walkedBy = new Map<ProjectNode, FamilyMember>();
  private walkedList: FamilyMember[] = [];
  /** Each moving member's write: its root, the request its dry run took, its depth. */
  private readonly moves = new WeakMap<MemberPromotion, MemberMove>();
  /** The root's request as its dry run took it (dev's snapshot on it), for the write. */
  private rootAsked: PromotionRequest | undefined;
  /** The root's configuration as promote read it (step 1), for the family's wording of where its version comes from. */
  private rootConfig: Partial<ProjectConfig> | undefined;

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
    // Step 1: the ladder, the externals and the members.
    const config = core.loadProjectConfig() ?? {};
    this.rootConfig = config;
    // Step 2: a parent declaring this root as a member inside its own root (the walk up the folders).
    const parent = core.resolveChainingParent();
    // Steps 3-4: a contained member promotes only with its root.
    if (parent !== null) {
      return {
        stage,
        refusal: `this project is the contained member "${parent.alias}" of the project at ${parent.parentRoot}: a contained member promotes only with its root — promote the root (a \`../\`, git or hosted member may promote alone)`,
      };
    }
    let asked: PromotionRequest = request;
    // Step 5: a new version from dev?
    if (stageBelow(config, stage)?.name === 'dev' && request.version === undefined) {
      // Step 6: the bound project's own approval entry.
      const own = projectApprovals(0).find((a) => a.key === '');
      // Step 7: its lock record: whether a human locked the design it approves.
      const record = core.readLockRecord();
      // Steps 8-9: dev's design must be releasable.
      const notReleasable = notReleasableWhy(own, record, run.requireHuman);
      if (notReleasable !== null) return { stage, refusal: `dev's design is not releasable: ${notReleasable}` };
      // Steps 10-11: a release pins everything it consumes.
      const live = liveExternals(config);
      if (live.length > 0) return { stage, refusal: liveRefusal(live) };
      // Step 12: dev's surface snapshot at project audience, which the new version releases.
      asked = { ...request, surface: surfaces.exportSurface('project', 'native').snapshot as PromotionRequest['surface'] };
    }
    // Step 13: the stage store's answer as a dry run.
    const planned = core.promoteStage(asked, true);
    // Steps 14-15: refused, or the stage already holds the key — nothing more to do (the family is not judged again).
    if (planned.refusal !== undefined || planned.held === true || planned.version === undefined) {
      return { stage, promotion: planned, ...(planned.refusal !== undefined ? { refusal: planned.refusal } : {}) };
    }
    // Step 16: the family below the root, matched by the key the version releases.
    const members = this.family(run, planned.version.key);
    const withMembers = members.length > 0 ? { members } : {};
    // Steps 17-18: any member refusing refuses the whole promotion, writing nothing.
    const refusing = members.filter((m) => m.refusal !== undefined);
    if (refusing.length > 0) {
      return { stage, promotion: planned, ...withMembers, refusal: memberRefusal(refusing) };
    }
    // Step 19: the consumer impact of the version's key, the request's reason as the override.
    const impact = this.impact(stage, planned.version.key, overrideOf(request.reason), run.search, undefined, planned.version.surface);
    // Steps 20-21: broken consumers no override covers, the root's or a moving member's, refuse it.
    const uncovered = [
      ...(impact.overridden ? [] : [brokenRefusal(impact)]),
      ...members.filter((m) => m.impact !== undefined && !m.impact.overridden).map((m) => `"${m.alias}": ${brokenRefusal(m.impact!)}`),
    ];
    if (uncovered.length > 0) return { stage, promotion: planned, impact, ...withMembers, refusal: uncovered.join('; ') };
    // Steps 22-23: answer only — asked for, or an agent's promotion under a human approver.
    const only = answeredOnly(run);
    if (only !== null) return { stage, promotion: planned, impact, ...withMembers, answeredOnly: only };
    // Step 24: write the family, all or none.
    this.rootAsked = asked;
    const written = this.write(run, { stage, promotion: planned, impact, ...withMembers });
    // Step 25: the written outcome (its refusal when a write failed and the family was put back).
    return written;
  }

  /**
   * A family root's PROJECT members at every depth judged for one promotion,
   * in walk order (a parent before its members), each matched by the release
   * key its parent's version records for its project id. Refusing entries
   * instead when a hosted request's authorized members differ from the
   * family, or when the root's version records another set of direct project
   * members than the root now declares. Writes nothing.
   */
  family(run: PromotionRun, key: ReleaseKey): MemberPromotion[] {
    const stage = run.request.stage;
    // Step 1: every project member below the bound root, at every depth, in walk order.
    const walked = this.walk();
    const recordedTop = key.members ?? {};
    // Steps 2-3: no project member, and none recorded.
    if (walked.length === 0 && Object.keys(recordedTop).length === 0) return [];
    // Step 4: every member's own approval entry at its own root.
    const entries = walked.map((m) => (m.directory !== undefined ? bindAt(m.directory, () => projectApprovals(0).find((a) => a.key === '') ?? null) : null));
    walked.forEach((m, i) => {
      const id = entries[i]?.projectId ?? m.node.id;
      if (id !== undefined) m.projectId = id;
    });
    walked.forEach((m, i) => {
      m.direct = walked.filter((c) => c.parents.includes(i)).map((c) => c.projectId ?? `(${c.alias}: no project id)`);
    });
    const head = (m: FamilyMember): Pick<MemberPromotion, 'alias' | 'projectId' | 'parent'> => ({
      alias: m.alias,
      ...(m.projectId !== undefined ? { projectId: m.projectId } : {}),
      ...(m.parent >= 0 && walked[m.parent].projectId !== undefined ? { parent: walked[m.parent].projectId } : {}),
    });
    // On a hosting server (a request's record lookup bound), a git-source or `../` member is never read nor moved:
    // refused for what it is, before it would read as a family that changed since it was authorized.
    if (getHostedLookup() !== null) {
      const unhostable: MemberPromotion[] = walked.filter((m) => m.storage === 'git' || m.storage === 'path').map((m) => ({
        ...head(m),
        refusal: `"${m.alias}" is a ${m.storage === 'git' ? 'git-source' : '`../`'} project member, which a hosting server can neither read nor move (a hosted family promotes its contained and \`hosted:\` members only): promote it where it lives, or declare it as a hosted record (\`hosted:<record id>\`)`,
      }));
      if (unhostable.length > 0) return unhostable;
    }
    // Steps 5-6: not the family the caller authorized (a hosted request).
    if (run.members !== undefined) {
      const authorized = new Set(run.members);
      const present = new Set(walked.map((m) => m.projectId).filter((id): id is string => id !== undefined));
      const differ: MemberPromotion[] = [
        ...walked.filter((m) => m.projectId === undefined || !authorized.has(m.projectId)).map((m) => ({
          ...head(m),
          refusal: `"${m.alias}" is a project member this promotion would move, which the caller was neither authorized for nor holds the tree write lock of: the family changed since the promotion was authorized — ask again`,
        })),
        ...[...authorized].filter((id) => !present.has(id)).map((id) => ({
          alias: id,
          projectId: id,
          refusal: `"${id}" was authorized for this promotion but is no longer a project member of the family: the family changed since the promotion was authorized — ask again`,
        })),
      ];
      if (differ.length > 0) return differ;
    }
    // Steps 7-8: did the root's family change since its version?
    const fromDev = run.request.version === undefined && stageBelow(this.rootConfig ?? {}, stage)?.name === 'dev';
    const direct = walked.filter((m) => m.parents.includes(-1));
    const changed: MemberPromotion[] = [
      ...direct.filter((m) => m.projectId === undefined || recordedTop[m.projectId] === undefined).map((m) => ({
        ...head(m),
        refusal: familyChanged(fromDev, run.request.version, `"${m.alias}" is a project member the version does not record`),
      })),
      ...Object.keys(recordedTop).filter((id) => !direct.some((m) => m.projectId === id)).map((id) => ({
        alias: id,
        projectId: id,
        refusal: familyChanged(fromDev, run.request.version, `the version records "${id}", which is no longer a project member of the root`),
      })),
    ];
    if (changed.length > 0) return changed;
    // Steps 9-11: each member in walk order, a parent before its members.
    const answers: MemberPromotion[] = [];
    for (let i = 0; i < walked.length; i++) {
      const m = walked[i];
      const above = m.parent >= 0 ? answers[m.parent] : undefined;
      // Step 10: what its parent's version records for it.
      if (above?.refusal !== undefined) {
        answers.push({ ...head(m), refusal: `not judged: its parent "${above.alias}" refuses` });
        continue;
      }
      if (above?.verified === true && m.storage === 'contained') {
        // A contained member travels on its verified parent's branches — only with a key its parent's held version records for it.
        const travelled = m.projectId !== undefined ? above.members?.[m.projectId] : undefined;
        answers.push(travelled !== undefined ? { ...head(m), key: travelled, verified: true } : { ...head(m), refusal: noKeyRefusal(m.alias) });
        continue;
      }
      const recorded = m.projectId === undefined ? undefined : m.parent === -1 ? recordedTop[m.projectId] : above?.members?.[m.projectId];
      // Step 11: judge it.
      answers.push(this.member(run, m.node, entries[i], recorded ?? null));
    }
    // A member several projects declare was judged once, under its first parent: every other parent's version must record the same key.
    walked.forEach((m, i) => {
      const answer = answers[i];
      if (answer.refusal !== undefined || m.projectId === undefined) return;
      for (const p of m.parents.slice(1)) {
        if (p >= 0 && answers[p].refusal !== undefined) continue;
        const expected = p === -1 ? recordedTop[m.projectId] : answers[p].members?.[m.projectId];
        if (expected === answer.key) continue;
        const other = p === -1 ? 'the root' : `"${walked[p].alias}"`;
        answers[i] = {
          ...answer,
          refusal: expected === undefined
            ? `the version of ${other}, which also declares "${m.alias}", records no release key for it: lock "${m.alias}" at its own root, re-lock every project declaring it and every project above them (\`wairon lock\`) and promote from dev`
            : `the versions of the projects declaring "${m.alias}" record different release keys for it (${other} records ${expected}, its first parent ${answer.key ?? '(none)'}): lock "${m.alias}" at its own root, re-lock every project declaring it and every project above them (\`wairon lock\`) and promote from dev`,
        };
        this.moves.delete(answer);
        return;
      }
    });
    // Step 12: the members in walk order.
    return answers;
  }

  /**
   * One project member below a family root, at any depth, judged for the
   * root's promotion with its own root bound: refused, left as it is, verified
   * on its own git branches, or its stage store's dry run of the move with
   * the consumer impact of its key. Writes nothing.
   */
  member(run: PromotionRun, node: ProjectNode, entry: ProjectApproval | null, recorded: string | null): MemberPromotion {
    const stage = run.request.stage;
    const m = this.walkedBy.get(node) ?? { alias: node.mountAlias ?? node.namespace, node, storage: 'contained' as MemberStorage, parent: -1, parents: [-1], depth: 1, direct: [], ...(node.id !== undefined ? { projectId: node.id } : {}) };
    const alias = m.alias;
    const parentId = m.parent >= 0 ? this.walkedList[m.parent]?.projectId : undefined;
    const head: MemberPromotion = { alias, ...(m.projectId !== undefined ? { projectId: m.projectId } : {}), ...(parentId !== undefined ? { parent: parentId } : {}) };
    const relock = relockFix(alias);
    // Steps 1-2: no key recorded for it.
    if (recorded === null) return { ...head, refusal: noKeyRefusal(alias) };
    const keyed: MemberPromotion = { ...head, key: recorded };
    if (m.directory === undefined) return { ...keyed, refusal: `"${alias}" cannot be read: ${m.problem ?? 'its root could not be located'}` };
    // Step 3: the member's own root bound for the calls below; the caller's binding restored after.
    return bindAt(m.directory, () => {
      // Step 4: its configuration.
      const config = core.loadProjectConfig() ?? {};
      const ladder = stageLadder(config);
      // Steps 5-6: no such stage.
      if (!ladder.some((s) => s.name === stage)) {
        return { ...keyed, refusal: `"${alias}" has no stage ${stage} (its stages are ${ladder.map((s) => s.name).join(', ')}): a member declares every stage its root promotes through` };
      }
      // Step 7: a git-source member is never moved (its root is the fetch cache's read-only mirror) and its
      // branches are not read by this promotion, whatever its ladder: it cannot be verified yet, so it refuses.
      if (m.storage === 'git') {
        return { ...keyed, refusal: `"${alias}" is a git-source member: its stages live in its own repository, which this promotion does not read (the fetch cache's mirror is not reached from the promotion gate) and never moves, so it cannot verify that its stage ${stage} holds the recorded release: promote "${alias}" in its own repository first; its root's promotion refuses until it can verify it` };
      }
      // Are its stages git branches of its own repository?
      if (m.storage === 'path' && !stagesPlaced() && ladder.every((s) => s.branch !== undefined)) {
        // Step 8: what each of its stages holds, read-only and offline.
        const holding = new StageGate(m.directory!).versions(false).find((h) => h.stage === stage);
        const held = holding?.versions.find((v) => v.version === holding.holds && v.passes);
        // Step 9: verified when its stage holds the recorded key; otherwise refused.
        if (held !== undefined && releaseKeyId(held.key) === recorded) {
          return { ...keyed, verified: true, ...(held.key.members !== undefined ? { members: { ...held.key.members } } : {}) };
        }
        const why = held !== undefined
          ? `its stage ${stage} holds another version (${held.version}, release key ${releaseKeyId(held.key)})`
          : holding !== undefined && holding.problems.length > 0 ? `its stage ${stage} could not be read (${holding.problems.join('; ')})` : `its stage ${stage} holds no version`;
        return { ...keyed, refusal: `promote "${alias}" in its own repository first: ${why}, not the release key ${recorded} its parent's version records` };
      }
      const { surface: _s, version: _v, ...base } = run.request;
      let asked: PromotionRequest = base;
      const below = stageBelow(config, stage);
      // Step 10: where its version comes from.
      const where: 'revert' | 'dev' | 'below' = run.request.version !== undefined ? 'revert' : below?.name === 'dev' ? 'dev' : 'below';
      if (where === 'dev') {
        // Step 11: its lock record.
        const record = core.readLockRecord();
        // Steps 12-13: not releasable.
        const why = memberNotReleasable(entry, record, recorded, run.requireHuman, liveExternals(config));
        if (why !== null) {
          return { ...keyed, refusal: `"${alias}" is not releasable: ${why} — lock "${alias}" at its own root (a human ratifies an agent's lock; \`wairon externals pin\`, \`wairon pack sync\` for a debt), re-lock its parent and every project above it, then promote from dev` };
        }
        // Step 14: its surface snapshot at project audience.
        asked = { ...base, surface: surfaces.exportSurface('project', 'native').snapshot as PromotionRequest['surface'] };
      } else if (where === 'revert') {
        // Step 16: the member's record of the stage.
        const record = core.stageHolding(stage);
        // Step 17: the newest version the stage held before whose entry carries the recorded key.
        if (record !== null && releaseKeyId(record.holds.key) === recorded) {
          return { ...keyed, promotion: { stage, version: record.holds, held: true, wrote: false }, ...membersOf(record.holds.key) };
        }
        const number = record === null ? undefined : [...record.entries].reverse().find((e) => e.number !== record.holds.number && releaseKeyId(e.key) === recorded)?.number;
        if (number === undefined) {
          return { ...keyed, refusal: `"${alias}"'s stage ${stage} held no version before with the release key ${recorded} its parent's version records: nothing to put back` };
        }
        asked = { ...base, version: number };
      }
      // Step 18: the member's stage store's dry run of the move.
      const planned = core.promoteStage(asked, true);
      // Steps 19-20: nothing to move — held, or refused.
      if (planned.refusal !== undefined) return { ...keyed, refusal: `"${alias}": ${planned.refusal}` };
      const version = planned.version;
      if (version === undefined || releaseKeyId(version.key) !== recorded) {
        const fix = where === 'below'
          ? `"${alias}"'s ${below?.name ?? 'stage below'} holds another version than its parent recorded: promote it there first`
          : `"${alias}"'s version carries another release key than its parent recorded: ${relock}`;
        return { ...keyed, refusal: fix };
      }
      const recordedMembers = Object.keys(version.key.members ?? {}).sort();
      const declared = [...m.direct].sort();
      if (recordedMembers.join('\n') !== declared.join('\n')) {
        const fix = where === 'dev'
          ? `its lock records another family than it now declares: lock each of its members at its own root, lock "${alias}", re-lock its parent and every project above it, then promote from dev`
          : `the family changed since version ${version.number} (it keeps the family it was released with): promote from dev`;
        return { ...keyed, refusal: `"${alias}"'s version records other project members (${recordedMembers.join(', ') || 'none'}) than it now declares (${declared.join(', ') || 'none'}): ${fix}` };
      }
      if (planned.held === true) return { ...keyed, promotion: planned, ...membersOf(version.key) };
      // Step 21: the consumer impact of its key against its own consumers.
      const impact = this.impact(stage, version.key, overrideOf(run.request.reason), run.search, undefined, version.surface);
      // Step 22: it moves with its parent.
      const answer: MemberPromotion = { ...keyed, promotion: planned, impact, ...membersOf(version.key) };
      this.moves.set(answer, { directory: m.directory!, request: asked, depth: m.depth, name: `"${alias}"` });
      return answer;
    });
  }

  /**
   * Write a family promotion already judged and dry-run: each member that
   * moves, the deepest first, then the root, each through its own stage store
   * with its root bound. All or none: a failed write puts back every stage
   * record already moved, the last first, each with its own project's root
   * bound, and answers the promotion refused naming the project that failed.
   */
  write(run: PromotionRun, outcome: PromotionOutcome): PromotionOutcome {
    const stage = run.request.stage;
    const members = outcome.members ?? [];
    // Step 1: the moving members, the deepest first, then the root last.
    const plan = members
      .map((m, i) => ({ m, i, move: this.moves.get(m) }))
      .filter((p): p is { m: MemberPromotion; i: number; move: MemberMove } => p.move !== undefined && p.m.refusal === undefined && p.m.verified !== true && p.m.promotion?.held !== true)
      .sort((a, b) => b.move.depth - a.move.depth || a.i - b.i)
      .map((p) => ({ index: p.i as number | null, ...p.move }));
    plan.push({ index: null, directory: this.root, request: this.rootAsked ?? run.request, depth: 0, name: 'the root' });
    // Steps 2-3: every project's stage record as it is now, read before the first write, kept to put back.
    const previous = plan.map((p) => bindAt(p.directory, () => core.stageHolding(stage)));
    const moved: Array<{ directory: string; previous: StageRecord | null; name: string }> = [];
    const written = [...members];
    let rootDone: StagePromotion | undefined;
    for (const [n, p] of plan.entries()) {
      try {
        // Steps 4-5: the write, guarded, its root bound.
        const done = bindAt(p.directory, () => core.promoteStage(p.request, false));
        if (done.refusal !== undefined) throw new Error(done.refusal);
        // Step 6: counted as moved.
        moved.push({ directory: p.directory, previous: previous[n], name: p.name });
        if (p.index === null) rootDone = done;
        else written[p.index] = { ...written[p.index], promotion: done };
      } catch (e) {
        // Steps 8-10: put back every stage record already moved, the last first, each with its own root bound
        // (the failing project's own record too, in case its write moved it before failing). Each put back on
        // its own: one that fails never stops the others, and every failure is named.
        const unrestored: string[] = [];
        for (const back of [{ directory: p.directory, previous: previous[n], name: p.name }, ...[...moved].reverse()]) {
          try {
            bindAt(back.directory, () => core.restoreStage(stage, back.previous));
          } catch (r) {
            unrestored.push(`${back.name} (${r instanceof Error ? r.message : String(r)})`);
          }
        }
        // Step 11: refused, naming the project whose write failed (and every record that could not be put back).
        const why = e instanceof Error ? e.message : String(e);
        const { answeredOnly: _a, ...rest } = outcome;
        const putBack = unrestored.length === 0
          ? 'Every stage record the promotion had moved was put back, so nothing is released (the versions written stay in their folders, held by no stage)'
          : `The stage records it had moved were put back except ${unrestored.join('; ')}: ${unrestored.length === 1 ? 'that stage record' : 'those stage records'} may still hold the new version — check ${stage} there and put it back by hand (the versions written stay in their folders)`;
        return { ...rest, refusal: `the write of ${p.name} failed: ${why}. ${putBack}` };
      }
    }
    // Step 7: the outcome with each promotion as written.
    return { ...outcome, ...(rootDone !== undefined ? { promotion: rootDone } : {}), ...(members.length > 0 ? { members: written } : {}) };
  }

  /**
   * family step 1: every PROJECT member below the bound root, at every depth,
   * in walk order (a parent before its members), each with the root it is
   * opened at: contained and `../` members are nodes of each project's graph,
   * git and hosted members its referenced members. Parts and path externals
   * are no members.
   */
  private walk(): FamilyMember[] {
    const out: FamilyMember[] = [];
    const rootKey = dirKey(this.root);
    // Each member root walked once: a member several projects declare is one entry, judged once, with every parent kept.
    const byDir = new Map<string, number>();
    const visit = (directory: string, parent: number, depth: number): void => {
      const children = bindAt(directory, () => directMembers());
      for (const child of children) {
        const key = child.directory !== undefined ? dirKey(child.directory) : undefined;
        const known = key !== undefined ? byDir.get(key) : undefined;
        if (known !== undefined) {
          if (!out[known].parents.includes(parent)) out[known].parents.push(parent);
          continue;
        }
        const index = out.length;
        const member: FamilyMember = { ...child, parent, parents: [parent], depth, direct: [] };
        out.push(member);
        this.walkedBy.set(member.node, member);
        if (key !== undefined && key !== rootKey) {
          byDir.set(key, index);
          visit(member.directory!, index, depth + 1);
        }
      }
    };
    visit(this.root, -1, 1);
    // Members are listed in walk order: a parent before its members (pre-order).
    const ordered: FamilyMember[] = [];
    const place = (parent: number): void => {
      for (let i = 0; i < out.length; i++) {
        if (out[i].parent !== parent) continue;
        ordered.push(out[i]);
        place(i);
      }
    };
    place(-1);
    // Re-index parents into the ordered list.
    const at = new Map(out.map((m, i) => [i, ordered.indexOf(m)] as const));
    for (const m of ordered) {
      if (m.parent >= 0) m.parent = at.get(m.parent)!;
      m.parents = m.parents.map((p) => (p >= 0 ? at.get(p)! : p));
    }
    this.walkedList = ordered;
    return ordered;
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

/**
 * The bound project's direct PROJECT members, in declaration order: a
 * contained or `../` member as its graph node, a git or hosted member as its
 * referenced member (its root the fetch cache's, or the hosted record's).
 * Parts and path externals are none.
 */
function directMembers(): Array<Pick<FamilyMember, 'alias' | 'directory' | 'problem' | 'storage' | 'node' | 'projectId'>> {
  const family = core.projectFamily();
  const self = family.nodes.find((n) => n.namespace === '');
  const config = core.loadProjectConfig() ?? {};
  const parts = new Set((self?.parts ?? []).map((p) => p.alias));
  const out: Array<Pick<FamilyMember, 'alias' | 'directory' | 'problem' | 'storage' | 'node' | 'projectId'>> = [];
  for (const declared of declaredMembers(config)) {
    if (declared.problem !== undefined || parts.has(declared.alias)) continue;
    const node = family.nodes.find((n) => n.parent === '' && n.mountAlias === declared.alias && n.pathExternal !== true);
    if (node !== undefined) {
      out.push({ alias: declared.alias, directory: node.directory, storage: declared.storage, node, ...(node.id !== undefined ? { projectId: node.id } : {}) });
      continue;
    }
    const referenced = self?.externals.find((e) => e.role === 'member' && e.alias === declared.alias);
    if (referenced === undefined) continue;
    let directory = referenced.directory;
    let problem = referenced.problem;
    if (referenced.sourceKind === 'hosted') {
      const lookup = getHostedLookup();
      const root = lookup !== null && referenced.hosted !== undefined ? lookup(referenced.hosted) : null;
      if (root !== null) directory = path.resolve(root);
      else problem = `the hosted member \`${referenced.hosted ?? declared.alias}\` is ${lookup !== null ? 'unknown or outside this request\'s reach' : 'available only through the hosting server'}`;
    }
    const made: ProjectNode = {
      namespace: declared.alias, idSource: 'none', hasSystem: false, directory: directory ?? '', parent: '', mountAlias: declared.alias,
      members: [], aliases: new Map(), externals: [], imports: [], parts: [],
    };
    out.push({ alias: declared.alias, ...(directory !== undefined ? { directory } : {}), ...(problem !== undefined && directory === undefined ? { problem } : {}), storage: declared.storage, node: made });
  }
  return out;
}

/** promote step 18: the refusal naming each refusing member with its fix. */
function memberRefusal(refusing: MemberPromotion[]): string {
  return `a project member refuses, so nothing is promoted and no member moves: ${refusing.map((m) => `"${m.alias}": ${m.refusal}`).join('; ')}`;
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
