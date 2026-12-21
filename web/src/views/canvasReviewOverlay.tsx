import { createRoot, type Root } from 'react-dom/client';
import type { DesignReview } from '../types';
import { relatedIds, reportAbout, resolveRef, sliceSize, type SpecRef } from './reviewLogic';
import type { ScopeNode } from './devCockpitLogic';

/**
 * The review overlay on the canvas engine: the "Changes only" dimming and the details panel's "Agent review"
 * section. The engine (web/src/canvas/engine.ts, generated from src/core/canvas.ts) offers no hook for either
 * yet, so this module is the ONE place that reaches into its shadow tree: the cytoscape instance cytoscape
 * registers on its container (`#cy`._cyreg), the `changedNode` class the engine puts on the components the
 * changes touch, and the `#panel` the engine draws. When the engine grows hooks (a handle method for a focus
 * set, a panel-extras callback with the selection), replace the bodies here and keep the callers.
 */

// ── Changes only ─────────────────────────────────────────────────────────────

interface Cy {
  nodes(sel?: string): CyCollection;
  batch(fn: () => void): void;
  on(events: string, fn: () => void): void;
  removeListener(events: string, fn: () => void): void;
  destroyed(): boolean;
}
interface CyNode {
  id(): string;
  parent(): CyCollection;
  ancestors(): CyCollection;
  descendants(): CyCollection;
  style(name: string, value: number): void;
  removeStyle(name: string): void;
}
interface CyCollection {
  length: number;
  forEach(fn: (n: CyNode) => void): void;
  id(): string;
}

function cyOf(host: HTMLElement | null): Cy | null {
  const el = host?.shadowRoot?.getElementById('cy') as (HTMLElement & { _cyreg?: { cy?: Cy } }) | null | undefined;
  const cy = el?._cyreg?.cy;
  return cy && !cy.destroyed() ? cy : null;
}

const DIM = 0.18;

interface DimState {
  on: boolean;
  cy: Cy | null;
  listener: (() => void) | null;
  frame: number;
}
type DimHost = HTMLElement & { __wrChangesOnly?: DimState };

function applyDim(host: DimHost): void {
  const st = host.__wrChangesOnly;
  const cy = st?.cy;
  if (!st || !cy || cy.destroyed()) return;
  // Kept: a marked component, the boxes around it and what is inside it.
  const keep = new Set<string>();
  cy.nodes('.changedNode').forEach((n) => {
    keep.add(n.id());
    n.ancestors().forEach((a) => keep.add(a.id()));
    n.descendants().forEach((d) => keep.add(d.id()));
  });
  cy.batch(() => {
    cy.nodes().forEach((n) => {
      // A box's opacity carries to what it holds: dim only the outermost box that is not kept.
      const p = n.parent();
      const dim = st.on && !keep.has(n.id()) && (p.length === 0 || keep.has(p.id()));
      if (dim) n.style('opacity', DIM);
      else n.removeStyle('opacity');
    });
  });
  host.shadowRoot?.querySelectorAll<HTMLElement>('.edgeOverlay, .edgeFlow').forEach((c) => {
    c.style.opacity = st.on ? '0.3' : '';
  });
}

/**
 * Dim everything on the canvas but the components the changes touch (and the boxes holding them), or undo it.
 * Follows the engine's redraws (a drill, a layout, a new mark) until switched off; call again after a remount.
 */
export function setChangesOnly(host: HTMLElement | null, on: boolean): void {
  if (!host) return;
  const h = host as DimHost;
  // Never switched on for this host: nothing to undo, and no listener to add.
  if (!on && !h.__wrChangesOnly) return;
  const st: DimState = h.__wrChangesOnly ?? { on: false, cy: null, listener: null, frame: 0 };
  h.__wrChangesOnly = st;
  st.on = on;
  const cy = cyOf(host);
  if (st.cy !== cy) {
    if (st.cy && st.listener && !st.cy.destroyed()) st.cy.removeListener('add remove', st.listener);
    st.cy = cy;
    st.listener = null;
  }
  if (cy && !st.listener) {
    // The engine rebuilds the elements on every view change and marks them after: re-apply on the next frame.
    st.listener = () => {
      if (st.frame) return;
      st.frame = requestAnimationFrame(() => {
        st.frame = 0;
        applyDim(h);
      });
    };
    cy.on('add remove', st.listener);
  }
  applyDim(h);
  // The marks land after the elements: once more on the next frame.
  st.listener?.();
}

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
    <details open>
      <summary>
        Agent review<span className="count">{sliceSize(slice)}</span>
      </summary>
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

/** What the panel shows: the spec its "Open in Specs" button names (the selection, or the view's own scope). */
function panelFocus(panel: Element): { kind: string; id: string } | null {
  const b = panel.querySelector('[data-openspec-kind]');
  const kind = b?.getAttribute('data-openspec-kind');
  const id = b?.getAttribute('data-openspec-id');
  return kind && id ? { kind, id } : null;
}

/**
 * Keep an "Agent review" section in the engine's details panel: every time the engine draws the panel, the
 * section is drawn again for what it shows. `source()` is read on every draw; call the returned `refresh`
 * when it changes, and `dispose` before the engine is torn down.
 */
export function attachPanelReview(host: HTMLElement | null, source: () => PanelReviewSource): { refresh: () => void; dispose: () => void } {
  const root = host?.shadowRoot;
  const panel = root?.getElementById('panel');
  if (!root || !panel) return { refresh: () => {}, dispose: () => {} };
  if (!root.getElementById('wr-review-css')) {
    const style = document.createElement('style');
    style.id = 'wr-review-css';
    style.textContent = PANEL_CSS;
    root.appendChild(style);
  }
  let mount: HTMLElement | null = null;
  let reactRoot: Root | null = null;
  const unmount = () => {
    const r = reactRoot;
    reactRoot = null;
    mount = null;
    // Unmounting during another render warns: defer it.
    if (r) queueMicrotask(() => r.unmount());
  };
  const draw = () => {
    const focus = panelFocus(panel);
    const pane = panel.querySelector('[data-pane="details"]') ?? panel.querySelector('.body');
    if (!focus || !pane) {
      unmount();
      return;
    }
    if (!mount || !pane.contains(mount)) {
      unmount();
      mount = document.createElement('div');
      mount.className = 'wr-review';
      pane.appendChild(mount);
      reactRoot = createRoot(mount);
    }
    reactRoot!.render(<PanelReview kind={focus.kind} id={focus.id} source={source()} />);
  };
  const observer = new MutationObserver(() => {
    // Our own section's changes are no redraw of the panel.
    if (mount && panel.contains(mount)) return;
    draw();
  });
  observer.observe(panel, { childList: true });
  draw();
  return {
    refresh: draw,
    dispose: () => {
      observer.disconnect();
      unmount();
    },
  };
}
