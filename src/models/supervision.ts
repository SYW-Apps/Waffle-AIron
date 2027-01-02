import { callClaims, type ComponentSpec, type ImplementationSpec, type InterfaceSpec } from './specs.js';

/**
 * component_spec.keptRegistries — the Registries this component keeps, when it
 * is a Supervisor (none otherwise): each Registry it owns, and each whose
 * lifecycle-effect method one of its implementations calls (a narrative call
 * step or a declared call). The one reading the validator and the Registry
 * fold both take.
 */
export function keptRegistries(
  supervisor: ComponentSpec,
  components: readonly ComponentSpec[],
  contracts: readonly InterfaceSpec[],
  implementations: readonly ImplementationSpec[],
): string[] {
  if (supervisor.componentType !== 'Supervisor') return [];
  const byId = new Map(components.map((c) => [c.id, c]));
  const kept = new Set<string>();
  for (const memberId of supervisor.owns) if (byId.get(memberId)?.componentType === 'Registry') kept.add(memberId);
  const own = new Set(contracts.filter((c) => c.component === supervisor.id).map((c) => c.id));
  const methodsOf = (componentId: string) => contracts.filter((c) => c.component === componentId).flatMap((c) => c.methods);
  for (const impl of implementations) {
    if (!own.has(impl.contract)) continue;
    for (const method of impl.methods) {
      for (const claim of callClaims(method)) {
        if (byId.get(claim.component)?.componentType !== 'Registry') continue;
        if (methodsOf(claim.component).find((m) => m.name === claim.method)?.effect === 'lifecycle') kept.add(claim.component);
      }
    }
  }
  return [...kept];
}
