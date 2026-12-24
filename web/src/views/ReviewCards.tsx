import { useState, type ReactNode } from 'react';
import { post } from '../api';
import { Badge, useToast } from '../ui';
import type { DesignReview, FindingRuling, FindingSeverity, ReviewFinding } from '../types';
import {
  findingBlocks,
  findingKey,
  isStaleRuling,
  openFindingKeys,
  ruleBody,
  rulingLine,
  rulingToast,
  selectedIndices,
  severityCounts,
  severityOf,
  toggleAll,
  toggleSelected,
  undoBody,
  type ChangeEntry,
  type SpecRef,
} from './reviewLogic';

/**
 * The review screen's cards, shared by the dev page and the hosted review page. Each takes only data and
 * callbacks, so a host decides where "Show in canvas" or a jump goes, and where a ruling (ignore / restore)
 * is sent. A finding card shows its number (its 1-based stored position), its severity and security tag, and
 * a human's ruling; Ignore, Restore and the bulk selection show only when the host passes a rule callback.
 */

/** Ignore (or, with undo, restore) findings by their 0-based stored positions; the host sends the call. */
export type RuleFindings = (indices: number[], opts: { reason?: string; undo?: boolean }) => Promise<void>;

/**
 * The ruling calls of a review page: ignore or restore findings of the agent review the page shows (its
 * recorded time goes along as reviewedAt), then a toast with Undo that sends the same route with the
 * opposite action for exactly those positions. A RULING_REVIEW_STALE answer (a newer review replaced the
 * one shown) says so and reloads. Undefined while there is no agent review of the design as it stands to
 * rule on (a review of an earlier version is refused by the server, so it is never offered).
 */
export function useFindingRuling(opts: {
  /** POST /web/dev/review/rule or /web/projects/review/rule. */
  path: string;
  review: DesignReview | null | undefined;
  /** member (dev page, a direct member project) or projectId (hosted). */
  scope?: { member?: string; projectId?: string };
  reload: () => unknown;
}): RuleFindings | undefined {
  const toast = useToast();
  const review = opts.review;
  if (!review || review.by !== 'agent' || !review.report) return undefined;
  const reviewedAt = review.at;

  /** One call; false when a newer review replaced this one (said and reloaded), throws on any other refusal. */
  const send = async (body: ReturnType<typeof ruleBody>): Promise<boolean> => {
    try {
      await post<DesignReview>(opts.path, body);
    } catch (e) {
      if (isStaleRuling(e)) {
        toast.bad('A newer review replaced this one - reloaded');
        await opts.reload();
        return false;
      }
      throw e;
    }
    await opts.reload();
    return true;
  };

  return async (indices, how) => {
    if (indices.length === 0) return;
    const body = ruleBody(reviewedAt, indices, { reason: how.reason, undo: how.undo, ...opts.scope });
    // A restore's Undo ignores again with the reasons the findings carried.
    const prior: Record<number, string> = {};
    if (how.undo) {
      for (const i of indices) {
        const why = review.report?.findings[i]?.ruling?.reason;
        if (why) prior[i] = why;
      }
    }
    try {
      if (!(await send(body))) return;
    } catch (e) {
      toast.bad(e instanceof Error ? e.message : String(e));
      return;
    }
    const n = body.rulings.length;
    toast.ok(rulingToast(n, !!how.undo), {
      label: 'Undo',
      run: async () => {
        try {
          if (await send(undoBody(body, prior))) toast.ok(rulingToast(n, !how.undo));
        } catch (e) {
          toast.bad(e instanceof Error ? e.message : String(e));
        }
      },
    });
  };
}

/** A reference's jump button: shown only when the reference names a spec the host can show. */
function JumpButton(props: { target?: SpecRef | null; onJump?: (t: SpecRef) => void }) {
  if (!props.target || !props.onJump) return null;
  const t = props.target;
  return (
    <button
      type="button"
      className="syw-button syw-button--ghost btn-sm review-jump"
      title={`Show ${t.kind} ${t.id} in the canvas`}
      onClick={() => props.onJump!(t)}
    >
      Show {t.id}
    </button>
  );
}

const SEVERITY_TONE: Record<FindingSeverity, 'bad' | 'warn' | 'neutral'> = { critical: 'bad', error: 'bad', warning: 'warn', note: 'neutral' };

/** A severity chip: critical and error red (critical filled), warning amber, note grey. */
export function SeverityChip(props: { severity: FindingSeverity; count?: number }) {
  return (
    <span className={`syw-chip badge badge-${SEVERITY_TONE[props.severity]} sev-chip sev-${props.severity}`}>
      {props.count !== undefined ? `${props.count} ` : ''}
      {props.severity}
    </span>
  );
}

/** The security tag. */
export function SecurityTag() {
  return <span className="syw-chip badge badge-bad sev-chip sev-security">security</span>;
}

/** Ignore (one click, with an optional reason that expands) or Restore, for one finding. */
function RulingButtons(props: { ruled: boolean; onRule: (opts: { reason?: string; undo?: boolean }) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [withReason, setWithReason] = useState(false);
  const [reason, setReason] = useState('');
  const run = async (opts: { reason?: string; undo?: boolean }) => {
    setBusy(true);
    try {
      await props.onRule(opts);
      setWithReason(false);
      setReason('');
    } finally {
      setBusy(false);
    }
  };
  if (props.ruled) {
    return (
      <button type="button" className="syw-button btn-sm" disabled={busy} onClick={() => void run({ undo: true })}>
        Restore
      </button>
    );
  }
  return (
    <span className="ruling-buttons">
      {withReason && (
        <input
          className="syw-input ruling-reason"
          type="text"
          value={reason}
          placeholder="Why (optional)"
          aria-label="Reason for ignoring"
          autoFocus
          onChange={(e) => setReason(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void run({ reason });
            if (e.key === 'Escape') setWithReason(false);
          }}
        />
      )}
      {!withReason && (
        <button type="button" className="syw-button syw-button--ghost btn-sm" disabled={busy} title="Ignore with a reason" onClick={() => setWithReason(true)}>
          Reason...
        </button>
      )}
      <button type="button" className="syw-button btn-sm" disabled={busy} onClick={() => void run(withReason ? { reason } : {})}>
        Ignore
      </button>
    </span>
  );
}

/** One finding of an agent review. */
export function FindingCard(props: {
  refText: string;
  text: string;
  /** Its 1-based number (its stored position plus one). */
  number?: number;
  /** Its id in the review series (`R<round>.<n>`), when it has one. */
  seriesId?: string;
  origin?: ReviewFinding['origin'];
  /** The human's ruling that ignores it, when there is one. */
  ruling?: FindingRuling;
  severity?: FindingSeverity;
  security?: boolean;
  /** Whether it blocks approval under the gate in force. */
  blocking?: boolean;
  target?: SpecRef | null;
  onJump?: (t: SpecRef) => void;
  /** A selection for bulk actions: the checkbox shows only with onSelect. */
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  /** Ignore or restore this finding; no buttons without it. */
  onRule?: (opts: { reason?: string; undo?: boolean }) => Promise<void>;
  /** Further per-finding actions a host adds. */
  actions?: ReactNode;
}) {
  const sev = props.severity ?? 'error';
  const tone = props.ruling ? 'neutral' : SEVERITY_TONE[sev];
  return (
    <article className={`review-card finding-card tone-${tone}${props.ruling ? ' is-ruled' : ''}${props.blocking ? ' is-blocking' : ''}`}>
      <header className="review-card-head">
        {props.onSelect && (
          <label className="review-check" title="Select">
            <input type="checkbox" checked={!!props.selected} onChange={(e) => props.onSelect!(e.target.checked)} aria-label={`Select finding ${props.number ?? ''} on ${props.refText}`} />
          </label>
        )}
        {props.number !== undefined && <span className="finding-number">#{props.number}</span>}
        {props.seriesId && <span className="series-id" title="Its id in the review series">{props.seriesId}</span>}
        <SeverityChip severity={sev} />
        {props.security && <SecurityTag />}
        {props.ruling && <Badge tone="neutral">ignored</Badge>}
        {props.origin === 'recurrence' && <Badge tone="neutral">recurring</Badge>}
        <code className="review-ref">{props.refText}</code>
      </header>
      <div className="review-card-body">{props.text}</div>
      {(props.ruling || props.actions || props.onRule || (props.target && props.onJump)) && (
        <footer className="review-card-foot">
          {props.ruling && <span className="hint">{rulingLine(props.ruling)}</span>}
          <span className="spacer" />
          {props.actions}
          {props.onRule && <RulingButtons ruled={!!props.ruling} onRule={props.onRule} />}
          <JumpButton target={props.target} onJump={props.onJump} />
        </footer>
      )}
    </article>
  );
}

/** The bulk bar over the findings: select all open, how many are selected, one optional reason, Ignore selected. */
function BulkBar(props: { findings: ReviewFinding[]; selected: ReadonlySet<string>; setSelected: (s: Set<string>) => void; rule: RuleFindings }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const open = openFindingKeys(props.findings);
  if (open.length === 0) return null;
  const chosen = selectedIndices(props.selected).filter((i) => !props.findings[i]?.ruling);
  const allOpen = open.every((k) => props.selected.has(k));
  return (
    <div className="findings-bulk">
      <label className="review-check findings-bulk-all">
        <input type="checkbox" checked={allOpen} onChange={() => props.setSelected(toggleAll(props.selected, open))} />
        <span>Select all open</span>
      </label>
      <span className="hint">{chosen.length} selected</span>
      {chosen.length > 0 && (
        <>
          <input className="syw-input ruling-reason" type="text" value={reason} placeholder="Reason (optional)" aria-label="Reason for ignoring the selected findings" onChange={(e) => setReason(e.target.value)} />
          <button
            type="button"
            className="syw-button btn-sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await props.rule(chosen, { reason });
                props.setSelected(new Set());
                setReason('');
              } finally {
                setBusy(false);
              }
            }}
          >
            Ignore selected
          </button>
        </>
      )}
    </div>
  );
}

/** The findings' counts per severity, the security tag and the gate in force. */
export function SeverityCounts(props: { findings: ReviewFinding[] | undefined; gate?: FindingSeverity }) {
  const c = severityCounts(props.findings);
  const sevs: FindingSeverity[] = ['critical', 'error', 'warning', 'note'];
  return (
    <span className="severity-counts">
      {sevs.filter((s) => c[s] > 0).map((s) => <SeverityChip key={s} severity={s} count={c[s]} />)}
      {c.security > 0 && <span className="syw-chip badge badge-bad sev-chip sev-security">{c.security} security</span>}
      {c.ignored > 0 && <Badge tone="neutral">{c.ignored} ignored</Badge>}
      {sevs.every((s) => c[s] === 0) && c.ignored === 0 && <Badge tone="ok">none</Badge>}
      {props.gate && <span className="hint">gate: {props.gate}</span>}
    </span>
  );
}

/** One claim the agent verified (with its evidence) or could not verify (with why). */
export function ClaimCard(props: { verified: boolean; refText: string; claim: string; detail?: string; target?: SpecRef | null; onJump?: (t: SpecRef) => void }) {
  return (
    <article className={`review-card claim-card ${props.verified ? 'tone-ok' : 'tone-neutral'}`}>
      <header className="review-card-head">
        <code className="review-ref">{props.refText}</code>
      </header>
      <div className="review-card-body">{props.claim}</div>
      {(props.detail || (props.target && props.onJump)) && (
        <footer className="review-card-foot">
          {props.detail && (
            <span className="hint">
              {props.verified ? 'Evidence: ' : 'Why not: '}
              {props.detail}
            </span>
          )}
          <span className="spacer" />
          <JumpButton target={props.target} onJump={props.onJump} />
        </footer>
      )}
    </article>
  );
}

/**
 * An agent review's report as cards: its findings (numbered by stored position; with `rule`, each with
 * Ignore or Restore and a bulk selection), then the claims it verified and those it could not, each folded
 * under its count, then the code it read. `resolve` names the spec a finding is about (for a jump).
 */
export function ReviewReportCards(props: {
  r: DesignReview;
  resolve?: (f: { ref: string; spec?: string }) => SpecRef | null;
  onJump?: (t: SpecRef) => void;
  /** The review gate in force: blocking findings are marked. */
  gate?: FindingSeverity;
  /** Ignore or restore findings; read-only without it. */
  rule?: RuleFindings;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const report = props.r.report;
  if (!report) return <p className="hint">The review recorded no report.</p>;
  const target = (f: { ref: string; spec?: string }) => (props.resolve ? props.resolve(f) : null);
  const rule = props.rule;
  return (
    <div className="review-report">
      {report.findings.length === 0 ? (
        <p className="hint">No findings.</p>
      ) : (
        <>
          {rule && <BulkBar findings={report.findings} selected={selected} setSelected={setSelected} rule={rule} />}
          <div className="review-cards">
            {report.findings.map((f, n) => {
              const key = findingKey(f, n);
              return (
                <FindingCard
                  key={key}
                  number={n + 1}
                  seriesId={f.id}
                  refText={f.ref}
                  text={f.text}
                  origin={f.origin}
                  ruling={f.ruling}
                  severity={severityOf(f)}
                  security={f.security}
                  blocking={props.gate ? findingBlocks(f, props.gate) : false}
                  target={target(f)}
                  onJump={props.onJump}
                  selected={selected.has(key)}
                  onSelect={rule && !f.ruling ? () => setSelected((cur) => toggleSelected(cur, key)) : undefined}
                  onRule={rule ? (opts) => rule([n], opts) : undefined}
                />
              );
            })}
          </div>
        </>
      )}
      <ClaimGroup title="Verified by the agent" count={report.checked.length}>
        {report.checked.map((c, n) => (
          <ClaimCard key={n} verified refText={c.ref} claim={c.claim} detail={c.evidence} target={target(c)} onJump={props.onJump} />
        ))}
      </ClaimGroup>
      <ClaimGroup title="Not verified" count={report.unchecked.length}>
        {report.unchecked.map((u, n) => (
          <ClaimCard key={n} verified={false} refText={u.ref} claim={u.claim} detail={u.reason} target={target(u)} onJump={props.onJump} />
        ))}
      </ClaimGroup>
      {report.codeExamined?.length ? <p className="hint">Code examined: {report.codeExamined.join(', ')}</p> : null}
      {report.codeNotExamined?.length ? <p className="hint">Code not examined: {report.codeNotExamined.join(', ')}</p> : null}
    </div>
  );
}

function ClaimGroup(props: { title: string; count: number; children: ReactNode }) {
  if (props.count === 0) return null;
  return (
    <details className="review-fold">
      <summary>
        {props.title} <span className="review-count">{props.count}</span>
      </summary>
      <div className="review-cards">{props.children}</div>
    </details>
  );
}

const MARK_TONE: Record<string, 'ok' | 'bad' | 'warn'> = { '+': 'ok', '-': 'bad', '~': 'warn' };
const MARK_WORD: Record<string, string> = { '+': 'added', '-': 'removed', '~': 'changed' };

/** One changed spec: kind, id, what changed, Show in canvas, its field changes inline, and the viewer's seen mark. */
export function ChangeCard(props: {
  entry: ChangeEntry;
  seen?: boolean;
  onSeen?: (seen: boolean) => void;
  /** Show the spec on the canvas; no button without it (a removed spec, a kind the canvas does not draw). */
  onShow?: () => void;
  /** Open the spec in the spec editor. */
  onOpen?: () => void;
  /** The field changes, rendered when expanded; no Changes button without them. */
  changes?: () => ReactNode;
  /** Extra controls (a copy-reference button). */
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const e = props.entry;
  const m = e.spec;
  return (
    <article className={`review-card change-card${props.seen ? ' is-seen' : ''}${m.mark === '-' ? ' is-removed' : ''}`}>
      <header className="review-card-head">
        {props.onSeen && (
          <label className="review-check" title={props.seen ? 'Seen - click to clear' : 'Mark as seen'}>
            <input type="checkbox" checked={!!props.seen} onChange={(ev) => props.onSeen!(ev.target.checked)} aria-label={`Seen: ${m.id}`} />
          </label>
        )}
        <Badge tone="accent">{e.kind}</Badge>
        <Badge tone={MARK_TONE[m.mark]}>{MARK_WORD[m.mark]}</Badge>
        <code className="review-ref change-id">{m.id}</code>
      </header>
      <div className="review-card-body hint">{e.summary}</div>
      <footer className="review-card-foot">
        {props.extra}
        <span className="spacer" />
        {props.onOpen && (
          <button type="button" className="syw-button syw-button--ghost btn-sm" onClick={props.onOpen}>
            Open spec
          </button>
        )}
        {props.onShow && (
          <button type="button" className="syw-button syw-button--ghost btn-sm" onClick={props.onShow}>
            Show in canvas
          </button>
        )}
        {props.changes && m.mark === '~' && (
          <button type="button" className="syw-button btn-sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
            {open ? 'Hide changes' : 'Changes'}
          </button>
        )}
      </footer>
      {open && props.changes && <div className="change-card-diff">{props.changes()}</div>}
    </article>
  );
}

/** A small "N of M" meter (the seen count). */
export function SeenMeter(props: { seen: number; total: number }) {
  const pct = props.total === 0 ? 0 : Math.round((props.seen / props.total) * 100);
  return (
    <span className="seen-meter" title={`${props.seen} of ${props.total} changed specs marked as seen`}>
      <span className="seen-meter-bar" aria-hidden="true">
        <span style={{ width: `${pct}%` }} />
      </span>
      <span>
        {props.seen} of {props.total} seen
      </span>
    </span>
  );
}
