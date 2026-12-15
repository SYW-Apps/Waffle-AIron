import { nameKey } from '../../../models/index.js';
import { SddRule } from '../types.js';
import { checkCasingOrRegex } from '../heuristic/naming-conventions.js';

// ---------------------------------------------------------------------------
// setting-declarations — a component's settings judged by name and secrecy
// (service platform §1): a name in the project's method casing, unique by name
// key within its component, and no default beside a secret. The type and the
// default are setting-types', run right after this rule.
// ---------------------------------------------------------------------------

/** An identifier: a letter, then letters, digits and the underscores a casing writes. */
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;

export const settingDeclarationsRule: SddRule = {
  name: 'setting-declarations',
  judges: 'design',
  description:
    'Judges each component\'s settings (component_spec.settings) by name and secrecy: a name that is not an identifier in the project\'s method casing (rule_context.methodCasingOf: the configured `methods` casing, else the casing the project\'s contracts already use), such as DATABASE_URL or ConnectionStrings__X, whose platform spelling belongs in an implementation\'s settingBindings (SETTING_NAME_INVALID, naming the casing); two settings of one component sharing a name, compared by reference_resolution.nameKey so databaseUrl and database_url are one setting (SETTING_NAME_DUPLICATE); and a secret that carries a default, which puts a secret\'s fallback in the tree (SETTING_SECRET_DEFAULT, a notice). A setting\'s type and its default are setting-types\', run right after it. Judged at validate time on the component\'s own fields, so it holds at every design depth.',
  codes: [
    { code: 'SETTING_NAME_DUPLICATE', defaultSeverity: 'error', summary: 'Two settings of one component share a name, compared by name key' },
    { code: 'SETTING_SECRET_DEFAULT', defaultSeverity: 'notice', summary: 'A secret setting carries a default' },
    { code: 'SETTING_NAME_INVALID', defaultSeverity: 'warning', summary: 'A setting\'s name is not an identifier in the project\'s method casing' },
  ],
  check(ctx) {
    // Step 1: every component in scope that declares settings.
    for (const comp of ctx.components) {
      if (!comp.settings?.length || !ctx.isSpecInScope(comp.id)) continue;
      // Step 2: the keys met, the draft context and the casing a name follows.
      const seen = new Map<string, string>();
      const draft = ctx.isComponentDraft(comp.id);
      const casing = ctx.methodCasingOf(comp.id);
      const chosen = ctx.namingConfigFor(comp.subsystem)?.methods
        ? 'the casing the project configures for methods'
        : 'the casing most of the project\'s own contract method names use';
      // Step 3: each setting, in declared order.
      for (const setting of comp.settings) {
        // Steps 4-5: an identifier in the project's method casing.
        if (!IDENTIFIER.test(setting.name) || checkCasingOrRegex(setting.name, casing) === false) {
          ctx.addIssue(
            'warning',
            'SETTING_NAME_INVALID',
            `Setting "${setting.name}" of component "${comp.id}" is not an identifier in ${casing} (${chosen}). A setting is named neutrally, as a method is; the platform's own spelling of it (DATABASE_URL, ConnectionStrings__X) belongs in an implementation's settingBindings.`,
            comp.id,
            draft,
          );
        }
        // Steps 6-8: one declaration per name key.
        const key = nameKey(setting.name);
        const earlier = seen.get(key);
        if (earlier !== undefined) {
          ctx.addIssue(
            'error',
            'SETTING_NAME_DUPLICATE',
            `Component "${comp.id}" declares setting "${setting.name}" and "${earlier}", which are one name (compared by name key): only one declaration of it can be handed in. Keep one.`,
            comp.id,
            draft,
          );
        } else {
          seen.set(key, setting.name);
        }
        // Steps 9-10: a secret with a default.
        if (setting.secret === true && setting.default !== undefined) {
          ctx.addIssue(
            'notice',
            'SETTING_SECRET_DEFAULT',
            `Secret setting "${setting.name}" of component "${comp.id}" carries a default: a secret's fallback sits in the tree, readable by everyone who reads the design. Leave it required.`,
            comp.id,
          );
        }
      }
    }
  },
};
