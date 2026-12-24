import type { InterfaceSpec, MethodParam, StoredInterfaceSpec, StoredTypeSpec, TypeSpec } from './specs.js';

// ---------------------------------------------------------------------------
// The neutral type grammar — one language-neutral reading of every structured
// type position: a param's type, a method's returns, a field's type, a type
// method's params and returns, a signature type's params and returns.
//
//   type-position = [ "async" ] type ;          (* async only at the top of a returns *)
//   type          = member { "|" member } ;
//   member        = primary [ "?" ] ;
//   primary       = name [ "<" type { "," type } ">" ] | "(" type ")" | "(" ")" ;
//   name          = ident { ( "::" | "." ) ident } ;
//
// The ten primitives are string, int, float, bool, bytes, date, datetime,
// duration, void and any (`()` is another spelling of void, the unit type);
// the collections list<T>, set<T> and map<K, V>; `T?` is T or no value;
// `A | B` is exactly one of the NAMED types; `async T` a call completing later
// with T; `result<T, E>` a call completing with T or failing with E (Rust's
// `Result<T, E>` is its alias). A user generic `Page<T>` is a named type
// applied to arguments.
//
// Today's spellings — TypeScript's, and the legacy builtin vocabulary existing
// trees can hold — are ALIASES the parser accepts and normalises (the table
// below is the one place that knows them, and the TypeScript dialect's reader
// is this same table). A position is read whole: anything left over is
// TYPE_EXPRESSION_INVALID. A form the grammar leaves out (inline object,
// inline function type, literal union, union mixing in a primitive or a
// collection, intersection, utility type, tuple) is TYPE_FORM_UNSUPPORTED; a
// name with no neutral meaning (`number`, `uuid`, ...) is TYPE_NOT_NEUTRAL and
// still answers a reading (`number` as float, the rest as any); a misplaced
// `void`, `async` or `result`, a non-scalar map key or `T??` is
// TYPE_POSITION_INVALID.
//
// Pure: a text and the position it stands in are the whole input. Prose
// signatures are not structured positions and are never read here.
// ---------------------------------------------------------------------------

/** primitive | named | list | set | map | optional | union | async | applied | result. */
export type TypeForm = 'primitive' | 'named' | 'list' | 'set' | 'map' | 'optional' | 'union' | 'async' | 'applied' | 'result';

/** type_expression — a type position's value, parsed under the neutral grammar. */
export interface TypeExpression {
  form: TypeForm;
  /** The primitive's canonical name, the named type's reference as written, or an applied generic's head. */
  name?: string;
  /** Element (list, set), key then value (map), inner (optional, async), members (union), arguments (applied) or success then failure (result). */
  args: TypeExpression[];
}

/** Where a type position stands — what the position rules judge. */
export type TypePosition =
  | 'param' | 'returns' | 'field'
  | 'type-method-param' | 'type-method-returns'
  | 'signature-param' | 'signature-returns'
  | 'holds';

/** The four codes a position that is not canonical is reported under. */
export type TypeProblemCode = 'TYPE_EXPRESSION_INVALID' | 'TYPE_POSITION_INVALID' | 'TYPE_FORM_UNSUPPORTED' | 'TYPE_NOT_NEUTRAL';

/**
 * The spec kinds that hold type positions: an interface (its contract
 * methods), a type, or a component (each setting's type, settings[].type) —
 * the keys of the type-expression path table (TYPE_EXPRESSION_PATHS).
 */
export type TypedSpecKind = 'interface' | 'type' | 'component';

/** type_expression_problem — why one written type position is not canonical, and what replaces it. */
export interface TypeExpressionProblem {
  code: TypeProblemCode;
  /** The position's text as written. */
  written: string;
  /** What is wrong, in a sentence. */
  detail: string;
  /** What to write instead. */
  replacement?: string;
  /** The interface or type holding the position, once collected over a spec. */
  specId?: string;
  /** Set once collected over a spec. */
  kind?: TypedSpecKind;
  /** Where in the spec (methods.save.params.key, fields.createdAt, ...), once collected over a spec. */
  path?: string;
}

/** type_parse — what reading one written type position gave. */
export interface TypeParse {
  /** The canonical expression; null when the text does not parse, uses a form left out, or breaks a position rule. */
  expression: TypeExpression | null;
  /** The canonical text; the text as written when there is no expression. */
  canonical: string;
  /** Why the position is not canonical, when it is not. */
  problem: TypeExpressionProblem | null;
}

/** type_respelling — one position whose written text is an alias of its canonical spelling. */
export interface TypeRespelling {
  specId: string;
  kind: TypedSpecKind;
  path: string;
  written: string;
  stored: string;
}

/** type_canonicalization — one spec with every structured type position read under the grammar. */
export interface TypeCanonicalization<S = InterfaceSpec | TypeSpec> {
  /** The spec with every canonicalisable position respelled; nothing else in it changes. */
  spec: S;
  respellings: TypeRespelling[];
  problems: TypeExpressionProblem[];
}

/** type_spelling_facts — what one scan's type canonicalisation recorded. */
export interface TypeSpellingFacts {
  respellings: TypeRespelling[];
  problems: TypeExpressionProblem[];
}

/** type_spelling_repair — one spec the doctor's type-spelling repair plans for. */
export interface TypeSpellingRepair {
  specId: string;
  kind: TypedSpecKind;
  rewritten: TypeRespelling[];
  proposals: TypeRespelling[];
  /** Each string-literal union, with the enum proposed for it; never written by the repair. */
  enumProposals: TypeEnumProposal[];
  authorNeeded: TypeExpressionProblem[];
}

/** type_enum_proposal — one string-literal union position the doctor proposes an enum for, never applied. */
export interface TypeEnumProposal {
  specId: string;
  kind: TypedSpecKind;
  path: string;
  /** The position's text as written. */
  written: string;
  /** The id proposed for the enum: the position's name in kebab-case. */
  enumId: string;
  /** The literal values, in written order, each once. */
  values: string[];
  /** The union also held null or undefined: the position is written as the enum id followed by `?`. */
  optional: boolean;
}

// ---------------------------------------------------------------------------
// The vocabulary: primitives, aliases, and the legacy names with no neutral meaning
// ---------------------------------------------------------------------------

/** The ten primitives, in their canonical spelling. */
export const PRIMITIVE_TYPES: readonly string[] = ['string', 'int', 'float', 'bool', 'bytes', 'date', 'datetime', 'duration', 'void', 'any'];
const PRIMITIVES = new Set(PRIMITIVE_TYPES);

/**
 * The primitives a named scalar may hold (type_spec.holds): every primitive
 * but void, which is no value, and any, which is no domain.
 */
export const HOLDABLE_PRIMITIVES: readonly string[] = PRIMITIVE_TYPES.filter((p) => p !== 'void' && p !== 'any');

/**
 * What an OPEN VALUE holds: any value of the wire format its wire.format names
 * (type_spec.holds). A named scalar may hold it beside the HOLDABLE_PRIMITIVES;
 * it is no setting value, so those stay the scalar primitives.
 */
export const OPEN_VALUE_HOLDS = 'any';

/** Whether a named scalar's holds text reads as an open value (holds any). */
export function holdsOpenValue(holds: string | undefined): boolean {
  if (holds === undefined) return false;
  const expression = parseTypePosition(holds, 'holds').expression;
  return expression?.form === 'primitive' && expression.name === OPEN_VALUE_HOLDS;
}

/**
 * Bare aliases of a primitive, matched EXACTLY first (so `Date` is datetime and
 * `date` stays date), then ignoring case over the legacy vocabulary existing
 * trees could hold.
 */
const PRIMITIVE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['boolean', 'bool'],
  ['integer', 'int'], ['long', 'int'],
  ['i8', 'int'], ['i16', 'int'], ['i32', 'int'], ['i64', 'int'], ['i128', 'int'], ['isize', 'int'],
  ['u8', 'int'], ['u16', 'int'], ['u32', 'int'], ['u64', 'int'], ['u128', 'int'], ['usize', 'int'],
  ['double', 'float'], ['f32', 'float'], ['f64', 'float'],
  ['Buffer', 'bytes'], ['Uint8Array', 'bytes'],
  ['Date', 'datetime'], ['timestamp', 'datetime'],
  ['object', 'any'], ['unknown', 'any'], ['json', 'any'], ['Json', 'any'],
  ['str', 'string'],
]);

/** The canonical form a generic head reads as. */
type GenericForm = 'list' | 'set' | 'map' | 'optional' | 'async' | 'result';

/** Generic aliases of a collection, the optional marker, async and result: head → canonical form and arity. */
const GENERIC_ALIASES: ReadonlyMap<string, { form: GenericForm; arity: number }> = new Map([
  ['list', { form: 'list', arity: 1 }], ['Array', { form: 'list', arity: 1 }], ['ReadonlyArray', { form: 'list', arity: 1 }],
  ['List', { form: 'list', arity: 1 }], ['vec', { form: 'list', arity: 1 }], ['vector', { form: 'list', arity: 1 }],
  ['set', { form: 'set', arity: 1 }], ['Set', { form: 'set', arity: 1 }], ['ReadonlySet', { form: 'set', arity: 1 }],
  ['map', { form: 'map', arity: 2 }], ['Map', { form: 'map', arity: 2 }], ['Record', { form: 'map', arity: 2 }],
  ['ReadonlyMap', { form: 'map', arity: 2 }], ['dict', { form: 'map', arity: 2 }], ['dictionary', { form: 'map', arity: 2 }],
  ['HashMap', { form: 'map', arity: 2 }],
  ['Option', { form: 'optional', arity: 1 }], ['Optional', { form: 'optional', arity: 1 }],
  ['Promise', { form: 'async', arity: 1 }],
  // The success-or-failure type the mainstream languages with typed failures
  // share (Rust, Swift, Kotlin, F#); Rust's spelling is its alias.
  ['result', { form: 'result', arity: 2 }], ['Result', { form: 'result', arity: 2 }],
]);

/** Legacy builtins with no neutral meaning (TYPE_NOT_NEUTRAL), each with its replacement. Read as any. */
const NOT_NEUTRAL: ReadonlyMap<string, string> = new Map([
  ['uuid', 'a named value-object holding a string (e.g. order_id)'],
  ['decimal', 'a named value-object (e.g. money), or float'],
  ['char', 'string'],
  ['byte', 'int, or bytes for binary data'],
  ['time', 'datetime for an instant, or duration for an elapsed time'],
  ['tuple', 'a named value-object'],
  ['error', 'a named value-object'],
  ['never', 'void'],
  ['box', 'the inner type (ownership is an implementation detail)'],
  ['arc', 'the inner type (ownership is an implementation detail)'],
  ['rc', 'the inner type (ownership is an implementation detail)'],
  ['ref', 'the inner type (ownership is an implementation detail)'],
  ['cell', 'the inner type (ownership is an implementation detail)'],
  ['refcell', 'the inner type (ownership is an implementation detail)'],
  ['mutex', 'the inner type (synchronisation is an implementation detail)'],
  ['rwlock', 'the inner type (synchronisation is an implementation detail)'],
  ['std', 'a named type'],
  ['mcpserver', 'a named type'],
  // Runtime mechanics a contract must not name — the union over every target
  // language, so a neutral contract gets one verdict wherever it is built.
  // Only framework spellings no domain type takes: bare Request, Response and
  // Context, HttpRequest and HttpResponse, ServiceProvider and
  // ServiceCollection are never listed, because the list would shadow them.
  // Cancellation, and the deadline context handle:
  ['cancellationtoken', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['cancellationtokensource', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['abortsignal', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['abortcontroller', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['aborthandle', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['abortregistration', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['cancelscope', "the method's deadline (deadline on the contract method: required, optional or none)"],
  ['context.context', "the method's deadline (deadline on the contract method: required, optional or none)"],
  // A DI container:
  ['iserviceprovider', "a dependsOn collaborator, or a setting"],
  ['iservicecollection', "a dependsOn collaborator, or a setting"],
  // Runtime HTTP handles (HttpContext is a request handle, never a deadline carrier):
  ['httpcontext', "the contract's own params, with the handle in the implementation's injectedParams"],
  ['httprequestmessage', "the contract's own params, with the handle in the implementation's injectedParams"],
  ['httpresponsemessage', "the contract's own params, with the handle in the implementation's injectedParams"],
  ['incomingmessage', "the contract's own params, with the handle in the implementation's injectedParams"],
  ['serverresponse', "the contract's own params, with the handle in the implementation's injectedParams"],
]);

/** The longest type text the lenient reading scans. */
const MAX_TYPE_TEXT = 4096;

/** TypeScript's type algebra: utility types the grammar leaves out (TYPE_FORM_UNSUPPORTED). */
const UTILITY_TYPES = new Set([
  'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract', 'NonNullable',
  'ReturnType', 'Parameters', 'InstanceType', 'Awaited', 'ConstructorParameters', 'ThisType', 'Uppercase', 'Lowercase',
]);

/** The two spellings of "no value". */
const NONES = new Set(['null', 'undefined']);

/** The ignoring-case view of the legacy vocabulary: primitives, primitive aliases and generic heads. */
const LOWER_PRIMITIVE = new Map<string, string>([
  ...PRIMITIVE_TYPES.map((p) => [p, p] as const),
  ...[...PRIMITIVE_ALIASES].map(([k, v]) => [k.toLowerCase(), v] as const),
]);
const LOWER_GENERIC = new Map([...GENERIC_ALIASES].map(([k, v]) => [k.toLowerCase(), v] as const));

/**
 * Whether a bare name is wairon's own vocabulary rather than a reference to a
 * named type: a primitive, an alias, a legacy builtin, a none, a boolean
 * literal — compared ignoring case, as the retired builtin vocabulary was. What
 * a lenient (prose) tokenization filters out before resolving references.
 */
export function isTypeVocabulary(name: string): boolean {
  const lower = name.toLowerCase();
  return LOWER_PRIMITIVE.has(lower) || LOWER_GENERIC.has(lower) || NOT_NEUTRAL.has(lower)
    || NONES.has(lower) || lower === 'true' || lower === 'false' || lower === 'number';
}

/** type_vocabulary — the grammar's reading table, published as data for a reader outside wairon. */
export interface TypeVocabulary {
  /** The grammar's primitives, in their canonical spelling. */
  primitives: string[];
  /** Each primitive alias to the primitive it is respelled to. */
  aliases: Record<string, string>;
  /** Each generic head to its canonical form (list, set, map, optional, async, result). */
  generics: Record<string, string>;
  /** Each legacy builtin with no neutral meaning to the replacement TYPE_NOT_NEUTRAL names. */
  notNeutral: Record<string, string>;
}

/** The reading table, built from the same tables the parser reads with, so it cannot drift from them. */
export function typeVocabulary(): TypeVocabulary {
  return {
    primitives: [...PRIMITIVE_TYPES],
    aliases: Object.fromEntries(PRIMITIVE_ALIASES),
    generics: Object.fromEntries([...GENERIC_ALIASES].map(([head, g]) => [head, g.form])),
    notNeutral: Object.fromEntries(NOT_NEUTRAL),
  };
}

/** The canonical primitive a bare name spells, exactly first and then ignoring case; undefined for anything else. */
function primitiveOf(name: string): string | undefined {
  if (PRIMITIVES.has(name)) return name;
  const exact = PRIMITIVE_ALIASES.get(name);
  if (exact) return exact;
  return LOWER_PRIMITIVE.get(name.toLowerCase());
}

/** The generic alias a head spells, exactly first and then ignoring case. */
function genericOf(name: string): { form: GenericForm; arity: number } | undefined {
  return GENERIC_ALIASES.get(name) ?? LOWER_GENERIC.get(name.toLowerCase());
}

// ---------------------------------------------------------------------------
// Tokens and the raw (TypeScript-superset) syntax tree
// ---------------------------------------------------------------------------

type Token =
  | { t: 'id'; v: string }
  | { t: 'str'; v: string }
  | { t: 'num'; v: string }
  | { t: 'p'; v: string };

/** The raw tree: every shape a written position may take, before normalisation judges it. */
type Raw =
  | { k: 'name'; name: string; args?: Raw[] }
  | { k: 'array'; elem: Raw }
  | { k: 'union'; members: Raw[] }
  | { k: 'opt'; inner: Raw }
  | { k: 'paren'; inner: Raw }
  | { k: 'async'; inner: Raw }
  | { k: 'literal'; text: string }
  | { k: 'object'; members: Raw[] }
  | { k: 'function'; params: Raw[]; ret: Raw }
  | { k: 'intersection'; members: Raw[] }
  | { k: 'tuple'; elems: Raw[] }
  | { k: 'slice'; elem: Raw; written: string }
  | { k: 'operator'; op: string; inner: Raw };

/** A text that does not parse: the detail names the offending part. */
class TypeSyntaxError extends Error {}

const PUNCTUATION = ['...', '::', '=>', '<', '>', ',', '|', '?', '(', ')', '[', ']', '{', '}', ':', '&', ';', '.'];

/** The text cut into tokens; a character no type spelling uses does not parse. */
function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$-]/.test(text[j])) j++;
      // A trailing dash belongs to no identifier.
      while (text[j - 1] === '-') j--;
      out.push({ t: 'id', v: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[0-9.]/.test(text[j])) j++;
      out.push({ t: 'num', v: text.slice(i, j) });
      i = j;
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length) throw new TypeSyntaxError(`an unterminated string literal at "${text.slice(i)}"`);
      out.push({ t: 'str', v: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    const punct = PUNCTUATION.find((p) => text.startsWith(p, i));
    if (!punct) throw new TypeSyntaxError(`"${c}" is not part of any type spelling`);
    out.push({ t: 'p', v: punct });
    i += punct.length;
  }
  return out;
}

/** Tokens put back into readable text: a space between names and after a comma or around `|`, none elsewhere. */
function tokensText(tokens: Token[]): string {
  let out = '';
  tokens.forEach((t, i) => {
    const prev = tokens[i - 1];
    const wordy = (x: Token | undefined): boolean => !!x && x.t !== 'p';
    if (prev && ((wordy(prev) && wordy(t)) || (prev.t === 'p' && prev.v === ',') || t.v === '|' || (prev.t === 'p' && prev.v === '|'))) out += ' ';
    out += t.v;
  });
  return out;
}

/** A recursive-descent reader of the raw tree over one position's tokens. */
class RawParser {
  private at = 0;
  constructor(private readonly tokens: Token[]) {}

  /** type-position: an optional `async` prefix, one type, and nothing after it. */
  position(): Raw {
    if (this.tokens.length === 0) throw new TypeSyntaxError('the position is empty');
    const node = this.isAsyncPrefix() ? (this.at++, { k: 'async' as const, inner: this.type() }) : this.type();
    if (this.at < this.tokens.length) throw new TypeSyntaxError(`"${this.rest()}" is left over after the type`);
    return node;
  }

  private isAsyncPrefix(): boolean {
    const first = this.tokens[0];
    const next = this.tokens[1];
    if (!first || first.t !== 'id' || first.v !== 'async' || !next) return false;
    return next.t !== 'p' || ['(', '{', '[', '::'].includes(next.v);
  }

  private rest(): string {
    return this.tokens.slice(this.at).map((t) => t.v).join(' ');
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.at + offset];
  }

  private isP(v: string, offset = 0): boolean {
    const t = this.peek(offset);
    return !!t && t.t === 'p' && t.v === v;
  }

  private expect(v: string): void {
    if (!this.isP(v)) {
      const got = this.peek();
      throw new TypeSyntaxError(got ? `expected "${v}" but found "${got.v}"` : `expected "${v}" but the text ended`);
    }
    this.at++;
  }

  type(): Raw {
    if (this.isP('|')) this.at++;
    const members = [this.intersection()];
    while (this.isP('|')) {
      this.at++;
      members.push(this.intersection());
    }
    return members.length === 1 ? members[0] : { k: 'union', members };
  }

  private intersection(): Raw {
    const members = [this.postfix()];
    while (this.isP('&')) {
      this.at++;
      members.push(this.postfix());
    }
    return members.length === 1 ? members[0] : { k: 'intersection', members };
  }

  private postfix(): Raw {
    let node = this.primary();
    for (;;) {
      if (this.isP('[') && this.isP(']', 1)) {
        this.at += 2;
        node = { k: 'array', elem: node };
      } else if (this.isP('?')) {
        this.at++;
        node = { k: 'opt', inner: node };
      } else {
        return node;
      }
    }
  }

  private primary(): Raw {
    const tok = this.peek();
    if (!tok) throw new TypeSyntaxError('a type was expected but the text ended');
    if (tok.t === 'str' || tok.t === 'num') {
      this.at++;
      return { k: 'literal', text: tok.v };
    }
    if (tok.t === 'id' && (tok.v === 'keyof' || tok.v === 'typeof' || tok.v === 'unique') && this.peek(1)?.t === 'id') {
      this.at++;
      return { k: 'operator', op: tok.v, inner: this.postfix() };
    }
    const next = this.peek(1);
    if (tok.t === 'id' && tok.v === 'readonly' && next && (next.t === 'id' || (next.t === 'p' && (next.v === '(' || next.v === '[')))) {
      this.at++;
      return this.postfix();
    }
    if (tok.t === 'id' || (tok.t === 'p' && tok.v === '::')) return this.named();
    if (tok.t === 'p' && tok.v === '(') return this.parenOrFunction();
    if (tok.t === 'p' && tok.v === '{') return this.objectShape();
    if (tok.t === 'p' && tok.v === '[') return this.tuple();
    throw new TypeSyntaxError(`"${tok.v}" cannot start a type`);
  }

  private ident(): string {
    const tok = this.peek();
    if (!tok || tok.t !== 'id') throw new TypeSyntaxError(tok ? `expected a name but found "${tok.v}"` : 'expected a name but the text ended');
    this.at++;
    return tok.v;
  }

  private named(): Raw {
    let name = '';
    if (this.isP('::')) {
      this.at++;
      name = '::';
    }
    name += this.ident();
    while (this.isP('::') || this.isP('.')) {
      const sep = this.peek()!.v;
      this.at++;
      name += sep + this.ident();
    }
    if (!this.isP('<')) return { k: 'name', name };
    this.at++;
    const args = [this.type()];
    while (this.isP(',')) {
      this.at++;
      args.push(this.type());
    }
    this.expect('>');
    return { k: 'name', name, args };
  }

  /** The index of the `)` closing the `(` at the cursor, or -1. */
  private closingParen(): number {
    let depth = 0;
    for (let i = this.at; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.t !== 'p') continue;
      if (t.v === '(') depth++;
      else if (t.v === ')' && --depth === 0) return i;
    }
    return -1;
  }

  private parenOrFunction(): Raw {
    const close = this.closingParen();
    const after = close === -1 ? undefined : this.tokens[close + 1];
    if (!after || after.t !== 'p' || after.v !== '=>') {
      // `()` is the unit type: another spelling of void.
      if (this.isP(')', 1)) {
        this.at += 2;
        return { k: 'name', name: 'void' };
      }
      this.expect('(');
      const inner = this.type();
      // Rust's `(A, B)`: a parenthesised list of elements is a tuple.
      if (this.isP(',')) {
        const elems = [inner];
        while (this.isP(',')) {
          this.at++;
          if (this.isP(')')) break;
          elems.push(this.type());
        }
        this.expect(')');
        return { k: 'tuple', elems };
      }
      this.expect(')');
      return { k: 'paren', inner };
    }
    this.expect('(');
    const params: Raw[] = [];
    while (!this.isP(')')) {
      if (this.isP('...')) this.at++;
      this.ident();
      if (this.isP('?')) this.at++;
      if (this.isP(':')) {
        this.at++;
        params.push(this.type());
      }
      if (!this.isP(',')) break;
      this.at++;
    }
    this.expect(')');
    this.expect('=>');
    return { k: 'function', params, ret: this.type() };
  }

  private objectShape(): Raw {
    this.expect('{');
    const members: Raw[] = [];
    while (!this.isP('}')) {
      if (this.isP('[')) {
        // An index signature: [key: K]: V.
        this.at++;
        this.ident();
        this.expect(':');
        members.push(this.type());
        this.expect(']');
      } else {
        if (this.peek()?.t === 'id' && this.peek()!.v === 'readonly' && this.peek(1)?.t === 'id') this.at++;
        const key = this.peek();
        if (!key || (key.t !== 'id' && key.t !== 'str' && key.t !== 'num')) throw new TypeSyntaxError('an inline object member has no name');
        this.at++;
        if (this.isP('?')) this.at++;
        if (this.isP('(')) {
          members.push(this.parenOrFunctionMember());
          this.skipSeparator();
          continue;
        }
      }
      this.expect(':');
      members.push(this.type());
      this.skipSeparator();
    }
    this.expect('}');
    return { k: 'object', members };
  }

  /** A method member of an inline object: (params): returns. */
  private parenOrFunctionMember(): Raw {
    this.expect('(');
    const params: Raw[] = [];
    while (!this.isP(')')) {
      if (this.isP('...')) this.at++;
      this.ident();
      if (this.isP('?')) this.at++;
      if (this.isP(':')) {
        this.at++;
        params.push(this.type());
      }
      if (!this.isP(',')) break;
      this.at++;
    }
    this.expect(')');
    this.expect(':');
    return { k: 'function', params, ret: this.type() };
  }

  private skipSeparator(): void {
    if (this.isP(';') || this.isP(',')) this.at++;
  }

  private tuple(): Raw {
    this.expect('[');
    const elems: Raw[] = [];
    const start = this.at;
    let trailing = false;
    while (!this.isP(']')) {
      elems.push(this.type());
      trailing = false;
      if (!this.isP(',')) break;
      this.at++;
      trailing = true;
    }
    const end = this.at;
    this.expect(']');
    // A one-element bracket `[T]` is a slice spelling, not a tuple.
    if (elems.length === 1 && !trailing) return { k: 'slice', elem: elems[0], written: tokensText(this.tokens.slice(start, end)) };
    return { k: 'tuple', elems };
  }
}

/** The raw tree of one written text; throws TypeSyntaxError when it does not parse. */
function readRaw(text: string): Raw {
  return new RawParser(tokenize(text)).position();
}

// ---------------------------------------------------------------------------
// Normalisation: the raw tree judged and turned into the canonical expression
// ---------------------------------------------------------------------------

/** A problem that ends the reading: there is no canonical expression. */
class TypeProblemError extends Error {
  constructor(readonly code: Exclude<TypeProblemCode, 'TYPE_NOT_NEUTRAL'>, readonly detail: string, readonly replacement?: string) {
    super(detail);
  }
}

/** How one node is read: what its place in the position allows. */
interface ReadContext {
  /** The whole position's kind. */
  position: TypePosition;
  /** At the top of the position (through parentheses only). */
  top: boolean;
  /** `void` may stand here: the whole of a returns, directly under its async, or as a result's success type. */
  voidAllowed: boolean;
  /** `result<T, E>` may stand here: the whole of a returns, or directly under its async. */
  resultAllowed: boolean;
  /** The position's optional flag is set: `T | undefined` reads as T. */
  omittable: boolean;
  /** Reading code rather than a spec: `number` reads as the loose number marker. */
  looseNumber: boolean;
}

/** What a reading collected besides the expression: the first non-neutral name, which does not end it. */
interface ReadNotes {
  notNeutral?: { detail: string; replacement: string };
}

const RETURNS_POSITIONS: ReadonlySet<TypePosition> = new Set(['returns', 'type-method-returns', 'signature-returns']);

/** The internal marker a code reading gives TypeScript's `number`: int and float alike. */
const LOOSE_NUMBER = 'number';

function primitive(name: string): TypeExpression {
  return { form: 'primitive', name, args: [] };
}

/** The member a `?` (or a none in a union) makes optional; `any?` is any, and T?? and void? are refused. */
function optionalOf(inner: TypeExpression): TypeExpression {
  if (inner.form === 'primitive' && inner.name === 'any') return inner;
  if (inner.form === 'optional') throw new TypeProblemError('TYPE_POSITION_INVALID', 'a type is made optional twice (T??)', 'T?');
  if (inner.form === 'primitive' && inner.name === 'void') throw new TypeProblemError('TYPE_POSITION_INVALID', 'void cannot be optional (void?)', 'void');
  return { form: 'optional', args: [inner] };
}

/** A context one level down: no longer at the top, so neither async nor a bare void stands there. */
function inner(ctx: ReadContext): ReadContext {
  return { ...ctx, top: false, voidAllowed: false, resultAllowed: false, omittable: false };
}

/** Read one raw node into its canonical expression under the context, or throw the problem. */
function normalise(node: Raw, ctx: ReadContext, notes: ReadNotes): TypeExpression {
  switch (node.k) {
    case 'paren':
      return normalise(node.inner, ctx, notes);
    case 'async':
      return asyncOf(node.inner, ctx, notes, 'async');
    case 'array':
      return { form: 'list', args: [normalise(node.elem, inner(ctx), notes)] };
    case 'opt':
      return optionalOf(normalise(node.inner, inner(ctx), notes));
    case 'union':
      return unionOf(node.members, ctx, notes);
    case 'name':
      return node.args === undefined ? bareName(node.name, ctx, notes) : appliedName(node.name, node.args, ctx, notes);
    case 'literal':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', `${node.text} is a literal value, not a type — a literal union is not in the grammar`, 'an enum type naming the values');
    case 'object':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'an inline object shape is not in the grammar', 'a named value-object');
    case 'function':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'an inline function type is not in the grammar', 'a signature type');
    case 'intersection':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'an intersection (A & B) is not in the grammar', 'a named type');
    case 'tuple':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'a tuple is not in the grammar', tupleReplacement(node.elems, ctx));
    case 'slice':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', `[${node.written}] is a slice spelling, not a tuple`, `list<${node.written}>`);
    case 'operator':
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', `"${node.op}" is TypeScript's type algebra, not in the grammar`, 'a named type');
  }
}

/** `async T` / `Promise<T>`: only at the top of a returns; void may stand directly under it. */
function asyncOf(innerNode: Raw, ctx: ReadContext, notes: ReadNotes, spelled: string): TypeExpression {
  if (!ctx.top || !RETURNS_POSITIONS.has(ctx.position)) {
    throw new TypeProblemError('TYPE_POSITION_INVALID', `${spelled} may stand only at the top of a returns, not in a ${ctx.position}`);
  }
  const read = normalise(innerNode, { ...inner(ctx), voidAllowed: true, resultAllowed: true }, notes);
  return { form: 'async', args: [read] };
}

/** `result<T, E>`: only as a whole returns or directly under its async; T may be void, E never. */
function resultOf(args: Raw[], ctx: ReadContext, notes: ReadNotes, spelled: string): TypeExpression {
  if (!ctx.resultAllowed) {
    throw new TypeProblemError(
      'TYPE_POSITION_INVALID',
      `${spelled} may stand only as a whole returns (or under its async), not in a ${ctx.top ? ctx.position : 'collection, union, optional or argument'}`,
      'the success type here (a failure belongs to a method\'s returns)',
    );
  }
  const ok = normalise(args[0], { ...inner(ctx), voidAllowed: true }, notes);
  const err = normalise(args[1], inner(ctx), notes);
  return { form: 'result', args: [ok, err] };
}

/** The canonical form a generic named bare is advised to take, with a placeholder for its arguments. */
function bareGenericForm(form: GenericForm): string {
  if (form === 'async') return 'async T';
  if (form === 'optional') return 'T?';
  return `${form}<...>`;
}

/** The direct sub-nodes of a raw node. */
function rawChildren(node: Raw): Raw[] {
  switch (node.k) {
    case 'name': return node.args ?? [];
    case 'array':
    case 'slice': return [node.elem];
    case 'opt':
    case 'paren':
    case 'async':
    case 'operator': return [node.inner];
    case 'union':
    case 'intersection':
    case 'object': return node.members;
    case 'tuple': return node.elems;
    case 'function': return [...node.params, node.ret];
    case 'literal': return [];
  }
}

/** Every name node of a raw tree whose name is a legacy builtin with no neutral meaning, in order. */
function legacyNameNodes(node: Raw): Extract<Raw, { k: 'name' }>[] {
  const own = node.k === 'name' && NOT_NEUTRAL.has(node.name.toLowerCase()) ? [node] : [];
  return [...own, ...rawChildren(node).flatMap(legacyNameNodes)];
}

/** What a tuple is asked to be: a value-object, and the replacement of each legacy builtin its elements name. */
function tupleReplacement(elems: Raw[], ctx: ReadContext): string {
  const hints = elems.flatMap(legacyNameNodes).map((n) => {
    const replacement = NOT_NEUTRAL.get(n.name.toLowerCase()) ?? '';
    const fix = innerTypeHint(n, ctx.position, ctx.omittable) ?? replacement;
    return `${n.name} (write ${fix})`;
  });
  return hints.length === 0 ? 'a named value-object' : `a named value-object; its elements also name ${hints.join(', ')}`;
}

/** A bare name: a primitive, an alias, a legacy name, a none, or a named type. */
function bareName(name: string, ctx: ReadContext, notes: ReadNotes): TypeExpression {
  const lower = name.toLowerCase();
  if (NONES.has(name)) {
    throw new TypeProblemError('TYPE_EXPRESSION_INVALID', `"${name}" on its own names no type — "no value" joins a type as T?`, 'T?, or void for a returns that answers nothing');
  }
  if (lower === 'true' || lower === 'false') {
    throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', `${name} is a literal value, not a type`, 'bool, or an enum type naming the values');
  }
  if (name === 'number' || lower === 'number') {
    if (ctx.looseNumber) return primitive(LOOSE_NUMBER);
    notes.notNeutral ??= { detail: '"number" does not say whether it holds an integer — int or float?', replacement: 'int or float' };
    return primitive('float');
  }
  const prim = primitiveOf(name);
  if (prim !== undefined) {
    if (prim === 'void' && !ctx.voidAllowed) {
      throw new TypeProblemError('TYPE_POSITION_INVALID', `void may stand only as a whole returns (or async void), not in a ${ctx.top ? ctx.position : 'collection, union or argument'}`);
    }
    return primitive(prim);
  }
  if (genericOf(name) !== undefined) {
    throw new TypeProblemError('TYPE_EXPRESSION_INVALID', `"${name}" needs its type arguments`, bareGenericForm(genericOf(name)?.form ?? 'list'));
  }
  const legacy = NOT_NEUTRAL.get(lower);
  if (legacy !== undefined) {
    notes.notNeutral ??= { detail: `"${name}" has no neutral meaning`, replacement: legacy };
    return primitive('any');
  }
  return { form: 'named', name, args: [] };
}

/** A name applied to arguments: a collection alias, the optional marker, async, a legacy generic, or a user generic. */
function appliedName(name: string, args: Raw[], ctx: ReadContext, notes: ReadNotes): TypeExpression {
  const alias = genericOf(name);
  if (alias !== undefined) {
    if (args.length !== alias.arity) {
      throw new TypeProblemError('TYPE_EXPRESSION_INVALID', `"${name}" takes ${alias.arity} type argument${alias.arity === 1 ? '' : 's'}, ${args.length} given`);
    }
    if (alias.form === 'async') return asyncOf(args[0], ctx, notes, `${name}<...>`);
    if (alias.form === 'result') return resultOf(args, ctx, notes, `${name}<...>`);
    if (alias.form === 'optional') return optionalOf(normalise(args[0], inner(ctx), notes));
    const read = args.map((a) => normalise(a, inner(ctx), notes));
    if (alias.form === 'map') assertMapKey(read[0], args[0]);
    return { form: alias.form, args: read };
  }
  if (UTILITY_TYPES.has(name)) {
    throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', `"${name}<...>" is a TypeScript utility type, not in the grammar`, 'a named type');
  }
  if (primitiveOf(name) !== undefined || NONES.has(name)) {
    throw new TypeProblemError('TYPE_EXPRESSION_INVALID', `"${name}" takes no type arguments`);
  }
  const legacy = NOT_NEUTRAL.get(name.toLowerCase());
  if (legacy !== undefined) {
    // Read through so the reading stays checkable, then reported as not neutral.
    args.forEach((a) => normalise(a, { ...inner(ctx), voidAllowed: true }, notes));
    notes.notNeutral ??= { detail: `"${name}<...>" has no neutral meaning`, replacement: legacy };
    return primitive('any');
  }
  return { form: 'applied', name, args: args.map((a) => normalise(a, inner(ctx), notes)) };
}

/**
 * A named scalar's holds is one primitive other than void, any making it an open value:
 * never a named type, a collection, an optional or a union.
 */
function assertHoldable(expression: TypeExpression): void {
  if (expression.form === 'primitive' && (HOLDABLE_PRIMITIVES.includes(expression.name ?? '') || expression.name === OPEN_VALUE_HOLDS)) return;
  throw new TypeProblemError(
    'TYPE_POSITION_INVALID',
    `a named scalar holds one primitive (${HOLDABLE_PRIMITIVES.join(', ')}), or any for an open value naming its wire.format, not ${canonicalTypeText(expression)}`,
    'one of those primitives, any with a wire.format for an open value, or fields for a value-object that holds more than one value',
  );
}

/** A map key is string, int or an enum (any named type: whether it is an enum is the tree's to say). */
function assertMapKey(key: TypeExpression, written: Raw): void {
  if (key.form === 'named') return;
  if (key.form === 'primitive' && (key.name === 'string' || key.name === 'int' || key.name === LOOSE_NUMBER)) return;
  // `number` read as float keeps its own problem (int or float?) rather than a second one.
  if (key.form === 'primitive' && key.name === 'float' && written.k === 'name' && written.name.toLowerCase() === 'number') return;
  throw new TypeProblemError('TYPE_POSITION_INVALID', 'a map key must be string, int or an enum', 'map<string, V>');
}

/** A union: nones fold into `?`; the rest must be named types (M3), or a single member of any form. */
function unionOf(members: Raw[], ctx: ReadContext, notes: ReadNotes): TypeExpression {
  const nones = members.filter((m) => m.k === 'name' && m.args === undefined && NONES.has(m.name)) as { k: 'name'; name: string }[];
  const rest = members.filter((m) => !(m.k === 'name' && m.args === undefined && NONES.has(m.name)));
  if (rest.length === 0) throw new TypeProblemError('TYPE_EXPRESSION_INVALID', 'a union of nones names no type');
  if (rest.some((m) => m.k === 'literal' || (m.k === 'name' && m.args === undefined && /^(true|false)$/i.test(m.name)))) {
    throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'a union of literal values is not in the grammar', 'an enum type naming the values');
  }
  // Every member is read below the top: neither async nor void joins a union,
  // whatever the nones beside it.
  const memberCtx = inner(ctx);
  let hasNone = nones.length > 0;
  const read = rest.map((m) => {
    const e = normalise(m, memberCtx, notes);
    if (e.form !== 'optional') return e;
    hasNone = true;
    return e.args[0];
  });
  let base: TypeExpression;
  if (read.length === 1) {
    base = read[0];
  } else {
    const loose = read.find((e) => e.form !== 'named' && e.form !== 'applied');
    if (loose) {
      throw new TypeProblemError('TYPE_FORM_UNSUPPORTED', 'a union may hold only named types — this one mixes in a primitive or a collection', 'a named type (an entity, value-object or enum), or two params');
    }
    base = { form: 'union', args: read };
  }
  if (!hasNone) return base;
  // On an omittable position at the top, TypeScript's `undefined` IS "left out": the flag says it.
  const onlyUndefined = nones.length > 0 && nones.every((n) => n.name === 'undefined') && read.length === rest.length
    && !rest.some((m) => m.k === 'opt');
  if (ctx.omittable && ctx.top && onlyUndefined) return base;
  return optionalOf(base);
}

// ---------------------------------------------------------------------------
// type_expression's methods
// ---------------------------------------------------------------------------

/** The text of one expression at union-member depth: an optional union wears its parentheses. */
export function canonicalTypeText(expr: TypeExpression): string {
  switch (expr.form) {
    case 'primitive':
    case 'named':
      return expr.name ?? '';
    case 'list':
    case 'set':
      return `${expr.form}<${canonicalTypeText(expr.args[0])}>`;
    case 'map':
      return `map<${canonicalTypeText(expr.args[0])}, ${canonicalTypeText(expr.args[1])}>`;
    case 'result':
      return `result<${canonicalTypeText(expr.args[0])}, ${canonicalTypeText(expr.args[1])}>`;
    case 'optional': {
      const innerText = canonicalTypeText(expr.args[0]);
      return expr.args[0].form === 'union' ? `(${innerText})?` : `${innerText}?`;
    }
    case 'union':
      return expr.args.map(canonicalTypeText).join(' | ');
    case 'async':
      return `async ${canonicalTypeText(expr.args[0])}`;
    case 'applied':
      return `${expr.name}<${expr.args.map(canonicalTypeText).join(', ')}>`;
  }
}

/** type_expression.namedRefs — every named type referenced, in order of appearance, duplicates kept. */
export function typeNamedRefs(expr: TypeExpression): string[] {
  if (expr.form === 'named') return [expr.name!];
  const own = expr.form === 'applied' ? [expr.name!] : [];
  return [...own, ...expr.args.flatMap(typeNamedRefs)];
}

/** type_expression.isMany — a list, set or map at the top, under `?`, under async or as a result's success type. */
export function typeIsMany(expr: TypeExpression): boolean {
  if (expr.form === 'list' || expr.form === 'set' || expr.form === 'map') return true;
  if (expr.form === 'optional' || expr.form === 'async' || expr.form === 'result') return typeIsMany(expr.args[0]);
  return false;
}

/** The context one position is read in. */
function contextFor(position: TypePosition, omittable: boolean, looseNumber = false): ReadContext {
  const returns = RETURNS_POSITIONS.has(position);
  return { position, top: true, voidAllowed: returns, resultAllowed: returns, omittable, looseNumber };
}

/**
 * A text that is a valid type followed by a note: the longest prefix that
 * parses, followed by a remainder starting (after optional whitespace) with `(`,
 * an em or en dash, ` - ` or `;`. The remainder is never parsed. Returns the
 * rest of the message (what to write, the note moved to the description, and
 * the TYPE_NOT_NEUTRAL replacement when the prefix names a legacy builtin), or
 * null when the text has no such shape.
 */
function typeWithTrailingNote(text: string, position: TypePosition, omittable: boolean): string | null {
  for (let i = text.length - 1; i > 0; i--) {
    const c = text[i];
    if (!(c === '(' || c === '—' || c === '–' || c === ';' || text.startsWith(' - ', i))) continue;
    const prefix = text.slice(0, i).trimEnd();
    if (prefix.length === 0) continue;
    let prefixRaw: Raw;
    try {
      prefixRaw = readRaw(prefix);
    } catch (e) {
      if (e instanceof TypeSyntaxError) continue;
      throw e;
    }
    const read = parseTypePosition(prefix, position, omittable);
    if (read.expression === null) continue;
    const move = 'move the note into the description';
    if (read.problem?.code === 'TYPE_NOT_NEUTRAL') {
      const fix = read.problem.replacement === 'int or float'
        ? 'write int or float'
        : `${read.problem.detail}; write ${innerTypeHint(prefixRaw, position, omittable) ?? read.problem.replacement}`;
      const shown = read.problem.replacement === 'int or float' ? prefix : lenientCanonical(prefixRaw, position, omittable) ?? prefix;
      return `the type is \`${shown}\`: ${move}, and fix the type — ${fix}`;
    }
    return `the type is \`${read.canonical}\` (exactly as \`returns\` or a param stores it): write that and ${move}`;
  }
  return null;
}

/** A raw tree with each legacy builtin name swapped for a placeholder name; the written spellings are pushed in order. */
function opaqueLegacyNames(node: Raw, spellings: string[]): Raw {
  const mapped: Raw = (() => {
    switch (node.k) {
      case 'name': return node.args ? { ...node, args: node.args.map((a) => opaqueLegacyNames(a, spellings)) } : node;
      case 'array': return { ...node, elem: opaqueLegacyNames(node.elem, spellings) };
      case 'opt':
      case 'paren':
      case 'async': return { ...node, inner: opaqueLegacyNames(node.inner, spellings) };
      case 'union': return { ...node, members: node.members.map((m) => opaqueLegacyNames(m, spellings)) };
      default: return node;
    }
  })();
  if (mapped.k !== 'name' || !NOT_NEUTRAL.has(mapped.name.toLowerCase())) return mapped;
  spellings.push(mapped.name);
  return { ...mapped, name: `LEGACYNAME${spellings.length - 1}X` };
}

/**
 * The canonical spelling of a prefix whose only problem is a legacy builtin:
 * everything else is canonicalised, each legacy name keeps its written spelling
 * as an opaque name. Undefined when the rest does not read either.
 */
function lenientCanonical(raw: Raw, position: TypePosition, omittable: boolean): string | undefined {
  const spellings: string[] = [];
  const opaque = opaqueLegacyNames(raw, spellings);
  try {
    const text = canonicalTypeText(normalise(opaque, contextFor(position, omittable), {}));
    return text.replace(/LEGACYNAME(\d+)X/g, (_m, i: string) => spellings[Number(i)]);
  } catch (e) {
    if (e instanceof TypeProblemError) return undefined;
    throw e;
  }
}

/** For a wrapper that reads as its inner type (Box, Arc, Rc...), the canonical inner type; undefined otherwise. */
function innerTypeHint(raw: Raw, position: TypePosition, omittable: boolean): string | undefined {
  if (raw.k !== 'name' || raw.args?.length !== 1) return undefined;
  const replacement = NOT_NEUTRAL.get(raw.name.toLowerCase());
  if (!replacement?.startsWith('the inner type')) return undefined;
  try {
    return `\`${canonicalTypeText(normalise(raw.args[0], contextFor(position, omittable), {}))}\` (${replacement.slice('the inner type '.length).replace(/^\(|\)$/g, '')})`;
  } catch {
    return undefined;
  }
}

/**
 * Read one position, with the position's optional flag: on an omittable
 * position TypeScript's `T | undefined` reads as T, since the flag already says
 * "may be left out". type_expression.parse is this with no flag.
 */
export function parseTypePosition(text: string, position: TypePosition, omittable = false): TypeParse {
  let raw: Raw;
  try {
    raw = readRaw(text);
  } catch (e) {
    if (!(e instanceof TypeSyntaxError)) throw e;
    const noted = typeWithTrailingNote(text, position, omittable);
    const detail = noted
      ? `"${text}" does not parse as a type: a valid type is followed by a note — ${noted}`
      : `"${text}" does not parse as a type: ${e.message}`;
    return { expression: null, canonical: text, problem: { code: 'TYPE_EXPRESSION_INVALID', written: text, detail } };
  }
  const notes: ReadNotes = {};
  try {
    const expression = normalise(raw, contextFor(position, omittable), notes);
    if (position === 'holds') assertHoldable(expression);
    const problem: TypeExpressionProblem | null = notes.notNeutral
      ? { code: 'TYPE_NOT_NEUTRAL', written: text, detail: notes.notNeutral.detail, replacement: notes.notNeutral.replacement }
      : null;
    return { expression, canonical: canonicalTypeText(expression), problem };
  } catch (e) {
    if (!(e instanceof TypeProblemError)) throw e;
    return {
      expression: null,
      canonical: text,
      problem: { code: e.code, written: text, detail: `"${text}": ${e.detail}`, ...(e.replacement ? { replacement: e.replacement } : {}) },
    };
  }
}

/**
 * type_expression.parse — read one written type position under the grammar,
 * normalising every alias, and judge it for the position it stands in.
 */
export function parseTypeExpression(text: string, position: TypePosition): TypeParse {
  return parseTypePosition(text, position);
}

/**
 * A code annotation read the way a dialect reads it: as a returns may stand
 * (async and void allowed at the top), `T | undefined` as `T?`, and `number`
 * as the loose number marker when asked. Null when it has no canonical
 * reading. The TypeScript dialect's reader — the alias table above, once.
 */
export function readCodeAnnotation(annotation: string, looseNumber: boolean): TypeExpression | null {
  let raw: Raw;
  try {
    raw = readRaw(annotation);
  } catch (e) {
    if (e instanceof TypeSyntaxError) return null;
    throw e;
  }
  try {
    return normalise(raw, contextFor('returns', false, looseNumber), {});
  } catch (e) {
    if (e instanceof TypeProblemError) return null;
    throw e;
  }
}

/** A sized integer or float spelling: its width has no place in the grammar. */
const WIDTH_SPELLING = /(?<![A-Za-z0-9_])(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))(?![A-Za-z0-9_])/gi;

/**
 * One notice per respelling that turned a sized integer or float (u32, i64,
 * usize, f32) into int or float: the grammar has no widths, so the width is
 * stated in the position's description or it is lost.
 */
export function widthNotices(respellings: ReadonlyArray<{ path: string; written: string; stored: string }>): string[] {
  const out: string[] = [];
  for (const r of respellings) {
    const widths = [...new Set(r.written.match(WIDTH_SPELLING) ?? [])];
    if (widths.length === 0 || !/(?<![A-Za-z0-9_])(?:int|float)(?![A-Za-z0-9_])/.test(r.stored)) continue;
    out.push(`${r.path}: "${r.written}" → "${r.stored}" — the grammar has no widths: state ${widths.join(', ')} in the position's description`);
  }
  return out;
}

/**
 * The named types a written position references, whatever its problem: the
 * canonical expression's when it reads cleanly, else every name the raw text
 * holds outside wairon's own vocabulary (an unsupported form still names the
 * types it uses). A text that does not parse falls back to the lenient identifier scan.
 */
export function writtenTypeRefs(text: string, position: TypePosition): string[] {
  const parse = parseTypePosition(text, position);
  if (parse.expression && !parse.problem) return typeNamedRefs(parse.expression);
  try {
    return rawRefs(readRaw(text));
  } catch (e) {
    if (e instanceof TypeSyntaxError) return lenientTypeRefs(text);
    throw e;
  }
}

/** The raw tree of the longest prefix of a text that parses and is followed by a note starter, or null. */
function notedPrefixRaw(text: string): Raw | null {
  for (let i = text.length - 1; i > 0; i--) {
    const c = text[i];
    if (!(c === '(' || c === '—' || c === '–' || c === ';' || text.startsWith(' - ', i))) continue;
    const prefix = text.slice(0, i).trimEnd();
    if (prefix.length === 0) continue;
    try {
      return readRaw(prefix);
    } catch (e) {
      if (!(e instanceof TypeSyntaxError)) throw e;
    }
  }
  return null;
}

/**
 * The names a text that does not parse still holds: those of the type before a
 * trailing note when there is one (the note's words name nothing), else every
 * identifier outside wairon's own vocabulary, read token by token.
 */
function lenientTypeRefs(text: string): string[] {
  // A comment names no type: drop it first, so prose after `//` never reads as a reference.
  const cleaned = text.slice(0, MAX_TYPE_TEXT)
    .replace(/\/\/.*$/gm, '').replace(/#.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const whole = rawOrNull(cleaned);
  if (whole) return rawRefs(whole);
  const noted = notedPrefixRaw(cleaned);
  if (noted) return rawRefs(noted);
  const ids = cleaned.replace(/(["'`])(?:\\.|[^\\])*?\1/g, ' ')
    .match(/[A-Za-z_$][A-Za-z0-9_$-]*(?:::[A-Za-z_$][A-Za-z0-9_$-]*)*/g) ?? [];
  return ids.map((id) => id.replace(/-+$/, '')).filter((id) => id !== 'async' && !isTypeVocabulary(id) && !UTILITY_TYPES.has(id));
}

/** The raw tree of a text, or null when it does not read at all. */
function rawOrNull(text: string): Raw | null {
  if (text.length === 0) return null;
  try {
    return readRaw(text);
  } catch {
    return null;
  }
}

/** Every name a raw tree holds outside the vocabulary, in order. */
function rawRefs(node: Raw): string[] {
  switch (node.k) {
    case 'name': {
      const own = isTypeVocabulary(node.name) || UTILITY_TYPES.has(node.name) ? [] : [node.name];
      return [...own, ...(node.args ?? []).flatMap(rawRefs)];
    }
    case 'array': return rawRefs(node.elem);
    case 'opt':
    case 'paren':
    case 'async':
    case 'operator': return rawRefs(node.inner);
    case 'union':
    case 'intersection':
    case 'object': return node.members.flatMap(rawRefs);
    case 'tuple': return node.elems.flatMap(rawRefs);
    case 'slice': return rawRefs(node.elem);
    case 'function': return [...node.params.flatMap(rawRefs), ...rawRefs(node.ret)];
    case 'literal': return [];
  }
}

// ---------------------------------------------------------------------------
// interface_spec.canonicalTypes and type_spec.canonicalTypes
// ---------------------------------------------------------------------------

/** One spec's reading under way: who it is, and what the positions read so far gave. */
class Canonicalizer {
  readonly respellings: TypeRespelling[] = [];
  readonly problems: TypeExpressionProblem[] = [];
  constructor(private readonly specId: string, private readonly kind: TypedSpecKind) {}

  /** One position: its canonical text when it has one, else the text as written, recorded either way. */
  read(text: string, position: TypePosition, path: string, omittable = false): string {
    const parse = parseTypePosition(text, position, omittable);
    if (parse.problem) {
      this.problems.push({ ...parse.problem, specId: this.specId, kind: this.kind, path });
      return text;
    }
    if (parse.canonical !== text) this.respellings.push({ specId: this.specId, kind: this.kind, path, written: text, stored: parse.canonical });
    return parse.canonical;
  }

  params<P extends Pick<MethodParam, 'name' | 'type' | 'optional'>>(params: P[], position: TypePosition, prefix: string): P[] {
    return params.map((p) => ({ ...p, type: this.read(p.type, position, `${prefix}.${p.name}`, !!p.optional) }));
  }
}

type AnyInterface = InterfaceSpec | StoredInterfaceSpec;
type AnyType = TypeSpec | StoredTypeSpec;

/**
 * interface_spec.canonicalTypes — this contract with every structured type
 * position read under the grammar: each canonicalisable position respelled,
 * every alias recorded as a respelling, every position that is not canonical
 * recorded as a located problem and left as written. A method without params
 * keeps its prose and only its returns is read; a sourced method has none to
 * read. Pure: the spec handed in is never mutated.
 */
export function interfaceCanonicalTypes<S extends AnyInterface>(intf: S): TypeCanonicalization<S> {
  const reader = new Canonicalizer(intf.id, 'interface');
  const methods = (intf.methods ?? []).map((m) => {
    if (m.signatureFrom !== undefined) return m;
    const out = { ...m };
    if (m.params !== undefined) out.params = reader.params(m.params, 'param', `methods.${m.name}.params`);
    if (typeof m.returns === 'string') out.returns = reader.read(m.returns, 'returns', `methods.${m.name}.returns`);
    return out;
  });
  return { spec: { ...intf, methods } as S, respellings: reader.respellings, problems: reader.problems };
}

/**
 * type_spec.canonicalTypes — this type with every type position read under the
 * grammar: its fields, its methods' params and returns, and a signature's
 * params and returns, and a named scalar's holds, each with the position it
 * stands in. A type method
 * without params keeps its prose; only its returns is read. Pure.
 */
export function typeCanonicalTypes<S extends AnyType>(type: S): TypeCanonicalization<S> {
  const reader = new Canonicalizer(type.id, 'type');
  const out: Record<string, unknown> = { ...type };
  if (Array.isArray(type.fields)) {
    out.fields = type.fields.map((f) => ({ ...f, type: reader.read(f.type, 'field', `fields.${f.name}`, !!f.optional) }));
  }
  if (Array.isArray(type.methods)) {
    out.methods = type.methods.map((m) => {
      const method = { ...m };
      if (m.params !== undefined) method.params = reader.params(m.params, 'type-method-param', `methods.${m.name}.params`);
      if (typeof m.returns === 'string') method.returns = reader.read(m.returns, 'type-method-returns', `methods.${m.name}.returns`);
      return method;
    });
  }
  if (type.params !== undefined) out.params = reader.params(type.params, 'signature-param', 'params');
  if (typeof type.holds === 'string') out.holds = reader.read(type.holds, 'holds', 'holds');
  if (typeof type.returns === 'string') out.returns = reader.read(type.returns, 'signature-returns', 'returns');
  return { spec: out as S, respellings: reader.respellings, problems: reader.problems };
}

/**
 * A component's type positions read under the grammar: each setting's type
 * (settings[].type) read as a field's is, each canonicalisable one respelled
 * and every alias recorded, every one that is not canonical recorded as a
 * located problem (`settings.<name>.type`) and left as written. Pure.
 */
export function componentCanonicalTypes<S extends { id: string; settings?: ReadonlyArray<{ name: string; type: string }> }>(component: S): TypeCanonicalization<S> {
  const reader = new Canonicalizer(component.id, 'component');
  if (!Array.isArray(component.settings)) return { spec: component, respellings: [], problems: [] };
  const settings = component.settings.map((s) => ({ ...s, type: reader.read(s.type, 'field', `settings.${s.name}.type`) }));
  return { spec: { ...component, settings } as S, respellings: reader.respellings, problems: reader.problems };
}

/**
 * The words that plainly say a position holds a whole number: a count, a
 * size, a length, a limit, a port, a step, an index, a depth, a level, a unit
 * of time or of storage, a version. Fractional names (x, y, w, h, a score, a
 * ratio) are deliberately absent.
 */
const INTEGER_WORDS = new Set([
  'count', 'counts', 'size', 'sizes', 'length', 'len', 'limit', 'limits', 'port', 'step', 'steps', 'index', 'idx',
  'depth', 'level', 'levels', 'days', 'day', 'hours', 'minutes', 'seconds', 'ms', 'millis', 'milliseconds', 'bytes',
  'version', 'total', 'offset', 'page', 'pages', 'retries', 'attempts', 'number', 'num', 'line', 'lines',
  'column', 'columns', 'max', 'min', 'width', 'height',
]);

/**
 * Whether a position's NAME plainly says it holds an integer (a `count`, a
 * `maxDepth`, a `stepNumber`, a `ttl_days`) — the one case in which the
 * doctor's type-spelling repair PROPOSES int for a `number`, and the
 * type-expressions rule says so. Read word by word over camelCase, snake_case
 * and kebab-case; a proposal is never applied, an author confirms it.
 */
export function namesAnInteger(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_\-.]+/).filter(Boolean);
  return words.some((word) => INTEGER_WORDS.has(word));
}

/** The name a position answers to: its param or field, or the method whose returns it is. */
function positionNameOf(path: string): string {
  const segments = path.split('.');
  const last = segments[segments.length - 1];
  return last === 'returns' && segments.length >= 3 ? segments[segments.length - 2] : last;
}

/** `number` as a whole name in a written type, never inside another name (`number-range`, `a.number`). */
const NUMBER_NAME = /(?<![\w:.-])number(?![\w:.-])/g;

/**
 * type_expression_problem.intProposal — the int a `number` position may take,
 * PROPOSED and never applied: for a TYPE_NOT_NEUTRAL problem on `number`
 * collected over a spec whose position name plainly says a whole number
 * (namesAnInteger), the respelling of its written text with int for number,
 * in canonical spelling. Null for any other problem, for a name that does not
 * say so, or when the respelled text would still not be canonical. Pure.
 */
export function typeProblemIntProposal(problem: TypeExpressionProblem): TypeRespelling | null {
  if (problem.code !== 'TYPE_NOT_NEUTRAL' || problem.replacement !== 'int or float') return null;
  if (problem.specId === undefined || problem.kind === undefined || problem.path === undefined) return null;
  if (!namesAnInteger(positionNameOf(problem.path))) return null;
  const parse = parseTypePosition(problem.written.replace(NUMBER_NAME, 'int'), 'returns');
  if (!parse.expression || parse.problem) return null;
  return { specId: problem.specId, kind: problem.kind, path: problem.path, written: problem.written, stored: parse.canonical };
}

/** A literal's value: a string literal without its quotes, or null for any other literal. */
function stringLiteralValue(text: string): string | null {
  const quote = text[0];
  if ((quote !== '\'' && quote !== '"' && quote !== '`') || text[text.length - 1] !== quote) return null;
  return text.slice(1, -1).replace(/\\(.)/g, '$1');
}

/** A position name in kebab-case: `scopeKind` and `scope_kind` give `scope-kind`. */
function kebabOf(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[\s_.]+/g, '-').toLowerCase();
}

/**
 * type_expression_problem.enumProposal — the enum a string-literal union may
 * become, PROPOSED and never applied: for a TYPE_FORM_UNSUPPORTED problem
 * collected over a spec whose written text is a union of string literals
 * (nones aside, which make the proposal optional), the enum id taken from the
 * position's name in kebab-case and the values in written order, each once.
 * Null for any other problem or text. Pure.
 */
export function typeProblemEnumProposal(problem: TypeExpressionProblem): TypeEnumProposal | null {
  if (problem.code !== 'TYPE_FORM_UNSUPPORTED') return null;
  if (problem.specId === undefined || problem.kind === undefined || problem.path === undefined) return null;
  let raw: Raw;
  try {
    raw = readRaw(problem.written);
  } catch (e) {
    if (e instanceof TypeSyntaxError) return null;
    throw e;
  }
  const members = raw.k === 'union' ? raw.members : [raw];
  const values: string[] = [];
  let optional = false;
  for (const member of members) {
    if (member.k === 'name' && member.args === undefined && NONES.has(member.name)) {
      optional = true;
      continue;
    }
    const value = member.k === 'literal' ? stringLiteralValue(member.text) : null;
    if (value === null) return null;
    if (!values.includes(value)) values.push(value);
  }
  if (values.length === 0) return null;
  return {
    specId: problem.specId,
    kind: problem.kind,
    path: problem.path,
    written: problem.written,
    enumId: kebabOf(positionNameOf(problem.path)),
    values,
    optional,
  };
}

/** No facts at all: what a scan starts from. */
export function emptyTypeSpellingFacts(): TypeSpellingFacts {
  return { respellings: [], problems: [] };
}
