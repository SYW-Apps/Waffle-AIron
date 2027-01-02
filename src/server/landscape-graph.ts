import type {
  HostedProjectRecord,
  LandscapeEdge,
  LandscapeEdgeKind,
  LandscapeGraphModel,
  LandscapeNode,
  OrganizationUnitRecord,
  ProjectPlacement,
  ProjectPublicSurfaceSnapshot,
  ProjectRelationRecord,
} from './types.js';

// ── Landscape Graph (pure projection) ─────────────────────────────────────────
//
// No I/O, no authorization, no project-root or private-spec access — every input
// is supplied already-authorized by the orchestrator. Node ids are namespaced by
// kind so a unit and a project can never collide.

function unitNodeId(id: string): string {
  return `unit:${id}`;
}
function projectNodeId(id: string): string {
  return `project:${id}`;
}
function interfaceNodeId(projectId: string, interfaceId: string): string {
  return `iface:${projectId}:${interfaceId}`;
}

/** Map a placement role to a landscape edge kind. */
function placementEdgeKind(role: string): LandscapeEdgeKind {
  if (role === 'owner') return 'owns';
  if (role === 'shared') return 'shared_with';
  return 'contains';
}

/** Map a relation kind to a landscape edge kind. */
function relationEdgeKind(kind: string): LandscapeEdgeKind {
  switch (kind) {
    case 'consumes':
      return 'consumes';
    case 'depends_on':
      return 'depends_on';
    case 'mirrors':
      return 'mirrors';
    case 'publishes_to':
      return 'publishes';
    default:
      return 'consumes';
  }
}

/**
 * Build a hosted-instance landscape graph from already-authorized organization
 * units, projects, placements, redacted public-surface snapshots, and
 * cross-project relations. Pure — no I/O, no authorization.
 */
export function buildLandscapeGraph(
  units: OrganizationUnitRecord[],
  projects: HostedProjectRecord[],
  placements: ProjectPlacement[],
  snapshots: ProjectPublicSurfaceSnapshot[],
  relations: ProjectRelationRecord[],
): LandscapeGraphModel {
  const nodes: LandscapeNode[] = [];
  const edges: LandscapeEdge[] = [];
  const generatedAt = new Date().toISOString();
  const interfaceNodeIds = new Set<string>();

  // Organization units + hierarchy edges.
  for (const unit of units) {
    nodes.push({
      id: unitNodeId(unit.id),
      label: unit.name,
      nodeKind: 'orgUnit',
      unitId: unit.id,
      status: unit.status,
    });
    if (unit.parentId !== undefined && unit.parentId !== '') {
      edges.push({
        from: unitNodeId(unit.parentId),
        to: unitNodeId(unit.id),
        edgeKind: 'contains',
      });
    }
  }

  // Project nodes.
  for (const project of projects) {
    nodes.push({
      id: projectNodeId(project.id),
      label: project.id,
      nodeKind: 'project',
      projectId: project.id,
    });
  }

  // Placement edges (organization unit → placed project).
  for (const placement of placements) {
    edges.push({
      from: unitNodeId(placement.unitId),
      to: projectNodeId(placement.projectId),
      edgeKind: placementEdgeKind(placement.role),
      label: placement.role,
    });
  }

  // Public-interface nodes + publishes edges.
  for (const snapshot of snapshots) {
    for (const iface of snapshot.interfaces) {
      const nodeId = interfaceNodeId(snapshot.projectId, iface.id);
      interfaceNodeIds.add(nodeId);
      nodes.push({
        id: nodeId,
        label: iface.name,
        nodeKind: 'publicInterface',
        projectId: snapshot.projectId,
        publicInterfaceId: iface.id,
      });
      edges.push({
        from: projectNodeId(snapshot.projectId),
        to: nodeId,
        edgeKind: 'publishes',
      });
    }
  }

  // Cross-project relation edges (source project → target public interface,
  // falling back to the target project node when that interface node is absent).
  for (const relation of relations) {
    const targetInterfaceId = relation.targetPublicInterface?.systemInterfaceId;
    const ifaceNode =
      targetInterfaceId !== undefined
        ? interfaceNodeId(relation.targetProjectId, targetInterfaceId)
        : undefined;
    const to =
      ifaceNode !== undefined && interfaceNodeIds.has(ifaceNode)
        ? ifaceNode
        : projectNodeId(relation.targetProjectId);
    edges.push({
      from: projectNodeId(relation.sourceProjectId),
      to,
      edgeKind: relationEdgeKind(relation.kind),
      relationId: relation.id,
      label: targetInterfaceId ? `${relation.kind} → ${targetInterfaceId}` : relation.kind,
    });
  }

  return { nodes, edges, generatedAt, scope: 'instance' };
}
