import { createRoot, type Root } from 'react-dom/client';
import type { DesignReview } from '../types';
import { relatedIds, reportAbout, resolveRef, sliceSize, type SpecRef } from './reviewLogic';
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
@media (pointer: coarse) { .wr-review .flowbtn { min-height:40px; padding:4px 12px; } }
`;

function PanelReview(props: { kind: string; id: string; source: PanelReviewSource }) {
  const { review, current, nodes, onJump } = props.source;
  const ids = relatedIds(props.kind, props.id, nodes);
  const slice = reportAbout(review?.report, ids);
  if (!review || sliceSize(slice) === 0) return null;
  const jump = (ref: string) => {
    const t = resolveRef(ref, nodes);
    if (!t || !onJump) return null;
    return (
      <div className="wr-row">
        <button type="button" className="flowbtn" title={`Show ${t.kind} ${t.id}`} onClick={() => onJump(t)}>
          show {t.id}
        </button>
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
        {slice.findings.map((f, n) => (
          <div key={`f${n}`} className="issue warning">
            <code>{f.ref}</code>
            {f.origin === 'recurrence' && <span className="sev">recurring</span>}
            <br />
            {f.text}
            {f.ruling && <span className="wr-detail">Ruling: {f.ruling}</span>}
            {jump(f.ref)}
          </div>
        ))}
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
