import * as path from 'path';
import { files } from '../io/index.js';
import { WAIRON_MAJOR } from '../config/defaults.js';
import { projectConfigRepository } from '../config/project-config.js';
import { YamlSyntaxError } from '../utils/errors.js';
import { parseYaml } from '../utils/yaml.js';
import {
  getImplementationPath,
  getSubsystemPath,
  loadImplementationSpecs,
  loadSubsystemSpecs,
  saveImplementationSpec,
  saveSpec,
  invalidateSpecCache,
} from './specs.js';
import { narrativeStepForeignFields } from '../models/index.js';
import type { ImplementationSpec, NarrativeStep } from '../models/index.js';

// ---------------------------------------------------------------------------
// Foreign step-field repair (sdd_core, behind `wairon doctor`)
//
// A narrative step's `type` decides which fields it may carry. Changing that
// type used to MERGE the new type's fields over the old step and leave the
// rest standing, so a branch rewritten as a call kept its `condition`, and a
// call rewritten as a throw kept its `targetComponent`. The writer now
// rebuilds a retyped step, so no new leftovers appear; FOREIGN_STEP_FIELD
// reports the ones already written, and this is the mechanical repair that
// clears them.
//
// What it does NOT do is guess. A `local` step carrying a target may be a call
// that lost its type, or a step whose prose merely mentions the callee — only
// its author knows which, so the repair removes the field that configures
// nothing and never rewrites `type`. The doctor reports each removal by name
// for exactly that reason.
// ---------------------------------------------------------------------------

/** One narrative step whose foreign fields were, or would be, dropped (foreign_field_repair). */
export interface ForeignFieldRepair {
  /** The implementation spec whose narrative holds the step. */
  implementation: string;
  /** The method whose narrative holds the step. */
  method: string;
  /** The step the fields sat on. */
  stepNumber: number;
  /** The step's own type, which is what makes the fields foreign. */
  stepType: string;
  /** The foreign fields, in the order the step declared them. */
  fields: string[];
}

/**
 * Plan, and with apply write, the removal of every narrative-step field its
 * own step type cannot have. Each foreign field is dropped from its step;
 * the step's type, description, label and every field its type does carry are
 * left exactly as they are. Only an implementation that actually changed is
 * saved. Without apply nothing is written.
 */
export function repairForeignStepFields(apply: boolean): ForeignFieldRepair[] {
  // Step 1: every implementation spec in the bound tree.
  const implementations = loadImplementationSpecs();
  const repairs: ForeignFieldRepair[] = [];
  const changed: ImplementationSpec[] = [];

  // Steps 2–9: walk every step of every method, collecting and clearing.
  for (const impl of implementations) {
    let touched = false;
    for (const method of impl.methods) {
      for (const step of method.narrative) {
        // Step 4: the one per-type table, read through the step's own behaviour.
        const fields = narrativeStepForeignFields(step);
        // Step 5: a step whose every field belongs to its type is left alone.
        if (!fields.length) continue;
        // Step 6: record what was found, before it is gone.
        repairs.push({
          implementation: impl.id,
          method: method.name,
          stepNumber: step.stepNumber,
          stepType: step.type,
          fields,
        });
        // Step 7: drop them, and nothing else.
        for (const field of fields) delete (step as unknown as Record<string, unknown>)[field as keyof NarrativeStep];
        touched = true;
      }
    }
    if (touched) changed.push(impl);
  }

  // Steps 9–10: only with apply, and only what changed.
  if (apply && changed.length) {
    for (const impl of changed) saveImplementationSpec(impl);
    invalidateSpecCache();
  }

  // Step 11: the repairs, planned or written, in tree order.
  return repairs;
}

// ---------------------------------------------------------------------------
// Narrative detail retirement (sdd_core, behind `wairon doctor` and the v6 to
// v7 upgrade)
//
// How far a method's design goes is read from what is written, so the stored
// `detail` dial (on an implementation and on each of its methods) is gone, and
// a designDepth of `narratives`, a subsystem's or the project-wide
// rules.designDepth, is now `implementations`. The loader no longer knows
// either, so the old values are read from the stored text.
// ---------------------------------------------------------------------------

/** detail_retirement — the plan, or the result, of retiring the narrative detail dial. */
export interface DetailRetirement {
  /** True when the rewrite was written; false for a plan. */
  applied: boolean;
  /** The implementations whose `detail` was removed, by id. */
  rewritten: string[];
  /**
   * Each method, "<implementation>.<method>", whose written steps are now binding: in a tree an earlier major wrote,
   * every one that had not stated full or calls-only; in one of this major, only those of a file that held `detail`.
   */
  nowBinding: string[];
  /** Each subsystem, by id, whose designDepth of `narratives` became `implementations`. */
  depthsMoved: string[];
  /**
   * True when project.yaml's rules.designDepth was `narratives` and became `implementations` (for a plan, would become).
   * The project's rules are part of its approval, so it re-opens for one re-lock.
   */
  rulesDepthNarratives: boolean;
}

/** A parsed stored document as a plain record, or null for anything else. */
function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Whether a stored `detail` value binds the method to its steps: full or calls-only. */
function bindsSteps(detail: unknown): boolean {
  return detail === 'full' || detail === 'calls-only';
}

/**
 * What a stored implementation file says about the dial: whether it holds the
 * key anywhere, and each method that has written steps and was not binding.
 */
function readStoredDetail(document: unknown, implementationId: string): { holds: boolean; nowBinding: string[] } {
  const doc = recordOf(document);
  if (doc === null) return { holds: false, nowBinding: [] };
  const methods = Array.isArray(doc.methods) ? doc.methods : [];
  let holds = doc.detail !== undefined;
  const nowBinding: string[] = [];
  for (const raw of methods) {
    const method = recordOf(raw);
    if (method === null) continue;
    if (method.detail !== undefined) holds = true;
    const steps = Array.isArray(method.narrative) ? method.narrative : [];
    // A method's own value decided for it, else its implementation's.
    if (steps.length > 0 && !bindsSteps(method.detail ?? doc.detail) && typeof method.name === 'string') {
      nowBinding.push(`${implementationId}.${method.name}`);
    }
  }
  return { holds, nowBinding };
}

/** An implementation without the retired keys: the spec the ordinary writer saves. */
function withoutDetail(impl: ImplementationSpec): ImplementationSpec {
  const { detail: _detail, ...rest } = impl as ImplementationSpec & { detail?: unknown };
  return {
    ...rest,
    methods: impl.methods.map((m) => {
      const { detail: _methodDetail, ...method } = m as typeof m & { detail?: unknown };
      return method;
    }),
  } as ImplementationSpec;
}

/** The ids of the bound project's own subsystems: the loaded ones, and every stored subsystem file the loader would refuse. */
function subsystemIds(): string[] {
  const ids = new Set(loadSubsystemSpecs().filter((s) => !s.id.includes('::')).map((s) => s.id));
  const specs = projectConfigRepository.specsDir();
  try {
    const flat = path.join(specs, 'subsystems');
    for (const name of files.list(flat)) if (name.endsWith('.yaml')) ids.add(name.slice(0, -'.yaml'.length));
  } catch { /* no flat subsystem folder */ }
  try {
    // The nested layout: a folder per subsystem holding its `.index.yaml`.
    for (const entry of files.listEntries(specs)) {
      if (entry.isDirectory() && files.exists(path.join(specs, entry.name, '.index.yaml'))) ids.add(entry.name);
    }
  } catch { /* no specs folder */ }
  return [...ids].sort();
}

/**
 * Move the project-wide rules.designDepth off `narratives` on the document
 * itself (planned only without apply), and answer whether it held it. A file
 * that is no YAML holds nothing this can move: the caller's own read of the
 * configuration says so. A value this cannot replace alone is refused, naming
 * what to write by hand.
 */
function moveRulesDepth(apply: boolean): boolean {
  try {
    return projectConfigRepository.replaceValue('rules.designDepth', 'narratives', 'implementations', !apply);
  } catch (e) {
    if (e instanceof YamlSyntaxError) return false;
    throw e;
  }
}

/**
 * Whether the bound project's configuration is refused (one that has none is not), and whether an earlier major wrote
 * the tree: a configuration that states no major is one's, one that does not read is taken as this major's.
 */
function readConfiguration(): { refused: boolean; olderTree: boolean } {
  try {
    const config = projectConfigRepository.load();
    return { refused: false, olderTree: config !== null && (config.waironMajor ?? 0) < WAIRON_MAJOR };
  } catch {
    return { refused: true, olderTree: false };
  }
}

/**
 * Plan, and with apply write, the retirement of the narrative `detail` dial
 * from the bound project's own tree. Each implementation whose stored file
 * holds `detail` (on it, on a method, or both) is re-saved through the
 * ordinary writer without it; a design depth of `narratives`, the project-wide
 * rules.designDepth or a subsystem's, becomes `implementations`. The
 * project-wide depth is moved first and needs no readable configuration, since
 * `narratives` there is what makes it unreadable: a caller runs this before it
 * first reads the configuration. One refused for another reason ends an applied
 * run there, no spec written. Each method with written steps that was not
 * binding before is listed, never rewritten: in a tree an earlier major wrote
 * whether or not its file holds the key, since a method that stated no detail
 * left its other routes open there. Idempotent; without apply nothing is
 * written.
 */
export function retireNarrativeDetail(apply: boolean): DetailRetirement {
  // Step 1: the project-wide depth, moved on the document itself: nothing else of the project reads until it does.
  const rulesDepthNarratives = moveRulesDepth(apply);
  // A moved depth makes the configuration readable, and with it the parts it declares: the specs are read afresh.
  if (apply && rulesDepthNarratives) invalidateSpecCache();
  // Steps 2-4: a project whose configuration is refused for another reason has its specs left alone.
  const { refused, olderTree } = readConfiguration();
  if (apply && refused) {
    return { applied: apply, rewritten: [], nowBinding: [], depthsMoved: [], rulesDepthNarratives };
  }

  // Step 5: every implementation spec in the bound tree.
  const implementations = loadImplementationSpecs().filter((impl) => !impl.id.includes('::'));
  const rewritten: string[] = [];
  const nowBinding: string[] = [];

  // Steps 6–11: each implementation's stored file, read raw, since the loader no longer knows `detail`.
  for (const impl of implementations) {
    const file = getImplementationPath(impl.id, impl.contract);
    let stored: { holds: boolean; nowBinding: string[] };
    try {
      stored = readStoredDetail(parseYaml(files.readText(file), file), impl.id);
    } catch {
      continue;
    }
    if (stored.holds || olderTree) nowBinding.push(...stored.nowBinding);
    if (!stored.holds) continue;
    rewritten.push(impl.id);
    if (apply) saveImplementationSpec(withoutDetail(impl));
  }

  // Steps 12–17: each subsystem whose stored depth is `narratives`.
  const depthsMoved: string[] = [];
  for (const id of subsystemIds()) {
    const file = getSubsystemPath(id);
    let document: Record<string, unknown> | null;
    try {
      document = recordOf(parseYaml(files.readText(file), file));
    } catch {
      continue;
    }
    if (document === null || document.designDepth !== 'narratives') continue;
    depthsMoved.push(id);
    // A subsystem the loader still reads is saved from the loaded spec; one it refuses, from its stored text.
    const loaded = loadSubsystemSpecs().find((s) => s.id === id);
    if (apply) saveSpec('subsystem', { ...(loaded ?? document), designDepth: 'implementations' } as never);
  }

  // Step 18: every rewritten file is read afresh in this process (a moved configuration already is).
  if (apply && (rewritten.length > 0 || depthsMoved.length > 0)) invalidateSpecCache();

  // Step 19: the retirement, planned or written.
  return {
    applied: apply,
    rewritten: rewritten.sort(),
    nowBinding: nowBinding.sort(),
    depthsMoved,
    rulesDepthNarratives,
  };
}
