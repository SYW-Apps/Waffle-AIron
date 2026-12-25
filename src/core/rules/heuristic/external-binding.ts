import { SddRule, type RuleContext } from '../types.js';
import { ownEntry } from '../../../models/code-model.js';
import { externalSystemPackages, implementationReaches, isRuntimeSystem, readReach, methodSourceFile, pathKey, type CallSiteFact, type ImplementationSpec, type SourceFileFacts } from '../../../models/index.js';

/**
 * Who may reach an external system at all. An L4 that declares `reaches` (e.g.
 * ["mysql"]) pins its component to that system, and only the stereotypes that
 * sit at a seam exist to be pinned: an Adapter, Store, Registry or Index IS the
 * seam a data system lives behind, an Observer the one a messaging system is
 * subscribed through — and a Portal is the TRANSPORT seam, so the framework
 * that serves its endpoints (fastapi, express) is reached there and nowhere
 * else. What a Portal may not reach is a data layer's system: one an Adapter,
 * Store, Registry, Index or Observer of the same project reaches too is a reach
 * past its own seam into theirs — said without any vendor list, from the
 * tree's own declarations, compared by catalogue entry id with the version set
 * aside. Logic that reaches one directly has no seam to swap at. WHERE the
 * system's name may then appear is external-boundaries' question.
 */

/** Stereotypes that may legitimately reach an external system directly. */
const DATA_LAYER = new Set(['Adapter', 'Store', 'Registry', 'Index', 'Observer']);

/** The measures the logic-component finding carries, which a lint allow's `while` may name (a proven shortcut). */
const MEASURES = [
  { name: 'reachers', summary: "How many components of the project reach the same external system, the largest over the systems the implementation reaches: the seam earns its place the day a second component reaches the system", cap: 1 },
  { name: 'callSites', summary: "How many calls the component's own source files make through an import of one of the reached systems' packages, a chained call counted once; taken only where every file the component names was read at exact grade", cap: 8 },
];

/** The package a module specifier names (`@scope/name` keeps its scope), lower-cased. */
const packageOf = (specifier: string): string => {
  const parts = specifier.split('/');
  return (specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]).toLowerCase();
};

/** The leading identifier of a declared type name (`Database.Database` and `Pool<T>` name `Database` and `Pool`). */
const leadingName = (type: string): string => type.split(/[.<\s]/)[0];

/** Whether one call site is made through one of the local names an import of the systems' packages bound. */
function viaImport(site: CallSiteFact, facts: SourceFileFacts, locals: ReadonlySet<string>): boolean {
  const declared = (types: string[] | undefined): boolean => (types ?? []).some((t) => locals.has(leadingName(t)));
  if (!site.member) return locals.has(site.name);
  if (site.via !== undefined) return locals.has(site.via) || declared(ownEntry(facts.localTypes, site.via));
  if (site.constructed !== undefined) return locals.has(site.constructed);
  if (site.field !== undefined) return declared(ownEntry(facts.fieldTypes, site.field));
  if (site.receiverPath?.length) return declared(ownEntry(facts.localTypes, site.receiverPath[0]));
  return false;
}

/**
 * The callSites measure: the calls the implementation's own source files make
 * through an import binding of one of the reached systems' packages. Undefined
 * when it cannot be taken: no file named, one not read at exact grade, or no
 * reached system whose packages are known.
 */
function callSitesOf(ctx: RuleContext, impl: ImplementationSpec): number | undefined {
  const packages = new Set<string>();
  for (const reach of implementationReaches(impl)) {
    const system = ctx.externalSystemOf(impl.id, reach.system);
    if (system) for (const p of externalSystemPackages(system, ctx.ext.externalSystemPackages)) packages.add(p);
  }
  if (packages.size === 0) return undefined;
  const files = new Set<string>();
  if (impl.sourcePath) files.add(pathKey(impl.sourcePath));
  for (const method of impl.methods) {
    const file = methodSourceFile(method, impl.sourcePath);
    if (file) files.add(pathKey(file));
  }
  if (files.size === 0) return undefined;
  const code = ctx.codeIndex();
  let total = 0;
  for (const file of files) {
    const facts = code.exactPaths.has(file) ? code.factsAt(file) : undefined;
    if (!facts) return undefined;
    const locals = new Set(Object.entries(facts.importBindings ?? {}).filter(([, b]) => packages.has(packageOf(b.from))).map(([name]) => name));
    if (locals.size === 0) continue;
    for (const sites of Object.values(facts.functionCallSites ?? {})) total += sites.filter((s) => viaImport(s, facts, locals)).length;
  }
  return total;
}

export const externalBindingRule: SddRule = {
  name: 'external-binding',
  judges: 'design',
  description: "Only the stereotypes that sit at a seam (Adapter/Store/Registry/Index, Observer — the edge block that subscribes to a messaging system — and a Portal, the transport seam, which reaches the framework that serves its endpoints) should reach an external system directly: an L4 that declares `reaches` on logic has no swap seam. A Portal reaching an external system an Adapter, Store, Registry, Index or Observer of the same project also reaches is reaching past its own seam into theirs, and is reported. Reaches are compared by catalogue entry id, the version set aside. No hardcoded vendor lists — only declared reaches are judged, so the rule never fires on a tree that declares none. A reach of a runtime entry (external_system_kind runtime: a working library the whole codebase uses and never swaps, such as an async runtime or serialization) is never judged: any component may reach one, and it counts toward no reachers measure. The catalogue declares the findings contract the code keeps: EXTERNAL_ON_LOGIC_COMPONENT is recoded from TECH_ON_LOGIC_COMPONENT since 7.0.0, at the same site. A finding on a logic component is the one a small design may take as a proven shortcut, so it carries two measures a lint allow's `while` may name: reachers — how many components of the project reach the same external system, the largest over the systems this implementation reaches (cap 1: the seam earns its place the day a second component reaches the system) — and callSites — how many calls the component's own source files make through an import of one of those systems' packages (external_system.packages), a chained call counted once, taken only where every file the component names was read at exact grade (cap 8: past that, the logic file has become the system's client). The finding's message names the proven shortcut beside the seam to extract. The Portal finding carries no measures.",
  codes: [
    { code: 'EXTERNAL_ON_LOGIC_COMPONENT', defaultSeverity: 'warning', summary: 'An external system reached by a stereotype that sits at no seam, or a Portal reaching an external system a data-layer stereotype reaches', recodedFrom: [{ code: 'TECH_ON_LOGIC_COMPONENT', since: '7.0.0' }], measures: MEASURES },
  ],
  check(ctx) {
    const componentOf = (contract: string) => {
      const intf = ctx.interfaceMap.get(contract);
      return intf ? ctx.componentMap.get(intf.component) : undefined;
    };
    // The reaches the rule judges, as written and by entry id: every one but a
    // runtime entry's. A reach the catalogue lacks counts as policed
    // (external-reaches reports it).
    const policed = (impl: ImplementationSpec) => (impl.reaches ?? [])
      .map((text) => ({ text, system: readReach(text).system }))
      .filter((r) => !isRuntimeSystem(ctx.externalSystemOf(impl.id, r.system)));
    // How many distinct components of each project reach each system (by
    // catalogue entry id, the version set aside): the reachers measure.
    const reachers = new Map<string, Set<string>>();
    for (const impl of ctx.implementations) {
      const owner = componentOf(impl.contract);
      if (!owner) continue;
      for (const reach of policed(impl)) {
        const key = `${ctx.projectOf(impl.id)}\u0000${reach.system}`;
        reachers.set(key, (reachers.get(key) ?? new Set<string>()).add(owner.id));
      }
    }
    // The systems the data-layer seams reach, per project: what a Portal may not.
    const dataLayer = new Set<string>();
    for (const impl of ctx.implementations) {
      if (!DATA_LAYER.has(componentOf(impl.contract)?.componentType ?? '')) continue;
      for (const reach of policed(impl)) dataLayer.add(`${ctx.projectOf(impl.id)}\u0000${reach.system}`);
    }
    for (const impl of ctx.implementations) {
      const comp = componentOf(impl.contract);
      // A dangling contract is the hierarchy rule's finding, not this one's.
      const judged = policed(impl);
      if (judged.length === 0 || !comp || comp.abstract === true || DATA_LAYER.has(comp.componentType)) continue; // an abstraction's non-runtime reaches are abstraction-shape's finding (its runtime ones are never judged)
      if (comp.componentType === 'Portal') {
        const project = ctx.projectOf(impl.id);
        const reached = judged.filter((r) => dataLayer.has(`${project}\u0000${r.system}`)).map((r) => r.text);
        if (reached.length === 0) continue;
        ctx.addIssue(
          'warning',
          'EXTERNAL_ON_LOGIC_COMPONENT',
          `Implementation "${impl.id}" reaches ${reached.join(', ')} on Portal "${comp.id}", an external system a data-layer component of this project reaches too. A Portal is the transport seam: it reaches the framework that serves its endpoints, and reaches the data layer only through the components that reach it — drop ${reached.length === 1 ? 'it' : 'them'} from this implementation's reaches.`,
          impl.id,
          ctx.isImplementationDraft(impl),
        );
        continue;
      }
      const project = ctx.projectOf(impl.id);
      const measured: Record<string, number> = {
        reachers: Math.max(...judged.map((r) => reachers.get(`${project}\u0000${r.system}`)?.size ?? 0)),
      };
      const callSites = callSitesOf(ctx, impl);
      if (callSites !== undefined) measured.callSites = callSites;
      ctx.addIssue(
        'warning',
        'EXTERNAL_ON_LOGIC_COMPONENT',
        `Implementation "${impl.id}" reaches an external system (${judged.map((r) => r.text).join(', ')}) on component "${comp.id}" (${comp.componentType}). An external system belongs behind a data-layer seam — extract an Adapter (or Store/Registry/Index) behind an intent interface and let this component depend on that. Where this component is the system's only reacher and its calls into it are few, a small design may keep it as a proven shortcut instead: a lint.allow of EXTERNAL_ON_LOGIC_COMPONENT on this implementation whose \`while\` names reachers and callSites, with a reason that is true (measured now: ${Object.entries(measured).map(([name, value]) => `${name} ${value}`).join(', ')}) — the allow lapses the day a measure grows past its limit.`,
        impl.id,
        ctx.isImplementationDraft(impl),
        undefined,
        undefined,
        undefined,
        measured,
      );
    }
  },
};
