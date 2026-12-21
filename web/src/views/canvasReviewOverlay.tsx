import { useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DesignReview, FindingSeverity } from '../types';
import { findingBlocks, findingTarget, findingsAbout, relatedIds, reportAbout, rulingLine, severityOf, sliceSize, type SpecRef } from './reviewLogic';
import type { RuleFindings } from './ReviewCards';
import type { ScopeNode } from './devCockpitLogic';

/**
 * The dev page's review section in the canvas engine's details panel. The engine calls the host's
 * `panelExtras(focus, mount)` each time it draws the panel; this renders an "Agent review" section into that
 * mount (a React root of its own: the mount sits inside the engine's shadow root, where clicks would not reach
 * a portal of the page's root) and unmounts it before the next draw.
 */

// ── Details panel: Agent review ──────────────────────────────────────────────

/** What the panel section needs from the page. */
export interface PanelReviewSource {
  review: DesignReview | null;
  /** Whether the review is of the design as it stands (false: an earlier version). */
  current: boolean;
  nodes: ScopeNode[];
  onJump?: (t: SpecRef) => void;
  /** The review gate in force: blocking findings are marked. */
  gate?: FindingSeverity;
  /** Ignore or restore findings (the page sends the call and shows the toast); no buttons without it. */
  rule?: RuleFindings;
}

const PANEL_CSS = `
.wr-review .wr-line { color:var(--dim); font-size:12px; margin:0 0 6px; }
.wr-review .wr-sub { margin:12px 0 4px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:var(--dim); }
.wr-review .issue { word-break:break-word; }
.wr-review .issue.wr-ok { border-left-color:var(--syw-color-success, #2e9e5b); }
.wr-review .issue.wr-nv { border-left-color:var(--dim); }
.wr-review .issue .wr-detail { display:block; margin-top:4px; color:var(--dim); }
.wr-review .wr-row { display:flex; justify-content:flex-end; margin-top:6px; }
.wr-review .flowbtn { min-height:28px; }
.wr-review .wr-row { gap:6px; }
.wr-review .wr-sev { display:inline-block; margin:0 6px 0 0; padding:0 6px; border-radius:9px; font-size:10.5px; font-weight:700; text-transform:uppercase; letter-spacing:.03em; border:1px solid currentColor; }
.wr-review .wr-sev-critical { color:#fff; background:var(--syw-color-danger, #d64545); border-color:var(--syw-color-danger, #d64545); }
.wr-review .wr-sev-error, .wr-review .wr-sev-security { color:var(--syw-color-danger, #d64545); }
.wr-review .wr-sev-warning { color:var(--syw-color-warning, #c98a14); }
.wr-review .wr-sev-note { color:var(--dim); }
.wr-review .issue.wr-ruled { opacity:.65; border-left-color:var(--dim); }
.wr-review .issue.wr-error, .wr-review .issue.wr-critical { border-left-color:var(--syw-color-danger, #d64545); }
.wr-review .issue.wr-note { border-left-color:var(--dim); }
@media (pointer: coarse) { .wr-review .flowbtn { min-height:40px; padding:4px 12px; } }
`;

function PanelReview(props: { kind: string; id: string; source: PanelReviewSource }) {
  const { review, current, nodes, onJump, gate, rule } = props.source;
  const [busy, setBusy] = useState(false);
  const ids = relatedIds(props.kind, props.id, nodes);
  const slice = reportAbout(review?.report, ids);
  const findings = findingsAbout(review?.report, ids);
  if (!review || sliceSize(slice) === 0) return null;
  // A ruling is offered on the review of the design as it stands only (the server refuses an earlier one).
  const canRule = !!rule && current;
  const act = (index: number, undo: boolean) => async () => {
    setBusy(true);
    try {
      await rule!([index], undo ? { undo } : {});
    } finally {
      setBusy(false);
    }
  };
  const row = (f: { ref: string; spec?: string }, extra?: ReactNode) => {
    const t = findingTarget(f, nodes);
    const show = t && onJump;
    if (!show && !extra) return null;
    return (
      <div className="wr-row">
        {extra}
        {show && (
          <button type="button" className="flowbtn" title={`Show ${t.kind} ${t.id}`} onClick={() => onJump(t)}>
            show {t.id}
          </button>
        )}
      </div>
    );
  };
  return (
    <details open className="wr-review">
      <summary>
        Agent review<span className="count">{sliceSize(slice)}</span>
      </summary>
      <style>{PANEL_CSS}</style>
      <div className="inner">
        <p className="wr-line">
          {review.verdict === 'approved' ? 'Approved' : 'Changes requested'} by {review.reviewer.name || review.reviewer.id}
          {current ? '' : ' (an earlier version of the design)'}
        </p>
        {slice.findings.length > 0 && <div className="wr-sub">Findings</div>}
        {findings.map(({ finding: f, index }) => {
          const sev = severityOf(f);
          const blocks = current && gate ? findingBlocks(f, gate) : false;
          return (
            <div key={`f${index}`} className={`issue warning wr-${f.ruling ? 'ruled' : sev}`}>
              <span className="wr-num">#{index + 1} </span>
              <span className={`wr-sev wr-sev-${sev}`}>{sev}</span>
              {f.security && <span className="wr-sev wr-sev-security">security</span>}
              {blocks && <span className="wr-sev wr-sev-error">blocks</span>}
              <code>{f.ref}</code>
              {f.origin === 'recurrence' && <span className="sev">recurring</span>}
              <br />
              {f.text}
              {f.ruling && <span className="wr-detail">{rulingLine(f.ruling)}</span>}
              {row(
                f,
                canRule ? (
                  <button type="button" className="flowbtn" disabled={busy} onClick={act(index, !!f.ruling)}>
                    {f.ruling ? 'Restore' : 'Ignore'}
                  </button>
                ) : undefined,
              )}
            </div>
          );
        })}
        {slice.verified.length > 0 && <div className="wr-sub">Verified by the agent</div>}
        {slice.verified.map((c, n) => (
          <div key={`v${n}`} className="issue wr-ok">
            <code>{c.ref}</code>
            <br />
            {c.claim}
            {c.evidence && <span className="wr-detail">Evidence: {c.evidence}</span>}
          </div>
        ))}
        {slice.notVerified.length > 0 && <div className="wr-sub">Not verified</div>}
        {slice.notVerified.map((u, n) => (
          <div key={`u${n}`} className="issue wr-nv">
            <code>{u.ref}</code>
            <br />
            {u.claim}
            {u.reason && <span className="wr-detail">Why not: {u.reason}</span>}
          </div>
        ))}
      </div>
    </details>
  );
}

/** The selections the section speaks to: what a reviewer's reference can name. */
const REVIEWED_KINDS = new Set(['component', 'subsystem', 'type', 'group']);

/**
 * The engine's `panelExtras` hook for the agent review: `source()` is read on every panel draw (redraw the
 * panel with the handle's refreshPanel when it changes).
 */
export function panelReviewExtras(source: () => PanelReviewSource) {
  return (focus: { kind: string; id: string } | null, mount: HTMLElement): (() => void) | void => {
    if (!focus || !REVIEWED_KINDS.has(focus.kind)) return;
    const root: Root = createRoot(mount);
    root.render(<PanelReview kind={focus.kind} id={focus.id} source={source()} />);
    // Unmounting while React may be rendering warns: defer it (the engine has already dropped the mount).
    return () => queueMicrotask(() => root.unmount());
  };
}
