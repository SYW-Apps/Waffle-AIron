import { authenticateSession } from './auth.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import * as webproject from './webproject.js';
import { existingProjectRoot, listFamilyRecords, resolveProjectRoot } from './projects.js';
import { runWithProjectBinding, runWithProjectRoot } from '../utils/fs.js';
import * as hostCore from './adapters/core.js';
import * as hostSurfaces from './adapters/surfaces.js';
import * as hostNetwork from './adapters/network.js';
import * as hostValidator from './adapters/validator.js';
import { validateAsCompleteAsync } from './adapters/validator.js';
import { swaggerUiPage } from './swagger.js';
import { generateLandscape } from './landscape.js';
import * as viewCache from './view-cache.js';
import type { CachedView } from './view-cache.js';
import { publishNudge } from './realtime.js';
import type { FamilyMember } from '../core/index.js';
import type { FindingsState } from '../core/canvas.js';
import type { ValidationResult, ValidationIssue } from '../core/validation.js';
import type { ExternalStatus } from '../models/index.js';
import { readExternalSource } from '../models/project.js';
import type { HostConfig, HostedProjectRecord, LandscapeGraphModel, WebGraphModel, WebGraphNode, WebGraphNodeKind } from './types.js';
import { files } from '../io/index.js';
import * as path from 'path';

/**
 * web_graph_orchestrator.appDocument — the built, self-contained React web UI
 * (dist/webapp.html, produced by `npm run build:web` + scripts/embed-web.mjs), or
 * null when this build does not carry it. Resolved from __dirname with the same
 * candidate-path pattern the canvas templates use, so it works from the bundled
 * dist entry, the CLI entry, and `tsx` dev (reading web/dist directly). A cheap
 * read-through — the app document is fetched once per navigation, so no caching
 * is warranted.
 */
export function appDocument(): string | null {
  const candidates = [
    path.resolve(__dirname, 'webapp.html'), // dist/index.js -> dist/webapp.html
    path.resolve(__dirname, '..', 'webapp.html'), // dist/cli/index.js -> dist/webapp.html
    path.resolve(__dirname, '..', '..', 'web', 'dist', 'index.html'), // tsx dev: src/server -> web/dist
  ];
  for (const candidate of candidates) {
    try {
      if (files.exists(candidate)) return files.readText(candidate);
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Web Graph Orchestrator (sdd_host): the live level-of-detail graph and the
// per-project reads of the unified web UI. Authenticates the browser session to
// a Principal, then reshapes the already-scoped hosted landscape or projects one
// authorized project's spec tree (canvas, canvas model, externals, members,
// network, OpenAPI) within the caller's reach. The portal (web.ts) reaches these
// directly.
// ---------------------------------------------------------------------------

/**
 * Return the live level-of-detail graph for the requested tier and detail level by
 * delegating to the web graph orchestrator, which authenticates the session and
 * scopes the result.
 */
export function getGraph(
  cfg: HostConfig,
  sessionId: string,
  tier: string,
  projectId: string,
  level: number,
): Promise<WebGraphModel> {
  return getWebGraph(cfg, sessionId, tier, projectId, level); // step 1 (delegate)
}

/**
 * Return the interactive architecture canvas HTML for the requested project by
 * delegating to the web graph orchestrator, which authenticates the session and
 * scopes the result to the principal's authorized projects.
 */
export function getProjectCanvas(cfg: HostConfig, sessionId: string, projectId: string): string {
  return getWebProjectCanvas(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's canvas model (data, not HTML) by delegating to
 * the web graph orchestrator, which authenticates the session and scopes the
 * result to the principal's authorized projects.
 */
export function getProjectCanvasModel(cfg: HostConfig, sessionId: string, projectId: string): Promise<unknown> {
  return getWebProjectCanvasModel(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's relation health — its externals status, one
 * entry per external — by delegating to the web graph orchestrator, which
 * authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectExternals(cfg: HostConfig, sessionId: string, projectId: string): ExternalStatus[] {
  return getWebProjectExternals(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return the members one authorized project declares by delegating to the web graph
 * orchestrator, which authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectMembers(cfg: HostConfig, sessionId: string, projectId: string): FamilyMember[] {
  return getWebProjectMembers(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's network view — its declared networks, the
 * workloads inside them, the gateways and the allowed flows per workload pair,
 * derived from the design — by delegating to the web graph orchestrator, which
 * authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectNetwork(cfg: HostConfig, sessionId: string, projectId: string): hostNetwork.NetworkViewModel {
  return getWebProjectNetwork(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's API explorer page by delegating to the web
 * graph orchestrator, which authenticates the session, scopes the project and
 * chooses between the explorer and the index of the project's APIs.
 */
export function getProjectOpenApi(cfg: HostConfig, sessionId: string, projectId: string, portalId?: string): string {
  return getWebProjectOpenApi(cfg, sessionId, projectId, portalId); // step 1 (delegate)
}

// ── Web Graph Orchestrator ─────────────────────────────────────────────────────

/**
 * Resolve the session to a Principal (rejecting an expired/absent session as
 * unauthenticated). For tier 'landscape', delegate to the landscape orchestrator's
 * already-scoped generation (presenting the session id as the credential per the
 * auth bridge) and reshape the LandscapeGraphModel into a level-of-detail
 * WebGraphModel. For tier 'project', resolve+bind the requested project's isolated
 * root within the principal's authorized set (cross-project → Forbidden), project
 * its spec tree at the requested level, overlay validator issues as per-node issue
 * counts, and return it. An unknown tier is rejected.
 */
export async function getWebGraph(
  cfg: HostConfig,
  sessionId: string,
  tier: string,
  projectId: string,
  level: number,
): Promise<WebGraphModel> {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) throw new UnauthenticatedError();

  switch (tier) {
    // step 2
    case 'landscape': {
      // step 3: present the session id as the credential (the auth bridge — a
      // session resolves to a Principal exactly like a bearer). The landscape
      // orchestrator applies its own landscape:read scoping.
      const landscape = generateLandscape(cfg, sessionId, 'instance');
      return reshapeLandscapeGraph(landscape, level); // steps 4–5
    }
    case 'project': {
      // step 6: authorize on the RESOLVED, org-unit-aware mcp:read scope — the
      // same scoped set the web project orchestrator lists. The flat
      // principal.projects projection carries a literal '*' for a unit-scoped
      // '*'+orgUnitId grant, so the authorized-set bind alone would read
      // ANOTHER tenant's spec tree; the scoped project list bounds a unit
      // grant to its subtree. Then resolve+bind the project's isolated root
      // (out-of-scope, unknown, and inactive all yield the same Forbidden — no
      // existence leak).
      if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
        throw new ForbiddenError('project not authorized or unknown');
      }
      const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
      if (!root) {
        throw new ForbiddenError('project not authorized or unknown');
      }
      // Steps 7-9: the graph kept for this project and level, if any.
      const key = 'graph\u0000' + projectId + '\u0000' + String(level);
      const kept = viewCache.read(key);
      // Step 10: nothing changed since it was built with the gate's current findings.
      if (kept?.current) return kept.model as WebGraphModel; // step 21
      return runWithProjectRoot(root, async () => {
        const version = viewCache.version(); // step 11
        const graph = hostCore.buildProjectGraph(level); // step 12
        // Step 13: the gate, waited for at most a moment; a gate that fails fails the read, as before.
        const gate = validateAsCompleteAsync();
        const drawn = await findingsWithin(gate, kept, 'throw'); // step 14
        // Step 15: overlay and stamp.
        const model: WebGraphModel = { ...overlayProjectIssues(graph, drawn.issues, projectId, level), findingsState: drawn.state };
        // Steps 16-17: kept current only when its findings are and nothing changed while it was built.
        viewCache.write(key, { model, issues: drawn.issues, current: drawn.state === 'current' && viewCache.version() === version });
        // Steps 18-19: a gate still running nudges the page when it answers.
        if (drawn.state !== 'current') nudgeWhenAnswered(gate, projectId);
        return model; // step 20
      });
    }
    default:
      throw new Error('unsupported graph tier'); // step 22
  }
}

/**
 * Render ONE authorized project's interactive architecture canvas as a
 * self-contained HTML string, reusing the SAME engine as the static
 * `wairon diagram --format canvas` export (renderCanvasHtml: Cytoscape layout,
 * edge routing, type-ERD/database views, search, resizable details sidebar) —
 * NOT a second renderer. Resolve the session to a Principal (an expired/absent
 * session is unauthenticated), resolve+bind the requested project's isolated root
 * within the principal's authorized set (an out-of-scope or unknown project
 * resolves to null → Forbidden, no existence leak), then render the 'canvas'
 * diagram over the bound spec tree via the host core adapter.
 */
export function getWebProjectCanvas(cfg: HostConfig, sessionId: string, projectId: string): string {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) throw new UnauthenticatedError();

  // step 2: authorize on the RESOLVED, org-unit-aware mcp:read scope (the same
  // scoped set the web project orchestrator lists — a unit-scoped '*'+orgUnitId
  // grant projects a flat '*' into principal.projects and must NOT render
  // another tenant's canvas), then resolve+bind within the principal's
  // authorized set.
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) {
    throw new ForbiddenError('project not authorized or unknown');
  }

  // Steps 5-6: the family's relation health, read within the caller's reach —
  // the listed projects, exactly as the canvas model and the Relations tab read,
  // so a member or producer outside it is unavailable, never read and never ok.
  const listed = webproject.listProjects(cfg, sessionId);
  const relations = runWithProjectBinding(root, readReach(cfg, projectId, root, listed), () => hostValidator.familyRelations());
  // Step 7: render the interactive canvas over the bound tree, each consumption
  // edge carrying its relation's health.
  return runWithProjectRoot(root, () => hostCore.renderDiagram('canvas', relations));
}

/**
 * The full CanvasModel (data, not HTML) for one authorized project — the JSON
 * sibling of getWebProjectCanvas. Same scoped authorization: authenticate the
 * session, confirm the project is in the caller's resolved mcp:read set (cross-
 * project → Forbidden), bind its isolated root, and build the model over the
 * bound tree. Consumed by the web app's in-React canvas renderer so it mounts the
 * shared renderer directly instead of iframing the static HTML.
 */
export async function getWebProjectCanvasModel(cfg: HostConfig, sessionId: string, projectId: string): Promise<unknown> {
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  // Steps 5-6: the family's relation health, read within the caller's reach —
  // the listed projects, exactly as the Relations tab reads — so a member or
  // producer outside it is unavailable, never ok.
  const listed = webproject.listProjects(cfg, sessionId);
  // Steps 6-7: the model kept for this project and this reach (the reach decides the relation
  // health and the project links, so callers with different reach never share one).
  const key = 'canvas\u0000' + projectId + '\u0000' + listed.map((r) => r.id).sort().join(',');
  const kept = viewCache.read(key);
  // Step 8: nothing changed since it was built with the gate's current findings.
  if (kept?.current) return kept.model; // step 22
  const version = viewCache.version(); // step 9
  const relations = runWithProjectBinding(root, readReach(cfg, projectId, root, listed), () => hostValidator.familyRelations()); // step 10
  // Step 11: the owner's gate, off the serving thread, waited for at most a moment, so a cold run
  // holds up neither this read nor the server's other requests and its live connections.
  const gate = runWithProjectRoot(root, () => hostValidator.validateProjectAsync());
  // Step 12: a gate that cannot run draws no findings rather than fail the read, as the build itself does.
  const drawn = await findingsWithin(gate, kept, 'none');
  // Step 13: the model, each consumption edge carrying its relation's health, drawn
  // with the step-12 findings so the build runs no gate of its own.
  const built = runWithProjectRoot(root, () => hostCore.buildCanvasDataModel(relations, drawn.issues));
  // Steps 14-16: the family canvas — a member project node is linked to its
  // member's record, and an external project node to the hosted record its
  // external names, only when the caller may read that record; any other node
  // stays unlinked (no id leaks).
  const readable = new Set(listed.map((r) => r.id));
  const members = new Set(listFamilyRecords(cfg.dataDir, projectId).filter((r) => r.parentProjectId !== undefined).map((r) => r.id));
  const hostedOf = externalRecords(runWithProjectRoot(root, () => hostCore.loadProjectConfig()));
  const model = withProjectLinks(built, (node) => {
    const id = node.external ? hostedOf.get(node.id) : node.id;
    if (id === undefined || !readable.has(id)) return undefined;
    return node.external || members.has(id) ? id : undefined;
  });
  model.findingsState = drawn.state;
  // Steps 17-18: kept current only when its findings are and nothing changed while it was built.
  viewCache.write(key, { model, issues: drawn.issues, current: drawn.state === 'current' && viewCache.version() === version });
  // Steps 19-20: a gate still running nudges the page when it answers.
  if (drawn.state !== 'current') nudgeWhenAnswered(gate, projectId);
  return model; // step 21
}

/** How long a read waits for the gate before it draws the last known findings. */
export const GATE_WAIT_MS = 1500;

/** The findings a view is drawn with, and how current they are. */
export interface DrawnFindings {
  issues: ValidationIssue[];
  state: FindingsState;
}

/**
 * The gate's findings, as current, when it answers within GATE_WAIT_MS; else the kept view's
 * findings, as stale, or none, as pending. A gate that fails within the wait draws no findings
 * ('none') or fails the read ('throw').
 */
export async function findingsWithin(gate: Promise<ValidationResult>, kept: CachedView | undefined, onFailure: 'none' | 'throw'): Promise<DrawnFindings> {
  const late = Symbol('late');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<typeof late>((resolve) => {
    timer = setTimeout(() => resolve(late), GATE_WAIT_MS);
  });
  const answer = gate.then(
    (v) => v.issues,
    (err: unknown) => {
      if (onFailure === 'throw') throw err;
      return [] as ValidationIssue[];
    },
  );
  try {
    const first = await Promise.race([answer, wait]);
    if (first !== late) return { issues: first, state: 'current' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // The late answer is awaited by nudgeWhenAnswered; its failure is no unhandled rejection.
  answer.catch(() => undefined);
  return kept ? { issues: kept.issues, state: 'stale' } : { issues: [], state: 'pending' };
}

/** When a gate the read left running answers (or fails), nudge the project's channel without outdating the kept views. */
function nudgeWhenAnswered(gate: Promise<unknown>, projectId: string): void {
  const nudge = (): void => publishNudge('project:' + projectId);
  gate.then(nudge, nudge);
}

/**
 * web_graph_orchestrator.outdate — every kept view stops being current, keeping each view
 * and its findings. The realtime change publication calls it before each change nudge.
 */
export function outdateViews(): void {
  viewCache.outdate(); // step 1
} // step 2

/** Each declared external's alias → the hosted record its `source.hosted` names. */
function externalRecords(config: { externals?: Record<string, { source?: unknown } | null> } | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const [alias, decl] of Object.entries(config?.externals ?? {})) {
    // Either form of the source: `hosted:<id>` or { hosted }.
    const hosted = readExternalSource(decl?.source).source?.hosted;
    if (hosted !== undefined) out.set(alias, hosted);
  }
  return out;
}

/** The canvas model with each project node carrying the record id `linkOf` answers for it — only one the caller may read. */
function withProjectLinks<T>(model: T, linkOf: (node: { id: string; external?: boolean }) => string | undefined): T {
  const m = model as { subsystems?: { id: string; project?: boolean; external?: boolean; recordId?: string }[] };
  if (!Array.isArray(m.subsystems)) return model;
  return {
    ...model,
    subsystems: m.subsystems.map((s) => {
      const recordId = s.project ? linkOf(s) : undefined;
      return recordId !== undefined ? { ...s, recordId } : s;
    }),
  } as T;
}

/**
 * Relation health for ONE authorized project: its externals status, each
 * declared external's pin compared with its live producer, read over the
 * project's root bound with the caller's reach — the family above it only when
 * the caller may read the family root, a hosted producer only when the caller
 * may read that record. Unavailable is never a pass.
 */
export function getWebProjectExternals(cfg: HostConfig, sessionId: string, projectId: string): ExternalStatus[] {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Steps 4-6: bound with the caller's reach — the caller must gate on reach itself.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostSurfaces.getExternalsStatus());
}

/**
 * The members ONE authorized project declares, one row per member (a part with its
 * subsystems, a member project, each with its storage), read from the family graph
 * under the project's root without validating: same scoped authorization as
 * getWebProjectExternals.
 */
export function getWebProjectMembers(cfg: HostConfig, sessionId: string, projectId: string): FamilyMember[] {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Step 4.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostCore.familyMembers());
}

/**
 * The network view of ONE authorized project, derived from the design: same
 * scoped authorization and reach as getWebProjectExternals — the family above
 * the project is composed only when its root is listed too.
 */
export function getWebProjectNetwork(cfg: HostConfig, sessionId: string, projectId: string): hostNetwork.NetworkViewModel {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Steps 4-6: bound with the caller's reach, the view read over it.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostNetwork.view({}));
}

/** The caller's read reach around a project: its family root (when readable) and a hosted record lookup over its readable records. */
function readReach(cfg: HostConfig, projectId: string, root: string, readable: HostedProjectRecord[]): { topRoot: string; parentReach: boolean; hostedLookup: (id: string) => string | null } {
  const ids = new Set(readable.map((r) => r.id));
  const familyRoot = listFamilyRecords(cfg.dataDir, projectId)[0];
  const parentReach = familyRoot !== undefined && ids.has(familyRoot.id);
  return {
    topRoot: parentReach ? familyRoot.rootPath : root,
    parentReach,
    hostedLookup: (id) => (ids.has(id) ? existingProjectRoot(cfg.dataDir, id) : null),
  };
}

/**
 * An interactive Swagger UI page for one authorized project's public surface.
 * Same scoped authorization as the canvas. The OWNER sees the FULL surface
 * (audience 'project' ceiling — every gateway entry), unlike a public share link,
 * which projects only the external surface.
 */
export function getWebProjectOpenApi(cfg: HostConfig, sessionId: string, projectId: string, portalId?: string): string {
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  const result = runWithProjectRoot(root, () => hostSurfaces.exportSurface('project', 'openapi')) as {
    rendered?: string;
    renderedSet?: { portalId: string; name: string; document: string }[];
  };
  // One named spec per public portal. Fall back to the single `rendered` doc.
  const specs = result.renderedSet ?? (result.rendered ? [{ portalId: '', name: projectId, document: result.rendered }] : []);
  // Never serve an EMPTY explorer, and never substitute a DIFFERENT API for the
  // one that was asked for — both misrepresent what this project publishes. An
  // unknown spec lands on the index of the APIs that actually exist.
  if (specs.length === 0) return openApiIndexPage(projectId, []);
  if (portalId) {
    const sel = specs.find((s) => s.portalId === portalId);
    return sel ? swaggerUiPage(sel.document, sel.name) : openApiIndexPage(projectId, specs);
  }
  if (specs.length === 1) return swaggerUiPage(specs[0].document, specs[0].name);
  // Multiple public portals ⇒ separate APIs. List them rather than merge.
  return openApiIndexPage(projectId, specs);
}

/** A landing page listing a multi-portal project's per-portal OpenAPI specs — each
 *  a separate API (own document + auth), opened via ?spec=<portalId>. */
function openApiIndexPage(projectId: string, specs: { portalId: string; name: string }[]): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  const items = specs
    .map((s) => `<li><a href="/web/openapi?projectId=${encodeURIComponent(projectId)}&spec=${encodeURIComponent(s.portalId)}">${esc(s.name)}</a> <code>${esc(s.portalId)}</code></li>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(projectId)} — API specs</title>`
    + `<style>body{font-family:system-ui,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;color:#e6e6e6;background:#161616}`
    + `h1{font-size:20px}a{color:#6ea8fe;text-decoration:none}a:hover{text-decoration:underline}li{margin:10px 0}code{color:#8a94a6;font-size:12px;margin-left:8px}</style></head>`
    + `<body><h1>${esc(projectId)} — API specs</h1>`
    + (specs.length
      ? `<p>This project exposes ${specs.length} separate public APIs, each with its own OpenAPI document and auth:</p><ul>${items}</ul>`
      : `<p>This project publishes no HTTP API — no public portal exposes one.</p>`)
    + `</body></html>`;
}

/**
 * Reshape an already-scoped LandscapeGraphModel into a level-of-detail
 * WebGraphModel: orgUnit → kind 'unit' at level 0 (carrying its parent unit as
 * parentId, derived from the hierarchy edges), project → kind 'project' at level 0,
 * publicInterface → kind 'interface' at level 2. Keep only nodes at or below the
 * requested detail level and carry the landscape edges over: a relation edge
 * (relationId set) whose publishedInterface endpoint was dropped by the cutoff is
 * retargeted to that interface's owning project node — one edge per relation — so
 * cross-project relations stay visible at the project level of detail; any other
 * edge touching a dropped node is dropped. Stamp tier 'landscape', scope 'instance'.
 */
function reshapeLandscapeGraph(model: LandscapeGraphModel, level: number): WebGraphModel {
  const unitNodeIds = new Set(model.nodes.filter((n) => n.nodeKind === 'orgUnit').map((n) => n.id));
  // A unit's parent is the source of the hierarchy ('contains') edge whose target
  // is that unit and whose source is itself a unit node.
  const parentOf = new Map<string, string>();
  for (const e of model.edges) {
    if (unitNodeIds.has(e.to) && unitNodeIds.has(e.from)) parentOf.set(e.to, e.from);
  }

  const nodes: WebGraphNode[] = [];
  for (const n of model.nodes) {
    let kind: WebGraphNodeKind;
    let nodeLevel: number;
    if (n.nodeKind === 'orgUnit') {
      kind = 'unit';
      nodeLevel = 0;
    } else if (n.nodeKind === 'project') {
      kind = 'project';
      nodeLevel = 0;
    } else if (n.nodeKind === 'publicInterface') {
      kind = 'interface';
      nodeLevel = 2;
    } else {
      continue; // an unrecognized landscape node kind is not projected
    }
    const node: WebGraphNode = { id: n.id, label: n.label, kind, level: nodeLevel };
    if (n.projectId !== undefined) node.projectId = n.projectId;
    if (n.status !== undefined) node.status = n.status;
    // Carry actionability through: a breadcrumb ancestor renders read-only.
    if (n.actionable !== undefined) node.actionable = n.actionable;
    const parentId = parentOf.get(n.id);
    if (parentId !== undefined) node.parentId = parentId;
    nodes.push(node);
  }

  const kept = nodes.filter((n) => n.level <= level);
  const keptIds = new Set(kept.map((n) => n.id));
  const projectNodeIdByProject = new Map<string, string>();
  const interfaceOwnerProject = new Map<string, string>();
  for (const n of model.nodes) {
    if (n.projectId === undefined) continue;
    if (n.nodeKind === 'project') projectNodeIdByProject.set(n.projectId, n.id);
    else if (n.nodeKind === 'publicInterface') interfaceOwnerProject.set(n.id, n.projectId);
  }
  // A dropped endpoint retargets to its owning project node only for relation
  // edges — publishes/hierarchy edges to filtered nodes stay dropped.
  const retarget = (endpoint: string): string | undefined => {
    if (keptIds.has(endpoint)) return endpoint;
    const owner = interfaceOwnerProject.get(endpoint);
    const projectNode = owner === undefined ? undefined : projectNodeIdByProject.get(owner);
    return projectNode !== undefined && keptIds.has(projectNode) ? projectNode : undefined;
  };
  const edges: WebGraphModel['edges'] = [];
  for (const e of model.edges) {
    if (keptIds.has(e.from) && keptIds.has(e.to)) {
      edges.push(e);
      continue;
    }
    if (e.relationId === undefined) continue;
    const from = retarget(e.from);
    const to = retarget(e.to);
    if (from === undefined || to === undefined || from === to) continue;
    edges.push({ ...e, from, to });
  }

  return {
    tier: 'landscape',
    nodes: kept,
    edges,
    level,
    generatedAt: new Date().toISOString(),
    scope: 'instance',
  };
}

/**
 * Overlay validator issues onto a project graph's nodes as per-node issueCounts
 * (errors and warnings) and, apart from them, noticeCounts (notices),
 * grouping each issue by the component/spec id it references, and stamp tier
 * 'project', scope = the project id, level = the requested level, generatedAt = now.
 */
function overlayProjectIssues(
  graph: WebGraphModel,
  issues: ValidationIssue[],
  projectId: string,
  level: number,
): WebGraphModel {
  const counts = new Map<string, number>();
  const noticeCounts = new Map<string, number>();
  for (const issue of issues) {
    const id = issue.specId;
    if (!id) continue;
    // A notice is never a failing issue: counted apart, so a node holding only
    // notices is not drawn with the error pill.
    const into = issue.severity === 'notice' ? noticeCounts : counts;
    into.set(id, (into.get(id) ?? 0) + 1);
  }
  const nodes = graph.nodes.map((n) => {
    const count = counts.get(n.id);
    const notices = noticeCounts.get(n.id);
    if (count === undefined && notices === undefined) return n;
    return {
      ...n,
      ...(count !== undefined ? { issueCount: count } : {}),
      ...(notices !== undefined ? { noticeCount: notices } : {}),
    };
  });
  return {
    ...graph,
    nodes,
    tier: 'project',
    scope: projectId,
    level,
    generatedAt: new Date().toISOString(),
  };
}
