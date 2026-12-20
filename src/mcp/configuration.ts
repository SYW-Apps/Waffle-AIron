// ---------------------------------------------------------------------------
// mcp_configuration_orchestrator — the project configuration tools'
// workflows: change the bound project's rules (with each code's default
// severity read from the active rule set, so a lowering is told apart and
// must carry its reason), its conformance debt register (with the codes the
// rule set declares carryable) and its own settings. The tool handlers in
// server.ts answer them as text and structured content. Every write goes
// through the core client adapter; the validator adapter supplies the rule set.
// ---------------------------------------------------------------------------

import { listRules } from './adapters/validator.js';
import { listConsumers } from './adapters/surfaces.js';
import { reviseRules as applyRulesChange, reviseDebt as applyDebtChange, reviseProject as applyProjectChange, describeMember as applyMemberDescription } from './adapters/core.js';
import type { MemberDescriptionChange } from '../core/index.js';
import { stageLadder, type DebtChange, type DebtRevision, type ProjectChange, type ProjectRevision, type RulesChange, type RulesRevision } from '../models/index.js';

/** imcp_configuration_orchestrator.reviseRules — the sdd_update_rules workflow. */
export function reviseRules(change: RulesChange, dryRun: boolean = false): RulesRevision {
  // Step 1: the active rule set, built-ins and loaded pack rules.
  const rules = listRules();
  // Step 2: every code the rule set declares, with its default severity.
  const defaults: Record<string, string> = {};
  for (const rule of rules) for (const code of rule.codes) defaults[code.code] = code.defaultSeverity;
  // Step 3: applied with those defaults, so a lowering needs its reason.
  return applyRulesChange(change, defaults, dryRun);
}

/** imcp_configuration_orchestrator.reviseDebt — the sdd_carry_findings workflow. */
export function reviseDebt(change: DebtChange, dryRun: boolean = false): DebtRevision {
  // Steps 1-2: the codes the active rule set declares carryable.
  const carryable = listRules().flatMap((rule) => rule.codes.filter((code) => code.carryable === true).map((code) => code.code));
  // Step 3: applied to the register, refusing a finding whose code is not carryable.
  return applyDebtChange(change, carryable, dryRun);
}

/** imcp_configuration_orchestrator.reviseProject — the sdd_configure_project workflow. */
export function reviseProject(change: ProjectChange, dryRun: boolean = false, search?: string[]): ProjectRevision {
  // Step 1: applied to the project's own settings.
  const revision = applyProjectChange(change, dryRun);
  // Step 2: a ladder change that removes or renames a stage, with folders to search?
  const removed = removedStages(revision);
  if (search === undefined || search.length === 0 || change.stages === undefined) return revision;
  // Step 3: the consumers in the searched folders; those pinning a stage the new ladder lacks are stranded.
  const consumers = listConsumers(search);
  const stranded = consumers.filter((c) => c.stage !== undefined && removed.includes(c.stage));
  // Step 4: the revision, its stage notes naming who was found pinning each removed stage.
  const notes = removed.map((stage) => {
    const pinning = stranded.filter((c) => c.stage === stage);
    const who = pinning.length > 0 ? pinning.map((c) => `${c.project} (${c.alias}) at ${c.directory}`).join('; ') : `none found in ${search.join(', ')}`;
    return `The stage "${stage}" is removed from the ladder: its versions stay in the store, held by no stage, until pruned; consumers pinning it: ${who}${pinning.length > 0 ? ' (each now reads EXTERNAL_STAGE_UNKNOWN and its next pin is refused)' : ''}.`;
  });
  return { ...revision, stageNotes: notes, strandedConsumers: stranded };
}

/** The stages of the ladder before the change that the ladder after it no longer has (dev never leaves). */
function removedStages(revision: ProjectRevision): string[] {
  const kept = new Set(stageLadder(revision.after).map((s) => s.name));
  return stageLadder(revision.before).map((s) => s.name).filter((name) => name !== 'dev' && !kept.has(name));
}

/** imcp_configuration_orchestrator.reviseMember — the sdd_update_member workflow. */
export function reviseMember(alias: string, description: string, dryRun: boolean = false): MemberDescriptionChange {
  // Step 1: the description set or cleared on the member's entry; outside every approval.
  return applyMemberDescription(alias, description, dryRun);
}
