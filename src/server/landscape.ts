import { runWithProjectRoot } from '../utils/fs.js';
import { authenticateCredential } from './auth.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { resolveProjectRoot, listProjectRecords, listFamilyRecords } from './projects.js';
import * as hostCore from './adapters/core.js';
import {
  createUnit,
  updateUnit,
  placeProject as placeProjectInUnit,
  listOrganizationUnits,
  listProjectPlacements,
  getOrganizationUnit,
  validateUnitHierarchy,
} from './organization.js';
import {
  upsertProjectRelation,
  removeProjectRelation,
  listProjectRelations,
} from './relations.js';
import {
  replacePublicSurfaceSnapshot,
  getPublicSurfaceSnapshot,
  findPublicInterface,
} from './surfaces.js';
import {
  authorize,
  visibleScopes,
  isInstanceAdmin,
  actionableProjectIds,
  actionableUnitIds,
} from './authorization.js';
import { resolveVisibility, isVisible } from './visibility.js';
import { buildLandscapeGraph } from './landscape-graph.js';
import type {
  AuditEvent,
  AuditLevel,
  HostConfig,
  LandscapeGraphModel,
  OrganizationUnitRecord,
  Principal,
  PrincipalSubject,
  ProjectPlacement,
  ProjectPublicSurfaceSnapshot,
  ProjectRelationRecord,
  PublicInterfaceSummary,
} from './types.js';
import type { InterfaceSpec, MethodSignature, ResolvedExportTable } from '../models/index.js';
import { isTypeVocabulary, methodTypeRefs } from '../models/index.js';

// ---------------------------------------------------------------------------
// Landscape Orchestrator + Surface Exchange Orchestrator + Landscape Graph
// + Portal (sdd_host)
//
// TWO orchestrators realize in this module — two workflows, two components:
//
// 1. landscape_orchestrator — ADMINISTRATION: organization-unit administration,
//    project placement, public-surface snapshot refresh, cross-project relation
//    management (visibility-gated once organization units exist), and landscape
//    graph generation. Writes require landscape:manage (or instance-admin);
//    control-plane reads require landscape:read (or higher) and filter to the
//    caller's scope. Audit appends (unit.upsert, project.place, relation.upsert,
//    relation.remove, surface.refresh — all info) are best-effort and never fail
//    the primary action.
//
// 2. surface_exchange_orchestrator — CONSUMER-FACING EXCHANGE: the four
//    data-plane MCP workflows (sdd_landscape_list_reachable_projects,
//    _list_reachable_project_interfaces, _list_visible_surfaces,
//    _get_project_surface) plus the operator surface-artifact download.
//    Relations-only reachability stays DIRECTIONAL (an ACTIVE relation whose
//    sourceProjectId is the current project; placements confer none, no
//    transitive closure); visibility-based discovery resolves the unit graph
//    (visibility.ts) and audience-filters everything it returns. Consumer
//    reads are not audited (the data-plane mcp.tool.call append covers them).
//
// Cross-project reads never touch target private specs: they read stored
// redacted snapshots, or generate audience-filtered artifacts as trusted
// intermediary. Exported as plain functions so both the HTTP portal and the
// request orchestrator's MCP dispatch reach the same logic.
// ---------------------------------------------------------------------------

/** Landscape/unit administration needs project:admin; control-plane reads
 *  need project:read. */
const PROJECT_ADMIN_CAPABILITY = 'project:admin';
const PROJECT_READ_CAPABILITY = 'project:read';

// ── authorization helpers (hierarchical permission rules) ────────────────────
//
// Every control-plane method resolves the caller's permission through the
// authorization seam (project:admin for writes, project:read for reads). An
// instance-admin bypasses to yes; a unit-scoped assignment covers that unit's
// recursive subtree of units + every project placed in it: reads FILTER to the
// visible set and writes point-check the write target.

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

/** yes-check shorthand: the caller's resolved permission for a capability at a
 *  target scope must be yes (approval never acts on the landscape plane). */
function permitsCap(
  cfg: HostConfig,
  principal: Principal,
  capability: string,
  scopeKind: 'instance' | 'unit' | 'project',
  scopeId: string,
): boolean {
  return authorize(cfg.dataDir, principal, capability, scopeKind, scopeId).value === 'yes';
}

/** The caller's landscape read view for control-plane listings: an
 *  instance-admin sees everything; otherwise the UNION of the ACTIONABLE units +
 *  projects from the caller's project:read AND project:admin visibility views —
 *  an admin can always read what they administer (the documented
 *  manage-confers-read behavior), while breadcrumb ancestors stay excluded
 *  (navigation is not reach). `contextUnitIds` carries those ancestor
 *  breadcrumbs SEPARATELY: units shown read-only so the hierarchy stays
 *  navigable to a deeper actionable scope (the no@org + yes@one-project case),
 *  never counted as reach and never exposing their other children. */
function readView(
  cfg: HostConfig,
  principal: Principal,
): { all: boolean; projectIds: Set<string>; unitIds: Set<string>; contextUnitIds: Set<string> } {
  if (isInstanceAdmin(principal)) {
    return { all: true, projectIds: new Set(), unitIds: new Set(), contextUnitIds: new Set() };
  }
  const read = visibleScopes(cfg.dataDir, principal, PROJECT_READ_CAPABILITY);
  const admin = visibleScopes(cfg.dataDir, principal, PROJECT_ADMIN_CAPABILITY);
  const unitIds = new Set([...actionableUnitIds(read), ...actionableUnitIds(admin)]);
  const contextUnitIds = new Set(
    [...read, ...admin]
      .filter((s) => s.context === true && s.scopeKind === 'unit' && !unitIds.has(s.scopeId))
      .map((s) => s.scopeId),
  );
  return {
    all: false,
    projectIds: new Set([...actionableProjectIds(read), ...actionableProjectIds(admin)]),
    unitIds,
    contextUnitIds,
  };
}

/**
 * Reject a caller with NO landscape reach at all. An empty visibility view can
 * also mean an EMPTY ORG TREE: a caller holding an instance-level project:read
 * or project:admin still has reach (they would see every future scope), so they
 * get an empty result rather than a 403 — only a caller with neither an
 * actionable scope nor instance-level authority is Forbidden.
 */
function requireLandscapeReach(
  cfg: HostConfig,
  principal: Principal,
  view: { all: boolean; projectIds: Set<string>; unitIds: Set<string> },
  what: string,
): void {
  if (view.all || view.projectIds.size > 0 || view.unitIds.size > 0) return;
  if (
    permitsCap(cfg, principal, PROJECT_READ_CAPABILITY, 'instance', '') ||
    permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'instance', '')
  ) {
    return;
  }
  throw new ForbiddenError(`${what} requires project:read reach`);
}

// ── subject / audit helpers (mirrored from identity.ts / policy.ts) ──────────

/** The stable subject for a principal: its resolved subject, or a synthesized
 *  service identity keyed by the credential's token id for legacy credentials. */
function principalSubject(principal: Principal): PrincipalSubject {
  return (
    principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' }
  );
}

function buildAuditEvent(
  principal: Principal,
  action: string,
  level: AuditLevel,
  category: string,
  over: Partial<AuditEvent> = {},
): AuditEvent {
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level,
    category,
    action,
    outcome: 'success',
    actor: principalSubject(principal),
    ...over,
  };
  if (principal.tokenId) event.tokenId = principal.tokenId;
  return event;
}

/** Append a redacted audit event, best-effort: a failure is recorded as a server
 *  diagnostic and swallowed so an append can never fail the primary action. */
function tryAppendAudit(cfg: HostConfig, event: AuditEvent): void {
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    console.error(
      `[landscape] audit append failed for "${event.action}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

// ── redaction helpers for the public-surface snapshot ────────────────────────
//
// The snapshot is built from the project's RESOLVED export table — the same
// table the surface projector flattens — so the landscape lists exactly the
// public names the export resolver binds, every re-export followed to its
// canonical target, instead of re-reading raw L0 YAML leniently. Each exported
// component becomes a redacted PublicInterfaceSummary carrying ONLY safe
// scalar/name content — its method NAMES, HTTP endpoint paths and the type
// names its signatures reference — never component ids, signatures,
// narratives, implementations, root paths or secrets. An entry that declares
// no audience gets the resolver's default, `instance`, as the projector does.

/** The HTTP path of a method's endpoint binding — the only endpoint shape that is a public name. */
function endpointPath(m: MethodSignature): string | undefined {
  return m.endpoint?.transport === 'HTTP' ? m.endpoint.path : undefined;
}

/** The non-builtin type names a contract's signatures reference, local names only. */
function referencedTypeNames(methods: MethodSignature[]): string[] {
  const names = new Set<string>();
  for (const m of methods) {
    for (const ref of methodTypeRefs(m)) {
      if (!isTypeVocabulary(ref)) names.add(ref.split(/::|\./).pop()!);
    }
  }
  return [...names];
}

/** Project the resolved export table into redacted PublicInterfaceSummary entries. */
function buildRedactedSummaries(table: ResolvedExportTable, interfaces: InterfaceSpec[]): PublicInterfaceSummary[] {
  const out: PublicInterfaceSummary[] = [];
  for (const entry of table.entries) {
    if (entry.kind !== 'component') continue; // a type export is no contract entry
    const methods = interfaces
      .filter((i) => i.component === entry.component && (!entry.interface || i.id === entry.interface))
      .flatMap((i) => i.methods);
    const summary: PublicInterfaceSummary = {
      id: entry.publicName,
      name: entry.name ?? entry.publicName,
      type: entry.type ?? 'Custom',
      audience: entry.audience ?? 'instance',
      methods: methods.map((m) => m.name),
      details: entry.details ?? '',
    };
    if (entry.version) summary.version = entry.version;
    if (entry.stability) summary.stability = entry.stability;
    const endpoints = methods.map(endpointPath).filter((e): e is string => !!e);
    if (endpoints.length > 0) summary.endpoints = endpoints;
    const publicTypes = referencedTypeNames(methods);
    if (publicTypes.length > 0) summary.publicTypes = publicTypes;
    out.push(summary);
  }
  return out;
}

/** A spec-tree StateId rendered as a stable string for the snapshot. */
function stateIdToString(state: { algorithm: string; digest: string }): string {
  return `${state.algorithm}:${state.digest}`;
}

// ── Landscape Orchestrator ───────────────────────────────────────────────────

/**
 * Authenticate the caller, resolve their project:admin permission over the unit
 * being managed (must be yes), create or update one organization unit, and append
 * a redacted unit.upsert audit event (info, best-effort).
 */
export function upsertUnit(
  cfg: HostConfig,
  credential: string | null,
  unit: OrganizationUnitRecord,
): OrganizationUnitRecord {
  const principal = requirePrincipal(cfg, credential);
  // Authorize by whether the unit ALREADY exists, to close the reparent-capture
  // hole (updating a foreign unit while only its NEW parent is covered would
  // graft that unit's whole subtree + projects into the caller's reach):
  //   - existing unit → the caller must already cover it (its CURRENT position);
  //     metadata updates only — a MOVE (slug/parent change) is reparentUnit's
  //     job and the registry rejects it here.
  //   - new unit → requires project:admin over its parent; a new ROOT unit
  //     requires instance-level project:admin (an instance-admin bypasses).
  const existing = unit.id ? getOrganizationUnit(cfg.dataDir, unit.id) : null;
  if (existing) {
    if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'unit', unit.id)) {
      throw new ForbiddenError('managing an existing unit requires project:admin over that unit');
    }
  } else if (unit.parentId) {
    if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'unit', unit.parentId)) {
      throw new ForbiddenError('creating an organization unit requires project:admin over its parent');
    }
  } else if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'instance', '')) {
    throw new ForbiddenError('creating a ROOT organization unit requires instance-level project:admin');
  }
  // A NEW unit must satisfy the org-unit kind hierarchy (business_entity at the
  // root; otherwise a kind permitted under its parent's kind). Existing units take
  // the metadata-update path and are not retroactively re-validated.
  if (!existing) {
    const parentKind = unit.parentId
      ? getOrganizationUnit(cfg.dataDir, unit.parentId)?.kind ?? null
      : null;
    validateUnitHierarchy(unit.kind, parentKind);
  }
  // An existing record takes the metadata-update path; anything else is a create
  // (the registry computes the qualified id and rejects collisions).
  const stored = existing ? updateUnit(cfg.dataDir, unit) : createUnit(cfg.dataDir, unit);
  tryAppendAudit(cfg, buildAuditEvent(principal, 'unit.upsert', 'info', 'landscape', { target: stored.id }));
  return stored;
}

/**
 * Authenticate the caller, require a landscape:manage or instance-admin grant,
 * verify the target organization unit exists, place the hosted project in it, and
 * append a redacted project.place audit event (info, best-effort).
 */
export function placeProject(
  cfg: HostConfig,
  credential: string | null,
  placement: ProjectPlacement,
): ProjectPlacement {
  const principal = requirePrincipal(cfg, credential);
  // The caller must cover BOTH the target unit AND the project being placed.
  // Checking only the destination unit was a scope-capture hole: a unit admin
  // could adopt any project into their unit and thereby pull it into their
  // reach (→ destroy/lock/audit it). The project's authority comes from
  // its CURRENT placements, so require project:admin over it as it stands; an
  // instance-admin places anything anywhere (the permission-rules bypass).
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'unit', placement.unitId)) {
    throw new ForbiddenError('placing a project requires project:admin over the target unit');
  }
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'project', placement.projectId)) {
    throw new ForbiddenError('placing a project requires project:admin over the project being placed');
  }
  if (!getOrganizationUnit(cfg.dataDir, placement.unitId)) {
    throw new Error('the target organization unit does not exist');
  }
  // Steps 8-10: a member takes its units from its family root — a placement of
  // its own would not be a rung of its permission chain, so it is refused.
  const family = listFamilyRecords(cfg.dataDir, placement.projectId);
  if (family.length > 0 && family[0].id !== placement.projectId) {
    throw new Error('A member takes its units from its family root; place the family root instead');
  }
  const stored = placeProjectInUnit(cfg.dataDir, placement);
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'project.place', 'info', 'landscape', {
      target: stored.id,
      projectId: stored.projectId,
    }),
  );
  return stored;
}

/**
 * Authenticate the caller, require a landscape:manage or instance-admin grant,
 * resolve+bind the target project root within the principal's authorized set,
 * capture its StateId and read its L0 system spec + L1 subsystem specs through the
 * host core adapter, build a redacted public-surface snapshot (public method /
 * endpoint / DTO NAMES only — never paths, narratives, or private components),
 * replace it in the repository, and append a redacted surface.refresh audit event.
 */
export function refreshPublicSurface(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
): ProjectPublicSurfaceSnapshot {
  const principal = requirePrincipal(cfg, credential);
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'project', projectId)) {
    throw new ForbiddenError(
      "refreshing a project's public surface requires project:admin over the project",
    );
  }

  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  const snapshot = runWithProjectRoot(root, (): ProjectPublicSurfaceSnapshot => {
    const stateId = hostCore.computeStateId();
    const system = hostCore.loadSystemSpec();
    const exports = hostCore.resolveProjectExports();
    const interfaces = buildRedactedSummaries(exports, hostCore.loadInterfaceSpecs());
    return {
      projectId,
      stateId: stateIdToString(stateId),
      systemName: system?.name ?? projectId,
      interfaces,
      exportedAt: '', // stamped server-side by the repository
      exportedBy: principalSubject(principal),
    };
  });

  const stored = replacePublicSurfaceSnapshot(cfg.dataDir, snapshot);
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'surface.refresh', 'info', 'landscape', {
      target: projectId,
      projectId,
    }),
  );
  return stored;
}

/**
 * Authenticate the caller, require a landscape:manage or instance-admin grant,
 * validate the relation's targetPublicInterface against the target project's
 * stored public-surface snapshot (no snapshot → reject with refresh guidance;
 * unknown interface → reject), create or update the relation — the server
 * records createdBy (the caller) and createdAt (now) on create and keeps both on
 * update — and append a
 * redacted relation.upsert audit event (info, best-effort).
 */
export function upsertRelation(
  cfg: HostConfig,
  credential: string | null,
  relation: ProjectRelationRecord,
): ProjectRelationRecord {
  const principal = requirePrincipal(cfg, credential);
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'project', relation.sourceProjectId)) {
    throw new ForbiddenError(
      'managing a cross-project relation requires project:admin over its source project',
    );
  }

  const targetProjectId = relation.targetPublicInterface.projectId;
  const targetInterfaceId = relation.targetPublicInterface.systemInterfaceId;

  // Stage 2: a relation may only consume a surface the unit graph exposes to
  // the SOURCE — a snapshot merely existing is no longer enough. An instance
  // with NO organization units defined retains the pre-visibility behavior:
  // the unit graph gates only once it exists (otherwise every simple
  // single-team instance would need an org tree before its first relation).
  const units = listOrganizationUnits(cfg.dataDir);
  if (units.length > 0) {
    const placements = listProjectPlacements(cfg.dataDir);
    const sourceView = resolveVisibility(relation.sourceProjectId, units, placements);
    if (!isVisible(sourceView, targetProjectId)) {
      throw new ForbiddenError(
        "the target project's surface is not exposed to the source project's organization units",
      );
    }
  }

  if (!getPublicSurfaceSnapshot(cfg.dataDir, targetProjectId)) {
    throw new Error(
      'the target project has no public-surface snapshot — run refreshPublicSurface for it before creating a relation',
    );
  }
  if (!findPublicInterface(cfg.dataDir, targetProjectId, targetInterfaceId)) {
    throw new Error(
      "unknown target public interface — a relation must target a system public interface present in the target project's public-surface snapshot",
    );
  }

  // The server records who created the relation and when: a new relation is
  // stamped from the caller and the clock, an update keeps the stored creator.
  const existing = relation.id
    ? listProjectRelations(cfg.dataDir).find((r) => r.id === relation.id)
    : undefined;
  const record: ProjectRelationRecord = {
    id: relation.id,
    sourceProjectId: relation.sourceProjectId,
    targetProjectId: relation.targetProjectId,
    kind: relation.kind,
    targetPublicInterface: relation.targetPublicInterface,
    reason: relation.reason,
    status: relation.status,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    createdBy: existing?.createdBy ?? principalSubject(principal),
  };
  const stored = upsertProjectRelation(cfg.dataDir, record);
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'relation.upsert', 'info', 'landscape', {
      target: stored.id,
      projectId: stored.sourceProjectId,
    }),
  );
  return stored;
}

/**
 * Authenticate the caller, require a landscape:read (or manage/admin) grant, and
 * list cross-project relations, optionally narrowed to the given project as
 * source. Reads are not audited.
 */
export function listRelations(
  cfg: HostConfig,
  credential: string | null,
  projectId?: string,
): ProjectRelationRecord[] {
  const principal = requirePrincipal(cfg, credential);
  const view = readView(cfg, principal);
  requireLandscapeReach(cfg, principal, view, 'listing cross-project relations');
  const relations = listProjectRelations(cfg.dataDir, projectId);
  if (view.all) return relations;
  // A relation is visible when its source OR target project is in the caller's
  // view (per ilandscape_orchestrator.listRelations).
  return relations.filter(
    (r) => view.projectIds.has(r.sourceProjectId) || view.projectIds.has(r.targetProjectId),
  );
}

/**
 * Authenticate the caller, require a landscape:read (or manage/admin) grant,
 * gather organization units, placements, projects, relations, and per-project
 * public-surface snapshots, and return a landscape graph built only from hosted
 * metadata and redacted snapshots. Reads are not audited.
 */
export function generateLandscape(
  cfg: HostConfig,
  credential: string | null,
  scope?: string,
): LandscapeGraphModel {
  const principal = requirePrincipal(cfg, credential);

  const units = listOrganizationUnits(cfg.dataDir);
  const placements = listProjectPlacements(cfg.dataDir);
  const view = readView(cfg, principal);
  requireLandscapeReach(cfg, principal, view, 'generating the landscape');

  const projects = listProjectRecords(cfg.dataDir);
  const relations = listProjectRelations(cfg.dataDir);

  // Narrow the inputs to the caller's view BEFORE projecting the graph (an
  // instance-admin keeps everything). Relations are kept only when BOTH endpoints
  // are in view so the scoped graph never carries a dangling edge to — or leaks
  // the id of — an out-of-scope project. Equivalent to filtering the built graph's
  // nodes to the view and dropping edges that reference a dropped node.
  //
  // Ancestor BREADCRUMB units (context) are included alongside the actionable
  // ones so the hierarchy stays navigable to the root — but only as read-only
  // shells: their placements are still filtered to the caller's actionable
  // projects, so a breadcrumb never exposes an ancestor's OTHER children.
  let scopedUnits = units;
  let scopedProjects = projects;
  let scopedPlacements = placements;
  let scopedRelations = relations;
  if (!view.all) {
    const projSet = view.projectIds;
    const unitSet = view.unitIds;
    const shownUnits = new Set([...unitSet, ...view.contextUnitIds]);
    scopedUnits = units.filter((u) => shownUnits.has(u.id));
    scopedProjects = projects.filter((p) => projSet.has(p.id));
    scopedPlacements = placements.filter((pl) => shownUnits.has(pl.unitId) && projSet.has(pl.projectId));
    scopedRelations = relations.filter(
      (r) => projSet.has(r.sourceProjectId) && projSet.has(r.targetProjectId),
    );
  }

  const snapshots: ProjectPublicSurfaceSnapshot[] = [];
  for (const project of scopedProjects) {
    const snap = getPublicSurfaceSnapshot(cfg.dataDir, project.id);
    if (snap) snapshots.push(snap);
  }

  const graph = buildLandscapeGraph(scopedUnits, scopedProjects, scopedPlacements, snapshots, scopedRelations);
  if (!view.all) {
    // Coherence: a narrowed unit whose parent is out of scope would otherwise leave
    // a `contains` edge pointing at an absent parent node. Drop any edge whose
    // endpoints are not both present nodes so the scoped graph never dangles or
    // leaks an out-of-scope id.
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    graph.edges = graph.edges.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
  }
  // Stamp actionability: an instance-admin acts on everything; otherwise a unit
  // is actionable when in the caller's actionable set (a context breadcrumb is
  // not), and every included project is actionable by construction (only the
  // caller's actionable projects survive the narrowing above).
  for (const node of graph.nodes) {
    if (node.nodeKind === 'orgUnit' && node.unitId !== undefined) {
      node.actionable = view.all || view.unitIds.has(node.unitId);
    } else if (node.nodeKind === 'project') {
      node.actionable = true;
    }
  }
  if (scope !== undefined && scope !== '') graph.scope = scope;
  return graph;
}

/**
 * Authenticate the caller, require a landscape:manage or instance-admin grant,
 * remove one cross-project relation by id, and append a redacted relation.remove
 * audit event (info, best-effort).
 */
export function removeRelation(cfg: HostConfig, credential: string | null, id: string): void {
  const principal = requirePrincipal(cfg, credential);
  // Resolve the relation to point-check its source project. A missing relation
  // yields no source, which a non-admin caller can never cover — fail closed.
  const target = listProjectRelations(cfg.dataDir).find((r) => r.id === id);
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'project', target?.sourceProjectId ?? '')) {
    throw new ForbiddenError(
      'removing a cross-project relation requires project:admin over its source project',
    );
  }
  removeProjectRelation(cfg.dataDir, id);
  tryAppendAudit(cfg, buildAuditEvent(principal, 'relation.remove', 'info', 'landscape', { target: id }));
}
