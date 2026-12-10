import { runWithProjectRoot } from '../utils/fs.js';
import { ForbiddenError, UnauthenticatedError } from './errors.js';
import { resolveProjectRoot, listProjectRecords } from './projects.js';
import { listOrganizationUnits, listProjectPlacements } from './organization.js';
import { listProjectRelations } from './relations.js';
import { getPublicSurfaceSnapshot } from './surfaces.js';
import { resolveVisibility, audienceDistance, audienceCovers } from './visibility.js';
import * as hostSurfaces from './adapters/surfaces.js';
import * as yamlLib from 'js-yaml';
import { safeFilenamePart } from '../utils/filenames.js';
import { openApiIndexDocument } from './openapiindex.js';
import { authenticateCredential } from './auth.js';
import { authorize } from './authorization.js';
import type {
  HostConfig,
  Principal,
  PublicInterfaceSummary,
  ReachableProjectRef,
  VisibleSurfaceEntry,
  SurfaceArtifact,
} from './types.js';
import type { SurfaceSnapshot } from '../models/index.js';

// ---------------------------------------------------------------------------
// Surface Exchange Orchestrator — CONSUMER-FACING EXCHANGE: the four data-plane
// MCP workflows plus the operator surface-artifact download. Relations-only
// reachability stays DIRECTIONAL; visibility-based discovery resolves the unit
// graph (visibility.ts) and audience-filters everything it returns. Consumer
// reads are not audited. Cross-project reads never touch target private specs.
// ---------------------------------------------------------------------------

const PROJECT_ADMIN_CAPABILITY = 'project:admin';
const PROJECT_READ_CAPABILITY = 'project:read';
const PROJECT_WRITE_CAPABILITY = 'project:write';

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

/** yes-check shorthand: the caller's resolved permission for a capability at a
 *  target scope must be yes. */
function permitsCap(
  cfg: HostConfig,
  principal: Principal,
  capability: string,
  scopeKind: 'instance' | 'unit' | 'project',
  scopeId: string,
): boolean {
  return authorize(cfg.dataDir, principal, capability, scopeKind, scopeId).value === 'yes';
}

/**
 * Require the caller's RESOLVED permission to cover the OBSERVER project it
 * claims to act as (the data plane's bound project, or the portal's path
 * parameter). The observer identity drives every reachability/visibility
 * resolution in the consumer-facing exchange, so an unverified claim would let a
 * credential read the discovery neighbourhood of a project it is not scoped to.
 * A yes-valued project:read or project:write over the observer project passes;
 * an instance-admin passes for any project (the permission-rules bypass).
 */
function requireObserverScope(cfg: HostConfig, principal: Principal, observerProjectId: string): void {
  const covered =
    permitsCap(cfg, principal, PROJECT_READ_CAPABILITY, 'project', observerProjectId) ||
    permitsCap(cfg, principal, PROJECT_WRITE_CAPABILITY, 'project', observerProjectId);
  if (!covered) {
    throw new ForbiddenError('caller lacks scope over the current project');
  }
}

/**
 * MCP tool workflow `sdd_landscape_list_reachable_projects`: authenticate the
 * caller, require its resolved scope to cover the observer project
 * (requireObserverScope), then return only the projects reachable from
 * currentProjectId.
 * Reachability is DIRECTIONAL and RELATIONS-ONLY — the reachable targets are
 * exactly the projects with an ACTIVE relation whose sourceProjectId is
 * currentProjectId. Placements confer none; there is no transitive closure.
 */
export function listReachableProjectsForMcp(
  cfg: HostConfig,
  credential: string | null,
  currentProjectId: string,
): ReachableProjectRef[] {
  const principal = requirePrincipal(cfg, credential);
  requireObserverScope(cfg, principal, currentProjectId);

  const active = listProjectRelations(cfg.dataDir, currentProjectId, undefined, 'active');
  const byTarget = new Map<string, ReachableProjectRef>();
  for (const relation of active) {
    let ref = byTarget.get(relation.targetProjectId);
    if (!ref) {
      ref = { projectId: relation.targetProjectId, relationIds: [], relationKinds: [], publicInterfaceIds: [] };
      byTarget.set(relation.targetProjectId, ref);
    }
    ref.relationIds.push(relation.id);
    if (!ref.relationKinds.includes(relation.kind)) ref.relationKinds.push(relation.kind);
    const interfaceId = relation.targetPublicInterface?.systemInterfaceId;
    if (interfaceId && !ref.publicInterfaceIds.includes(interfaceId)) {
      ref.publicInterfaceIds.push(interfaceId);
    }
  }
  return [...byTarget.values()];
}

/**
 * MCP tool workflow `sdd_landscape_list_reachable_project_interfaces`:
 * authenticate the caller, require its resolved scope to cover the observer
 * project (requireObserverScope), reject any target outside the reachable set (no ACTIVE
 * relation from currentProjectId → Forbidden, no existence leak), then return the
 * redacted PublicInterfaceSummary entries from the target's stored snapshot. A
 * target with no snapshot yields an empty list (private by default).
 */
export function listReachableProjectInterfacesForMcp(
  cfg: HostConfig,
  credential: string | null,
  currentProjectId: string,
  targetProjectId: string,
): PublicInterfaceSummary[] {
  const principal = requirePrincipal(cfg, credential);
  requireObserverScope(cfg, principal, currentProjectId);

  const active = listProjectRelations(cfg.dataDir, currentProjectId, targetProjectId, 'active');
  if (active.length === 0) {
    throw new ForbiddenError(
      'the target project is not reachable from the current project through an active relation',
    );
  }

  const snapshot = getPublicSurfaceSnapshot(cfg.dataDir, targetProjectId);
  if (!snapshot) return [];

  // Stage 2: entries are AUDIENCE-FILTERED by the observer's unit-graph
  // distance to the target. An instance with no org units keeps legacy
  // behavior (all entries); an invisible target (e.g. a legacy relation
  // predating a closure) classifies as the farthest distance, so only
  // external/public entries survive.
  const units = listOrganizationUnits(cfg.dataDir);
  if (units.length === 0) return snapshot.interfaces;
  const placements = listProjectPlacements(cfg.dataDir);
  const view = resolveVisibility(currentProjectId, units, placements);
  const distance = audienceDistance(view, targetProjectId);
  return snapshot.interfaces.filter((i) => audienceCovers(i.audience, distance));
}

/**
 * Stage 2 discovery catalog: authenticate the caller, require its resolved scope
 * to cover the observer project (requireObserverScope), resolve the observer
 * project's unit-graph visibility (open-within-tenant, closed groups hidden,
 * exposeTo grants honored, cross-tenant grant-only), and return each visible
 * target with its audience distance and the redacted catalog summaries whose
 * audience ceiling covers that distance. The honest complete picture —
 * everything in the observer's subtree plus everything granted to it —
 * without any relation existing yet. Reads are not audited.
 */
export function listVisibleSurfaces(
  cfg: HostConfig,
  credential: string | null,
  currentProjectId: string,
): VisibleSurfaceEntry[] {
  const principal = requirePrincipal(cfg, credential);
  requireObserverScope(cfg, principal, currentProjectId);

  const units = listOrganizationUnits(cfg.dataDir);
  const placements = listProjectPlacements(cfg.dataDir);
  const view = resolveVisibility(currentProjectId, units, placements);

  const out: VisibleSurfaceEntry[] = [];
  for (const visible of view.visibleProjects) {
    const snapshot = getPublicSurfaceSnapshot(cfg.dataDir, visible.projectId);
    const interfaces = snapshot
      ? snapshot.interfaces.filter((i) => audienceCovers(i.audience, visible.distance))
      : [];
    out.push({ projectId: visible.projectId, distance: visible.distance, interfaces });
  }
  return out;
}

/**
 * MCP tool workflow `sdd_landscape_get_project_surface`: the CONSUMER path of
 * the surface exchange. Authenticate the caller, require its resolved scope to
 * cover the observer project (requireObserverScope), gate by unit-graph
 * visibility (or, on an instance with no org units, by relations-only
 * reachability — the legacy posture), then generate the target's
 * CONTRACT-GRADE snapshot with the audience ceiling set to the observer's
 * distance, stamped origin 'exchanged' — ready for `wairon surface import`
 * on the consumer side. The server acts as the trusted intermediary: it reads
 * the target tree only to produce the audience-filtered artifact.
 */
export function getProjectSurfaceForMcp(
  cfg: HostConfig,
  credential: string | null,
  currentProjectId: string,
  targetProjectId: string,
): SurfaceSnapshot {
  const principal = requirePrincipal(cfg, credential);
  requireObserverScope(cfg, principal, currentProjectId);

  const units = listOrganizationUnits(cfg.dataDir);
  let maxAudience: string;
  if (units.length === 0) {
    // Legacy (no org graph): relations-only reachability, instance-grade ceiling.
    const active = listProjectRelations(cfg.dataDir, currentProjectId, targetProjectId, 'active');
    if (active.length === 0) {
      throw new ForbiddenError(
        'the target project is not reachable from the current project through an active relation',
      );
    }
    maxAudience = 'instance';
  } else {
    const placements = listProjectPlacements(cfg.dataDir);
    const view = resolveVisibility(currentProjectId, units, placements);
    const distance = audienceDistance(view, targetProjectId);
    if (!distance) {
      throw new ForbiddenError(
        "the target project's surface is not exposed to the current project's organization units",
      );
    }
    maxAudience = distance;
  }

  const record = listProjectRecords(cfg.dataDir).find((p) => p.id === targetProjectId);
  if (!record?.rootPath) throw new Error(`Unknown project "${targetProjectId}".`);
  const result = runWithProjectRoot(record.rootPath, () =>
    hostSurfaces.exportSurface(maxAudience, 'native'));
  return { ...result.snapshot, origin: 'exchanged' };
}

/**
 * Generate-and-download a project's surface artifact on request — the diagram
 * pattern applied to surfaces (Swagger UI SERVING is deliberately out of
 * scope; this only renders the document). Requires landscape:manage scope
 * over the project (the contract grade exposes full method contracts).
 * format: 'native' (snapshot YAML) | 'openapi' (OpenAPI 3.1 JSON).
 *
 * A project publishes one OpenAPI document PER PORTAL, so for openapi
 * `portalId` selects ONE of them (its id lands in the filename); omitted with
 * several portals returns an INDEX listing them (portalId + name); omitted with
 * exactly one returns that document. Distinct portals are never merged, and a
 * portalId naming no published portal is refused rather than substituted.
 */
export function exportProjectSurface(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  format: string,
  maxAudience: string,
  portalId?: string,
): SurfaceArtifact {
  const principal = requirePrincipal(cfg, credential);
  if (!permitsCap(cfg, principal, PROJECT_ADMIN_CAPABILITY, 'project', projectId)) {
    throw new ForbiddenError(
      "exporting a project's surface artifact requires project:admin over the project",
    );
  }
  if (format !== 'native' && format !== 'openapi') {
    throw new Error(`Unknown surface format "${format}" (supported: native, openapi).`);
  }

  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  const result = runWithProjectRoot(root, () => hostSurfaces.exportSurface(maxAudience, format));
  if (format === 'openapi') {
    const specs = result.renderedSet ?? [];
    if (portalId) {
      const hit = specs.find((s) => s.portalId === portalId);
      if (!hit) {
        throw new Error(
          `Unknown portal "${portalId}" in project "${projectId}" ` +
            `(published: ${specs.map((s) => s.portalId).join(', ') || 'none'}).`,
        );
      }
      return {
        body: hit.document,
        contentType: 'application/json',
        filename: `${safeFilenamePart(projectId)}-${safeFilenamePart(portalId)}-surface.openapi.json`,
      };
    }
    if (specs.length === 1) {
      return {
        body: specs[0].document,
        contentType: 'application/json',
        filename: `${safeFilenamePart(projectId)}-surface.openapi.json`,
      };
    }
    // Several published portals are several APIs: hand back the openapi_spec_index
    // so the caller picks one, never a merge of distinct APIs and never an empty
    // document standing in for them (with no portal at all the index is empty,
    // which is the honest answer). Built by the one shared index builder.
    return {
      body: openApiIndexDocument(specs),
      contentType: 'application/json',
      filename: `${safeFilenamePart(projectId)}-surface.openapi.index.json`,
    };
  }
  return {
    body: yamlLib.dump(result.snapshot),
    contentType: 'application/yaml',
    filename: `${safeFilenamePart(projectId)}-surface.yaml`,
  };
}
