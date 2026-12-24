import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// kinded-types — a kinded value-object names one of its own fields, whose type
// is an enum, as its discriminator, and gives the fields only some kinds carry
// a `when` listing those kinds: the enum stays plain and the data rides beside
// it, which maps one to one onto a Rust enum with data, a TypeScript
// discriminated union and a class per kind. Reported: a discriminator on a type
// that is not a value-object or beside holds; a discriminator naming no field
// or a field whose type is no enum type the tree declares; a `when` on the
// discriminator field itself, on a type naming no discriminator, or naming a
// value the enum lacks. A kind no field names carries only the shared fields,
// which is legal (a unit variant). Mirrors named-scalar-types: judged at
// validate time, on the type's own fields.
// ---------------------------------------------------------------------------

export const kindedTypesRule: SddRule = {
  name: 'kinded-types',
  judges: 'design',
  description:
    "A kinded value-object names one of its own fields as its discriminator, whose type is an enum, and gives the fields only some kinds carry a `when` listing those kinds: the enum stays plain and the data rides beside it, which maps one to one onto a Rust enum with data, a TypeScript discriminated union and a class per kind. Reported: a discriminator on a type that is not a value-object, or beside holds; a discriminator naming no field of the type, or a field whose type is not an enum type the tree declares; a `when` on the discriminator field itself; a `when` on a type that names no discriminator; and a `when` value that is not a value of the discriminator's enum. A kind no field names carries only the shared fields, which is legal (a unit variant). Mirrors named-scalar-types: judged at validate time, on the type's own fields.",
  codes: [
    {
      code: 'KINDED_TYPE_INVALID',
      defaultSeverity: 'error',
      summary:
        "A kinded value-object's discriminator or a field's `when` cannot stand: the discriminator is not an enum field of a value-object, sits beside holds or carries `when` itself, or a `when` names no kind of it or stands on a type with no discriminator",
    },
  ],
  check(ctx) {
    // Step 1: every loaded type, in scope.
    for (const t of ctx.types) {
      if (!ctx.isSpecInScope(t.id)) continue;
      // Step 2: kinded, or does a field say which kinds carry it? Step 4: nothing to judge otherwise.
      const whenFields = t.fields.filter((f) => (f.when?.length ?? 0) > 0);
      if (t.discriminator === undefined && whenFields.length === 0) continue;
      const sub = t.subsystem ? ctx.subsystems.find((s) => s.id === t.subsystem) : undefined;
      const isDraft = !!sub && (sub.status === 'draft' || sub.status === 'design');
      const report = (message: string): void => {
        ctx.addIssue('error', 'KINDED_TYPE_INVALID', message, t.id, isDraft);
      };
      // Step 3: a when without a discriminator.
      if (t.discriminator === undefined) {
        for (const f of whenFields) {
          report(
            `Field "${f.name}" of "${t.id}" carries when, which says which kinds carry a field, but the type names no discriminator. Name the enum field that says the kind as the type's discriminator, or drop when.`,
          );
        }
        continue;
      }
      const disc = t.discriminator;
      // A discriminator on another kind of type, or beside holds.
      if (t.kind !== 'value-object') {
        report(
          `Type "${t.id}" is ${t.kind === 'entity' ? 'an entity' : `a ${t.kind}`} and names a discriminator, which only a value-object has. Make it a value-object, or drop the discriminator.`,
        );
        continue;
      }
      if (t.holds !== undefined) {
        report(
          `Type "${t.id}" holds ${t.holds} and names a discriminator "${disc}". A named scalar is one primitive under a name and has no kinds: drop the discriminator, or drop holds and model the fields.`,
        );
        continue;
      }
      // The discriminator names a field of the type.
      const field = t.fields.find((f) => f.name === disc);
      if (!field) {
        report(
          `Discriminator "${disc}" of "${t.id}" names no field of the type. Name one of its fields (${t.fields.map((f) => f.name).join(', ') || 'it declares none'}), or drop the discriminator.`,
        );
        continue;
      }
      // Its field's type is an enum type the tree declares.
      const resolved = ctx.resolveTypeRef(field.type, t.subsystem);
      const enumType = resolved.type !== undefined ? ctx.types.find((x) => x.id === resolved.type) : undefined;
      if (!enumType || enumType.kind !== 'enum') {
        report(
          `Discriminator "${disc}" of "${t.id}" is typed "${field.type}", which is not an enum type the tree declares. The discriminator is an enum field: type it by an enum.`,
        );
        continue;
      }
      // The discriminator field carries no when; every when value is a value of that enum.
      const values = (enumType.values ?? []).map((v) => v.name);
      for (const f of whenFields) {
        if (f.name === disc) {
          report(
            `Discriminator field "${disc}" of "${t.id}" carries when: it says which kind a value is, so every kind carries it. Drop when from it.`,
          );
          continue;
        }
        for (const w of f.when ?? []) {
          if (!values.includes(w)) {
            report(
              `Field "${f.name}" of "${t.id}" carries when "${w}", which is not a value of ${enumType.id}. The values are: ${values.join(', ')}.`,
            );
          }
        }
      }
    }
  },
};
