// ---------------------------------------------------------------------------
// The reference resolver's shapes: the sources a caller gathers for one
// referring project, and the one answer the resolver gives for `alias::name`
// or a bare imported name. Nothing here does I/O, and nothing here decides.
// ---------------------------------------------------------------------------

import type { ResolvedExport, ResolvedExportTable } from './exports.js';
import type { ReferenceBinding } from './project-family.js';
import type { ParentExcerpt, PinnedExternal, SurfaceContractEntry, SurfaceSnapshot, SurfaceTypeExport } from './specs.js';

/**
 * reference_source — where the reference resolver found the producer's export,
 * in the one order it reads them; `none` when no step held it.
 */
export type ReferenceSource = 'own' | 'live' | 'pinned' | 'excerpt' | 'foreign' | 'none';

/**
 * alias_section — where `.wai/project.yaml` declares an alias: the section
 * its `use` line is written under (`members.<alias>.use`, `externals.<alias>.use`).
 */
export type AliasSection = 'members' | 'externals';

/**
 * alias_source — one alias of the referring project as the reference resolver
 * reads it: what it declares and the one source that may answer for it.
 */
export interface AliasSource {
  /** The alias as project.yaml declares it. */
  alias: string;
  /** A part's alias: it names no namespace, so `part::x` binds nothing. */
  part: boolean;
  /** A git or hosted member or external: judged against its pin, never read live. */
  pinnedKind: boolean;
  /** The live L0 table of a producer the scan read; absent for a pinned kind or a producer not in reach. */
  table?: ResolvedExportTable;
  /** The pinned input of a pinned kind, lock-gated (reference_resolver.pins); absent at the scan. */
  pin?: PinnedExternal;
  /** The public names its `use` imports, `*` for every name; empty when it imports none. */
  uses: string[];
  /** Where project.yaml declares it, so an answer's hint can name the `use` line as it is written. */
  section: AliasSection;
}

/**
 * reference_sources — everything the reference resolver may read for one
 * referring project, gathered by its caller.
 */
export interface ReferenceSources {
  /** The referring project's effective id. */
  ownId: string;
  /** Its own L0 export table. */
  ownTable: ResolvedExportTable;
  /** Every alias it declares: members, parts and externals. */
  aliases: AliasSource[];
  /** A part opened alone: its parent's pinned excerpt, lock-gated like a pin. */
  excerpt?: ParentExcerpt;
  /** The foreign surface snapshots under its .wai/surfaces/; empty at the scan. */
  foreign: SurfaceSnapshot[];
  /** Whether every step was gathered (false at the scan). */
  complete: boolean;
}

/**
 * reference_answer — the reference resolver's one answer for `alias::name` or a
 * bare imported name: how it bound, where it was found, and the export it
 * landed on.
 */
export interface ReferenceAnswer {
  /** The reference as written. */
  ref: string;
  /** How it bound. */
  binding: ReferenceBinding;
  /** The step that answered, none when no step held it. */
  source: ReferenceSource;
  /** The alias it went through (the provider, for a foreign snapshot). */
  alias?: string;
  /** The producer's project id. */
  producer?: string;
  /** The public name it landed on. */
  publicName?: string;
  /** The canonical target id, for the own and live steps. */
  target?: string;
  /** The contract entry, for the pinned and foreign steps when the name is a contract. */
  entry?: SurfaceContractEntry;
  /** The exported type, for the pinned and foreign steps when the name is a type. */
  exportedType?: SurfaceTypeExport;
  /** The snapshot that answered, for the pinned and foreign steps. */
  snapshot?: SurfaceSnapshot;
  /** Ambiguous only: the suppliers (imports, or foreign providers) that disagree. */
  providers?: string[];
  /** Unresolved only: the declared alias whose table exports the name without importing it, and the `use` line that would. */
  hint?: string;
  /** The export table entry it landed on, for the own and live steps. */
  export?: ResolvedExport;
  /** Unpinned only: why the alias holds no pin, as pins decided it. */
  problem?: string;
  /** The excerpt step only: the parent's spec of that id, from the parent's pinned excerpt. */
  parentSpec?: unknown;
}
