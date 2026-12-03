import { SddRule } from '../types.js';
import { implementationReaches } from '../../../models/index.js';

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

export const externalBindingRule: SddRule = {
  name: 'external-binding',
  judges: 'design',
  description: "Only the stereotypes that sit at a seam (Adapter/Store/Registry/Index, Observer — the edge block that subscribes to a messaging system — and a Portal, the transport seam, which reaches the framework that serves its endpoints) should reach an external system directly: an L4 that declares `reaches` on logic has no swap seam. A Portal reaching an external system an Adapter, Store, Registry, Index or Observer of the same project also reaches is reaching past its own seam into theirs, and is reported. Reaches are compared by catalogue entry id, the version set aside. No hardcoded vendor lists — only declared reaches are judged, so the rule never fires on a tree that declares none. The catalogue declares the findings contract the code keeps: EXTERNAL_ON_LOGIC_COMPONENT is recoded from TECH_ON_LOGIC_COMPONENT since 7.0.0, at the same site.",
  codes: [
    { code: 'EXTERNAL_ON_LOGIC_COMPONENT', defaultSeverity: 'warning', summary: 'An external system reached by a stereotype that sits at no seam, or a Portal reaching an external system a data-layer stereotype reaches', recodedFrom: [{ code: 'TECH_ON_LOGIC_COMPONENT', since: '7.0.0' }] },
  ],
  check(ctx) {
    const componentOf = (contract: string) => {
      const intf = ctx.interfaceMap.get(contract);
      return intf ? ctx.componentMap.get(intf.component) : undefined;
    };
    // The systems the data-layer seams reach, per project: what a Portal may not.
    const dataLayer = new Set<string>();
    for (const impl of ctx.implementations) {
      if (!DATA_LAYER.has(componentOf(impl.contract)?.componentType ?? '')) continue;
      for (const reach of implementationReaches(impl)) dataLayer.add(`${ctx.projectOf(impl.id)}\u0000${reach.system}`);
    }
    for (const impl of ctx.implementations) {
      const comp = componentOf(impl.contract);
      // A dangling contract is the hierarchy rule's finding, not this one's.
      if (!impl.reaches?.length || !comp || comp.abstract === true || DATA_LAYER.has(comp.componentType)) continue; // an abstraction's reaches are abstraction-shape's finding
      if (comp.componentType === 'Portal') {
        const project = ctx.projectOf(impl.id);
        const reached = impl.reaches.filter((text) => dataLayer.has(`${project}\u0000${implementationReaches({ reaches: [text] })[0].system}`));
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
      ctx.addIssue(
        'warning',
        'EXTERNAL_ON_LOGIC_COMPONENT',
        `Implementation "${impl.id}" reaches an external system (${impl.reaches.join(', ')}) on component "${comp.id}" (${comp.componentType}). An external system belongs behind a data-layer seam — extract an Adapter (or Store/Registry/Index) behind an intent interface and let this component depend on that.`,
        impl.id,
        ctx.isImplementationDraft(impl),
      );
    }
  },
};
