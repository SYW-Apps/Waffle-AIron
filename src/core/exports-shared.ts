import type { ResolvedExportTable } from '../models/exports.js';

// Shared by export_resolver (exports.ts) and export_index (export-index.ts).

/** An export table with no entries and no problems, for an owner the scan did not resolve. */
export function emptyTable(owner: string, level: 'subsystem' | 'project'): ResolvedExportTable {
  return { owner, level, entries: [], problems: [] };
}

/** The last segment of a possibly-qualified id. */
export function localName(id: string): string {
  return id.split('::').pop() ?? id;
}
