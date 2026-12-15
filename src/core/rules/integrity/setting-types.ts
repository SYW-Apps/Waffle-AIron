import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// setting-types — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const settingTypesRule: SddRule = {
  name: 'setting-types',
  judges: 'design',
  description:
    'Run right after setting-declarations. Judges each component setting\'s type and default: a type that resolves to nothing, read from the component\'s own subsystem first as a field\'s type is (UNDEFINED_TYPE_REFERENCE: setting_declaration.type is a type position like any other, which type-ref-scope, unused-types, the type rename and the spec index\'s references read too); a type that resolves, in this project, to something that is neither a primitive scalar (string, int, float, bool, bytes, date, datetime, duration), a named scalar nor an enum — any or void, an alias spelling that canonicalises to any (json, object, unknown), a legacy builtin with no neutral meaning (read as any), an entity, a record (a value-object with fields), a kinded value-object, a signature type, or a collection, map or union expression — since a setting is handed in as one value (SETTING_TYPE_NOT_SCALAR, an error: the rule the component writer refuses at the write also holds at the gate, for a spec stored by hand or by an older build; another project\'s type, `alias::name` or imported, is not judged here, its shape being the producer\'s); and a default that does not read as a value of its type (SETTING_DEFAULT_INVALID): for a primitive or a named scalar, a literal of the primitive it holds, read by its canonical spelling so an alias spelling such as boolean is judged as bool (setting_declaration.defaultFault); for an enum, one of the enum\'s value names. The type is classified by its canonical expression, an alias spelling respelled first. An ambiguous bare name — several own types match and nothing in the component\'s subsystem settles which is meant, which counts as resolved here, so it is no UNDEFINED_TYPE_REFERENCE — is classified ambiguous and judged no further: neither its kind nor its default, since there is no one type to judge, and type-ref-scope reports it once (AMBIGUOUS_TYPE_REF). A default is never judged when the type is undefined, ambiguous, no scalar, or another project\'s. Judged at validate time on the component\'s own fields, so it holds at every design depth.',
  codes: [
    { code: 'UNDEFINED_TYPE_REFERENCE', defaultSeverity: 'error', summary: 'A setting\'s type names a type that is not defined anywhere' },
    { code: 'SETTING_TYPE_NOT_SCALAR', defaultSeverity: 'error', summary: 'A setting\'s type resolves, in this project, to something that is neither a primitive scalar, a named scalar nor an enum (any, void, an alias of any such as json, an entity, a record, a kinded value-object, a signature, a collection or union): a setting is handed in as one value' },
    { code: 'SETTING_DEFAULT_INVALID', defaultSeverity: 'error', summary: 'A setting\'s default does not read as a value of its type: a literal of the primitive it holds, or one of its enum\'s values' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (integrity_rules_impl.settingTypes).
  },
};
