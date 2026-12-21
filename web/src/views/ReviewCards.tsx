import { useState, type ReactNode } from 'react';
import { Badge } from '../ui';
import type { DesignReview, ReviewFinding } from '../types';
import { findingKey, type ChangeEntry, type SpecRef } from './reviewLogic';

/**
 * The review screen's cards, shared by the dev page and (later) the hosted review page. Each takes only data
 * and callbacks, so a host decides where "Show in canvas" or a jump goes. The finding card carries the seams
 * for what the server adds later: a severity, a security tag, a human ruling (ignore / undo) and a selection
 * for bulk actions; each renders only when given.
 */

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

export type FindingSeverity = 'error' | 'warning' | 'notice' | 'info';

/** One finding of an agent review. */
export function FindingCard(props: {
  refText: string;
  text: string;
  origin?: ReviewFinding['origin'];
  /** The human's ruling on it (overruled, ignored...), when there is one. */
  ruling?: string;
  /** A later server change: how serious it is. */
  severity?: FindingSeverity;
  /** A later server change: it is a security finding. */
  security?: boolean;
  target?: SpecRef | null;
  onJump?: (t: SpecRef) => void;
  /** A selection for bulk actions: the checkbox shows only with onSelect. */
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  /** Per-finding actions a host adds (ignore, undo...). */
  actions?: ReactNode;
}) {
  const tone = props.severity === 'error' ? 'bad' : props.severity === 'warning' ? 'warn' : props.severity ? 'neutral' : 'warn';
  return (
    <article className={`review-card finding-card tone-${tone}${props.ruling ? ' is-ruled' : ''}`}>
      <header className="review-card-head">
        {props.onSelect && (
          <label className="review-check" title="Select">
            <input type="checkbox" checked={!!props.selected} onChange={(e) => props.onSelect!(e.target.checked)} aria-label={`Select finding on ${props.refText}`} />
          </label>
        )}
        {props.severity && <Badge tone={tone === 'neutral' ? 'neutral' : tone}>{props.severity}</Badge>}
        {props.security && <Badge tone="bad">security</Badge>}
        {props.origin === 'recurrence' && <Badge tone="neutral">recurring</Badge>}
        <code className="review-ref">{props.refText}</code>
      </header>
      <div className="review-card-body">{props.text}</div>
      {(props.ruling || props.actions || (props.target && props.onJump)) && (
        <footer className="review-card-foot">
          {props.ruling && <span className="hint">Ruling: {props.ruling}</span>}
          <span className="spacer" />
          {props.actions}
          <JumpButton target={props.target} onJump={props.onJump} />
        </footer>
      )}
    </article>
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
 * An agent review's report as cards: its findings, then the claims it verified and those it could not, each
 * folded under its count, then the code it read. `resolve` names the spec a reference is about (for a jump).
 */
export function ReviewReportCards(props: {
  r: DesignReview;
  resolve?: (ref: string) => SpecRef | null;
  onJump?: (t: SpecRef) => void;
  /** Selection for bulk actions over the findings (keys from findingKey); no checkboxes without it. */
  selection?: { selected: ReadonlySet<string>; onToggle: (key: string) => void };
}) {
  const report = props.r.report;
  if (!report) return <p className="hint">The review recorded no report.</p>;
  const target = (ref: string) => (props.resolve ? props.resolve(ref) : null);
  return (
    <div className="review-report">
      {report.findings.length === 0 ? (
        <p className="hint">No findings.</p>
      ) : (
        <div className="review-cards">
          {report.findings.map((f, n) => {
            const key = findingKey(f, n);
            return (
              <FindingCard
                key={key}
                refText={f.ref}
                text={f.text}
                origin={f.origin}
                ruling={f.ruling}
                target={target(f.ref)}
                onJump={props.onJump}
                selected={props.selection?.selected.has(key)}
                onSelect={props.selection ? () => props.selection!.onToggle(key) : undefined}
              />
            );
          })}
        </div>
      )}
      <ClaimGroup title="Verified by the agent" count={report.checked.length}>
        {report.checked.map((c, n) => (
          <ClaimCard key={n} verified refText={c.ref} claim={c.claim} detail={c.evidence} target={target(c.ref)} onJump={props.onJump} />
        ))}
      </ClaimGroup>
      <ClaimGroup title="Not verified" count={report.unchecked.length}>
        {report.unchecked.map((u, n) => (
          <ClaimCard key={n} verified={false} refText={u.ref} claim={u.claim} detail={u.reason} target={target(u.ref)} onJump={props.onJump} />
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
