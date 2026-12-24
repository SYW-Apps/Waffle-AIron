import { parseTypePosition } from '../../../models/index.js';
import { SddRule } from '../types.js';

/** A format name an open value's wire.format is spelled as: msgpack, json, cbor. */
const FORMAT_NAME = /^[a-z][a-z0-9.+-]*$/;

/** The primitives a wire may carry (wire.as). */
const WIRE_PRIMITIVES = new Set(['string', 'int', 'float', 'bool']);

/** The canonical primitive a written type reads as (an alias such as boolean reads as bool); undefined for anything else. */
function primitiveOf(text: string, position: 'holds' | 'field'): string | undefined {
  const expression = parseTypePosition(text, position).expression;
  return expression?.form === 'primitive' ? expression.name : undefined;
}

// ---------------------------------------------------------------------------
// wire-formats — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const wireFormatsRule: SddRule = {
  name: 'wire-formats',
  judges: 'design',
  description:
    'A type\'s `wire` says how a named scalar travels on this project\'s own wire, and an enum value\'s `wire` how the wire spells it; this rule judges that each is one a reader can honour. WIRE_FORMAT_INVALID (error), one finding per fault, located on the type and the field at fault: `wire` on anything but a named scalar (an entity, an enum, a signature, a value-object with fields); `timeZone` on a named scalar that holds no date or datetime; `spellings` on one that holds no bool; `spellings` whose true and false spellings are the same (compared exactly), so a reader could not tell true from false; `spellings` beside an `as` other than string (int, float or bool), since spellings travel as strings; an `as` that is not one of the primitives string, int, float or bool; a `regex` that does not compile as a regular expression (it is exported as the OpenAPI pattern, which every client compiles); an open value (a named scalar holding any) that names no `format`, or one that is no format name (lower-case letters, digits, `.`, `+` and `-`, starting with a letter), or that states `as`, `grammar`, `regex`, `timeZone` or `spellings` (it is opaque: only its format says how it travels); a `format` on any other named scalar; and two values of one enum whose wire spellings — a value\'s wire, else its name — are the same, judged only among the values that state `wire` and the values whose name a stated wire spelling would collide with, so a reader could not tell them apart. Two values sharing a name where no wire is stated are no wire fault: a duplicated value name is the enum rule\'s business. The time zone\'s name is not checked against the IANA list: the list differs per runtime, and a wrong zone is the implementer\'s to catch where the code reads it. Judged on every type of the project whatever its status: a wire format a reader cannot honour is unsound, not unfinished. Pure.',
  codes: [
    { code: 'WIRE_FORMAT_INVALID', defaultSeverity: 'error', summary: 'A wire format no reader can honour: wire on anything but a named scalar, a time zone on a type holding no date or datetime, bool spellings on a type holding no bool, spelling true and false alike, or beside an `as` other than string, an `as` that is not a primitive, a regex that does not compile, an open value naming no format, one that is no format name, or narrowing it, a format on another named scalar, or two enum values sharing one wire spelling' },
  ],
  check(ctx) {
    // Judged whatever the type's status: a wire format no reader can honour is unsound, not unfinished.
    const report = (typeId: string, at: string, message: string): void => {
      ctx.addIssue('error', 'WIRE_FORMAT_INVALID', message, typeId, false, undefined, { at });
    };
    // Step 1: each loaded type in scope.
    for (const type of ctx.types) {
      if (!ctx.isSpecInScope(type.id)) continue;
      // Steps 2-3: an enum's wire spellings, judged among the values a stated wire touches.
      if (type.kind === 'enum') {
        const values = type.values ?? [];
        const stated = new Set(values.filter((v) => v.wire !== undefined).map((v) => v.wire!));
        if (stated.size > 0) {
          const bySpelling = new Map<string, string[]>();
          for (const value of values) {
            if (value.wire === undefined && !stated.has(value.name)) continue;
            const spelling = value.wire ?? value.name;
            bySpelling.set(spelling, [...(bySpelling.get(spelling) ?? []), value.name]);
          }
          for (const [spelling, names] of bySpelling) {
            if (names.length < 2) continue;
            report(type.id, 'values', `Enum "${type.id}" spells values ${names.map((n) => `"${n}"`).join(' and ')} alike on the wire ("${spelling}"): a reader could not tell them apart. Give each value its own wire spelling.`);
          }
        }
      }
      // Step 4: an open value (a value-object holding any) names its wire format.
      const open = type.kind === 'value-object' && type.holds !== undefined && primitiveOf(type.holds, 'holds') === 'any';
      if (open && type.wire?.format === undefined) {
        report(type.id, 'wire.format', `Named scalar "${type.id}" holds any, which makes it an open value: any value of one wire format. Name that format in wire.format (msgpack, json, cbor), so every reader knows what travels.`);
      } else if (open && !FORMAT_NAME.test(type.wire!.format!)) {
        report(type.id, 'wire.format', `Named scalar "${type.id}" names wire.format "${type.wire!.format}", which is no format name: lower-case letters, digits, \`.\`, \`+\` and \`-\`, starting with a letter (msgpack, json, cbor), so one encoding has one spelling.`);
      }
      // Step 5: does it declare a wire format?
      const wire = type.wire;
      if (wire === undefined) continue;
      // Steps 5-7: only a named scalar takes one.
      if (type.kind !== 'value-object' || type.holds === undefined) {
        const what = type.kind === 'entity' ? 'an entity' : type.kind === 'enum' ? 'an enum' : type.kind === 'signature' ? 'a signature type' : 'a value-object with fields';
        report(type.id, 'wire', `Type "${type.id}" is ${what} and declares a wire format, which only a named scalar (a value-object with holds) takes.${type.kind === 'enum' ? ' An enum spells each value on the wire with the value\'s own `wire`.' : ''} Drop wire, or model the type as a named scalar.`);
        continue;
      }
      // Step 9: an open value is opaque, so only its format says how it travels; a format belongs to an open value alone.
      const held = primitiveOf(type.holds, 'holds');
      if (held === 'any') {
        for (const key of ['as', 'grammar', 'regex', 'timeZone', 'spellings'] as const) {
          if (wire[key] !== undefined) report(type.id, `wire.${key}`, `Named scalar "${type.id}" is an open value (it holds any) and states wire.${key}: an open value is opaque, so nothing narrows how it travels but its wire.format. Drop ${key}, or hold a primitive instead.`);
        }
        continue;
      }
      if (wire.format !== undefined) {
        report(type.id, 'wire.format', `Named scalar "${type.id}" holds ${type.holds} and states wire.format "${wire.format}", which only an open value (a named scalar holding any) names. Drop format.`);
      }
      if (wire.timeZone !== undefined && held !== 'date' && held !== 'datetime') {
        report(type.id, 'wire.timeZone', `Named scalar "${type.id}" holds ${type.holds} and states a wire time zone ("${wire.timeZone}"), which only a named scalar holding date or datetime takes. Drop timeZone.`);
      }
      if (wire.spellings !== undefined && held !== 'bool') {
        report(type.id, 'wire.spellings', `Named scalar "${type.id}" holds ${type.holds} and states wire spellings for true and false, which only a named scalar holding bool takes. Drop spellings.`);
      }
      if (wire.spellings !== undefined && wire.spellings.true === wire.spellings.false) {
        report(type.id, 'wire.spellings', `Named scalar "${type.id}" spells true and false alike on the wire ("${wire.spellings.true}"): a reader could not tell true from false. Give each its own spelling.`);
      }
      // Step 9: the wire's primitive, and spellings beside it.
      const as = wire.as !== undefined ? primitiveOf(wire.as, 'field') : undefined;
      if (wire.as !== undefined && (as === undefined || !WIRE_PRIMITIVES.has(as))) {
        report(type.id, 'wire.as', `Named scalar "${type.id}" states wire.as "${wire.as}", which is not one of the primitives a wire carries: string, int, float or bool.`);
      }
      if (wire.spellings !== undefined && as !== undefined && as !== 'string') {
        report(type.id, 'wire.spellings', `Named scalar "${type.id}" states wire spellings beside wire.as "${wire.as}": spellings travel as the strings they are, so a bool spelled as text takes no as, or as: string.`);
      }
      // Step 10: a regex that does not compile.
      if (wire.regex !== undefined) {
        try {
          new RegExp(wire.regex);
        } catch (e) {
          report(type.id, 'wire.regex', `Named scalar "${type.id}" states wire.regex "${wire.regex}", which does not compile as a regular expression (${e instanceof Error ? e.message : String(e)}); it is exported as the OpenAPI pattern every client compiles.`);
        }
      }
    }
  },
};
