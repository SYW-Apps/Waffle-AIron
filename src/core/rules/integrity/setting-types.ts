import { HOLDABLE_PRIMITIVES, parseTypePosition, writtenTypeRefs } from '../../../models/type-grammar.js';
import type { TypeExpression } from '../../../models/type-grammar.js';
import { settingDefaultFault } from '../../../models/settings.js';
import type { RuleContext } from '../types.js';
import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-types — each component setting's type and default (service platform
// §1), run right after setting-declarations: a type that resolves to nothing,
// a type that is no primitive scalar, named scalar or enum, and a default that
// does not read as a value of its type. Another project's type and an
// ambiguous bare name are not judged here.
// ---------------------------------------------------------------------------

type TypeSpecOf = RuleContext['types'][number];

/** How a setting's type reads (step 7). */
type SettingTypeReading =
  | { kind: 'primitive'; held: string }
  | { kind: 'named-scalar'; held: string }
  | { kind: 'enum'; values: string[] }
  | { kind: 'not-scalar'; what: string }
  | { kind: 'foreign' }
  | { kind: 'ambiguous' }
  | { kind: 'unread' };

/** What a non-single-name expression is, as a finding names it. */
function formWords(expression: TypeExpression): string {
  switch (expression.form) {
    case 'list': case 'set': return 'a collection';
    case 'map': return 'a map';
    case 'union': return 'a union';
    case 'optional': return 'an optional';
    case 'async': return 'an async type';
    case 'result': return 'a result';
    default: return 'a generic type';
  }
}

/** The own type a resolved reference names, the referrer's subsystem first. */
function ownTypeOf(ctx: RuleContext, id: string, from: string | undefined): TypeSpecOf | undefined {
  return ctx.types.find((t) => t.id === id && t.subsystem === from) ?? ctx.types.find((t) => t.id === id);
}

/** Step 7: classify a setting's type, read first as its canonical expression. */
function readSettingType(ctx: RuleContext, written: string, from: string | undefined): SettingTypeReading {
  const parse = parseTypePosition(written, 'field');
  const expression = parse.expression;
  if (!expression) {
    // Not canonical and not read: type-expressions reports the text. What can
    // still be told is a holder of no value: void, a union, a generic form.
    const text = written.trim();
    if (text.toLowerCase() === 'void') return { kind: 'not-scalar', what: 'void' };
    if (text.includes('|')) return { kind: 'not-scalar', what: 'a union' };
    if (/[<[{(]/.test(text)) return { kind: 'not-scalar', what: 'a generic type' };
    if (parse.problem?.code === 'TYPE_NOT_NEUTRAL' || parse.problem?.code === 'TYPE_EXPRESSION_INVALID') {
      if (ctx.isBuiltinType(text)) return { kind: 'not-scalar', what: `${text}, a legacy builtin with no neutral meaning (read as any)` };
    }
    return { kind: 'unread' };
  }
  if (expression.form === 'primitive') {
    const name = expression.name ?? '';
    if (HOLDABLE_PRIMITIVES.includes(name)) return { kind: 'primitive', held: name };
    const alias = name === 'any' && written.trim().toLowerCase() !== 'any' ? `${written.trim()}, an alias of any` : name;
    return { kind: 'not-scalar', what: alias };
  }
  if (expression.form !== 'named') return { kind: 'not-scalar', what: formWords(expression) };
  const ref = expression.name ?? '';
  const resolved = ctx.resolveTypeRef(ref, from);
  if (resolved.outcome === 'ambiguous') return { kind: 'ambiguous' };
  if (resolved.outcome !== 'resolved' || resolved.type === undefined) return { kind: 'foreign' };
  const type = ownTypeOf(ctx, resolved.type, from);
  if (!type) return { kind: 'foreign' };
  if (type.kind === 'enum') return { kind: 'enum', values: (type.values ?? []).map((v) => v.name) };
  if (type.kind === 'value-object' && type.holds !== undefined && type.discriminator === undefined) {
    const held = parseTypePosition(type.holds, 'holds').expression;
    // An open value holds any value of a wire format: no one value a setting is handed in as.
    if (held?.form === 'primitive' && held.name === 'any') return { kind: 'not-scalar', what: 'an open value' };
    return { kind: 'named-scalar', held: held?.form === 'primitive' && held.name ? held.name : type.holds };
  }
  const what = type.kind === 'entity' ? 'an entity'
    : type.kind === 'signature' ? 'a signature type'
      : type.discriminator !== undefined ? 'a kinded value-object' : 'a record (a value-object with fields)';
  return { kind: 'not-scalar', what: `${type.id}, ${what}` };
}

export const settingTypesRule: SddRule = {
  name: 'setting-types',
  judges: 'design',
  description:
    'Run right after setting-declarations. Judges each component setting\'s type and default: a type that resolves to nothing, read from the component\'s own subsystem first as a field\'s type is (UNDEFINED_TYPE_REFERENCE: setting_declaration.type is a type position like any other, which type-ref-scope, unused-types, the type rename and the spec index\'s references read too); a type that resolves, in this project, to something that is neither a primitive scalar (string, int, float, bool, bytes, date, datetime, duration), a named scalar nor an enum — any or void, an alias spelling that canonicalises to any (json, object, unknown), a legacy builtin with no neutral meaning (read as any), an open value (a named scalar holding any), an entity, a record (a value-object with fields), a kinded value-object, a signature type, or a collection, map or union expression — since a setting is handed in as one value (SETTING_TYPE_NOT_SCALAR, an error: the rule the component writer refuses at the write also holds at the gate, for a spec stored by hand or by an older build; another project\'s type, `alias::name` or imported, is not judged here, its shape being the producer\'s); and a default that does not read as a value of its type (SETTING_DEFAULT_INVALID): for a primitive or a named scalar, a literal of the primitive it holds, read by its canonical spelling so an alias spelling such as boolean is judged as bool (setting_declaration.defaultFault); for an enum, one of the enum\'s value names. The type is classified by its canonical expression, an alias spelling respelled first. An ambiguous bare name — several own types match and nothing in the component\'s subsystem settles which is meant, which counts as resolved here, so it is no UNDEFINED_TYPE_REFERENCE — is classified ambiguous and judged no further: neither its kind nor its default, since there is no one type to judge, and type-ref-scope reports it once (AMBIGUOUS_TYPE_REF). A default is never judged when the type is undefined, ambiguous, no scalar, or another project\'s. Judged at validate time on the component\'s own fields, so it holds at every design depth.',
  codes: [
    { code: 'UNDEFINED_TYPE_REFERENCE', defaultSeverity: 'error', summary: 'A setting\'s type names a type that is not defined anywhere' },
    { code: 'SETTING_TYPE_NOT_SCALAR', defaultSeverity: 'error', summary: 'A setting\'s type resolves, in this project, to something that is neither a primitive scalar, a named scalar holding one nor an enum (any, void, an alias of any such as json, an open value, an entity, a record, a kinded value-object, a signature, a collection or union): a setting is handed in as one value' },
    { code: 'SETTING_DEFAULT_INVALID', defaultSeverity: 'error', summary: 'A setting\'s default does not read as a value of its type: a literal of the primitive it holds, or one of its enum\'s values' },
  ],
  check(ctx) {
    // Step 1: every component in scope that declares settings.
    for (const comp of ctx.components) {
      if (!comp.settings?.length || !ctx.isSpecInScope(comp.id)) continue;
      // Step 2.
      const draft = ctx.isComponentDraft(comp.id);
      // Step 3: each setting, in declared order.
      for (const setting of comp.settings) {
        // Steps 4-6: a type that resolves to nothing; its default is not judged.
        const undefinedRefs = writtenTypeRefs(setting.type, 'field').filter((ref) => !ctx.isTypeResolved(ref, new Set(), comp.subsystem));
        if (undefinedRefs.length > 0) {
          ctx.addIssue(
            'error',
            'UNDEFINED_TYPE_REFERENCE',
            `Setting "${setting.name}" of component "${comp.id}" is typed ${setting.type}, and ${undefinedRefs.join(', ')} ${undefinedRefs.length === 1 ? 'is' : 'are'} not defined anywhere. Define the type, or type the setting by a primitive scalar.`,
            comp.id,
            draft,
          );
          continue;
        }
        // Step 7: classify; step 8: another project's or an ambiguous type is not judged.
        const reading = readSettingType(ctx, setting.type, comp.subsystem);
        if (reading.kind === 'foreign' || reading.kind === 'ambiguous' || reading.kind === 'unread') continue;
        // Steps 9-11: neither a primitive scalar, a named scalar nor an enum.
        if (reading.kind === 'not-scalar') {
          ctx.addIssue(
            'error',
            'SETTING_TYPE_NOT_SCALAR',
            `Setting "${setting.name}" of component "${comp.id}" is typed ${setting.type}, which is ${reading.what}, not one value. A setting is handed in as one value: type it by a primitive scalar (${HOLDABLE_PRIMITIVES.join(', ')}), a named scalar holding one, or an enum, or declare one setting per value.`,
            comp.id,
            draft,
          );
          continue;
        }
        // Steps 12-13: a default that does not read as a value of the type.
        if (setting.default === undefined) continue;
        let fault: string | undefined;
        if (reading.kind === 'enum') {
          if (!reading.values.includes(setting.default)) {
            fault = `"${setting.default}" is not one of its values (${reading.values.join(', ') || 'none declared'})`;
          }
        } else {
          fault = settingDefaultFault(setting, reading.held);
        }
        if (fault === undefined) continue;
        ctx.addIssue(
          'error',
          'SETTING_DEFAULT_INVALID',
          `Setting "${setting.name}" of component "${comp.id}" is typed ${setting.type}, and its default ${fault}. Write the default in the type's literal form (a duration as a number and a unit: 500ms, 30s, 5m, 2h), or leave it out to make the setting required.`,
          comp.id,
          draft,
        );
      }
    }
  },
};
