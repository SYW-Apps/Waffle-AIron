import { runWithProjectBinding, runWithProjectRoot } from '../utils/fs.js';
import { listFamilyRecords, resolveProjectRoot } from './projects.js';
import * as hostCore from './adapters/core.js';
import * as hostSurfaces from './adapters/surfaces.js';
import * as hostValidator from './adapters/validator.js';
import { ForbiddenError } from './errors.js';
import type { Principal, ShareSnapshot } from './types.js';

// ---------------------------------------------------------------------------
// Share Snapshots (sdd_host): freezes a project view into a snapshot via the
// core + surfaces adapters, scoped to the caller's own read authority.
// ---------------------------------------------------------------------------

/**
 * Capture a project view into an immutable snapshot payload set. Binds the
 * project root under the caller's OWN read authority (resolveProjectRoot fails
 * closed when the principal may not see the project), then renders exactly the
 * requested artifacts over the bound tree: the canvas-model JSON is always
 * captured (the shared engine renders it); the standalone HTML and OpenAPI
 * document are captured only when requested. Returns the snapshot ready to
 * persist (write-once) — it is never larger than what its creator can see.
 */
/** The creator's read reach around a project: its family root when the creator resolves it, and a record lookup over what the creator resolves. */
function creatorReach(dataDir: string, principal: Principal, projectId: string, root: string): { topRoot: string; parentReach: boolean; hostedLookup: (id: string) => string | null } {
  const familyRoot = listFamilyRecords(dataDir, projectId)[0];
  const top = familyRoot !== undefined ? resolveProjectRoot(dataDir, principal, familyRoot.id) : null;
  return {
    topRoot: top ?? root,
    parentReach: top !== null,
    hostedLookup: (id) => resolveProjectRoot(dataDir, principal, id),
  };
}

/** The canvas model with each component's `sources` removed: the files are the developer's, opened only from the local dev page, never carried into a shared link. */
function withoutSources<M extends { components: object[] }>(model: M): M {
  return {
    ...model,
    components: model.components.map((c) => {
      const { sources: _sources, ...rest } = c as { sources?: unknown };
      return rest;
    }),
  };
}

export function captureSnapshot(
  dataDir: string,
  principal: Principal,
  projectId: string,
  view: string,
  artifacts: string[],
): ShareSnapshot {
  const root = resolveProjectRoot(dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');

  // Step 2: the family's relation health as it is now, within the creator's
  // reach — frozen into the snapshot with its compared-at time, never refreshed
  // behind the link. A record the creator cannot resolve is out of reach.
  const relations = runWithProjectBinding(root, creatorReach(dataDir, principal, projectId, root), () => hostValidator.familyRelations());
  return runWithProjectRoot(root, () => {
    const snapshot: ShareSnapshot = {
      id: '',
      projectId,
      view,
      capturedAt: new Date().toISOString(),
      // Step 3: the canvas model is the primary payload the shared view renders,
      // with those relations on its consumption edges and no member record ids.
      canvasModel: JSON.stringify(withoutSources(hostCore.buildCanvasDataModel(relations))),
    };
    if (artifacts.includes('html')) {
      snapshot.html = hostCore.renderDiagram('canvas', relations);
    }
    if (artifacts.includes('openapi')) {
      // The OpenAPI must MATCH THE DIAGRAM it is linked from. This share captures
      // the full architecture canvas above (buildCanvasDataModel — every
      // component), so the paired OpenAPI is the full surface too ('project'
      // ceiling = all published portals, incl. instance-internal ones). Anything
      // less produces the confusing mismatch where a portal is visible on the
      // shared canvas yet absent from its OpenAPI. This is safe because the link
      // is token-secured and already reveals the whole internal architecture — the
      // API reveals nothing the diagram doesn't. (A future "API-only" link for
      // external 3rd parties, who never see the diagram, is the place to filter to
      // the external-only surface instead.)
      //
      // A project publishes ONE OpenAPI document PER PORTAL — distinct portals
      // are separate APIs with their own servers and auth, never merged. Capture
      // the WHOLE set, so a multi-portal share can serve each API (and index
      // them). Capturing nothing is honest when the project publishes no portal; an empty `{}` placeholder
      // standing in for real APIs is not.
      const result = hostSurfaces.exportSurface('project', 'openapi');
      const specs = result.renderedSet ?? [];
      if (specs.length) {
        snapshot.openapiSet = specs;
      }
    }
    return snapshot;
  });
}
