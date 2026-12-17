import { settingOfAuthSource } from '../../../models/settings.js';
import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-citations — where the design says a setting is used, judged against
// what the component declares (service platform §1): a cited name the
// implementation's own component does not declare, and a declared setting no
// step, step-less method or auth.from of any of its implementations cites.
// ---------------------------------------------------------------------------

export const settingCitationsRule: SddRule = {
  name: 'setting-citations',
  judges: 'design',
  description:
    'Judges where the design says a setting is used against what the component declares. Every name a narrative step cites in its settings, a step-less method cites in its own settings, or a step\'s auth.from cites as `setting:<name>`, must be a setting the implementation\'s own component declares — only the declaring component receives a setting, so another component\'s setting is undeclared here too (SETTING_UNDECLARED, naming the method, the step or the method\'s own list, and the component\'s settings). A declared setting that no step, step-less method or auth.from of any of the component\'s implementations cites is SETTING_UNUSED (a notice), judged only on a component that has an implementation; a binding (implementation_spec.settingBindings) is not a citation. SETTING_UNUSED is an expectation finding, held back by the depth gate below implementations depth (a tree designed only to components or interfaces writes no citations); SETTING_UNDECLARED is soundness and always applies.',
  codes: [
    { code: 'SETTING_UNDECLARED', defaultSeverity: 'error', summary: 'A step, a step-less method or an auth.from setting: source cites a setting its component does not declare' },
    { code: 'SETTING_UNUSED', defaultSeverity: 'notice', summary: 'A declared setting is cited by no step, step-less method or auth.from of its component' },
  ],
  check(ctx) {
    // Step 1: the names cited per component, and the components implemented.
    const cited = new Map<string, Set<string>>();
    const implemented = new Set<string>();
    // Step 2: every implementation in scope.
    for (const impl of ctx.implementations) {
      if (!ctx.isSpecInScope(impl.id)) continue;
      // Steps 3-4: its component; an unresolved one is hierarchy-integrity's.
      const intf = ctx.interfaceMap.get(impl.contract);
      const comp = intf ? ctx.componentMap.get(intf.component) : undefined;
      if (!comp) continue;
      // Step 5.
      const declared = new Set((comp.settings ?? []).map((s) => s.name));
      implemented.add(comp.id);
      let citedHere = cited.get(comp.id);
      if (!citedHere) cited.set(comp.id, (citedHere = new Set()));
      const draft = ctx.isImplementationDraft(impl);
      // Step 6: each method.
      for (const method of impl.methods) {
        // Step 7: each cited name with its site (method_implementation.citedSettings' order).
        const sites: { name: string; site: string }[] = [];
        for (const name of method.settings ?? []) sites.push({ name, site: 'the method\'s settings' });
        for (const step of method.narrative ?? []) {
          for (const name of step.settings ?? []) sites.push({ name, site: `step ${step.stepNumber}` });
          const fromSetting = settingOfAuthSource(step.auth?.from);
          if (fromSetting !== undefined) sites.push({ name: fromSetting, site: `step ${step.stepNumber} auth.from` });
        }
        // Steps 8-11.
        for (const { name, site } of sites) {
          citedHere.add(name);
          if (declared.has(name)) continue;
          ctx.addIssue(
            'error',
            'SETTING_UNDECLARED',
            `Method "${method.name}" of "${impl.id}" cites setting "${name}" at ${site}, which component "${comp.id}" does not declare (it declares ${declared.size ? [...declared].join(', ') : 'no settings'}). Declare it on the component, or, when another component owns the value, ask that one through its contract.`,
            impl.id,
            draft,
          );
        }
      }
    }
    // Steps 12-14: each implemented component's settings no citation names.
    for (const compId of implemented) {
      const comp = ctx.componentMap.get(compId);
      if (!comp?.settings?.length || !ctx.isSpecInScope(comp.id)) continue;
      const citedHere = cited.get(compId) ?? new Set<string>();
      for (const setting of comp.settings) {
        if (citedHere.has(setting.name)) continue;
        ctx.addIssue(
          'notice',
          'SETTING_UNUSED',
          `Setting "${setting.name}" of component "${comp.id}" is cited by no step, step-less method or auth.from of its implementations. Cite it on the step or method that uses it, or remove the declaration (a binding is not a citation).`,
          comp.id,
          ctx.isComponentDraft(comp.id),
        );
      }
    }
  },
};
