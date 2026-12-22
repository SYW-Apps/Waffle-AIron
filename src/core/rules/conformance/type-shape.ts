import { dialectOf, nameKey, parseTypePosition, pathKey, type ShapeMemberFact, type SourceFileFacts, type TypeShapeFact, type TypeSpec } from '../../../models/index.js';
import { RuleContext, SddRule } from '../types.js';
import { judgedShapes } from '../read-model.js';
import { annotationAgreement } from './param-conformance.js';

// ---------------------------------------------------------------------------
// Code↔spec for the DATA: is the type the SHAPE the spec claims?
//
// `typeRealization` asks whether a type EXISTS in code. Nothing ever asked
// whether it is the shape the spec describes, and that is the worst of the
// code-to-spec gaps: a wrong method signature eventually breaks at a call
// site, while a type spec that lies about its data is only ever READ — by the
// ERD, by an agent brief, by whoever is about to implement against it. So a
// spec could describe two fields of a six-field record, and call the two that
// are optional required, straight through a lock and a CI gate with nothing in
// the world to correct it.
//
// Four decisions make that a finding rather than a flood:
//
//  1. THE TWO AXES STAY APART. `structure?(text: string): string` is a method
//     signature, not a field. Counted as data it made every behavioural
//     interface in this tree — RuleContext, CodeIndex, ImportGraph — read as
//     massive field drift, and it is the method axis `typeRealization` already
//     judges. The same fact in the other spelling is treated the same way: a
//     spec field the code writes as a method, and a code field the spec models
//     as a method, are one fact in two spellings and not a disagreement.
//
//  2. EXACT GRADE, OR NOTHING. Below it a member list cannot be told from a
//     mention, and a guess about somebody's data model is worse than silence:
//     it would be read as measurement by every reader downstream.
//
//  3. A MISSING DECLARATION IS NOT THIS RULE'S FINDING. When the file holds no
//     shape of that name at all, `typeRealization` says so, and saying it here
//     too would make one absence look like two. The same goes for the shapes
//     the analyzer will not guess at — a union alias, and a derived alias whose
//     one hop lands on nothing readable.
//
//  4. AN EXTENDING SHAPE IS JUDGED ON WHAT IT SHOWS. Its inherited members are
//     not in this file to count, so presence and absence cannot be asked of it
//     — but a member it DOES list is one it answers for, so optionality is.
//
// Optionality is read as ABSENT-ABLE, the only reading a spec can be wrong
// about in a way a reader would notice. In a derived shape that means the
// wrappers which let a key be missing, and never the one that FILLS it:
// `.default(x)` leaves the field REQUIRED in the value the type finally holds,
// which is the thing the spec describes, and `.optional().default(x)` is
// required too. Reading it the other way doubled this tree's optionality drift
// on its own.
//
// All three codes are CARRYABLE: each measures this project's own code against
// its own spec at a site the finding names, and paying one means changing the
// code or the spec. The units are field names, so a record cannot grow a
// seventh field behind a register entry written for six.
//
// A NAMED SCALAR (a value-object declaring `holds`) has no field list: its
// shape is the one primitive it holds, so it is compared with the right side
// of the type alias the file declares under its name, read through the file's
// dialect (`type PackPath = string` agrees with holds string). An object shape
// declared under that name instead is a record where the design says one
// value, and disagrees as plainly.
// ---------------------------------------------------------------------------

/** What a shape is, in the words a message uses for it. */
function originOf(shape: TypeShapeFact): string {
  if (shape.origin === 'derived') return 'derived shape';
  return shape.inherited ? 'declared shape (which extends another)' : 'declared shape';
}

/** How a message spells one side of an optionality disagreement. */
function absence(optional: boolean): string {
  return optional ? 'may be absent' : 'is always there';
}

/**
 * Steps 11-14: a named scalar against the code. What the file declares under
 * the type's code name — an alias's right side, or an object shape — is
 * compared with the primitive the type holds, through the file's dialect.
 * Silent below exact grade, without a dialect, or when the file declares
 * neither: a missing declaration is typeRealization's finding.
 */
function judgeNamedScalar(ctx: RuleContext, type: TypeSpec, file: string, facts: SourceFileFacts | undefined): void {
  if (!facts || facts.status !== 'analyzed' || facts.analysisGrade !== 'exact') return;
  const dialect = dialectOf(facts);
  const holds = parseTypePosition(type.holds!, 'holds').expression;
  if (!dialect || !holds) return;
  // An open value (holds any): whatever the code declares under its name realizes it.
  if (holds.form === 'primitive' && holds.name === 'any') return;
  const symbol = type.symbol ?? type.name;
  const own = (record: Record<string, unknown> | undefined): boolean =>
    !!record && Object.prototype.hasOwnProperty.call(record, symbol);
  let declared: string | undefined;
  if (own(facts.aliasTypes)) {
    const annotation = facts.aliasTypes![symbol];
    if (dialect.agrees(annotation, holds, new Map())) return;
    // Code realizes the held type or the wire type: a named scalar whose wire format states `as`
    // may be declared as that primitive instead (`type FlagText = string` for a bool sent as text).
    const wireAs = type.wire?.as !== undefined ? parseTypePosition(type.wire.as, 'holds').expression : null;
    if (wireAs && dialect.agrees(annotation, wireAs, new Map())) return;
    declared = `an alias of \`${annotation}\``;
  } else if (own(judgedShapes(facts))) {
    declared = 'a record (an object shape)';
  } else {
    return;
  }
  ctx.addIssue(
    'warning',
    'TYPE_HOLDS_MISMATCH',
    `Named scalar "${type.id}" holds ${type.holds}${type.wire?.as !== undefined ? ` (and travels on the wire as ${type.wire.as})` : ''}, but "${file}" declares "${symbol}" as ${declared}. Every reader `
    + 'of a named scalar is told what one value of it is, and the code says otherwise. Make the declaration an alias '
    + `of the primitive (in TypeScript, \`type ${symbol} = ${dialect.write(holds)}\`), or change what the type holds.`,
    type.id,
    undefined,
    undefined,
    { at: symbol },
  );
}

export const typeShapeRule: SddRule = {
  name: 'type-shape',
  judges: 'code',
  description: "Code-to-contract for the DATA: a type spec's `fields` are compared, name by name, against the shape its `sourcePath` actually declares: each field's presence, whether it may be absent, and its type. `typeRealization` asks whether a type EXISTS in code; nothing asked whether it is the shape the spec claims, so a type spec could describe two fields of a six-field record — and call the two that are optional required — straight through a lock and a CI gate, while the ERD, the agent briefs and every implementer read it as truth. That is the worst of the code-to-spec gaps, because a wrong signature eventually breaks at a call site and a type spec that lies is only ever read by humans and agents. Two origins answer at exact grade: a DECLARED shape, whose members the file lists — a class's constructor parameter properties (`constructor(public readonly amount: number)`) among them, the language's shorthand for a field declaration, while a PRIVATE field a getter of the same class reads is that getter's backing storage, implementation rather than the type's data, and is no member — and a DERIVED one, an alias followed one hop to the object literal its schema is built from, where the keys are the members — and on through a composition the same file writes out (`Base.extend({…})` on a schema constant it declares), the extension's keys laid over the base's. A shape that extends another is judged on what it shows and never on what it omits, since its inherited members are not in this file to count. A NAMED SCALAR (a value-object declaring `holds`) has no field list: its shape is the primitive it holds, compared with the right side of the type alias the file declares under its name, read through the file's dialect (`type PackPath = string` agrees with holds string); an object shape under that name, or an alias the dialect does not read as that primitive, is TYPE_HOLDS_MISMATCH. An OPEN VALUE (a named scalar holding any) is not compared: whatever the code declares under its name realizes it. Python is read the same way by its signature reader, for a class whose body declares its fields in its framework's own form — a dataclass, a Pydantic model (BaseModel, BaseSettings), a TypedDict, a NamedTuple or an attrs class: each annotated field of the body is a member (ClassVar, InitVar and a Pydantic model's underscore attributes aside) — in a class of the legacy `@attr.s` form without `auto_attribs=True`, only a field assigned `attr.ib()` — absent-able when it has a default or a default factory (`Field(...)` and `Field(default=...)` state none: the Ellipsis marks it required), or in a TypedDict when it is NotRequired or the class is total=False; a `total=` that does not settle to a literal leaves every field it governs (one marked neither Required nor NotRequired) of unknown absence, and that absence is not compared — `Optional` alone is nullable, never absent-able. Its field names compare with the spec's by nameKey, so the spec's documentId is the code's document_id; where two fields of one class share a nameKey (order_id and orderId), the one spelled exactly as the spec's field is the one compared, and neither is when none is. A class with any other base is judged as one extending another. A plain class, a model built by a call (create_model, a functional TypedDict or namedtuple) and a named scalar are not read in Python, and stay silent. A field present on both sides whose code annotation reads as a scalar other than the one the spec declares — read through the file's dialect as a parameter's is, a named scalar as what it holds and an enum as a string, TypeScript's `number` agreeing with int and float alike and a date, a datetime or a duration with the string, Date or number the code writes it as, an optional field compared on the type it holds — holds a different value than the design says: TYPE_FIELD_TYPE_MISMATCH, naming both types (`amount: string` where the spec declares `amount: float`, a Python `count: str` where it declares int). An annotation either side does not read as one scalar — a union, a list, a record, a named type the design does not know, any — is not compared, in either language.",
  codes: [
    {
      code: 'UNREALIZED_TYPE_FIELD',
      defaultSeverity: 'warning',
      summary: 'A type spec declares a field the shape at its sourcePath does not carry — the spec describes data the code does not have, and every reader of the ERD and the briefs has been told it exists',
      // Measured code↔spec drift, field by field, at a site the finding names
      // — which is why every one of them hands over `parts`.
      carryable: true,
    },
    {
      code: 'UNDECLARED_TYPE_FIELD',
      defaultSeverity: 'warning',
      summary: 'The shape at a type\'s sourcePath carries a field the type spec does not declare — data the design never described, so no diagram draws it and no brief hands it to an implementer',
      carryable: true,
    },
    {
      code: 'TYPE_HOLDS_MISMATCH',
      defaultSeverity: 'warning',
      summary: "A named scalar's holds disagrees with what its sourcePath declares under its name — an alias of another type (neither the held primitive nor its wire format's `as`), or a record — so every reader is told one value of it is something the code says it is not",
      carryable: true,
    },
    {
      code: 'TYPE_FIELD_TYPE_MISMATCH',
      defaultSeverity: 'warning',
      summary: 'A field a type spec declares is annotated in the shape at its sourcePath as another scalar than the spec says — the design tells every reader the data holds one kind of value and the code holds another',
      carryable: true,
    },
    {
      code: 'TYPE_FIELD_OPTIONALITY',
      defaultSeverity: 'warning',
      summary: 'A type spec and the shape at its sourcePath disagree about whether a field may be absent — one of them is telling a reader the data is guaranteed when it is not, or the reverse',
      carryable: true,
    },
  ],

  check(ctx: RuleContext): void {
    const code = ctx.codeIndex();
    const scalarAgrees = annotationAgreement(ctx);

    for (const type of ctx.types) {
      // ---- 1. gather: the shape declared under the type's own code name ----
      // A type that names no file is making no claim about code; a chained
      // child's sourcePaths are relative to its own root, so the child judges
      // them.
      if (!type.sourcePath) continue;
      if (type.subsystem && ctx.isInChainedSubproject(type.subsystem)) continue;
      const file = pathKey(type.sourcePath);
      const facts = code.factsAt(file);

      // ---- 2 / 11-14. a named scalar's shape is the primitive it holds ----
      if (type.holds !== undefined) {
        judgeNamedScalar(ctx, type, file, facts);
        continue;
      }

      // ---- 2 / 9. silent unless the shape can honestly be read at all ----
      // A reader of types (the Python one) reads the declarative classes'
      // fields, which it names in snake_case: compared by nameKey.
      const readsTypes = !!facts?.reads?.includes('types');
      if (!facts || facts.status !== 'analyzed' || (facts.analysisGrade !== 'exact' && !readsTypes)) continue;
      const key = readsTypes ? nameKey : (name: string): string => name;
      const symbol = type.symbol ?? type.name;
      const shapes = judgedShapes(facts);
      // Own-property lookup: a type may legitimately be named "constructor" or
      // "toString", and a bare index would answer with Object.prototype's.
      if (!Object.prototype.hasOwnProperty.call(shapes, symbol)) continue;
      const shape = shapes[symbol];

      // ---- 3. read: the data members, both sides of the comparison ----
      // Method-style members are left to the method axis, and are carried into
      // the comparison only so a field written in the other spelling is never
      // accused of being missing or undeclared.
      const specFields = type.fields ?? [];
      const specFieldNames = new Set(specFields.map(field => key(field.name)));
      const specMethodNames = new Set((type.methods ?? []).map(method => key(method.name)));
      // Two fields may share a nameKey (order_id and orderId): every one is kept, and the comparison below
      // reads the one spelled exactly as the spec's field is, neither when none is.
      const codeFields = new Map<string, ShapeMemberFact[]>();
      for (const field of shape.fields) codeFields.set(key(field.name), [...(codeFields.get(key(field.name)) ?? []), field]);
      const codeAbsence = (name: string): boolean | undefined => {
        const held = codeFields.get(key(name)) ?? [];
        return (held.length === 1 ? held[0] : held.find(field => field.name === name))?.optional;
      };
      const codeMethodNames = new Set(shape.methods.map(key));

      // ---- 4 / 5. presence, spec → code (never for a shape that extends) ----
      // On a kinded type a field with `when` is carried by some kinds only: absent-able on the spec side, and a
      // shape that does not carry it (a variant without it) is no finding — only the shared fields are required.
      const kindOnly = (field: { when?: string[] }): boolean => type.discriminator !== undefined && !!field.when?.length;
      const unrealized = shape.inherited ? [] : specFields
        .filter(field => !kindOnly(field) && !codeFields.has(key(field.name)) && !codeMethodNames.has(key(field.name)))
        .map(field => field.name);
      if (unrealized.length > 0) {
        ctx.addIssue(
          'warning',
          'UNREALIZED_TYPE_FIELD',
          `Type "${type.id}" declares ${unrealized.length} field(s) the ${originOf(shape)} "${symbol}" in `
          + `"${file}" does not carry — ${unrealized.map(name => `"${name}"`).join(', ')}. The spec is describing `
          + 'data the code does not have, and nothing breaks at a call site to correct it: the ERD draws those '
          + 'fields and every brief hands them to an implementer as if they were there. Add them to the code, or '
          + 'drop them from the type.',
          type.id,
          undefined,
          undefined,
          { at: symbol, covers: unrealized },
        );
      }

      // ---- 6. presence, code → spec (the same silence for an extending shape) ----
      const undeclared = shape.inherited ? [] : shape.fields
        .filter(field => !specFieldNames.has(key(field.name)) && !specMethodNames.has(key(field.name)))
        .map(field => field.name);
      if (undeclared.length > 0) {
        ctx.addIssue(
          'warning',
          'UNDECLARED_TYPE_FIELD',
          `The ${originOf(shape)} "${symbol}" in "${file}" carries ${undeclared.length} field(s) type `
          + `"${type.id}" does not declare — ${undeclared.map(name => `"${name}"`).join(', ')}. Data the design `
          + 'never described is data no diagram draws and no brief hands to an implementer, which is how a record '
          + 'grows past the model of it without anyone deciding to. Model the field, or take it out of the shape.',
          type.id,
          undefined,
          undefined,
          { at: symbol, covers: undeclared },
        );
      }

      // ---- 7. optionality, judged even for a shape that extends another ----
      // A member this file lists is a member this file answers for.
      const disagreed = specFields.filter(field => {
        const absentable = codeAbsence(field.name);
        return absentable !== undefined && absentable !== (!!field.optional || kindOnly(field));
      });
      if (disagreed.length > 0) {
        const told = disagreed.map(field =>
          `"${field.name}" (the spec says it ${absence(!!field.optional || kindOnly(field))}, the code says it `
          + `${absence(!!codeAbsence(field.name))})`).join('; ');
        ctx.addIssue(
          'warning',
          'TYPE_FIELD_OPTIONALITY',
          `Type "${type.id}" and the ${originOf(shape)} "${symbol}" in "${file}" disagree about whether `
          + `${disagreed.length} field(s) may be absent — ${told}. One of them is telling a reader the data is `
          + 'guaranteed when it is not, or the reverse. Absent-able is the code\'s word for it — a wrapper that '
          + 'lets the key be missing — and a wrapper that FILLS a missing key leaves the field required in the '
          + 'value the type finally holds, which is the shape the spec describes.',
          type.id,
          undefined,
          undefined,
          { at: symbol, covers: disagreed.map(field => field.name) },
        );
      }
      // ---- 8. a field's type, where both sides read as one scalar ----
      // The same reading a parameter's annotation is judged by (param-conformance), so a
      // number agrees with int and float, a date with the string or Date the code writes it as.
      const retyped = specFields.flatMap(field => {
        const held = codeFields.get(key(field.name)) ?? [];
        const written = (held.length === 1 ? held[0] : held.find(member => member.name === field.name))?.type;
        if (written === undefined || scalarAgrees(facts.language, written, field.type, 'param', true) !== false) return [];
        return [{ name: field.name, declared: field.type, written }];
      });
      if (retyped.length > 0) {
        const told = retyped.map(field => `"${field.name}" (the spec says ${field.declared}, the code says ${field.written})`).join('; ');
        ctx.addIssue(
          'warning',
          'TYPE_FIELD_TYPE_MISMATCH',
          `Type "${type.id}" and the ${originOf(shape)} "${symbol}" in "${file}" disagree about the type of `
          + `${retyped.length} field(s) — ${told}. The design tells every reader the data holds one kind of value `
          + 'and the code holds another. Change the annotation in the code, or the type of the field in the spec.',
          type.id,
          undefined,
          undefined,
          { at: symbol, covers: retyped.map(field => field.name) },
        );
      }
      // ---- 9. done: the type's data was compared to the code's ----
    }
  },
};
