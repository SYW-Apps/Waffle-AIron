import { methodCasingFor } from '../../models/index.js';
import type { RuleContext } from './types.js';
import { isLocalEntry } from './read-model.js';

// ---------------------------------------------------------------------------
// rule_context.methodCasingOf — the method casing of the project that owns a
// spec: naming_rule_config.methodCasingFor over that project's OWN contract
// method names. Read once per project per run and kept.
// ---------------------------------------------------------------------------

/**
 * The method names of the extension points an interface implements
 * (`implements: [alias::name]`), read where implements-contracts reads them: a
 * declared external's pin (or a foreign snapshot), else a contained member's
 * live export table. Empty when the interface implements nothing or the
 * reference does not resolve (project-boundaries reports that). A local entry
 * names an abstract component of this project, whose methods are its own.
 */
export function extensionPointMethodNames(ctx: RuleContext, specId: string, refs: string[] | undefined): Set<string> {
  const names = new Set<string>();
  for (const ref of refs ?? []) {
    if (isLocalEntry(ctx.componentMap, ctx.projectOf, specId, ref)) continue;
    for (const name of extensionPointNamesOf(ctx, ref)) names.add(name);
  }
  return names;
}

/** The method names of one `alias::name` extension point. */
function extensionPointNamesOf(ctx: RuleContext, ref: string): Set<string> {
  const surface = ctx.resolveSurfaceRef(ref);
  if (surface.kind === 'resolved') {
    return surface.entry.role === 'implement' ? new Set(surface.entry.methods.map((m) => m.name)) : new Set();
  }
  const [alias, name] = ref.split('::');
  if (name === undefined) return new Set();
  const key = ctx.projectFamily?.nodes.find((n) => n.namespace === '')?.aliases.get(alias);
  if (key === undefined) return new Set();
  const entry = (ctx.exportTables ?? []).find((t) => t.level === 'project' && t.owner === key)
    ?.entries.find((e) => e.kind === 'component' && e.publicName === name);
  if (!entry || entry.role !== 'implement' || !entry.component) return new Set();
  const methods = entry.interface ? ctx.interfaceMap.get(entry.interface)?.methods : ctx.interfaceMethodsOf(entry.component);
  return new Set((methods ?? []).map((m) => m.name));
}

/** The implementations and types by id, built on first ask. */
interface HeldSpecs {
  implementations(): Map<string, RuleContext['implementations'][number]>;
  types(): Map<string, RuleContext['types'][number]>;
}

/**
 * The subsystem a spec key sits in — a component's, an interface's (through
 * its component), an implementation's (through its contract) or a type's;
 * undefined for a key the run does not hold.
 */
function subsystemOfSpec(ctx: RuleContext, specId: string, held: HeldSpecs): string | undefined {
  const component = ctx.componentMap.get(specId);
  if (component) return component.subsystem;
  const intf = ctx.interfaceMap.get(specId);
  if (intf) return ctx.componentMap.get(intf.component)?.subsystem;
  const impl = held.implementations().get(specId);
  if (impl) {
    const contract = ctx.interfaceMap.get(impl.contract);
    return contract ? ctx.componentMap.get(contract.component)?.subsystem : undefined;
  }
  const type = held.types().get(specId);
  if (type) return type.subsystem;
  return ctx.subsystemIds.has(specId) ? specId : undefined;
}

/** One resolver per run's context, built on first ask. */
const resolvers = new WeakMap<RuleContext, (specId: string) => string>();

/**
 * rule_context.methodCasingOf — the method casing of the project that owns the
 * spec. Each project's own contract and type method names are collected on first ask
 * and kept for the run — drafts vote; a method a contract takes from another
 * project's extension point does not, and neither does a contained member
 * project's contract. The configured `methods` casing in force for the spec's
 * subsystem wins when set. The target language plays no part.
 */
export function methodCasingOf(ctx: RuleContext, specId: string): string {
  let resolve = resolvers.get(ctx);
  if (!resolve) resolvers.set(ctx, (resolve = resolverFor(ctx)));
  return resolve(specId);
}

/** The memoized resolver over one context. */
function resolverFor(ctx: RuleContext): (specId: string) => string {
  let implementations: Map<string, RuleContext['implementations'][number]> | undefined;
  let types: Map<string, RuleContext['types'][number]> | undefined;
  const held: HeldSpecs = {
    implementations: () => (implementations ??= new Map(ctx.implementations.map((i) => [i.id, i] as const))),
    types: () => (types ??= new Map(ctx.types.map((t) => [t.id, t] as const))),
  };
  const observedByProject = new Map<string, string[]>();
  const observed = (project: string): string[] => {
    let names = observedByProject.get(project);
    if (names) return names;
    names = [];
    for (const intf of ctx.interfaces) {
      if (ctx.projectOf(intf.id) !== project) continue;
      const dictated = extensionPointMethodNames(ctx, intf.id, intf.implements);
      for (const m of intf.methods) if (!dictated.has(m.name)) names.push(m.name);
    }
    // The project's own types' methods vote beside its contracts' (naming_rule_config.methodCasingFor).
    for (const type of ctx.types) {
      if (type.id.includes('::') || ctx.projectOf(type.id) !== project) continue;
      for (const m of type.methods ?? []) if (typeof m?.name === 'string') names.push(m.name);
    }
    observedByProject.set(project, names);
    return names;
  };
  // The casing per (project, naming config): the vote is counted once for each.
  const casings = new Map<string, Map<string | undefined, string>>();
  return (specId: string): string => {
    const project = ctx.projectOf(specId);
    const naming = ctx.namingConfigFor(subsystemOfSpec(ctx, specId, held));
    let byConfig = casings.get(project);
    if (!byConfig) casings.set(project, (byConfig = new Map()));
    const key = naming?.methods;
    let casing = byConfig.get(key);
    if (casing === undefined) byConfig.set(key, (casing = methodCasingFor(naming, observed(project))));
    return casing;
  };
}
