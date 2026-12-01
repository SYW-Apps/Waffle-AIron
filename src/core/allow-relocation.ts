import { invalidateSpecCache, loadComponentSpecs, loadInterfaceSpecs, saveComponentSpec, saveInterfaceSpec } from './specs.js';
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
// ---------------------------------------------------------------------------

/** method_allow_relocation — one component allow of UNUSED_METHOD and where it moves (or that it stays). */
export interface MethodAllowRelocation {
  /** The component spec holding the allow. */
  component: string;
  /** The method the allow named, when it named one. */
  at?: string;
  /** The allow's stated reason, carried onto every moved allow. */
  reason: string;
  /** Contract id to the methods given an allow on it; empty when no method fires. */
  moves: Record<string, string[]>;
  /** True when no method of the component's contracts fires, so the allow stays on the component. */
  left: boolean;
  /** True when the allow is left because its component is itself unreached (UNUSED_COMPONENT): model its caller or retarget the allow to UNUSED_COMPONENT, never remove it. Omitted for a merely stale allow. */
  unreached?: boolean;
}

const CODE = 'UNUSED_METHOD';
const UNREACHED_CODE = 'UNUSED_COMPONENT';

/**
 * icore_orchestrator.relocateMethodAllows — plan, and with apply write, the
 * move of every component allow of UNUSED_METHOD in the bound project onto the
 * component's contracts, at the methods among the given findings. Idempotent:
 * after an applied run only the allows left remain to plan. Without apply
 * nothing is written.
 */
export function relocateMethodAllows(firing: ValidationIssue[], apply: boolean): MethodAllowRelocation[] {
  // Step 1: the firing methods, per contract, and the components reported unreached.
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

  // Step 2: the bound project's own contracts, by component.
  const own = (id: string): boolean => !id.includes('::');
  const contracts = loadInterfaceSpecs().filter((i) => own(i.id));
  const components = loadComponentSpecs().filter((c) => own(c.id));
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

  // Step 3: one relocation per allow; the writes go out component by component.
  const plan: MethodAllowRelocation[] = [];
  let wrote = false;
  for (const component of components) {
    const allows = (component.lint?.allow ?? []).filter((a) => a.code === CODE);
    if (allows.length === 0) continue;
    const touchedContracts = new Map<string, typeof contracts[number]>();
    let componentTouched = false;
    for (const allow of allows) {
      const moves: Record<string, string[]> = {};
      for (const contract of contracts) {
        if (contract.component !== component.id) continue;
        const fires = firingBy.get(contract.id);
        if (!fires) continue;
        const methods = contract.methods.map((m) => m.name).filter((name) => fires.has(name) && (allow.at === undefined || allow.at === name));
        if (methods.length > 0) moves[contract.id] = methods;
      }
      const left = Object.keys(moves).length === 0;
      const unreached = left && unreachedComponents.has(component.id);
      plan.push({ component: component.id, ...(allow.at !== undefined ? { at: allow.at } : {}), reason: allow.reason, moves, left, ...(unreached ? { unreached } : {}) });
      if (left || !apply) continue;
      // Step 4: the writes, in memory first — an allow already there is kept, never doubled.
      for (const [contractId, methods] of Object.entries(moves)) {
        const contract = touchedContracts.get(contractId) ?? contracts.find((c) => c.id === contractId)!;
        const existing = contract.lint?.allow ?? [];
        const added = methods
          .filter((m) => !existing.some((a) => a.code === CODE && a.at === m))
          .map((m) => ({ code: CODE, at: m, reason: allow.reason }));
        contract.lint = { allow: [...existing, ...added] };
        touchedContracts.set(contractId, contract);
      }
      const remaining = (component.lint?.allow ?? []).filter((a) => a !== allow);
      component.lint = remaining.length > 0 ? { allow: remaining } : undefined;
      componentTouched = true;
    }
    // Step 5: this component's writes together — its contracts, then the component — so an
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
