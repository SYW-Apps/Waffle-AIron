import {
  DESIGN_VIEW_FIELDS,
  type ComponentSpec,
  type ImplementationSpec,
  type InterfaceSpec,
  type LintAllow,
  type SubsystemSpec,
  type TypeSpec,
} from './specs.js';

// ---------------------------------------------------------------------------
// withoutLinkage — each spec kind with its code linkage left out and everything
// else kept, for a copy whose code is elsewhere (a clone). Every one reads the
// linkage half of the design-view table (DESIGN_VIEW_FIELDS), so what a clone
// drops is exactly what the approval leaves out as linkage. The timestamps,
// which the table also counts as linkage, are left to the store that writes
// the copy; readiness (status) is not linkage and is kept. Pure.
// ---------------------------------------------------------------------------

/** The timestamps the store that writes a copy stamps itself: never removed here. */
const STAMPS: readonly string[] = ['createdAt', 'updatedAt'];

/** One table row's linkage, without the timestamps. */
function linkageOf(kind: keyof typeof DESIGN_VIEW_FIELDS): readonly string[] {
  return DESIGN_VIEW_FIELDS[kind].linkage.filter((field) => !STAMPS.includes(field));
}

/** A copy of an object without the named keys; anything that is not a plain object passes through. */
function withoutFields<T>(value: T, fields: readonly string[]): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (!fields.includes(key)) out[key] = field;
  }
  return out as T;
}

/** A spec whose `lint.allow` entries are read through lintAllowWithoutLinkage; anything malformed passes through. */
function withAllowsWithoutLinkage<T>(spec: T): T {
  const lint = (spec as { lint?: unknown }).lint;
  if (!lint || typeof lint !== 'object' || Array.isArray(lint)) return spec;
  const allow = (lint as { allow?: unknown }).allow;
  if (!Array.isArray(allow)) return spec;
  return { ...spec, lint: { ...lint, allow: allow.map((entry) => lintAllowWithoutLinkage(entry as LintAllow)) } };
}

/** Each method of a spec without the named keys; an absent or malformed list stays as it is. */
function withMethodsWithout<T>(spec: T, fields: readonly string[]): T {
  const methods = (spec as { methods?: unknown }).methods;
  if (!Array.isArray(methods)) return spec;
  return { ...spec, methods: methods.map((method) => withoutFields(method, fields)) };
}

/** lint_allow.withoutLinkage — this allow without its evidence; code, at, covers, while and reason stay. */
export function lintAllowWithoutLinkage(allow: LintAllow): LintAllow {
  return withoutFields(allow, DESIGN_VIEW_FIELDS.lintAllow.linkage);
}

/** subsystem_spec.withoutLinkage — this subsystem with each lint allow's evidence removed. */
export function subsystemWithoutLinkage(subsystem: SubsystemSpec): SubsystemSpec {
  return withAllowsWithoutLinkage(withoutFields(subsystem, linkageOf('subsystem')));
}

/** component_spec.withoutLinkage — this component without its externalLinks and each lint allow's evidence. */
export function componentWithoutLinkage(component: ComponentSpec): ComponentSpec {
  return withAllowsWithoutLinkage(withoutFields(component, linkageOf('component')));
}

/** interface_spec.withoutLinkage — this contract with each lint allow's evidence removed. */
export function interfaceWithoutLinkage(contract: InterfaceSpec): InterfaceSpec {
  return withAllowsWithoutLinkage(withoutFields(contract, linkageOf('interface')));
}

/**
 * implementation_spec.withoutLinkage — this implementation without its own
 * sourcePath, simPath, bindings, router, injectedParams and conformance tier,
 * each method's sourcePath, symbol, exportedVia and conformance tier, and each
 * lint allow's evidence. Its status is kept.
 */
export function implementationWithoutLinkage(implementation: ImplementationSpec): ImplementationSpec {
  const own = withoutFields(implementation, linkageOf('implementation'));
  return withAllowsWithoutLinkage(withMethodsWithout(own, DESIGN_VIEW_FIELDS.implementationMethod.linkage));
}

/** type_spec.withoutLinkage — this type without its sourcePath and symbol, each method's, and each allow's evidence. */
export function typeWithoutLinkage(type: TypeSpec): TypeSpec {
  const own = withoutFields(type, linkageOf('type'));
  return withAllowsWithoutLinkage(withMethodsWithout(own, DESIGN_VIEW_FIELDS.typeMethod.linkage));
}
