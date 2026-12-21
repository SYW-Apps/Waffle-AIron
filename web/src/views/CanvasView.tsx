import { useEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { get, post } from '../api';
import { AsyncView, useAsync, useToast } from '../ui';
import { useSettings } from '../settings';
import { useSession } from '../session';
import { engineTheme, engineVars } from '../theme/canvasBridge';
import { mountCanvas, type CanvasHandle } from '../canvas/engine';
import { DEMO } from '../demo/flag';
import { canvasRefs, type ProjectActionRef, type ProjectActions } from './devCockpitLogic';
import type { DesignReview, FindingSeverity } from '../types';
import { canvasTarget, findingMarks as marksOf, nodesFromModel, type SpecRef } from './reviewLogic';
import { panelReviewExtras } from './canvasReviewOverlay';
import type { RuleFindings } from './ReviewCards';

/**
 * The architecture canvas, mounted directly in React (no iframe) from the shared
 * engine (web/src/canvas/engine.ts — the VERBATIM classic renderer). The engine
 * runs inside a shadow root so its classic CSS is isolated from the app shell,
 * and follows the app's light/dark appearance. Data comes from /web/canvas-model.
 */
export function CanvasView({
  projectId,
  route = '',
  unitPrefix = '',
  changedComponents,
  onCopyRef,
  projectActions,
  onProjectAction,
  projectActionsKey,
  changesOnly = false,
  agentReview,
  reviewGate,
  ruleFindings,
}: {
  projectId: string;
  route?: string;
  /**
   * The owning org-unit path ('/'-joined, e.g. 'acme/finance', '' when unplaced),
   * prepended to every per-project URL this canvas pushes so the unit ancestry is
   * preserved across in-canvas drills. Passed verbatim (already `/`-joined).
   */
  unitPrefix?: string;
  /** The dev page's review: the components the changes touch, drawn marked on the canvas. */
  changedComponents?: string[];
  /** The dev page's review: copies a reference (a component, a dependsOn line, a method, a step); the canvas offers copy buttons only when given. */
  onCopyRef?: (text: string) => void;
  /** The dev page's project actions (approval status + Review) for the system root and member projects; the sidebar's Actions tab shows them. */
  projectActions?: (ref: ProjectActionRef) => ProjectActions | null;
  onProjectAction?: (ref: ProjectActionRef, actionId: string) => void;
  /** Changes whenever what projectActions answers changes: the sidebar is drawn again without a remount. */
  projectActionsKey?: string;
  /** The dev page's review: dim everything but the components the changes touch. */
  changesOnly?: boolean;
  /** The dev page's review: the agent review whose findings and claims the details panel shows for the selection. */
  agentReview?: { review: DesignReview; current: boolean } | null;
  /** The dev page's review: the review gate in force (the panel marks blocking findings). */
  reviewGate?: FindingSeverity;
  /** The dev page's review: ignore or restore findings from the details panel. */
  ruleFindings?: RuleFindings;
}) {
  const state = useAsync<unknown>(
    () => get('/web/canvas-model?projectId=' + encodeURIComponent(projectId)),
    [projectId],
    [`project:${projectId}`, 'projects'],
  );
  const { themeId, appearance, customThemes } = useSettings();
  // Hosted app has a /projects/<id>/specs editor to deep-link into; the local-dev
  // canvas (ctx.local) does not, so the "Open in Specs" affordance stays hidden there.
  const { ctx } = useSession();
  const isLocal = !!ctx?.local;
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  // The classic engine ships a dark ('syw') and a 'light' theme for its
  // semantic content colors; the SELECTED app palette is overlaid on the
  // chrome via CSS-variable overrides.
  const canvasTheme = engineTheme(appearance);
  const canvasVars = useMemo(() => engineVars(themeId, appearance, customThemes), [themeId, appearance, customThemes]);

  const navigate = useNavigate();
  // The review marks and the copy hook reach the engine through refs, so neither remounts the graph.
  const changedRef = useRef<string[]>(changedComponents ?? []);
  changedRef.current = changedComponents ?? [];
  const copyRef = useRef(onCopyRef);
  copyRef.current = onCopyRef;
  const hasCopy = !!onCopyRef;
  const projectActionsRef = useRef(projectActions);
  projectActionsRef.current = projectActions;
  const onProjectActionRef = useRef(onProjectAction);
  onProjectActionRef.current = onProjectAction;
  const hasProjectActions = !!projectActions;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<CanvasHandle | null>(null);
  const changesOnlyRef = useRef(changesOnly);
  changesOnlyRef.current = changesOnly;
  const agentReviewRef = useRef(agentReview);
  agentReviewRef.current = agentReview;
  const reviewGateRef = useRef(reviewGate);
  reviewGateRef.current = reviewGate;
  const ruleRef = useRef(ruleFindings);
  ruleRef.current = ruleFindings;

  // A refetch that answers the same model keeps the mounted graph (and the reader's
  // pan and zoom): the mount effect follows the model's content, not each response.
  const modelText = useMemo(() => (state.data === undefined ? '' : JSON.stringify(state.data)), [state.data]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => state.data, [modelText]);
  // The model's specs as scope nodes: what the panel's review section matches references against.
  const modelNodes = useMemo(() => nodesFromModel(model), [model]);
  const modelNodesRef = useRef(modelNodes);
  modelNodesRef.current = modelNodes;
  // The highest open finding severity per node a finding of the review of the design as it stands names
  // (its spec, else its reference), for a severity dot on that node.
  const findingMarks = useMemo(
    () => (agentReview?.current ? marksOf(agentReview.review.report?.findings, modelNodes) : {}),
    [agentReview, modelNodes],
  );
  const marksRef = useRef(findingMarks);
  marksRef.current = findingMarks;
  // A jump from a review reference: the view holding that spec, with a component selected.
  const jumpRef = useRef<(t: SpecRef) => void>(() => {});
  // The route we last synced with the engine (either seeded at mount, pushed to
  // the URL from an in-canvas drill, or applied from the URL). Used to skip
  // redundant openRoute calls and redundant history pushes — the engine already
  // suppresses the URL->engine->URL echo, this just avoids the extra churn.
  const lastRouteRef = useRef<string>(route);
  // Keep the freshest values reachable from the (mount-only) engine callback
  // without re-mounting on every route/nav change.
  const routeRef = useRef<string>(route);
  const projectIdRef = useRef<string>(projectId);
  const unitPrefixRef = useRef<string>(unitPrefix);
  routeRef.current = route;
  projectIdRef.current = projectId;
  unitPrefixRef.current = unitPrefix;

  // Stage G — Specs editor deep links (both name the component in the hash so they
  // work from the parent view too): #focus=<comp> highlights the component;
  // #flow=<comp>~<method> also opens that method's narrative modal.
  const location = useLocation();
  const hashCmd = useMemo(() => {
    const h = location.hash || '';
    let m = /^#flow=(.+?)~(.+)$/.exec(h);
    if (m) return { flow: { comp: m[1], method: m[2], mode: 'flow' as const } };
    m = /^#focus=(.+)$/.exec(h);
    if (m) return { select: { comp: m[1] } };
    return {} as { flow?: { comp: string; method: string; mode: 'flow' }; select?: { comp: string } };
  }, [location.hash]);
  const hashCmdRef = useRef(hashCmd);
  hashCmdRef.current = hashCmd;

  /** The network view's URL for this project, keeping the unit ancestry. */
  const networkUrl = (): string => {
    const up = unitPrefixRef.current;
    return '/canvas/' + (up ? up + '/' : '') + encodeURIComponent(projectIdRef.current) + '/network';
  };
  jumpRef.current = (t: SpecRef) => {
    const target = canvasTarget(t.kind, t.id, modelNodesRef.current);
    if (!target) return;
    const up = unitPrefixRef.current;
    navigate(
      '/canvas/' + (up ? up + '/' : '') + encodeURIComponent(projectIdRef.current) + (target.route ? '/' + target.route : '') + (target.focus ? '#focus=' + target.focus : ''),
    );
  };

  // A project whose diagram config opens on the network view (defaultView:
  // network) lands there — unless the visitor just came back to the components.
  useEffect(() => {
    const diagram = (model as { system?: { diagram?: { defaultView?: string } } } | undefined)?.system?.diagram;
    const back = (location.state as { components?: boolean } | null)?.components;
    if (diagram?.defaultView === 'network' && route === '' && !back) navigate(networkUrl(), { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  // Mount (or remount) whenever a fresh model arrives; tear down on unmount.
  // NOTE: `route` is intentionally NOT a dependency — drill-down must not remount
  // the graph; it drives the engine via openRoute (the effect below) instead.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || model === undefined) return;
    lastRouteRef.current = routeRef.current;
    // embed: trims the classic chrome that's redundant inside the app (its own
    // brand mark + Theme toggle — the app owns both).
    const handle = mountCanvas(host, model, {
      shadow: true,
      theme: canvasTheme,
      vars: canvasVars,
      embed: true,
      // The dev page's review: marked components, and the copy-reference buttons.
      changedComponents: changedRef.current,
      refs: hasCopy ? canvasRefs : undefined,
      onCopyRef: hasCopy ? (text: string) => copyRef.current?.(text) : undefined,
      projectActions: hasProjectActions ? (ref: ProjectActionRef) => projectActionsRef.current?.(ref) ?? null : undefined,
      onProjectAction: hasProjectActions ? (ref: ProjectActionRef, id: string) => onProjectActionRef.current?.(ref, id) : undefined,
      currentProjectId: projectId,
      // The issues overlay's first-visit default: on for the local development server (a reader's own
      // toggle is remembered and wins), off in the hosted app.
      showIssues: isLocal,
      // Stage J: seed the initial view from the URL route so a deep link renders
      // its scope immediately (no root-first flash).
      initialRoute: routeRef.current,
      // Stage J: push in-canvas navigation into the URL path. Only navigate when
      // the target differs from the current location (avoid redundant history).
      onViewChange: (r: string) => {
        const up = unitPrefixRef.current;
        const target =
          '/canvas/' + (up ? up + '/' : '') + encodeURIComponent(projectIdRef.current) + (r ? '/' + r : '');
        lastRouteRef.current = r;
        if (target !== window.location.pathname) navigate(target);
      },
      // "View OpenAPI" on an API-exposing component opens the project's full
      // (combined) surface as an interactive Swagger UI page. When the affordance
      // carries a tag (a specific portal's L0 gateway entry id) we deep-link to
      // that section; a subsystem/project passes '' and opens the whole document.
      // A portal opens its OWN named spec (?spec=<portalId>); a subsystem/project
      // passes '' → the landing page listing every per-portal spec (multi-portal)
      // or the single doc (one portal).
      hideOpenApi: DEMO,
      onOpenApi: DEMO
        ? undefined
        : (tag?: string) =>
            window.open(
              `/web/openapi?projectId=${encodeURIComponent(projectIdRef.current)}` + (tag ? `&spec=${encodeURIComponent(tag)}` : ''),
              '_blank',
              'noopener',
            ),
      // Stage G: deep-link the focused spec into the Specs value editor. Encodes
      // the qualified id as path segments (`::` → `/`, no %3A) so the editor URL
      // mirrors the same hierarchy the canvas uses. The editor lives at a
      // different route per mode: the hosted app scopes it to a project
      // (/projects/<id>/specs/…), the local dev shell has only one project and
      // mounts it at /specs/… — the button itself is the same affordance.
      onOpenSpec: (kind: string, id: string) => {
        const idPath = id ? id.split('::').map(encodeURIComponent).join('/') : '';
        const tail = kind + (idPath ? '/' + idPath : '');
        navigate(isLocal ? '/specs/' + tail : '/projects/' + encodeURIComponent(projectIdRef.current) + '/specs/' + tail);
      },
      // A project node carrying a record id (a member, or an external whose hosted
      // record the caller may read) opens that project's own page. The server
      // stamps recordId only on records the caller may read, so a node without
      // one never offers the link.
      // The local dev page shows the one project it serves: its own page would be this same canvas, so no hook.
      onOpenProject: DEMO || isLocal ? undefined : (recordId: string) => navigate('/projects/' + encodeURIComponent(recordId)),
      // "Open in editor" on a component's source files: the local dev server only (it opens the file in the
      // developer's editor); a hosted app, shared page or downloaded file gets no hook, so no button.
      onOpenSource:
        isLocal && !DEMO
          ? (file: string) => {
              post<{ opened: boolean; editor?: string; reason?: string }>('/web/dev/open', { file })
                .then((r) => {
                  if (!r.opened) toastRef.current.bad(r.reason || 'Could not open the file in an editor');
                })
                .catch((e) => toastRef.current.bad(e instanceof Error ? e.message : String(e)));
            }
          : undefined,
      // The Network mode tab opens the derived network view (/canvas/<project>/network).
      onOpenNetwork: DEMO ? undefined : () => navigate(networkUrl()),
      // Stage G: focus a component / open a method's narrative modal when the URL hash asks.
      initialFlow: hashCmdRef.current.flow,
      initialSelect: hashCmdRef.current.select,
      // The dev page's review: the details panel's Agent review section for what the panel shows. Only where
      // the page passes a review; the hosted canvas gets no section.
      panelExtras:
        agentReviewRef.current === undefined
          ? undefined
          : panelReviewExtras(() => ({
              review: agentReviewRef.current?.review ?? null,
              current: !!agentReviewRef.current?.current,
              nodes: modelNodesRef.current,
              onJump: (t: SpecRef) => jumpRef.current(t),
              gate: reviewGateRef.current,
              rule: ruleRef.current ? (indices, how) => ruleRef.current!(indices, how) : undefined,
            })),
    });
    handleRef.current = handle;
    if (changesOnlyRef.current) handle.highlight(changedRef.current);
    applyFindingMarks(handle, marksRef.current);
    return () => {
      handle.destroy();
      handleRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  // Stage J: when the route changes from OUTSIDE the engine (browser back/forward,
  // a legacy redirect, or any external navigation), drive the mounted engine to
  // that view. Skipped when the route already matches what the engine reported —
  // and the engine suppresses the onViewChange echo, so there is no loop.
  useEffect(() => {
    if (route === lastRouteRef.current) return;
    lastRouteRef.current = route;
    handleRef.current?.openRoute(route);
  }, [route]);

  // A focus asked for after the mount (the review screen's "Show in canvas" while the canvas is open): select it
  // in the view the route effect above just opened. At mount the engine takes it from initialSelect.
  const focusComp = hashCmd.select?.comp ?? hashCmd.flow?.comp ?? '';
  const appliedFocusRef = useRef(focusComp);
  useEffect(() => {
    if (focusComp === appliedFocusRef.current) return;
    appliedFocusRef.current = focusComp;
    if (focusComp) handleRef.current?.select('component', focusComp);
  }, [focusComp]);

  // The review's marked components follow the page's review state without remounting the graph.
  const changedKey = (changedComponents ?? []).join('|');
  useEffect(() => {
    handleRef.current?.setChanged(changedRef.current);
  }, [changedKey]);

  // Changes only follows its toggle and the marked components; the panel's review section follows the review.
  useEffect(() => {
    if (changesOnly) handleRef.current?.highlight(changedRef.current);
    else handleRef.current?.clearHighlight();
  }, [changesOnly, changedKey]);
  // A ruling changes no time or state id, so the key also follows which findings are ignored, and the gate.
  const agentReviewKey = agentReview
    ? `${agentReview.review.stateId}|${agentReview.review.at}|${agentReview.current}|${reviewGate ?? ''}|${!!ruleFindings}|${(agentReview.review.report?.findings ?? []).map((f) => (f.ruling ? 1 : 0)).join('')}`
    : '';
  const firstReviewDraw = useRef(true);
  useEffect(() => {
    if (firstReviewDraw.current) {
      firstReviewDraw.current = false;
      return;
    }
    handleRef.current?.refreshPanel();
  }, [agentReviewKey]);

  // The severity dots follow the open findings without remounting the graph.
  const marksKey = JSON.stringify(findingMarks);
  useEffect(() => {
    if (handleRef.current) applyFindingMarks(handleRef.current, marksRef.current);
  }, [marksKey]);

  // The dev page's project actions changed (the approval moved): draw the sidebar again.
  useEffect(() => {
    handleRef.current?.refreshPanel();
  }, [projectActionsKey]);

  // Follow the app theme (palette + appearance) without remounting the graph.
  useEffect(() => {
    handleRef.current?.setTheme(canvasTheme, canvasVars);
  }, [canvasTheme, canvasVars]);

  // While the gate runs on after a change (or has not answered yet), the canvas is drawn with the
  // last known findings, or none: say so, until the server's nudge brings the gate's answer.
  // (The static demo is a finished recording: it never says it is checking.)
  const findingsState = DEMO ? undefined : (model as { findingsState?: string } | undefined)?.findingsState;
  // The nudge can be missed — the gate answered before the realtime socket held this page's
  // subscription (a fresh `wairon dev` start, a reconnect) — and the note would then stay up
  // for good. So while the findings are not current, ask again on a backing-off timer; an answer
  // with the same model keeps the mounted graph, so the extra asks cost the reader nothing.
  const checking = findingsState === 'stale' || findingsState === 'pending';
  const recheckRef = useRef(0);
  const reloadRef = useRef(state.reload);
  reloadRef.current = state.reload;
  useEffect(() => {
    if (!checking) {
      recheckRef.current = 0;
      return;
    }
    const delay = Math.min(30000, 3000 * 2 ** recheckRef.current);
    const timer = setTimeout(() => {
      recheckRef.current += 1;
      reloadRef.current();
    }, delay);
    return () => clearTimeout(timer);
  }, [checking, model]);
  return (
    <AsyncView state={state}>
      {() => (
        <>
          <div ref={hostRef} className="canvas-host" />
          {findingsState === 'stale' || findingsState === 'pending' ? (
            <div className="canvas-findings-state" role="status">
              {findingsState === 'stale' ? 'Checking… findings are from before the last change' : 'Checking… findings appear when the check finishes'}
            </div>
          ) : null}
        </>
      )}
    </AsyncView>
  );
}

/**
 * Hand the severity dots to the engine. The engine (generated from src/core/canvas.ts) has no node-mark hook
 * for review findings yet; once its handle offers setFindingMarks(marks) the dots draw, until then this is a no-op.
 */
function applyFindingMarks(handle: CanvasHandle, marks: Record<string, FindingSeverity> | undefined): void {
  const h = handle as CanvasHandle & { setFindingMarks?: (m: Record<string, FindingSeverity>) => void };
  if (typeof h.setFindingMarks === 'function') h.setFindingMarks(marks ?? {});
}
