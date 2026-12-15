import { SddRule } from '../types.js';

// ---------------------------------------------------------------------------
// wire-formats — registered scaffolding (service platform, wave 1): the rule's
// identity, description and declared finding codes as its spec method states
// them. The check is implemented in a later wave.
// ---------------------------------------------------------------------------

export const wireFormatsRule: SddRule = {
  name: 'wire-formats',
  judges: 'design',
  description:
    'A type\'s `wire` says how a named scalar travels on this project\'s own wire, and an enum value\'s `wire` how the wire spells it; this rule judges that each is one a reader can honour. WIRE_FORMAT_INVALID (error), one finding per fault, located on the type and the field at fault: `wire` on anything but a named scalar (an entity, an enum, a signature, a value-object with fields); `timeZone` on a named scalar that holds no date or datetime; `spellings` on one that holds no bool; `spellings` whose true and false spellings are the same (compared exactly), so a reader could not tell true from false; `spellings` beside an `as` other than string (int, float or bool), since spellings travel as strings; an `as` that is not one of the primitives string, int, float or bool; a `regex` that does not compile as a regular expression (it is exported as the OpenAPI pattern, which every client compiles); and two values of one enum whose wire spellings — a value\'s wire, else its name — are the same, judged only among the values that state `wire` and the values whose name a stated wire spelling would collide with, so a reader could not tell them apart. Two values sharing a name where no wire is stated are no wire fault: a duplicated value name is the enum rule\'s business. The time zone\'s name is not checked against the IANA list: the list differs per runtime, and a wrong zone is the implementer\'s to catch where the code reads it. Judged on every type of the project whatever its status: a wire format a reader cannot honour is unsound, not unfinished. Pure.',
  codes: [
    { code: 'WIRE_FORMAT_INVALID', defaultSeverity: 'error', summary: 'A wire format no reader can honour: wire on anything but a named scalar, a time zone on a type holding no date or datetime, bool spellings on a type holding no bool, spelling true and false alike, or beside an `as` other than string, an `as` that is not a primitive, a regex that does not compile, or two enum values sharing one wire spelling' },
  ],
  check(_ctx) {
    // Implemented in wave 2 (integrity_rules_impl.wireFormats).
  },
};
