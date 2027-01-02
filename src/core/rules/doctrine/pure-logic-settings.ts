import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// pure-logic-settings — pure logic takes no settings (service platform §1): a
// value it needs comes in as a parameter from its caller, so it stays a
// function of its arguments and is the same in every deployment.
// ---------------------------------------------------------------------------

export const pureLogicSettingsRule: SddRule = {
  name: 'pure-logic-settings',
  judges: 'design',
  description:
    'Pure logic takes no settings: a value it needs comes in as a parameter from its caller, so it stays a function of its arguments and is the same in every deployment. A pure Orchestrator (dependencyClass pure) that declares settings is reported, naming each setting and the parameter it should become (SETTING_ON_PURE_LOGIC). Read logic, workflows and every other block may declare settings; which ones a shared value belongs on is the author\'s (a shared Adapter for a value many components need).',
  codes: [
    { code: 'SETTING_ON_PURE_LOGIC', defaultSeverity: 'error', summary: 'A pure Orchestrator declares settings: pure logic takes the value as a parameter' },
  ],
  check(ctx) {
    // Step 1: every component in scope.
    for (const comp of ctx.components) {
      if (!ctx.isSpecInScope(comp.id)) continue;
      // Step 2: pure logic that declares settings.
      if (comp.componentType !== 'Orchestrator' || comp.dependencyClass !== 'pure' || !comp.settings?.length) continue;
      // Step 3.
      const names = comp.settings.map((s) => `${s.name} (${s.type})`);
      ctx.addIssue(
        'error',
        'SETTING_ON_PURE_LOGIC',
        `Pure Orchestrator "${comp.id}" declares settings ${names.join(', ')}. Pure logic takes no settings: each value comes in as a parameter its caller passes (${comp.settings.map((s) => s.name).join(', ')}). Move the declaration to the component that builds and calls it.`,
        comp.id,
        ctx.isComponentDraft(comp.id),
      );
    }
  },
};
