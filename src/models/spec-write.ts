import type { WritableSpecKind } from '../core/specs.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec, SystemSpec, TypeSpec } from './specs.js';

/**
 * sdd_core::SpecWrite — one spec to write back where it stands, by its kind:
 * an entry of an in-place rewrite (spec_file_store.rewriteInPlace).
 */
export interface SpecWrite {
  /** The spec kind. */
  kind: WritableSpecKind;
  /** The spec as it is to be written: the same id and group as the spec the index holds. */
  spec: SystemSpec | SubsystemSpec | ComponentSpec | InterfaceSpec | ImplementationSpec | TypeSpec;
}
