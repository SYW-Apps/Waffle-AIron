import { invalidateSpecCache, loadComponentSpecs, loadImplementationSpecs, loadInterfaceSpecs, loadSubsystemSpecs, loadTypeSpecs, saveComponentSpec, saveInterfaceSpec, saveSpec } from './specs.js';
import type { WritableSpecKind } from './specs.js';
import { projectConfigRepository } from '../config/project-config.js';
import type { RuleCode } from './rules/types.js';
import type { ValidationIssue } from './validation.js';

// ---------------------------------------------------------------------------
// Method-allow relocation (sdd_core, behind `wairon doctor`)
//
// wairon 6.0.0 moved UNUSED_METHOD from the component to the contract, at the
// method: the finding now sits on the contract spec and names the method, so a
// lint.allow of that code left on the component covers nothing. Nothing moved
// the allows. This is the mechanical repair: the author's decision and reason
// move onto the contract methods the project's own gate reports, and the
// component allow goes. An allow none of whose methods fires is left, reported,
// for its author — nothing is moved onto a method that is called. An allow left
// because its component is itself unreached (UNUSED_COMPONENT folds the methods'
// findings into one at the component) is answered `unreached`: its decision is
// still wanted and is never advised removed. lint.allow is part of the approved
// design, so a move re-opens the approval of every spec it writes and the human
// re-locks.
//
// The same repair retargets a RECODED allow: a code that declares a recode
// transition from another (RuleCode.recodedFrom) now fires, at the same spec and
// site, where the old code did, so an allow of the old code covers nothing. It is
// retargeted in place to the new code, keeping its `at` and reason. Only declared
// transitions are retargeted — never two codes that merely fire at one site.
//
// And it re-keys a RECODED severity: a project that set rules.sddRuleSeverity
// for the old code (with its severityReasons entry) would otherwise see the
// setting silently stop applying. Unlike an allow it needs no firing finding —
// a severity is project-wide, and the recoded code is the same finding under
// its new name.
// ---------------------------------------------------------------------------

/** allow_relocation — one allow the doctor moves (UNUSED_METHOD, component to contract) or retargets (a recoded code), and where it goes (or that it stays). */
export interface AllowRelocation {
  /** The spec holding the allow: the component for an UNUSED_METHOD move, the spec the recoded finding fires on for a retarget. */
  component: string;
  /** The site the allow names, when it names one. */
  at?: string;
  /** The allow's stated reason, carried onto every moved allow. */
  reason: string;
  /** Contract id to the methods given an allow on it; empty when no method fires, and for a retarget, which moves nothing to another spec. */
  moves: Record<string, string[]>;
  /** True when no method of the component's contracts fires, so the allow stays on the component. */
  left: boolean;
  /** True when the allow is left because its component is itself unreached (UNUSED_COMPONENT): model its caller or retarget the allow to UNUSED_COMPONENT, never remove it. Omitted for a merely stale allow. */
  unreached?: boolean;
  /** The code the allow names as it stands: UNUSED_METHOD for a component allow, the old code for a recoded one. */
  code: string;
  /** For a recoded allow, the code it is retargeted to at the same spec and site; absent for an UNUSED_METHOD move. */
  recodedTo?: string;
  /** For a severity move, the level the project sets, re-keyed from `code` to `recodedTo`; `component` is then project.yaml. Absent for an allow. */
  severity?: string;
}

const CODE = 'UNUSED_METHOD';
const UNREACHED_CODE = 'UNUSED_COMPONENT';

type Contract = ReturnType<typeof loadInterfaceSpecs>[number];
type Component = ReturnType<typeof loadComponentSpecs>[number];
type Allow = { code: string; at?: string; covers?: string[]; reason: string; evidence?: string[] };
/** A stored spec that may carry lint.allow, with the kind its writer is chosen by. */
interface Allowing { kind: WritableSpecKind; spec: { id: string; lint?: { allow: Allow[] } } }

/**
 * icore_orchestrator.relocateAllows — plan, and with apply write, the move of
 * every component allow of UNUSED_METHOD in the bound project onto the
 * component's contracts, at the methods among the given findings, and the
 * retarget of every allow whose code a catalogue entry in `recoded` declares a
 * recode transition from, when that entry's code fires at the allow's site.
 * Idempotent: after an applied run only the allows left remain to plan.
 * Without apply nothing is written. A plan-only call given no findings is a
 * cheap probe (no gate run needed): it lists every UNUSED_METHOD allow and every
 * allow naming a recoded code, so the caller learns whether a gate run is worth it.
 */
export function relocateAllows(firing: ValidationIssue[], apply: boolean, recoded: RuleCode[]): AllowRelocation[] {
  // Steps 1-2: the bound project's own specs, read before the first write (each save invalidates the index).
  const own = (id: string): boolean => !id.includes('::');
  const contracts = loadInterfaceSpecs().filter((i) => own(i.id));
  const components = loadComponentSpecs().filter((c) => own(c.id));
  const others: Allowing[] = [
    ...loadSubsystemSpecs().map((spec) => ({ kind: 'subsystem' as const, spec })),
    ...loadImplementationSpecs().map((spec) => ({ kind: 'implementation' as const, spec })),
    ...loadTypeSpecs().map((spec) => ({ kind: 'type' as const, spec })),
  ].filter((a) => own(a.spec.id));
  const retargetable: Allowing[] = [
    ...components.map((spec) => ({ kind: 'component' as const, spec })),
    ...contracts.map((spec) => ({ kind: 'interface' as const, spec })),
    ...others,
  ];
  // Step 4 reads the plan before step 3 writes, so a spec both moved onto and retargeted is saved from one object.
  const probe = !apply && firing.length === 0;
  const retargets = planRetargets(firing, recoded, retargetable, probe);
  const plan = relocateMethods(firing, apply, contracts, components);
  if (apply) applyRetargets(retargets, retargetable);
  if (apply && retargets.length > 0) invalidateSpecCache();
  // Steps 8-9: the severities the configuration sets for a recoded code.
  const severities = planSeverityMoves(recoded);
  // Step 17: each re-keyed in the configuration, after the specs.
  if (apply) for (const move of severities) applySeverityMove(move, recoded);
  return [...plan, ...retargets.map((r) => r.relocation), ...severities];
}

/** The configuration file an AllowRelocation names for a severity move. */
const CONFIG_FILE = 'project.yaml';

/** Step 9: one severity move per recoded code the configuration sets a severity for. */
function planSeverityMoves(recoded: RuleCode[]): AllowRelocation[] {
  if (recoded.length === 0) return [];
  const rules = projectConfigRepository.load()?.rules;
  if (!rules) return [];
  const planned: AllowRelocation[] = [];
  for (const rc of recoded) {
    for (const from of rc.recodedFrom ?? []) {
      const severity = rules.sddRuleSeverity[from.code];
      if (severity === undefined) continue;
      planned.push({
        component: CONFIG_FILE,
        reason: rules.severityReasons?.[from.code] ?? '',
        moves: {},
        left: false,
        code: from.code,
        recodedTo: rc.code,
        severity,
      });
    }
  }
  return planned;
}

/** Step 17: re-key one severity (and its reason) to the new code; a severity the project already set for the new code is kept, the old one removed. */
function applySeverityMove(move: AllowRelocation, recoded: RuleCode[]): void {
  const to = move.recodedTo!;
  const rc = recoded.find((r) => r.code === to);
  const rules = projectConfigRepository.load()?.rules;
  if (!rc || !rules) return;
  const unset = [`sddRuleSeverity.${move.code}`, `severityReasons.${move.code}`];
  const keeps = rules.sddRuleSeverity[to] !== undefined;
  const change = keeps
    ? { unset }
    : {
        set: { [`sddRuleSeverity.${to}`]: move.severity },
        unset,
        // A lowering below the new code's default needs its reason: the old reason, else one naming where the setting came from.
        why: move.reason !== '' ? move.reason : `re-keyed from ${move.code}, which this code now reports`,
      };
  projectConfigRepository.reviseRules(change, { [to]: rc.defaultSeverity }, false);
}

/** Steps 1 and 3: the method moves, per component. */
function relocateMethods(firing: ValidationIssue[], apply: boolean, contracts: Contract[], components: Component[]): AllowRelocation[] {
  // The firing methods, per contract, and the components reported unreached.
  const firingBy = new Map<string, Set<string>>();
  const unreachedComponents = new Set<string>();
  for (const issue of firing) {
    if (issue.code === UNREACHED_CODE && issue.specId !== undefined) unreachedComponents.add(issue.specId);
  }
  for (const issue of firing) {
    if (issue.code !== CODE || issue.specId === undefined) continue;
    const method = issue.at;
    if (method === undefined) continue;
    let set = firingBy.get(issue.specId);
    if (!set) firingBy.set(issue.specId, (set = new Set()));
    set.add(method);
  }
  // A method a contract already allows UNUSED_METHOD at fired too — its finding is covered,
  // so the gate no longer lists it. Counting it lets a re-run finish a relocation an earlier
  // run left half done (the contract allow written, the component allow not yet removed).
  for (const contract of contracts) {
    for (const a of contract.lint?.allow ?? []) {
      if (a.code !== CODE || a.at === undefined) continue;
      let set = firingBy.get(contract.id);
      if (!set) firingBy.set(contract.id, (set = new Set()));
      set.add(a.at);
    }
  }

  // One relocation per allow; the writes go out component by component.
  const plan: AllowRelocation[] = [];
  let wrote = false;
  for (const component of components) {
    const allows = (component.lint?.allow ?? []).filter((a) => a.code === CODE);
    if (allows.length === 0) continue;
    const touchedContracts = new Map<string, Contract>();
    let componentTouched = false;
    for (const allow of allows) {
      const moves = movesFor(component.id, allow, contracts, firingBy);
      const left = Object.keys(moves).length === 0;
      const unreached = left && unreachedComponents.has(component.id);
      plan.push({ component: component.id, code: CODE, ...(allow.at !== undefined ? { at: allow.at } : {}), reason: allow.reason, moves, left, ...(unreached ? { unreached } : {}) });
      if (left || !apply) continue;
      writeMoves(moves, allow, contracts, touchedContracts);
      const remaining = (component.lint?.allow ?? []).filter((a) => a !== allow);
      component.lint = remaining.length > 0 ? { allow: remaining } : undefined;
      componentTouched = true;
    }
    // This component's writes together — its contracts, then the component — so an
    // interrupted run leaves at most one component half moved, which the next run finishes.
    if (apply && componentTouched) {
      for (const contract of touchedContracts.values()) saveInterfaceSpec(contract);
      saveComponentSpec(component);
      wrote = true;
    }
  }
  if (wrote) invalidateSpecCache();
  return plan;
}

/** The contract methods one component allow moves onto: those that fire, and only the one the allow names. */
function movesFor(componentId: string, allow: Allow, contracts: Contract[], firingBy: Map<string, Set<string>>): Record<string, string[]> {
  const moves: Record<string, string[]> = {};
  for (const contract of contracts) {
    if (contract.component !== componentId) continue;
    const fires = firingBy.get(contract.id);
    if (!fires) continue;
    const methods = contract.methods.map((m) => m.name).filter((name) => fires.has(name) && (allow.at === undefined || allow.at === name));
    if (methods.length > 0) moves[contract.id] = methods;
  }
  return moves;
}

/** The writes of one allow's moves, in memory first — an allow already there is kept, never doubled. */
function writeMoves(moves: Record<string, string[]>, allow: Allow, contracts: Contract[], touched: Map<string, Contract>): void {
  for (const [contractId, methods] of Object.entries(moves)) {
    const contract = touched.get(contractId) ?? contracts.find((c) => c.id === contractId)!;
    const existing = contract.lint?.allow ?? [];
    const added = methods
      .filter((m) => !existing.some((a) => a.code === CODE && a.at === m))
      .map((m) => ({ code: CODE, at: m, reason: allow.reason, ...(allow.evidence ? { evidence: allow.evidence } : {}) }));
    contract.lint = { allow: [...existing, ...added] };
    touched.set(contractId, contract);
  }
}

/** One planned retarget: the allow object, the spec holding it, and what the doctor prints. */
interface Retarget { holder: Allowing; allow: Allow; to: string; relocation: AllowRelocation }

/** Step 4: one retarget per allow whose code a given catalogue entry declares a recode transition from, fired at the allow's site. */
function planRetargets(firing: ValidationIssue[], recoded: RuleCode[], holders: Allowing[], probe: boolean): Retarget[] {
  const planned: Retarget[] = [];
  for (const holder of holders) {
    for (const allow of holder.spec.lint?.allow ?? []) {
      // An allow that names no site pairs with the new code reported with none on the same spec: both sides whole-spec.
      const to = recoded.find((rc) => rc.recodedFrom?.some((r) => r.code === allow.code) && (probe || firesAt(firing, holder, rc.code, allow.at)));
      if (!to) continue;
      planned.push({ holder, allow, to: to.code, relocation: { component: holder.spec.id, ...(allow.at !== undefined ? { at: allow.at } : {}), reason: allow.reason, moves: {}, left: false, code: allow.code, recodedTo: to.code } });
    }
  }
  return planned;
}

/** Whether a finding of the code fires at the site on the spec — or the spec already allows the code there, which silences it. */
function firesAt(firing: ValidationIssue[], holder: Allowing, code: string, at: string | undefined): boolean {
  if (firing.some((i) => i.code === code && i.specId === holder.spec.id && i.at === at)) return true;
  return (holder.spec.lint?.allow ?? []).some((a) => a.code === code && a.at === at);
}

/** Step 5: rewrite each retargeted allow's code, or drop it when the spec already allows the new code at that site; save each spec once. */
function applyRetargets(retargets: Retarget[], holders: Allowing[]): void {
  const touched = new Set<Allowing>();
  for (const r of retargets) {
    const list = r.holder.spec.lint?.allow ?? [];
    const duplicate = list.some((a) => a !== r.allow && a.code === r.to && a.at === r.allow.at);
    const next = duplicate ? list.filter((a) => a !== r.allow) : list.map((a) => (a === r.allow ? { ...a, code: r.to } : a));
    r.holder.spec.lint = next.length > 0 ? { allow: next } : undefined;
    touched.add(r.holder);
  }
  for (const holder of holders) {
    if (touched.has(holder)) saveSpec(holder.kind, holder.spec as never);
  }
}
