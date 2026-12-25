import type { Checkpoint, PromotionOutcome, ReleasedVersion, ResetOutcome, StageHolding, StageImpact } from '../types';

/**
 * Pure helpers of the Stages tab: the ladder as rows (each stage with the stage
 * below it, its versions newest first, which of them a revert or a prune may
 * name), a promotion outcome read as one verdict with its breaking consumers,
 * the reset source grammar, and a reset outcome as lines. Everything the server
 * decides (who may, what is refused) stays the server's: these only shape what
 * the tools answer and what the forms send.
 */

/** One stage as the panel shows it. */
export interface StageRow {
  stage: string;
  /** The stage a promotion into this one takes its version from; absent for dev. */
  below?: string;
  /** The version it holds now; absent when none. */
  holds?: string;
  /** Its versions, newest first. */
  versions: ReleasedVersion[];
  problems: string[];
  /** True for the lowest stage, dev: it holds no versions and is never promoted into. */
  dev: boolean;
}

/** Whether the ladder names any stage above dev: a project with no `stages` lists dev alone. */
export function hasStages(stages: StageHolding[]): boolean {
  return stages.length > 1;
}

/** A version's number when it is one (a stage store's), else NaN (a git commit). */
function numberOf(version: string): number {
  return /^\d+$/.test(version) ? Number(version) : Number.NaN;
}

/** Newest first: by number when both are numbers, else as the server listed them. */
export function newestFirst(versions: ReleasedVersion[]): ReleasedVersion[] {
  const indexed = versions.map((v, i) => ({ v, i }));
  indexed.sort((a, b) => {
    const na = numberOf(a.v.version);
    const nb = numberOf(b.v.version);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return nb - na;
    return a.i - b.i;
  });
  return indexed.map((x) => x.v);
}

/** The ladder as rows, lowest (dev) first, each knowing the stage below it. */
export function stageRows(stages: StageHolding[]): StageRow[] {
  return stages.map((s, i) => ({
    stage: s.stage,
    ...(i > 0 ? { below: stages[i - 1].stage } : {}),
    ...(s.holds !== undefined ? { holds: s.holds } : {}),
    versions: newestFirst(s.versions),
    problems: s.problems,
    dev: i === 0,
  }));
}

/** A version as a short label: `#3` for a stage store's number, the commit's first 8 characters otherwise. */
export function versionLabel(version: string): string {
  return /^\d+$/.test(version) ? `#${version}` : version.slice(0, 8);
}

/** The versions a revert may put back or a prune may remove: every listed version except the one held now. */
export function notHeld(row: StageRow): ReleasedVersion[] {
  return row.versions.filter((v) => v.version !== row.holds);
}

/** The whole version numbers among the given ones (what the prune and revert tools take). */
export function versionNumbers(versions: string[]): number[] {
  return versions.filter((v) => /^\d+$/.test(v)).map(Number);
}

/** What the impact of one promotion needs from the person promoting. */
export interface ImpactSummary {
  /** How the outcome reads: refused, written, the stage already held it, or answered without writing. */
  state: 'refused' | 'promoted' | 'held' | 'answered';
  /** One sentence for the head of the report. */
  headline: string;
  /** The version the stage holds after it (or would), and the one it replaces. */
  version?: number;
  replaces?: number;
  /** Each consumer that breaks, with its uses that no longer fit; a member's are named by the member. */
  breaking: { consumer: string; member?: string; uses: string[] }[];
  /** True when the promotion breaks consumers no reason covers yet: a reason promotes past them. */
  needsReason: boolean;
  /** The impact notes (what was read), the outcome's own notes and each member's line. */
  notes: string[];
}

/** Whether an impact breaks consumers: the ones it names, or the ones it counts (hiddenBroken: the caller may not read them). */
function breaks(impact: StageImpact): boolean {
  return impact.broken.length + (impact.hiddenBroken ?? 0) > 0;
}

/** The promotion outcome read as one verdict: what it does, what breaks, and whether a reason is owed. */
export function impactSummary(outcome: PromotionOutcome): ImpactSummary {
  const p = outcome.promotion;
  const version = p?.version?.number;
  const impacts: { impact: StageImpact; member?: string }[] = [
    ...(outcome.impact ? [{ impact: outcome.impact }] : []),
    ...(outcome.members ?? []).filter((m) => m.impact !== undefined).map((m) => ({ impact: m.impact!, member: m.alias })),
  ];
  const breaking = impacts.flatMap(({ impact, member }) =>
    impact.consumers
      .filter((c) => c.broken.length > 0)
      .map((c) => ({ consumer: c.project, ...(member !== undefined ? { member } : {}), uses: c.broken })),
  );
  const needsReason = impacts.some(({ impact }) => breaks(impact) && !impact.overridden);
  const notes = [
    ...impacts.map(({ impact, member }) => (member !== undefined ? `${member}: ${impact.note}` : impact.note)),
    ...(outcome.notes ?? []),
    ...(outcome.members ?? []).map(memberLine),
  ];
  const at = version !== undefined ? ` version #${version}` : '';
  const replacing = p?.replaces !== undefined ? `, replacing #${p.replaces}` : '';
  let state: ImpactSummary['state'];
  let headline: string;
  if (outcome.refusal !== undefined) {
    state = 'refused';
    headline = `Refused: ${outcome.refusal}`;
  } else if (p?.held === true) {
    state = 'held';
    headline = `${outcome.stage} already holds this release: nothing changes.`;
  } else if (p?.wrote === true) {
    state = 'promoted';
    headline = `${outcome.stage} now holds${at}${replacing}.`;
  } else {
    state = 'answered';
    headline = `${outcome.stage} would hold${at}${replacing}.${outcome.answeredOnly ? ` Nothing was written: ${outcome.answeredOnly}.` : ''}`;
  }
  return {
    state,
    headline,
    ...(version !== undefined ? { version } : {}),
    ...(p?.replaces !== undefined ? { replaces: p.replaces } : {}),
    breaking,
    needsReason,
    notes,
  };
}

/** One member of a family promotion in a line: what the promotion does with it. */
function memberLine(m: NonNullable<PromotionOutcome['members']>[number]): string {
  const who = m.projectId !== undefined ? `${m.alias} (${m.projectId})` : m.alias;
  if (m.refusal !== undefined) return `member ${who}: refuses: ${m.refusal}`;
  if (m.verified === true) return `member ${who}: verified at its own stage`;
  const p = m.promotion;
  if (p?.held === true) return `member ${who}: its stage already holds it`;
  if (p?.version !== undefined) return `member ${who}: ${p.wrote ? 'now holds' : 'would hold'} #${p.version.number}${p.replaces !== undefined ? `, replacing #${p.replaces}` : ''}`;
  return `member ${who}`;
}

/** The arguments of one sdd_host_promote_stage call. */
export function promoteArgs(stage: string, opts: { dryRun: boolean; version?: number; reason?: string }): {
  stage: string;
  dryRun?: boolean;
  version?: number;
  reason?: string;
} {
  const reason = opts.reason?.trim();
  return {
    stage,
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.dryRun ? { dryRun: true } : {}),
    ...(reason ? { reason } : {}),
  };
}

// ── Dev history ──────────────────────────────────────────────────────────────

/** A reset source as the reset reads it: `<stage>@<number>` names a released version, any other text a checkpoint. */
export type ResetSource = { kind: 'version'; stage: string; number: number } | { kind: 'checkpoint'; name: string };

/** The source typed, read; or why it cannot be sent (empty, or a malformed `<stage>@<number>`). */
export function parseResetSource(text: string): { source?: ResetSource; problem?: string } {
  const t = text.trim();
  if (t === '') return { problem: 'Choose a checkpoint or a released version (<stage>@<number>).' };
  if (t.includes('@')) {
    const m = /^([^@\s]+)@(\d+)$/.exec(t);
    if (!m) return { problem: `"${t}" is not a released version: write <stage>@<number>, e.g. staging@3.` };
    return { source: { kind: 'version', stage: m[1], number: Number(m[2]) } };
  }
  return { source: { kind: 'checkpoint', name: t } };
}

/** The source as the tool takes it. */
export function resetSourceText(source: ResetSource): string {
  return source.kind === 'version' ? `${source.stage}@${source.number}` : source.name;
}

/** Every source a reset may name: each checkpoint (newest first), then each stage's versions (`stage@number`). */
export function resetSourceOptions(checkpoints: Checkpoint[], stages: StageHolding[]): { value: string; label: string }[] {
  const out = checkpoints.map((c) => ({ value: c.name, label: `checkpoint ${c.name}${c.kept ? ' (kept)' : ''}` }));
  for (const row of stageRows(stages)) {
    for (const v of row.versions) {
      if (!/^\d+$/.test(v.version)) continue;
      const value = `${row.stage}@${v.version}`;
      out.push({ value, label: `${value}${v.version === row.holds ? ' (held now)' : ''}` });
    }
  }
  return out;
}

/**
 * Whether a reset's dry run answered that a real reset would drop changes no
 * checkpoint holds (discarded on a dry run): the reset is then offered only as
 * one that discards them, plainly saying they are lost.
 */
export function losesUnsaved(outcome: ResetOutcome | null): boolean {
  return outcome !== null && !outcome.wrote && outcome.discarded;
}

/** The arguments of one sdd_reset_dev call: a dry run never discards; a reset discards only when asked. */
export function resetArgs(source: string, opts: { dryRun: boolean; discard: boolean }): { source: string; dryRun?: boolean; discard?: boolean } {
  return { source, ...(opts.dryRun ? { dryRun: true } : opts.discard ? { discard: true } : {}) };
}

/** A reset outcome as lines: each project and what its dev is (or would be) reset to. */
export function resetLines(outcome: ResetOutcome): string[] {
  const lines = outcome.projects.map((p) =>
    p.alias === undefined ? `this project (${p.projectId}) → ${p.from}` : `member ${p.alias} (${p.projectId}) → ${p.from}`,
  );
  if (outcome.discarded) {
    lines.push(outcome.wrote ? "Dev's unsaved changes were discarded." : 'Dev holds changes no checkpoint holds: resetting loses them.');
  }
  if (outcome.wrote) lines.push(...restoredApprovalLines(outcome));
  return lines;
}

/** What a written reset says of each project's approval, as the lock record that came back reads now. */
export function restoredApprovalLines(outcome: ResetOutcome): string[] {
  const who = (p: ResetOutcome['projects'][number]): string => (p.alias === undefined ? `this project (${p.projectId})` : `member ${p.alias} (${p.projectId})`);
  const absent = outcome.projects.filter((p) => p.approval === 'absent');
  const stale = outcome.projects.filter((p) => p.approval === 'stale');
  const lines: string[] = [];
  if (absent.length > 0) lines.push(`Never approved: ${absent.map(who).join(', ')} came back with no lock record. Approve and lock the design before code follows it.`);
  if (stale.length > 0) lines.push(`A new approval is owed: the lock record that came back with ${stale.map(who).join(', ')} certifies another approval identity than the one restored: the design or the policy (rule tuning, composition, network, pack selections) moved after it.`);
  const unreported = outcome.projects.filter((p) => p.approval === undefined);
  if (unreported.length > 0) lines.push(`The approval of ${unreported.map(who).join(', ')} was not reported by the reset: check it before code follows the design.`);
  if (lines.length === 0) lines.push('The lock record came back with the design and certifies its approval identity, design and policy: no new approval is owed.');
  return lines;
}

/** The arguments of an sdd_checkpoint take: the name when one is typed, keep when asked. */
export function takeArgs(name: string, keep: boolean): { action: 'take'; name?: string; keep?: boolean } {
  const n = name.trim();
  return { action: 'take', ...(n !== '' ? { name: n } : {}), ...(keep ? { keep: true } : {}) };
}

/** The projects a checkpoint holds, in a line: its own id first, then each member by its alias path, then the members the caller may not read, counted. */
export function checkpointProjects(c: Checkpoint): string {
  const named = c.projects.map((p) => (p.alias === undefined ? p.projectId : `${p.alias} (${p.projectId})`)).join(', ');
  const hidden = c.hiddenProjects ?? 0;
  return hidden > 0 ? `${named} +${hidden} member${hidden === 1 ? '' : 's'} you cannot read` : named;
}
