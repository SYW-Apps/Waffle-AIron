import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-bindings — each implementation's settingBindings (code linkage)
// judged against its component's declarations: a key that names no declared
// setting. A binding belongs to its own implementation, so bindings across
// several implementations of one contract are never compared. Whether the code
// holds the bound name is setting-binding-realization's question.
// ---------------------------------------------------------------------------

export const settingBindingsRule: SddRule = {
  name: 'setting-bindings',
  judges: 'design',
  description:
    'Judges each implementation\'s settingBindings (code linkage) against its component\'s declarations: a key that names no setting the component declares (SETTING_BINDING_UNKNOWN). A binding belongs to its own implementation: several implementations of one contract are sanctioned (one engine per deployment, a Postgres and a MySQL realization), and each binds a setting for its own realization, so different names across them are legitimate and never compared. Whether the code holds the bound name is conformance\'s question (SETTING_BINDING_UNREALIZED), never a second voice here.',
  codes: [
    { code: 'SETTING_BINDING_UNKNOWN', defaultSeverity: 'warning', summary: 'A setting binding names a setting the implementation\'s component does not declare' },
  ],
  check(ctx) {
    // Step 1: every implementation in scope that declares settingBindings.
    for (const impl of ctx.implementations) {
      const bindings = impl.settingBindings;
      if (!bindings || Object.keys(bindings).length === 0 || !ctx.isSpecInScope(impl.id)) continue;
      // Step 2: the component and the names it declares; an unresolved one is hierarchy-integrity's.
      const intf = ctx.interfaceMap.get(impl.contract);
      const comp = intf ? ctx.componentMap.get(intf.component) : undefined;
      if (!comp) continue;
      const declared = (comp.settings ?? []).map((s) => s.name);
      // Steps 3-5: each key, in written order.
      for (const [setting, name] of Object.entries(bindings)) {
        if (declared.includes(setting)) continue;
        ctx.addIssue(
          'warning',
          'SETTING_BINDING_UNKNOWN',
          `Implementation "${impl.id}" binds setting "${setting}" (to ${name}), which component "${comp.id}" does not declare (it declares ${declared.length ? declared.join(', ') : 'no settings'}). Declare the setting on the component, or drop the binding.`,
          impl.id,
        );
      }
    }
  },
};
