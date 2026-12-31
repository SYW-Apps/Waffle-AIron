// ---------------------------------------------------------------------------
// approver_identity — who approved a lock, and how much that name is worth.
//
// Shared vocabulary, so it lives with the models rather than inside the store
// that happens to persist it (src/core/lockfile.ts). That placement is
// load-bearing rather than tidy: `label` is a pure projection over the value's
// own fields, and a CLI command that renders an approver has to be able to
// reach it WITHOUT reaching into sdd_core's lock store — a Portal may not
// depend on a Store, so while the function sat beside the lock file's I/O
// there was no legal route to it at all.
// ---------------------------------------------------------------------------

import type { ValidationResult } from '../core/validation.js';
import type { StateId } from '../core/statehash.js';
import type { LockReadiness, ReviewSummary } from '../core/reviews.js';
import type { MemberKind } from './project.js';
import { releaseDigest, type InputsLock } from './specs.js';
import type { HeldVerdict, ReleaseKey } from './stages.js';
import { LockRecordUnreadableError } from '../utils/errors.js';

/** How an approver's identity was established. */
export type ApproverSource = 'git' | 'hosted' | 'os' | 'legacy' | 'agent';

/**
 * Who approved, and HOW that identity was established — because the two are
 * different claims. A `hosted` identity was authenticated by the instance that
 * issued the caller's credential; `git` and `os` are self-declared, read from
 * the machine's own config. Recording the source keeps the record honest about
 * how much it proves instead of leaving a bare name to imply more than it can.
 *
 * The actual proof is the commit that introduces the lock record — signed
 * commits or a protected branch establish it; no field inside the file ever
 * can.
 */
export interface ApproverIdentity {
  /** Git author line, hosted subject id, or OS username — per `source`. */
  id: string;
  /** Display name when the source carries one separately from the id. */
  name?: string;
  /** 'legacy' is a record written before this field existed: an opaque string. */
  source: ApproverSource;
}

/**
 * approver_identity.label — one line for a human: the approver plus how much
 * that name is worth. A self-declared identity read off a machine and one an
 * instance authenticated are different claims, and a reader has to be able to
 * tell them apart at a glance.
 */
export function describeApprover(who: ApproverIdentity): string {
  const label = who.name ? `${who.name} (${who.id})` : who.id;
  if (who.source === 'agent') return `${label} [agent, self-declared]`;
  return who.source === 'hosted' ? `${label} [authenticated]` : label;
}

/**
 * lock_record.ratified — whether a human stands behind an approval: false when
 * the approver's source is agent (an agent approved under settings that let it).
 */
export function lockRatified(record: { lockedBy?: ApproverIdentity }): boolean {
  return record.lockedBy?.source !== 'agent';
}

// ---------------------------------------------------------------------------
// What a lock records BESIDE its claim (the code analysis) and what a
// project's approval looks like from its own root. Shared vocabulary for the
// same reason the approver is: the validator produces them, core persists and
// renders them, and neither may reach into the other's modules for a type.
// ---------------------------------------------------------------------------

/** Weakest-first order of the analysis grades; `none` when no file was analyzed. */
export type AnalysisGradeLabel = 'exact' | 'pattern' | 'generic' | 'none';

/**
 * analyzer_identity — which code analyzer produced a set of code-conformance
 * results. Deliberately NOT an input of the approval identity: an analyzer
 * upgrade changes this and never stales a lock.
 */
export interface AnalyzerIdentity {
  /** The wairon version that ran the analysis. */
  validatorVersion: string;
  /** sha256 (hex) of the code-conformance doctrine (approval_identity.analyzer). */
  doctrineDigest: string;
  /** The weakest analysis grade applied to any analyzed file, or `none`. */
  grade: AnalysisGradeLabel;
}

/**
 * code_analysis — the code-conformance half of a validation run, summarized
 * apart from the design half. A lock records it as `code`, beside the claim
 * and never inside it; its `codes` list is left out there.
 */
export interface CodeAnalysis {
  analyzer: AnalyzerIdentity;
  /** Every code a code-judging rule declares, sorted. Absent on a lock record. */
  codes?: string[];
  errors: number;
  warnings: number;
  notices: number;
}

/** A project's approval state as seen from its own root. */
export type ProjectApprovalState = 'approved' | 'drifted' | 'never';

/**
 * input_debt_kind — what a project's build inputs owe beside an approval that
 * holds: an external or referenced member with no pin, a use beyond a pin, a
 * pack whose content no longer matches the inputs lock, a member whose own
 * lock does not hold (under composition.requireApprovedMembers).
 */
export type InputDebtKind = 'unpinned' | 'unrecorded' | 'pack' | 'member';

/**
 * input_debt — one thing a project's build inputs owe beside its approval:
 * what, about which producer, pack or member, and the sentence every surface
 * quotes. An approval with debts still holds; `wairon lock-check` refuses
 * until each is cleared by the command its sentence names.
 */
export interface InputDebt {
  kind: InputDebtKind;
  /** The alias of the external or referenced member, the pack name, or the member key it concerns. */
  subject: string;
  /** For `unrecorded`: each use the pin does not hold, `<name>` or `<name>.<method>`. */
  detail?: string[];
  /** One sentence a verdict quotes: the cause and the command that clears it. */
  sentence: string;
}

/**
 * project_approval — one project's approval and build-input state, computed at
 * that project's OWN root, so the answer is the same whichever root asked
 * (status-agrees). The family's approvals are a list of these, the root's own
 * entry first. Two separate questions: `state` says whether the approved
 * design and policy still hold; `inputs` says what the build inputs owe.
 */
export interface ProjectApproval {
  /** '' for the root the question was asked at, else the member's key. */
  key: string;
  /** The alias the parent declares this member under; absent on the root. */
  alias?: string;
  /** The key of the declaring project; absent on the root. */
  parent?: string;
  /** The project's effective id, when it has a usable one. */
  projectId?: string;
  /** Whether its own design and policy moved since its lock. Never moved by a release, a re-pin, a pack's content or a member's lock, a changed effect a contract inherits from another project's method aside. */
  state: ProjectApprovalState;
  /** part | project. A part's state is its declaring project's, and it carries no inputs of its own. */
  as?: MemberKind;
  /**
   * Why the approval on record does not cover the project although its
   * approval identity matches: its project id moved since the approval. Set
   * only on a drifted entry.
   */
  owed?: string;
  /** On a drifted entry: the parts of its approval identity that moved (lock_record.movedParts). */
  partsMoved?: string[];
  /**
   * Set when the record's `parts` do not break down its stateId
   * (lock_record.partsProblem): why. They are ignored — they name no part —
   * and every surface says so as a notice.
   */
  partsIgnored?: string;
  /**
   * Whether the project's own tree holds anything to approve, judged at its
   * own root by the shared predicate (holdsDesign): false only for an L0 with
   * nothing below it. Absent when the tree could not be read.
   */
  approvable?: boolean;
  /** What the build inputs owe beside the approval. Empty when they hold. Never makes the state drifted. */
  inputs: InputDebt[];
  /**
   * The id (ReleaseKey.id) of the project's own release key, computed at its
   * own root: its lock record with the inputs lock beside it
   * (LockRecord.releaseKey), its own `members` included. What a family root's
   * lock records for a direct project member. Absent without a lock record,
   * and on a part's entry.
   */
  releaseKey?: string;
  /**
   * Whether a human stands behind the approval on record (lockRatified):
   * false for a lock an agent took that no human ratified since. Absent
   * without a lock record, and on a part's entry. What `lock-check
   * --require-human` at a family root judges each member project by.
   */
  ratified?: boolean;
}

/** The parts every approval identity has (`network` only when one is declared). */
const CORE_APPROVAL_PARTS = ['composition', 'design', 'rules', 'selections'];

/**
 * lock_record.missingTreeSentence — the sentence for a record that approved
 * spec files while the tree it approved is gone (no L0, no spec file below
 * it), or null when it records none. A project with an approval on record has
 * opted in: its absent tree is a deleted design, never "no tree". Pure.
 */
export function missingTreeSentence(record: { specs?: Record<string, string>; lockedAt?: unknown; lockedBy?: ApproverIdentity }): string | null {
  const count = Object.keys(record.specs ?? {}).length;
  if (count === 0) return null;
  return `The approval on record (${approvalStamp(record)}) approved ${count} spec file(s), but this project has no spec tree (.wai/specs holds no L0 and no spec file): `
    + 'the design it approved is gone, not absent — a project with an approval on record has opted in, so this is never "no tree", and nothing can be judged. '
    + 'Fix: restore it from version control (`git checkout -- .wai/specs`); to retire the design on purpose, delete .wai/lock.json in the same change.';
}

/**
 * lock_record.partsProblem — why a record's parts do not break down the
 * stateId they sit beside, or null when they do: a part every identity has is
 * missing; the stateId IS the current identity while a part differs from the
 * current one; or, under the same algorithm, the stateId differs while no part
 * does. A record `wairon upgrade` could not carry holds no parts and claims
 * none. Pure.
 */
export function gatePartsProblem(
  record: { stateId: { algorithm: string; digest: string }; parts?: Record<string, string> },
  current: { algorithm: string; digest: string; parts?: Record<string, string> },
): string | null {
  const parts = record.parts;
  // A record that carries no parts names no moved part and claims none (an upgrade that could not carry it).
  if (!parts || Object.keys(parts).length === 0) return null;
  const missing = CORE_APPROVAL_PARTS.filter((k) => typeof parts[k] !== 'string');
  if (missing.length > 0) return `they lack the part(s) every identity has: ${missing.join(', ')}`;
  if (!current.parts) return null;
  const differ = movedParts(record, current.parts);
  const sameAlgorithm = record.stateId.algorithm === current.algorithm;
  const same = sameAlgorithm && record.stateId.digest === current.digest;
  if (same && differ.length > 0) return `its stateId is the identity as it stands, yet its part(s) ${differ.join(', ')} differ from that identity's`;
  if (!same && sameAlgorithm && differ.length === 0) return 'they say no part moved, yet its stateId is not the identity as it stands';
  return null;
}

/** The words every verdict names an approval part by: what moved, said once. */
export const APPROVAL_PART_WORDS: Record<string, string> = {
  design: 'the design itself (its own specs)',
  rules: "the project's rule tuning or projectType",
  composition: '`composition`',
  network: 'the network declaration',
  selections: 'its pack selections',
};

/** The moved parts in words, joined: "the network declaration and `composition`". */
export function describeApprovalParts(parts: readonly string[]): string {
  const words = parts.map((p) => APPROVAL_PART_WORDS[p] ?? p);
  return words.length <= 1 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * lock_record.movedParts — the names of the parts that differ between a
 * record's `parts` and `current` (a part present on one side only counts as
 * moved), sorted. Pure.
 */
export function movedParts(record: { parts?: Record<string, string> }, current: Record<string, string>): string[] {
  const recorded = record.parts ?? {};
  const keys = new Set([...Object.keys(recorded), ...Object.keys(current)]);
  return [...keys].filter((k) => recorded[k] !== current[k]).sort();
}

/**
 * What `wairon upgrade` did with an approval from an earlier major: carried it without a review, or could not.
 * `cmd` is the command the hint names (`npx wairon` for a local install, which only the CLI knows).
 */
export function upgradeLine(fromFormat: number | string, carried: boolean, cmd = 'wairon'): string {
  return carried
    ? `\`${cmd} upgrade\` carried this approval over from an earlier wairon major (lock format ${fromFormat}) without a review.`
    : `\`${cmd} upgrade\` could not carry this approval over from an earlier wairon major (lock format ${fromFormat}): it reads stale until the next \`${cmd} lock\`.`;
}

/**
 * lock_record.approvalStamp — `<lockedAt> by <approver>` as every verdict
 * names an approval; a record that carries no lockedAt or no usable lockedBy
 * says so instead of `undefined by unknown`. Pure.
 */
export function approvalStamp(record: { lockedAt?: unknown; lockedBy?: ApproverIdentity }): string {
  const at = typeof record.lockedAt === 'string' && record.lockedAt.trim() !== '' ? record.lockedAt : 'at an unrecorded time';
  const who = record.lockedBy && record.lockedBy.id && record.lockedBy.id !== 'unknown' ? describeApprover(record.lockedBy) : 'an unrecorded approver';
  return `${at} by ${who}`;
}

/**
 * Whether a warning is waived from the --ci failure decision because it only
 * reflects a draft: the DRAFT_*_WARNING family always, UNUSED_COMPONENT in
 * draft context. Pure.
 */
export function isCiDraftWaivable(issue: { severity: string; code: string; draftContext?: boolean }): boolean {
  if (issue.severity !== 'warning') return false;
  if (issue.code === 'DRAFT_SUBSYSTEM_WARNING') return true;
  if (issue.code === 'DRAFT_COMPONENT_WARNING') return true;
  if (issue.code === 'UNUSED_COMPONENT') return issue.draftContext === true;
  return false;
}

/**
 * validation_result.ciBlocking — the findings that fail `wairon validate
 * --ci`: every error, and every warning but the draft-related ones --ci
 * waives; notices never count. Pure.
 */
export function ciBlockingIssues(result: ValidationResult): ValidationResult['issues'] {
  return result.issues.filter((i) => i.severity === 'error' || (i.severity === 'warning' && !isCiDraftWaivable(i)));
}

/**
 * validation_result.designOnly — this result with every issue whose code is
 * one of analysis.codes removed, `valid` recomputed over what remains, and
 * `analysis` kept: the DESIGN half, which is what a lock gates on and
 * certifies. Pure; a result with no analysis answers itself unchanged. It
 * lives beside CodeAnalysis because the partition is that value's to draw.
 */
export function designOnly(result: ValidationResult): ValidationResult {
  if (!result.analysis) return result;
  const codeCodes = new Set(result.analysis.codes ?? []);
  const issues = result.issues.filter((i) => !codeCodes.has(i.code));
  return { ...result, issues, valid: issues.every((i) => i.severity !== 'error') };
}

// ---------------------------------------------------------------------------
// lock_record — the commit-scoped lock record (.wai/lock.json) and its pure
// methods. The value and what it answers are shared vocabulary: the lock store
// (src/core/lockfile.ts) persists it, and the stage gate reads records out of
// git objects and judges them, so neither reaches into the other for them.
// ---------------------------------------------------------------------------

/**
 * lock_upgrade — provenance on a lock record `wairon upgrade` rewrote from an
 * earlier wairon major's format instead of a human re-approving it: who
 * approved and when stay the human's. Carried (the current identity written)
 * only when the upgrade proved the approved design and policy unchanged;
 * otherwise the old identity is kept, so the record reads stale until one
 * `wairon lock`.
 */
export interface LockUpgrade {
  /** ISO-8601 time the upgrade rewrote the record. */
  at: string;
  /** The wairon version that ran the upgrade; absent on a record an earlier build rewrote. */
  by?: string;
  /** The record format it was rewritten from (2 or 3 for a wairon 6 record). */
  fromFormat: number;
  /** What the upgrade compared: `specs`, and the parts it matched (or, for a record not carried, what did not). */
  compared: string[];
  /** Whether the approval was carried: true writes the current identity and its parts. */
  carried: boolean;
}

export interface LockRecord {
  /**
   * The approval identity this lock certifies (algorithm `sha256+design+policy`),
   * captured BEFORE the as-complete validation ran and confirmed unchanged
   * immediately before the record was written.
   */
  stateId: StateId;
  /** ISO-8601 lock timestamp. */
  lockedAt: string;
  /** The principal that authorized the lock (never a raw credential). */
  lockedBy: ApproverIdentity;
  /** wairon version that took the lock. Informational only: the release is no input of the approval. */
  validatorVersion: string;
  /**
   * The DESIGN half of the as-complete validation captured at lock time
   * (ValidationResult.designOnly); the code half is counted under `code`.
   */
  validationResult: { valid: boolean; errors: number; warnings: number; notices?: number };
  /** Always 'ready'. The lock IS the human gate; there is no second state. */
  status: 'ready';
  /**
   * THE APPROVAL: spec path (relative to the project root, POSIX separators; a
   * part's under `members/<alias>/<path inside the part>`) → sha256 of that
   * spec's design view in canonical form when approved. Sorted on write, so a
   * re-lock shows one changed line per spec actually re-approved.
   */
  specs: Record<string, string>;
  /** The record format: 4. Any other is refused by the lock store. */
  format: number;
  /**
   * The digest of each half of the certified approval identity (StateId.parts):
   * design, rules, composition, network (when declared) and selections. Lets a
   * later check name the part that moved. Empty on a record `wairon upgrade`
   * could not carry.
   */
  parts: Record<string, string>;
  /** Present when `wairon upgrade` rewrote this record from an earlier wairon major's format. */
  upgraded?: LockUpgrade;
  /**
   * The code-conformance results of the lock-time run with the analyzer that
   * produced them — BESIDE the approval, never part of what it certifies.
   */
  code?: CodeAnalysis;
  /**
   * The project's effective id when this lock was taken (a defaulted one
   * included). Validate reports PROJECT_ID_CHANGED when project.yaml later
   * resolves to a different id.
   */
  projectId?: string;
  /**
   * The agent that RAN the lock on the approver's behalf (its own label,
   * self-declared), when an agent ran it through sdd_lock.
   */
  lockedVia?: string;
  /**
   * The agent review the lock carried, when the settings required one: its
   * summary without the report (neither the report nor the per-spec digests is
   * committed here). A record written before this carried the digests too; it
   * reads back the same, the extra key ignored.
   */
  review?: ReviewSummary;
  /**
   * A family root's EVIDENCE beside the approval, never part of it: each
   * DIRECT PROJECT member's effective project id with the id of its own
   * release key when the root locked (ProjectApproval.releaseKey). Keyed by
   * project id, so an alias rename leaves it; a project rename re-keys it and
   * a detach drops the entry, neither owing a re-lock. Absent on a project
   * with no keyed project member.
   */
  members?: Record<string, string>;
  /** For git-backed projects: the pushed commit the PR is at. */
  commitSha?: string;
  /** For git-backed projects: the compare/PR URL a human opens to merge. */
  compareUrl?: string;
}

/**
 * lock_record.releaseKey — the release key this record and these inputs carry:
 * the record's stateId (algorithm and digest as one string) and the inputs'
 * release digest (that of an empty inputs lock when there is none) and, on a
 * family root, the record's `members` (each direct project member's own
 * release key id; left out when the record has none), so a root's key changes
 * when a member's does. Pure.
 */
export function releaseKey(record: Pick<LockRecord, 'stateId' | 'members'>, inputs?: InputsLock): ReleaseKey {
  const members = record.members && Object.keys(record.members).length > 0 ? record.members : undefined;
  return {
    stateId: `${record.stateId.algorithm}:${record.stateId.digest}`,
    inputs: releaseDigest(inputs ?? { externals: {}, packs: {} }),
    ...(members ? { members: { ...members } } : {}),
  };
}

/**
 * The `members` evidence a family root's lock records from its direct
 * members' approvals: each PROJECT member's effective project id with its own
 * release key id. A part, a member with no lock record (no key) or no usable
 * id is left out; undefined when no member has a key. Pure.
 */
export function lockMembers(approvals: readonly ProjectApproval[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const member of approvals) {
    if (member.as === 'part' || !member.projectId || !member.releaseKey) continue;
    out[member.projectId] = member.releaseKey;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Whether two lock-record `members` evidence maps differ (an absent map reads
 * as empty). Pure.
 */
export function membersMoved(a?: Record<string, string>, b?: Record<string, string>): boolean {
  const x = a ?? {};
  const y = b ?? {};
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const k of keys) if (x[k] !== y[k]) return true;
  return false;
}

/** The one part of a lock's `parts` that is not policy: the design, judged spec by spec. */
const DESIGN_PART = 'design';

/**
 * lock_record.heldBy — whether this record holds at the commit, judged from
 * what was read there: every key of `specs` has a digest equal to the
 * record's or is in `unchanged`, no own spec exists that the record does not
 * name, and every policy part of `parts` equals the one computed or is in
 * `policyUnchanged` (the digest-drift allowance: a newer build reading a key
 * an older one ignored never un-releases a version). A record carrying
 * `upgraded` is given no allowance: its caller hands `unchanged` and
 * `policyUnchanged` over empty, so every digest is compared. A key or part that only
 * the allowance holds (its digest was computed and differs, its bytes or parsed
 * fields did not change) is named in `allowed`; each one that fails is named in
 * `problems`. Carries releaseKey(inputs) and the record's ratification. Pure.
 */
export function heldBy(
  record: LockRecord,
  commit: string,
  digests: Readonly<Record<string, string>>,
  unchanged: ReadonlySet<string>,
  policy: Readonly<Record<string, string>>,
  policyUnchanged: ReadonlySet<string>,
  inputs?: InputsLock,
): HeldVerdict {
  const problems: string[] = [];
  const allowed: string[] = [];
  const has = (map: Readonly<Record<string, string>>, key: string): boolean => Object.prototype.hasOwnProperty.call(map, key);
  // Every spec the record approved: equal, allowed by unchanged bytes, changed or removed.
  for (const [key, approved] of Object.entries(record.specs)) {
    if (has(digests, key)) {
      if (digests[key] === approved) continue;
      if (unchanged.has(key)) allowed.push(key);
      else problems.push(`the spec ${key} changed since the lock`);
    } else if (!unchanged.has(key)) {
      problems.push(`the spec ${key} is gone since the lock`);
    }
  }
  // Every own spec the commit holds that the record does not name.
  const keys = new Set([...Object.keys(digests), ...unchanged]);
  for (const key of [...keys].sort()) {
    if (!has(record.specs, key)) problems.push(`the spec ${key} was added since the lock`);
  }
  // Every policy part: the record's, and any the commit now has that the record lacks.
  for (const [part, approved] of Object.entries(record.parts).filter(([p]) => p !== DESIGN_PART)) {
    if (has(policy, part)) {
      if (policy[part] === approved) continue;
      if (policyUnchanged.has(part)) allowed.push(part);
      else problems.push(`the policy part ${part} moved since the lock`);
    } else if (!policyUnchanged.has(part)) {
      problems.push(`the policy part ${part} cannot be read at the commit`);
    }
  }
  for (const part of Object.keys(policy)) {
    if (part !== DESIGN_PART && !has(record.parts, part)) problems.push(`the policy part ${part} was added since the lock`);
  }
  return { holds: problems.length === 0, commit, key: releaseKey(record, inputs), ratified: lockRatified(record), allowed, problems };
}

/**
 * Read a possibly-legacy `lockedBy` as an ApproverIdentity. Older records wrote
 * a bare string (`local:someone`, `admin:master`); that says nothing about how
 * the name was established, so it reads back as `legacy` rather than being
 * guessed into a source it may not have had.
 */
export function normalizeApprover(value: unknown): ApproverIdentity {
  if (value && typeof value === 'object' && typeof (value as ApproverIdentity).id === 'string') {
    const v = value as ApproverIdentity;
    const source: ApproverIdentity['source'] =
      v.source === 'git' || v.source === 'hosted' || v.source === 'os' || v.source === 'agent' ? v.source : 'legacy';
    return { id: v.id, ...(v.name ? { name: v.name } : {}), source };
  }
  return { id: typeof value === 'string' && value ? value : 'unknown', source: 'legacy' };
}

/**
 * The lock record format this release reads and writes. A record naming a
 * later one was written by a newer wairon, and an earlier one by an earlier
 * wairon major: neither is read as something it is not.
 */
export const LOCK_FORMAT_CURRENT = 4;

/** Whether a value is a map of string to string (a record's `specs` or `parts`). */
function isDigestMap(value: unknown): value is Record<string, string> {
  return value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((d) => typeof d === 'string');
}

/**
 * A lock record's text read as a LockRecord, or the reason it is not one
 * (LockRecordUnreadableError naming `file`): an editor's BOM is tolerated,
 * a key named twice in one object, another format than 4, a missing stateId
 * or a `specs`/`parts` that is no digest map are refused. Shared by the lock
 * store (the file on disk) and the stage gate (a record read out of git
 * objects). Pure.
 */
export function parseLockRecord(text: string, file: string): LockRecord {
  const body = text.replace(/^﻿/, '');
  if (body.trim() === '') throw new LockRecordUnreadableError(file, 'the file is empty');
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    throw new LockRecordUnreadableError(file, `it is not valid JSON (${(e as Error).message})`);
  }
  // JSON.parse keeps the LAST of two equal keys: which one a reader keeps is
  // the parser's accident, never the approver's decision — refused by path.
  const duplicate = firstDuplicateKey(body);
  if (duplicate !== null) {
    throw new LockRecordUnreadableError(file, `it names the key "${duplicate}" twice (a conflict resolved by hand leaves this), so which of the two is the record cannot be told`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    const what = raw === null ? 'null' : Array.isArray(raw) ? 'an array' : `a ${typeof raw}`;
    throw new LockRecordUnreadableError(file, `it holds ${what}, not a lock record object`);
  }
  const record = raw as Partial<LockRecord> & Record<string, unknown>;
  assertCurrentFormat(record, file);
  if (!isDigestMap(record.specs)) throw new LockRecordUnreadableError(file, 'its "specs" is not a map of spec path to digest');
  if (!isDigestMap(record.parts)) throw new LockRecordUnreadableError(file, 'its "parts" is not a map of approval part to digest');
  if (record.members !== undefined && !isDigestMap(record.members)) throw new LockRecordUnreadableError(file, 'its "members" is not a map of member project id to release key id');
  return normalizeRecord(record);
}

/** Refuse a record whose format is not this release's, or that records no approval identity. */
function assertCurrentFormat(record: Partial<LockRecord> & Record<string, unknown>, file: string): void {
  if (record.format !== undefined && (typeof record.format !== 'number' || !Number.isInteger(record.format) || record.format < 1)) {
    throw new LockRecordUnreadableError(file, `its "format" is ${JSON.stringify(record.format)}, not a lock record format`);
  }
  if (typeof record.format === 'number' && record.format > LOCK_FORMAT_CURRENT) {
    throw new LockRecordUnreadableError(file, `it is lock record format ${record.format}, written by a newer wairon (this release reads format ${LOCK_FORMAT_CURRENT}) — upgrade wairon to read it`);
  }
  const stateId = record.stateId as Partial<StateId> | undefined;
  if (!stateId || typeof stateId !== 'object' || typeof stateId.algorithm !== 'string' || typeof stateId.digest !== 'string') {
    throw new LockRecordUnreadableError(file, 'it records no approval identity ("stateId": {algorithm, digest}), so it is not a lock record');
  }
  // An earlier format was written by an earlier wairon major: `wairon upgrade` carries it into this release.
  if (record.format === undefined || record.format < LOCK_FORMAT_CURRENT) {
    throw new LockRecordUnreadableError(
      file,
      `it is lock record format ${record.format ?? 1}, written by an earlier wairon major (this release reads format ${LOCK_FORMAT_CURRENT})`,
      'Run `wairon upgrade` to bring the project to this wairon; it carries the approval over without asking for a new one when the approved design and policy are unchanged.',
    );
  }
}

/**
 * The path (`gateParts.release`) of the first key a JSON text names twice in
 * one object, or null when none is. The text is valid JSON already (parsed
 * before this runs), so a scan of strings and brackets is enough.
 */
export function firstDuplicateKey(text: string): string | null {
  type Frame = { keys: Set<string> | null; expectKey: boolean; path: string; lastKey?: string };
  const stack: Frame[] = [];
  const pathOf = (frame: Frame | undefined, key: string): string => (frame && frame.path ? `${frame.path}.${key}` : key);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && top.keys && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return pathOf(top, key);
        top.keys.add(key);
        top.lastKey = key;
        top.expectKey = false;
      }
      i = j;
    } else if (c === '{' || c === '[') {
      const top = stack[stack.length - 1];
      const segment = top ? (top.keys ? top.lastKey ?? '' : '[]') : '';
      const path = top && segment ? pathOf(top, segment) : top?.path ?? '';
      stack.push({ keys: c === '{' ? new Set<string>() : null, expectKey: c === '{', path });
    } else if (c === '}' || c === ']') {
      stack.pop();
    } else if (c === ',') {
      const top = stack[stack.length - 1];
      if (top && top.keys) top.expectKey = true;
    }
  }
  return null;
}

function normalizeRecord(raw: unknown): LockRecord {
  const record = raw as LockRecord;
  // A lockedAt that is no timestamp text is no timestamp: read as absent, so
  // no verdict prints `approved undefined` or a number as a date.
  const lockedAt = typeof (record as { lockedAt?: unknown }).lockedAt === 'string' ? record.lockedAt : '';
  return { ...record, lockedAt, lockedBy: normalizeApprover((record as { lockedBy?: unknown }).lockedBy) };
}

/**
 * lock_record.shortIdentity — an approval identity shortened for a message or an audit event:
 * its algorithm and the first 12 hex of its digest, then an ellipsis
 * (`sha256+design+policy:0123456789ab…`); text with no algorithm prefix keeps its first 12
 * characters. One spelling everywhere an identity is named in short. Pure.
 */
export function shortIdentity(id: string): string {
  const at = id.lastIndexOf(':');
  return at < 0 ? `${id.slice(0, 12)}…` : `${id.slice(0, at)}:${id.slice(at + 1, at + 13)}…`;
}

/**
 * lock_readiness.stoppedOnChanges: whether the review series stopped converging while
 * the latest agent review asks for changes — only a human can say how to go on then,
 * so a wait answers at once, and a hosted wait that ends there did not run out.
 */
export function seriesStoppedOnChanges(readiness: LockReadiness): boolean {
  return !readiness.ready && readiness.series?.stopped !== undefined
    && readiness.lastAgentReview !== undefined && readiness.lastAgentReview.verdict !== 'approved';
}

/** lock_route — where a lock run went: this checkout's own tree, or the hosted project it is bound to. */
export type LockRoute = 'local' | 'hosted';

/** lock_refusal_kind — the refusal of a lock run its caller tells apart from every other refusal. */
export type LockRefusalKind = 'not_approved';

/**
 * lock_run_report — what an agent's lock run (`wairon lock --via`) says about itself, so sdd_lock
 * judges the run by what it did and never re-decides it: where it routed, the refusal kind when it
 * refused for want of an approval or found nothing to approve, and, for a routed run that locked,
 * what the instance recorded. It travels in a file of its own, never in the run's output, which
 * echoes repository text: sdd_lock names a fresh file outside the repository in
 * WAIRON_LOCK_REPORT_FILE, the run writes the report there as JSON, and sdd_lock reads that file
 * and nothing else.
 */
export interface LockRunReport {
  /** Where the run went: this checkout's tree, or the hosted project it is bound to. */
  route: LockRoute;
  /** A routed run: the hosted project and its instance. */
  project?: string;
  url?: string;
  /** A refusal the caller tells apart: not_approved (an agent's lock the settings do not allow, refused before anything is written). */
  refusal?: LockRefusalKind;
  /** A routed run whose instance found nothing to approve (an L0 alone): nothing was written. */
  nothingToApprove?: boolean;
  /** A routed run that never reached its instance: nothing was answered, and nothing was locked. */
  unreachable?: boolean;
  /** A routed run that locked: the identity the instance certified (`<algorithm>:<digest>`), its approver, whether a human stands behind it, and whether the record already on file was kept. */
  certified?: string;
  approver?: ApproverIdentity;
  ratified?: boolean;
  kept?: boolean;
}

/** The environment variable naming the file a lock run writes its report to. */
export const LOCK_REPORT_FILE_ENV = 'WAIRON_LOCK_REPORT_FILE';

/** lock_run_report.merge — this report with the fields of a later one laid over it. Pure. */
export function mergeLockRun(report: LockRunReport | null, next: LockRunReport): LockRunReport {
  return { ...(report ?? {}), ...next };
}

/**
 * lock_run_report.parse — a report file's text read back: the report when it is one (its route
 * local or hosted, every other field of its type), null otherwise. Pure.
 */
export function parseLockRun(text: string): LockRunReport | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.route !== 'local' && r.route !== 'hosted') return null;
  const text_ = (k: string): boolean => r[k] === undefined || typeof r[k] === 'string';
  const flag = (k: string): boolean => r[k] === undefined || typeof r[k] === 'boolean';
  if (!text_('project') || !text_('url') || !text_('certified') || !flag('ratified') || !flag('kept') || !flag('nothingToApprove') || !flag('unreachable')) return null;
  if (r.refusal !== undefined && r.refusal !== 'not_approved') return null;
  const approver = r.approver as { id?: unknown; source?: unknown } | undefined;
  if (approver !== undefined && (approver === null || typeof approver !== 'object' || typeof approver.id !== 'string' || typeof approver.source !== 'string')) return null;
  return r as unknown as LockRunReport;
}
