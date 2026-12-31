import * as chain from './chain.js';
import * as migrations from './adapters/migrations.js';
import * as release from './adapters/release.js';
import * as stamp from './adapters/stamp.js';
import * as core from './adapters/core.js';
import * as v6ToV7 from './steps/v6-to-v7/step.js';
import { runWithProjectRoot } from '../utils/fs.js';
import { rehearsalRoot, type FileChange, type Rehearsal } from '../migrations/types.js';
import { StepRefused } from './types.js';
import type { ReleaseNote, StepPlan, TreeStanding, TreeUpgradeReport, UpgradeFindings, UpgradePlan, UpgradeStep } from './types.js';

// ---------------------------------------------------------------------------
// upgrade_orchestrator — the workflow that brings a family of projects to the
// running wairon major: where a tree stands, the plan (every kept step written
// onto ONE rehearsal copy of the family, the stamps with them), that plan
// applied all or nothing, and the release notes between two versions.
//
// Every step is written onto the rehearsal and the stamps with them, so the
// commit moves the family to the running major all or nothing. A tree already
// in the running major's forms but never stamped (made by 6.0.0) plans no
// rewrite: its upgrade only stamps it. The orchestrator never locks; the
// report names the projects whose approved design moved. It holds no state:
// the plan is a value its caller carries from plan to apply.
//
// The core reads only the running major's forms. The kept step reads the lock
// forms wairon 6 wrote itself, so the step is planned and written with the
// project's rehearsal root bound and nothing else bound around it.
// ---------------------------------------------------------------------------

/** The major the one kept step reads: today only 6 to 7 is kept, and its runner is the v6 to v7 tree step. */
const RUNNER_FROM = 6;

/** The major of a version: 6.0.1-dev.3 is major 6. */
function majorOf(version: string): number {
  return Number.parseInt(version.split('.')[0], 10);
}

/** A version's [major, minor, patch]; a prerelease suffix is ignored. */
function parts(version: string): number[] {
  const core = version.split(/[-+]/)[0].split('.');
  return [0, 1, 2].map((i) => Number.parseInt(core[i] ?? '0', 10) || 0);
}

/** Compare two versions: negative when a is older. */
function compare(a: string, b: string): number {
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** iupgrade_orchestrator.standing — where the project at the root stands against the running major. */
export function standing(root: string): TreeStanding {
  // Steps 1-3.
  const stamped = stamp.read(root);
  const oldest = chain.oldestKept();
  const runningMajor = majorOf(release.version());
  // Step 4: an unstamped tree is read as the oldest major the kept steps start from.
  const writtenMajor = stamped ?? oldest;
  // Steps 5-6.
  const answer = chain.between(writtenMajor, runningMajor);
  const advice = answer.state === 'older' ? 'Run `wairon upgrade` to bring it to the running major.' : answer.advice;
  return { root, writtenMajor, stamped: stamped !== null, runningMajor, state: answer.state, ...(advice ? { advice } : {}) };
}

/** A plan that writes nothing: the family is current, or the release refuses it. */
function emptyPlan(root: string, runningMajor: number, standings: TreeStanding[], refusal?: string): UpgradePlan {
  return { familyRoot: root, runningMajor, standings, steps: [], whatChanged: [], changes: [], findings: [], ...(refusal ? { refusal } : {}) };
}

/** iupgrade_orchestrator.plan — plan the upgrade of the family under the root onto one rehearsal. */
export function plan(root: string): UpgradePlan {
  // Steps 1-2: the family as the oldest kept step reads it.
  const roots = v6ToV7.familyRoots(root);
  const runningMajor = majorOf(release.version());
  // Steps 3-5: a part holds no project.yaml, so it carries no stamp of its own;
  // each project stands where its stamp says.
  const projects: string[] = [];
  const parts: string[] = [];
  const standings: TreeStanding[] = [];
  for (const r of roots) {
    if (stamp.holdsConfig(r)) {
      projects.push(r);
      standings.push(standing(r));
    } else {
      parts.push(r);
    }
  }
  // Steps 6-7: a project this release cannot upgrade refuses the whole plan.
  const stuck = standings.find((s) => s.state === 'newer' || s.state === 'out_of_window');
  if (stuck) return emptyPlan(root, runningMajor, standings, `${stuck.root}: ${stuck.advice ?? stuck.state}`);
  // Steps 8-9: a tree stamped current that still holds a wairon 6 lock form is an
  // unfinished upgrade (an earlier release committed one without finishing it):
  // it stands at the step's major again, and the step runs on it once more.
  const unfinished = v6ToV7.unfinished(roots);
  // A part holding one finishes with the family, which then stands unfinished at its top.
  const partLeft = unfinished.some((r) => !projects.includes(r));
  for (const [i, s] of standings.entries()) {
    if (s.state === 'current' && (unfinished.includes(s.root) || (partLeft && i === 0))) {
      standings[i] = { ...s, writtenMajor: RUNNER_FROM, state: 'older', unfinished: true, advice: 'Run `wairon upgrade` to finish the upgrade: the tree still holds wairon 6 lock forms.' };
    }
  }
  // Steps 10-11: nothing older, nothing to do; the parts are current with the family.
  const olderProjects = standings.filter((s) => s.state === 'older');
  if (olderProjects.length === 0) return emptyPlan(root, runningMajor, standings);
  // Step 12: a part stands with the family, at the oldest major a project of it was
  // written by, so the steps run on it as on the projects. Then a private copy of
  // every root's .wai, and a legacy .wairon folder.
  const oldestWritten = Math.min(...olderProjects.map((s) => s.writtenMajor));
  const partStanding = (r: string): TreeStanding => ({ ...olderProjects[0], root: r, writtenMajor: oldestWritten, stamped: false });
  const older = roots.flatMap((r) => (parts.includes(r) ? [partStanding(r)] : olderProjects.filter((s) => s.root === r)));
  const rehearsal = migrations.rehearse({ familyRoot: root, projects: roots, areas: ['.wai', '.wairon'] });
  const steps: StepPlan[] = [];
  const ran = new Map<number, UpgradeStep>();
  try {
    // Steps 13-18: oldest step first, and within it each older root that runs it, the top first.
    const chains = new Map(older.map((s) => [s.root, chain.between(s.writtenMajor, runningMajor).steps]));
    const kept = [...new Map([...chains.values()].flat().map((s) => [s.from, s])).values()].sort((a, b) => a.from - b.from);
    for (const step of kept) {
      if (step.from !== RUNNER_FROM) throw new Error(`no runner is kept for the step from major ${step.from}`);
      for (const project of older) {
        if (!chains.get(project.root)?.some((s) => s.from === step.from)) continue;
        // Steps 16-17: the project's rehearsal root is the bound root for the step, which is handed its live root too.
        const copy = rehearsalRoot(rehearsal, project.root);
        try {
          const planned = runWithProjectRoot(copy, () => {
            const p = v6ToV7.plan(copy, project.root);
            v6ToV7.write(p);
            return p;
          });
          // Step 18: recorded as it is; it names the live root as its project.
          steps.push(planned);
          ran.set(step.from, step);
        } catch (e) {
          if (e instanceof StepRefused) throw new StepRefusedAt(project.root, step, e.message);
          throw e;
        }
      }
    }
    // Steps 20-22: stamp each older root's rehearsal copy that holds a project.yaml (a step may
    // have written one), so the commit carries the stamps with the rewrites; a part stays unstamped.
    for (const project of older) {
      const copy = rehearsalRoot(rehearsal, project.root);
      if (stamp.holdsConfig(copy)) stamp.write(copy, runningMajor);
    }
    // Steps 23-28: foretell what the running major's design rules report on each upgraded copy.
    const findings = foretell(older.map((s) => s.root), rehearsal);
    // Steps 29-31.
    const changes = migrations.diff(rehearsal);
    const whatChanged = ran.has(RUNNER_FROM) ? v6ToV7.whatChanged() : [];
    return { familyRoot: root, runningMajor, standings, steps, whatChanged, rehearsal, changes, findings };
  } catch (e) {
    // Steps 32-33: dropped, nothing written live.
    migrations.drop(rehearsal);
    if (e instanceof StepRefusedAt) {
      return emptyPlan(root, runningMajor, standings, `${e.project}: the step from major ${e.step.from} to ${e.step.to} is refused — ${e.reason}`);
    }
    throw e;
  }
}

/** The notice naming a lint.allow of a code a rule retired: the one notice the plan foretells. */
const RETIRED_ALLOW = 'RETIRED_LINT_ALLOW_CODE';

/** The configuration at the bound root, or null when it holds none or one that cannot be read. */
function configOrNull(): ReturnType<typeof core.loadProjectConfig> {
  try {
    return core.loadProjectConfig();
  } catch {
    return null;
  }
}

/**
 * The errors and warnings the running major's design rules report on each older project's rehearsal copy, bound as
 * the copy and judged as the commit would leave it, stamps included. A project is a root whose copy holds a
 * project.yaml that names no `partOf`: a part, whether it holds none or one naming its project, is judged with that
 * project. The packs it is judged with, and the rules, are those that load at its LIVE root: the copy holds .wai
 * alone, so a pack outside it would not load there. The rules that judge code are set aside: the copy holds none. A
 * notice is kept only when it names a lint.allow of a code the new major retired, an allow the author can now
 * remove. A project with none is left out.
 */
function foretell(olderRoots: string[], rehearsal: Rehearsal): UpgradeFindings[] {
  const out: UpgradeFindings[] = [];
  for (const project of olderRoots) {
    const copy = rehearsalRoot(rehearsal, project);
    if (!stamp.holdsConfig(copy)) continue;
    // Step 26, read first: whether it names the project it is a part of, and the rules and project type it is
    // judged by. One that cannot be read takes the defaults.
    const config = runWithProjectRoot(copy, () => configOrNull());
    if (config?.partOf !== undefined) continue;
    // Steps 24-25: the packs governing it and the rules the validator runs with them, at its live root.
    const { extensions, codeCodes } = runWithProjectRoot(project, () => ({
      extensions: core.loadProjectExtensions(),
      codeCodes: new Set(core.listRules().filter((r) => r.judges === 'code').flatMap((r) => r.codes.map((c) => c.code))),
    }));
    // Step 27.
    const issues = runWithProjectRoot(copy, () => (
      core.validateProject({ rules: config?.rules, projectType: config?.projectType, extensions, rehearsal: true }).issues
    ));
    const lines = issues
      .filter((i) => (i.severity === 'error' || i.severity === 'warning' || i.code === RETIRED_ALLOW) && !codeCodes.has(i.code))
      .map((i) => `${i.severity} ${i.code}${i.specId ? ` [${i.specId}]` : ''} ${i.message.split(copy).join(project).replace(/\.\s*$/, '')}`);
    if (lines.length > 0) out.push({ project, findings: lines });
  }
  return out;
}

/** A step's refusal with the project and step it concerns. */
class StepRefusedAt extends Error {
  constructor(readonly project: string, readonly step: UpgradeStep, readonly reason: string) {
    super(reason);
  }
}

/** iupgrade_orchestrator.apply — commit a plan's changes all or nothing and name the projects that owe a re-lock. */
export function apply(plan: UpgradePlan): TreeUpgradeReport {
  // Steps 1-2.
  if (plan.refusal) return { plan, committed: false, failure: plan.refusal, stamped: [], relock: [] };
  // Steps 3-4: nothing to commit, the family is current.
  if (!plan.rehearsal) return { plan, committed: true, stamped: [], relock: [] };
  // Steps 5-7.
  const outcome = migrations.commit(plan.rehearsal, plan.changes as FileChange[], 'upgrade');
  if (!outcome.committed) {
    return { plan, committed: false, failure: outcome.failure ?? 'the transaction did not commit', stamped: [], relock: [] };
  }
  // Steps 8-9: every older project is stamped; each one a step moved the design of owes a re-lock.
  const stamped = plan.standings.filter((s) => s.state === 'older').map((s) => s.root);
  const relock = [...new Set(plan.steps.filter((s) => s.changes.some((c) => c.design)).map((s) => s.project))];
  return { plan, committed: true, stamped, relock };
}

/** iupgrade_orchestrator.discard — drop a plan that will not be applied, removing its rehearsal. */
export function discard(plan: UpgradePlan): void {
  // Steps 1-3.
  if (plan.rehearsal) migrations.drop(plan.rehearsal);
}

/** iupgrade_orchestrator.releaseNotes — the notes after one version up to and including another, newest first. */
export function releaseNotes(after: string | null | undefined, upTo: string): ReleaseNote[] {
  // Step 1.
  const all = release.notes();
  // Steps 2-3.
  const kept = after
    ? all.filter((n) => compare(n.version, after) > 0 && compare(n.version, upTo) <= 0)
    : all.filter((n) => compare(n.version, upTo) === 0);
  return kept.sort((a, b) => compare(b.version, a.version));
}
