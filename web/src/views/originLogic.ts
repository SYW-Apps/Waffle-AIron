import type { CloneOutcome, ClonedFrom, OriginReport } from '../types';

/** The Origin tab shows only for a project that carries `clonedFrom`: the tab is decided without computing a diff. */
export function hasOrigin(clonedFrom: ClonedFrom | null | undefined): boolean {
  return !!clonedFrom && typeof clonedFrom.project === 'string' && clonedFrom.project !== '';
}

export interface OriginSection {
  key: string;
  label: string;
  items: string[];
}

/** The non-empty lists of a diff, labelled, in the order they read best. */
export function originSections(r: OriginReport): OriginSection[] {
  const d = r.diff;
  const all: OriginSection[] = [
    { key: 'divergedHere', label: 'Diverged here', items: d.divergedHere },
    { key: 'movedAtSource', label: 'Moved at source', items: d.movedAtSource },
    { key: 'both', label: 'Moved on both sides', items: d.both },
    { key: 'addedHere', label: 'Added here', items: d.addedHere },
    { key: 'removedHere', label: 'Removed here', items: d.removedHere },
    { key: 'addedAtSource', label: 'Added at source', items: d.addedAtSource },
    { key: 'removedAtSource', label: 'Removed at source', items: d.removedAtSource },
    { key: 'droppedByDepth', label: 'Dropped by depth', items: d.droppedByDepth.map((s) => s.key) },
  ];
  return all.filter((s) => s.items.length > 0);
}

/** The unchanged count line; when the source was not read it counts only what the clone itself did not change. */
export function unchangedLine(r: OriginReport): string {
  return r.sourceUnreached ? `${r.diff.unchanged} unchanged in the clone` : `${r.diff.unchanged} unchanged`;
}

/** Where the source stands: its location and why it was not reached, or the name it now has. */
export function sourceLines(r: OriginReport): string[] {
  const out = [`Cloned from ${r.clonedFrom.project} at ${r.clonedFrom.stateId} (${r.clonedFrom.at}).`, `Source: ${r.source}`];
  if (r.sourceProject && r.sourceProject !== r.clonedFrom.project) out.push(`The source is now named ${r.sourceProject}.`);
  if (r.sourceUnreached) out.push(`Source not reached: ${r.sourceUnreached}`);
  return out;
}

/** Nothing moved on either side (and nothing was dropped). */
export function originEmpty(r: OriginReport): boolean {
  return originSections(r).length === 0;
}

/** The review list as entries, empty reasons dropped. */
export function reviewEntries(r: OriginReport): { spec: string; reasons: string[] }[] {
  return Object.entries(r.toReview ?? {})
    .filter(([, reasons]) => reasons.length > 0)
    .map(([spec, reasons]) => ({ spec, reasons }));
}

/** The specs that have field changes to show, in key order. */
export function fieldEntries(r: OriginReport): { spec: string; changes: NonNullable<OriginReport['fields']>[string] }[] {
  return Object.entries(r.fields ?? {})
    .filter(([, changes]) => changes.length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([spec, changes]) => ({ spec, changes }));
}

export interface CloneForm {
  id: string;
  ownerUnitId: string;
  depth: 'implementations' | 'interfaces';
  language: string;
}

export const EMPTY_CLONE_FORM: CloneForm = { id: '', ownerUnitId: '', depth: 'implementations', language: '' };

export function cloneProblem(f: CloneForm): string | undefined {
  if (!f.id.trim()) return 'A new project id is required.';
  if (!f.ownerUnitId) return 'Choose the owner unit.';
  return undefined;
}

/** The sdd_host_clone_project arguments: depth only when it is not the default, a blank language dropped. */
export function cloneArgs(sourceProjectId: string, f: CloneForm): Record<string, unknown> {
  const args: Record<string, unknown> = { sourceProjectId, id: f.id.trim(), ownerUnitId: f.ownerUnitId };
  if (f.depth !== 'implementations') args.depth = f.depth;
  if (f.language.trim()) args.language = f.language.trim();
  return args;
}

/** What a clone answer means for the page: the toast, the new project to link, and what to show beside it. */
export function cloneResult(o: CloneOutcome, requestedId: string): {
  pending: boolean;
  message: string;
  projectId?: string;
  unresolvedPacks: string[];
  toReview: string[];
} {
  if (o.status === 'pending-approval') {
    return { pending: true, message: `Clone of ${requestedId} awaits an instance admin's approval.`, unresolvedPacks: [], toReview: [] };
  }
  const c = o.clone;
  return {
    pending: false,
    message: o.summary || `Project "${c?.projectId ?? requestedId}" cloned`,
    projectId: c?.projectId ?? requestedId,
    unresolvedPacks: c?.unresolvedPacks ?? [],
    toReview: Object.entries(c?.plan?.implementationsToReview ?? {}).map(([id, libs]) => (libs.length > 0 ? `${id} (${libs.join(', ')})` : id)),
  };
}
