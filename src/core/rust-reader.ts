import type {
  CallSiteFact,
  CodeReading,
  FunctionBodyFact,
  ImportBindingFact,
  ParameterFact,
  ReceiverInference,
  WritingShare,
} from '../models/index.js';

// ---------------------------------------------------------------------------
// The Rust call reader — beside the pattern table, never instead of it.
//
// A tokenizer that honours strings, raw strings, byte strings, chars,
// lifetimes, nested block comments and brace depth, and a walk over its tokens
// that reads each `fn` (free, or in an `impl [Trait for] Type` block, async or
// not), its parameters, the field types of the file's structs, the `use`
// declarations, and each body's call sites by receiver shape. What it cannot
// read it leaves unread: a call inside a macro's arguments is never guessed.
//
// Body keys mirror the Python reader's classes: a free fn has no container, a
// fn in `impl Type` (or `impl Trait for Type`, or a `trait` default method)
// has `container` = that type (or trait), a fn written inside another fn's
// body is `nested`.
// ---------------------------------------------------------------------------

/** What the Rust reader adds to a file's pattern facts. */
export interface RustFacts {
  functionParams: Record<string, ParameterFact[][]>;
  asyncFunctions: string[];
  functionBodies: Record<string, FunctionBodyFact[]>;
  functionCallSites: Record<string, CallSiteFact[]>;
  importBindings: Record<string, ImportBindingFact>;
  imports: string[];
  reads: CodeReading[];
}

/** The checks the Rust reader's facts are fuel for. */
export const RUST_READS: CodeReading[] = ['calls', 'manner'];

type TokenKind = 'id' | 'lit' | 'life' | 'p';

interface Token {
  k: TokenKind;
  t: string;
  /** True for a raw identifier (`r#move`): never the keyword it spells. */
  raw?: boolean;
  /** Offsets into the source text, for slicing a type's spelling back out. */
  from: number;
  to: number;
}

const IDENT_START = /[\p{L}_]/u;
const IDENT_PART = /[\p{L}\p{N}_]/u;

/** Tokenize Rust source: comments dropped, every literal one `lit` token, lifetimes one `life` token. */
export function tokenizeRust(text: string): Token[] {
  const out: Token[] = [];
  const n = text.length;
  let i = 0;
  const push = (k: TokenKind, t: string, from: number, to: number): void => { out.push({ k, t, from, to }); };
  /** The index just past a `"…"` string whose opening quote is at `quote`. */
  const endOfString = (quote: number): number => {
    let j = quote + 1;
    while (j < n) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '"') return j + 1;
      j++;
    }
    return n;
  };
  /** The index just past a raw string `r#"…"#` whose `r` is at `at`, or -1 when none starts there. */
  const endOfRaw = (at: number): number => {
    let j = at + 1;
    let hashes = 0;
    while (text[j] === '#') { hashes++; j++; }
    if (text[j] !== '"') return -1;
    const close = '"' + '#'.repeat(hashes);
    const found = text.indexOf(close, j + 1);
    return found < 0 ? n : found + close.length;
  };
  /** The index just past a char literal whose quote is at `quote`, or -1 when it is a lifetime. */
  const endOfChar = (quote: number): number => {
    if (text[quote + 1] === '\\') {
      let j = quote + 3; // past the escaped character, which may itself be a quote
      while (j < n && text[j] !== "'" && text[j] !== '\n') j++;
      return text[j] === "'" ? j + 1 : -1;
    }
    const cp = text.codePointAt(quote + 1);
    if (cp === undefined) return -1;
    const width = cp > 0xffff ? 2 : 1;
    return text[quote + 1 + width] === "'" ? quote + 2 + width : -1;
  };
  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { i++; continue; }
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2; }
        else if (text[i] === '*' && text[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (c === '"') {
      const end = endOfString(i);
      push('lit', '"', i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      const end = endOfChar(i);
      if (end > 0) { push('lit', "'", i, end); i = end; continue; }
      let j = i + 1;
      while (j < n && IDENT_PART.test(text[j])) j++;
      push('life', text.slice(i, j), i, j);
      i = Math.max(j, i + 1);
      continue;
    }
    if (IDENT_START.test(c)) {
      // A literal prefix: b"…", c"…", r"…", r#"…"#, br#"…"#, cr#"…"#, b'x'.
      const prefix = /^(?:br|cr|b|c|r)(?=["#'])/.exec(text.slice(i, i + 3));
      if (prefix) {
        const p = prefix[0];
        const at = i + p.length;
        if (p.endsWith('r')) {
          const end = endOfRaw(i + p.length - 1);
          if (end > 0) { push('lit', '"', i, end); i = end; continue; }
        } else if (text[at] === '"') {
          const end = endOfString(at);
          push('lit', '"', i, end);
          i = end;
          continue;
        } else if (p === 'b' && text[at] === "'") {
          const end = endOfChar(at);
          if (end > 0) { push('lit', "'", i, end); i = end; continue; }
        }
      }
      let j = i + 1;
      if (c === 'r' && text[i + 1] === '#' && IDENT_START.test(text[i + 2] ?? '')) j = i + 2; // raw identifier r#name
      while (j < n && IDENT_PART.test(text[j])) j++;
      const word = text.slice(i, j);
      push('id', word.startsWith('r#') ? word.slice(2) : word, i, j);
      if (word.startsWith('r#')) out[out.length - 1].raw = true;
      i = j;
      continue;
    }
    if (c >= '0' && c <= '9') {
      let j = i + 1;
      while (j < n && /[\w]/.test(text[j])) j++;
      // A fractional part (`1.5`), but never a range (`1..2`) or a method (`1.max`).
      if (text[j] === '.' && text[j + 1] >= '0' && text[j + 1] <= '9') {
        j++;
        while (j < n && /[\w]/.test(text[j])) j++;
      }
      push('lit', '0', i, j);
      i = j;
      continue;
    }
    if (c === ':' && text[i + 1] === ':') { push('p', '::', i, i + 2); i += 2; continue; }
    if (c === '-' && text[i + 1] === '>') { push('p', '->', i, i + 2); i += 2; continue; }
    if (c === '=' && text[i + 1] === '>') { push('p', '=>', i, i + 2); i += 2; continue; }
    push('p', c, i, i + 1);
    i++;
  }
  return out;
}

/** Words a call-shaped `word(` can be that are no call, or construct a value rather than call a function. */
const NOT_A_CALL = new Set([
  'if', 'while', 'match', 'for', 'return', 'in', 'loop', 'else', 'fn', 'let', 'as', 'move', 'mut', 'ref',
  'where', 'impl', 'dyn', 'unsafe', 'async', 'await', 'break', 'continue', 'yield', 'use', 'pub', 'struct',
  'enum', 'trait', 'type', 'mod', 'const', 'static', 'extern', 'crate', 'super', 'Self',
  'Some', 'Ok', 'Err', 'Fn', 'FnMut', 'FnOnce', 'Box',
]);

/** The words after which a `name(` is a definition, not a call. */
const DEFINES = new Set(['fn', 'struct', 'enum', 'trait', 'type', 'mod', 'union', 'macro_rules']);

/** Methods that handle the error of the call they follow where it is written. */
const HANDLERS = new Set(['ok', 'is_ok', 'is_err', 'unwrap_or', 'unwrap_or_else', 'unwrap_or_default', 'map_err', 'or_else', 'ok_or', 'ok_or_else']);

/** Wrappers around a type that is the collaborator: `Arc<Store>`, `Option<Box<dyn Store>>`. */
const TYPE_WRAPPERS = new Set(['Arc', 'Rc', 'Box', 'Option', 'RefCell', 'Mutex', 'RwLock', 'Cell', 'Weak', 'Pin', 'Cow']);

function shareOf(have: number, n: number): WritingShare | undefined {
  return have === 0 ? undefined : have === n ? 'all' : 'some';
}

function mergeShares(a: WritingShare | undefined, b: WritingShare | undefined): WritingShare | undefined {
  if (a === undefined && b === undefined) return undefined;
  return a === 'all' && b === 'all' ? 'all' : 'some';
}

/** Each name's bodies' sites as one list per name, with the manner shares merged: the shape `functionCallSites` has. */
export function unionCallSites(bodiesByName: Record<string, FunctionBodyFact[]>): Record<string, CallSiteFact[]> {
  const functionCallSites: Record<string, CallSiteFact[]> = {};
  for (const [name, bodies] of Object.entries(bodiesByName)) {
    const seen = new Map<string, CallSiteFact>();
    for (const body of bodies) {
      for (const site of body.sites) {
        const key = JSON.stringify({ ...site, awaited: undefined, guarded: undefined });
        const prior = seen.get(key);
        if (!prior) { seen.set(key, { ...site }); continue; }
        const awaited = mergeShares(prior.awaited, site.awaited);
        const guarded = mergeShares(prior.guarded, site.guarded);
        const { awaited: _a, guarded: _g, ...rest } = prior;
        seen.set(key, { ...rest, ...(awaited ? { awaited } : {}), ...(guarded ? { guarded } : {}) });
      }
    }
    functionCallSites[name] = [...seen.values()];
  }
  return functionCallSites;
}

/** Read a Rust file's functions, field types, imports and call sites. Never throws on odd input: what does not parse is left unread. */
export function readRust(text: string): RustFacts {
  const tokens = tokenizeRust(text);
  const N = tokens.length;
  const isP = (i: number, t: string): boolean => i >= 0 && i < N && tokens[i].k === 'p' && tokens[i].t === t;
  const isId = (i: number, t?: string): boolean => i >= 0 && i < N && tokens[i].k === 'id' && (t === undefined || tokens[i].t === t);

  // Matching delimiters. An unclosed opener matches the end of the file.
  const match = new Array<number>(N).fill(-1);
  {
    const stack: number[] = [];
    const OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
    for (let i = 0; i < N; i++) {
      const tok = tokens[i];
      if (tok.k !== 'p') continue;
      if (tok.t === '(' || tok.t === '[' || tok.t === '{') stack.push(i);
      else if (OPEN[tok.t]) {
        let at = stack.length - 1;
        while (at >= 0 && tokens[stack[at]].t !== OPEN[tok.t]) at--;
        if (at < 0) continue;
        const open = stack[at];
        stack.length = at;
        match[open] = i;
        match[i] = open;
      }
    }
  }
  const closeOf = (open: number): number => (match[open] >= 0 ? match[open] : N);

  const functionParams = new Map<string, ParameterFact[][]>();
  const asyncFunctions: string[] = [];
  const functionBodies = new Map<string, FunctionBodyFact[]>();
  const importBindings = new Map<string, ImportBindingFact>();
  /** The declared type of each field, per struct: null where two declarations of one struct name disagree. */
  const structFields = new Map<string, Map<string, string[] | null>>();
  /** `self.field.f()` sites, typed once every struct of the file has been read. */
  const deferredFields: Array<{ site: CallSiteFact; container: string; field: string }> = [];
  const imports = new Set<string>();
  /** How many inline `mod x { … }` blocks the walk is inside: their `self::` and `super::` paths are not the file's. */
  let inlineModules = 0;

  const spell = (from: number, to: number): string => text.slice(tokens[from].from, tokens[to - 1].to).replace(/\s+/g, ' ').trim();
  /** A type path as the resolver may read it: a module path written inside an inline `mod` is not the file's. */
  const fixType = (path: string[] | undefined): string[] | undefined => (path && !(inlineModules > 0 && path.length > 1) ? path : undefined);
  const addField = (struct: string, field: string, type: string[] | undefined): void => {
    const fields = structFields.get(struct) ?? new Map<string, string[] | null>();
    structFields.set(struct, fields);
    const t = fixType(type) ?? null;
    if (!fields.has(field)) { fields.set(field, t); return; }
    const prior = fields.get(field);
    if (!(prior && t && prior.join('::') === t.join('::'))) fields.set(field, null);
  };

  /** The index just past the `>` closing the `<` at `open`. */
  const endOfAngles = (open: number, limit: number): number => {
    let depth = 0;
    for (let i = open; i < limit; i++) {
      if (isP(i, '<')) depth++;
      else if (isP(i, '>')) { depth--; if (depth === 0) return i + 1; }
      else if (tokens[i].k === 'p' && (tokens[i].t === '(' || tokens[i].t === '[' || tokens[i].t === '{') && match[i] > i) i = match[i];
      else if (isP(i, ';')) return open + 1;
    }
    return open + 1;
  };

  /** The path of the class a type names, read as a field's declared type is: wrappers and references taken through, a module path kept. */
  const typePath = (from: number, to: number): string[] | undefined => {
    let i = from;
    while (i < to && (isP(i, '&') || isP(i, '*') || tokens[i].k === 'life' || isId(i, 'mut') || isId(i, 'const'))) i++;
    if (isId(i, 'dyn') || isId(i, 'impl')) i++;
    if (i >= to || tokens[i].k !== 'id') return undefined;
    const path = [tokens[i].t];
    let j = i + 1;
    // A path: every segment before any generics.
    while (isP(j, '::') && j + 1 < to && tokens[j + 1].k === 'id') { path.push(tokens[j + 1].t); j += 2; }
    const name = path[path.length - 1];
    if (isP(j, '<')) {
      if (TYPE_WRAPPERS.has(name)) {
        const end = endOfAngles(j, to);
        return typePath(j + 1, Math.min(end - 1, to));
      }
    } else if (j < to && !isP(j, ',') && !isP(j, '+')) {
      // Anything else after the head (an array, a tuple, a function) is no single class.
      if (!(tokens[j].k === 'p' && (tokens[j].t === ')' || tokens[j].t === '>' || tokens[j].t === ';'))) return undefined;
    }
    return path.every(s => /^[A-Za-z_]\w*$/.test(s)) ? path : undefined;
  };
  /** The class a type names: the last segment of its path. */
  const typeHead = (from: number, to: number): string | undefined => {
    const path = typePath(from, to);
    return path?.[path.length - 1];
  };

  /** `use` declarations: each local name with the module it came from. */
  const readUse = (from: number, to: number, into: Map<string, ImportBindingFact> = importBindings): void => {
    const bind = (path: string[], local: string | undefined): void => {
      const whole = path[path.length - 1] === 'self' ? path.slice(0, -1) : path;
      if (inlineModules > 0 && (whole[0] === 'self' || whole[0] === 'super')) return;
      const imported = whole[whole.length - 1];
      if (imported === undefined) return;
      const name = local ?? imported;
      if (name === '_') return;
      const modulePath = whole.slice(0, -1);
      const fact: ImportBindingFact = /^[a-z_]/.test(imported)
        ? { from: whole.join('::'), namespace: true }
        : { from: modulePath.join('::') || imported };
      if (name !== imported) fact.imported = imported;
      into.set(name, fact);
      imports.add(whole.join('::'));
    };
    const tree = (a: number, b: number, prefix: string[]): void => {
      const path = [...prefix];
      let i = a;
      while (i < b) {
        if (isId(i, 'as')) { bind(path, tokens[i + 1]?.t); return; }
        if (tokens[i].k === 'id') { path.push(tokens[i].t); i++; continue; }
        if (isP(i, '{')) {
          const close = Math.min(closeOf(i), b);
          let start = i + 1;
          for (let k = i + 1; k <= close; k++) {
            if (k < close && tokens[k].k === 'p' && (tokens[k].t === '{' || tokens[k].t === '(') && match[k] > k) { k = match[k]; continue; }
            if (k === close || isP(k, ',')) { if (k > start) tree(start, k, path); start = k + 1; }
          }
          return;
        }
        if (isP(i, '*')) return;
        i++;
      }
      bind(path, undefined);
    };
    tree(from, to, []);
  };

  /** The parameters of a signature `( … )`, `self` set aside. */
  const readParams = (open: number, close: number, scope: Map<string, string[]>): ParameterFact[] => {
    const out: ParameterFact[] = [];
    let start = open + 1;
    for (let k = open + 1; k <= close; k++) {
      if (k < close && tokens[k].k === 'p' && (tokens[k].t === '(' || tokens[k].t === '[' || tokens[k].t === '{') && match[k] > k) { k = match[k]; continue; }
      if (k < close && isP(k, '<')) { k = endOfAngles(k, close) - 1; continue; }
      if (k === close || isP(k, ',')) {
        if (k > start) {
          // skip attributes
          let s = start;
          while (isP(s, '#') && isP(s + 1, '[')) s = closeOf(s + 1) + 1;
          let colon = -1;
          for (let m = s; m < k; m++) {
            if (isP(m, '(') || isP(m, '[')) { m = closeOf(m); continue; }
            if (isP(m, ':') ) { colon = m; break; }
          }
          const words: string[] = [];
          for (let m = s; m < (colon >= 0 ? colon : k); m++) if (tokens[m].k === 'id') words.push(tokens[m].t);
          if (!words.includes('self') && s < k) {
            const plain = tokens[s].k === 'id' && (!isId(s, 'mut') || tokens[s + 1]?.k === 'id') && colon >= 0 && words.length === (isId(s, 'mut') || isId(s, 'ref') ? 2 : 1);
            const name = plain ? words[words.length - 1] : undefined;
            const type = colon >= 0 ? spell(colon + 1, k) : undefined;
            out.push({ ...(name ? { name } : {}), ...(type ? { type } : {}), optional: false });
            const declared = name && colon >= 0 ? fixType(typePath(colon + 1, k)) : undefined;
            if (name && declared) scope.set(name, declared);
          }
        }
        start = k + 1;
      }
    }
    return out;
  };

  /** Whether `async` is among the modifiers written before the `fn` at `at`. */
  const isAsyncFn = (at: number): boolean => {
    for (let i = at - 1; i >= 0 && i >= at - 8; i--) {
      const tok = tokens[i];
      if (tok.k === 'id' && tok.t === 'async') return true;
      if (tok.k === 'p' && (tok.t === ';' || tok.t === '{' || tok.t === '}' || tok.t === ']')) return false;
    }
    return false;
  };

  /** Parse the `fn` whose keyword is at `at`; returns the index to resume from. */
  const parseFn = (at: number, container: string | undefined, nested: boolean): number => {
    if (tokens[at + 1]?.k !== 'id') return at + 1;
    const name = tokens[at + 1].t;
    let i = at + 2;
    if (isP(i, '<')) i = endOfAngles(i, N);
    if (!isP(i, '(')) return at + 2;
    const paramsClose = closeOf(i);
    const scope = new Map<string, string[]>();
    const params = readParams(i, paramsClose, scope);
    i = paramsClose + 1;
    const returnsFrom = i;
    // The return type and where clause, up to the body or the end of a bodyless declaration.
    while (i < N && !isP(i, '{') && !isP(i, ';')) {
      if (tokens[i].k === 'p' && (tokens[i].t === '(' || tokens[i].t === '[') && match[i] > i) i = match[i];
      i++;
    }
    if (i >= N || isP(i, ';')) return i + 1;
    const bodyClose = closeOf(i);
    const body: FunctionBodyFact = { sites: [], ...(container !== undefined ? { container } : nested ? { nested: true } : {}) };
    const returns = returnKind(returnsFrom, i, container);
    if (returns) body.returnsSelf = returns;
    const list = functionBodies.get(name) ?? [];
    list.push(body);
    functionBodies.set(name, list);
    const sigs = functionParams.get(name) ?? [];
    sigs.push(params);
    functionParams.set(name, sigs);
    if (isAsyncFn(at)) asyncFunctions.push(name);
    readBody(i, bodyClose, body, container, scope);
    return bodyClose + 1;
  };

  /** How a fn in an impl for `container` returns its own type: `-> Self`, `Result<Self, _>`, `Option<Self>`. */
  const returnKind = (from: number, to: number, container: string | undefined): FunctionBodyFact['returnsSelf'] => {
    if (container === undefined) return undefined;
    let a = -1;
    for (let k = from; k < to; k++) if (isP(k, '->')) { a = k + 1; break; }
    if (a < 0) return undefined;
    let end = to;
    for (let k = a; k < to; k++) if (isId(k, 'where')) { end = k; break; }
    const isSelf = (x: number, y: number): boolean => y === x + 1 && tokens[x].k === 'id' && (tokens[x].t === 'Self' || tokens[x].t === container);
    if (isSelf(a, end)) return 'plain';
    let k = a;
    while (k < end && (tokens[k].k === 'id' || isP(k, '::'))) k++;
    if (k === a || !isP(k, '<')) return undefined;
    const wrapper = tokens[k - 1].t;
    if (wrapper !== 'Result' && wrapper !== 'Option') return undefined;
    const close = endOfAngles(k, end);
    if (close !== end) return undefined;
    let e = k + 1;
    for (; e < close - 1; e++) {
      if (isP(e, '<')) { e = endOfAngles(e, close) - 1; continue; }
      if (isP(e, ',')) break;
    }
    return isSelf(k + 1, e) ? (wrapper === 'Result' ? 'result' : 'option') : undefined;
  };

  /** The type an `impl` header is for: `impl<T> Trait for Type<T> where …` and `impl Type`. */
  const parseImpl = (at: number, resume: (from: number, to: number, container: string | undefined) => void): number => {
    let i = at + 1;
    let open = -1;
    for (let k = i; k < N; k++) {
      if (isP(k, '{')) { open = k; break; }
      if (isP(k, ';')) break;
      if (tokens[k].k === 'p' && (tokens[k].t === '(' || tokens[k].t === '[') && match[k] > k) k = match[k];
    }
    if (open < 0) return at + 1;
    if (isP(i, '<')) i = endOfAngles(i, open);
    // The type is the one after a top-level `for`, else the first.
    let target = i;
    let angle = 0;
    for (let k = i; k < open; k++) {
      if (isP(k, '<')) angle++;
      else if (isP(k, '>')) angle--;
      else if (angle === 0 && isId(k, 'for')) { target = k + 1; break; }
      else if (angle === 0 && isId(k, 'where')) break;
    }
    let end = open;
    for (let k = target; k < open; k++) if (isId(k, 'where')) { end = k; break; }
    const container = typeHead(target, end);
    resume(open + 1, closeOf(open), container);
    return closeOf(open) + 1;
  };

  /** The fields of a `struct Name { field: Type, … }`. */
  const parseStruct = (at: number): number => {
    let i = at + 2;
    if (isP(i, '<')) i = endOfAngles(i, N);
    while (i < N && !isP(i, '{') && !isP(i, ';') && !isP(i, '(')) i++;
    if (!isP(i, '{')) return Math.max(at + 1, i);
    const close = closeOf(i);
    let start = i + 1;
    for (let k = i + 1; k <= close; k++) {
      if (k < close && tokens[k].k === 'p' && (tokens[k].t === '(' || tokens[k].t === '[' || tokens[k].t === '{') && match[k] > k) { k = match[k]; continue; }
      if (k < close && isP(k, '<')) { k = endOfAngles(k, close) - 1; continue; }
      if (k === close || isP(k, ',')) {
        let s = start;
        while (isP(s, '#') && isP(s + 1, '[')) s = closeOf(s + 1) + 1;
        if (isId(s, 'pub')) { s++; if (isP(s, '(')) s = closeOf(s) + 1; }
        if (tokens[s]?.k === 'id' && isP(s + 1, ':') && k > s + 2) addField(tokens[at + 1].t, tokens[s].t, typePath(s + 2, k));
        start = k + 1;
      }
    }
    return close + 1;
  };

  /** Items in `from..to`: functions, impl and trait blocks, structs, uses, modules. */
  const walkItems = (from: number, to: number, container: string | undefined): void => {
    let skipCfgTest = false;
    for (let i = from; i < to;) {
      const tok = tokens[i];
      if (tok.k === 'p' && tok.t === '#' && (isP(i + 1, '[') || (isP(i + 1, '!') && isP(i + 2, '[')))) {
        const open = isP(i + 1, '[') ? i + 1 : i + 2;
        const close = closeOf(open);
        // #[cfg(test)]: test-only code is not the program's calls.
        if (isId(open + 1, 'cfg') && isP(open + 2, '(') && isId(open + 3, 'test')) skipCfgTest = true;
        i = close + 1;
        continue;
      }
      if (tok.k !== 'id') { if (isP(i, ';') || isP(i, '}')) skipCfgTest = false; i++; continue; }
      switch (tok.t) {
        case 'fn':
          i = skipCfgTest ? skipItem(i) : parseFn(i, container, false);
          skipCfgTest = false;
          continue;
        case 'impl':
          if (skipCfgTest) { i = skipItem(i); skipCfgTest = false; continue; }
          i = parseImpl(i, walkItems);
          continue;
        case 'trait': {
          let open = -1;
          for (let k = i + 1; k < to; k++) { if (isP(k, '{')) { open = k; break; } if (isP(k, ';')) break; }
          if (open < 0 || tokens[i + 1]?.k !== 'id') { i++; continue; }
          if (!skipCfgTest) walkItems(open + 1, closeOf(open), tokens[i + 1].t);
          skipCfgTest = false;
          i = closeOf(open) + 1;
          continue;
        }
        case 'mod': {
          if (tokens[i + 1]?.k === 'id' && isP(i + 2, '{')) {
            const close = closeOf(i + 2);
            if (!skipCfgTest) { inlineModules++; walkItems(i + 3, close, undefined); inlineModules--; }
            skipCfgTest = false;
            i = close + 1;
            continue;
          }
          i++;
          continue;
        }
        case 'struct':
          if (tokens[i + 1]?.k === 'id') { i = parseStruct(i); continue; }
          i++;
          continue;
        case 'macro_rules':
          if (isP(i + 1, '!')) { i = skipItem(i); continue; }
          i++;
          continue;
        case 'use': {
          let end = i + 1;
          while (end < to && !isP(end, ';')) { if (isP(end, '{')) end = closeOf(end); end++; }
          readUse(i + 1, end);
          i = end + 1;
          continue;
        }
        default:
          i++;
      }
    }
  };

  /** Past the item that starts at `at`: its braced body, or its end at `;`. */
  const skipItem = (at: number): number => {
    for (let k = at; k < N; k++) {
      if (isP(k, '{')) return closeOf(k) + 1;
      if (isP(k, ';')) return k + 1;
      if (tokens[k].k === 'p' && (tokens[k].t === '(' || tokens[k].t === '[') && match[k] > k) k = match[k];
    }
    return N;
  };

  /** The call sites of one function body, with how each writing of a site runs. */
  const readBody = (open: number, close: number, body: FunctionBodyFact, container: string | undefined, params: Map<string, string[]>): void => {
    /** What each local name is, from where its statement ends: a later `let` shadows an earlier one, an unknown type clears it. */
    type Typed = { from: number; type: string[] | undefined; inferredBy?: ReceiverInference; fromField?: string };
    const scope = new Map<string, Typed[]>();
    for (const [name, type] of params) scope.set(name, [{ from: open, type }]);
    const localUses = new Map<string, ImportBindingFact>();
    const typeOfLocal = (name: string, at: number): Typed | undefined => {
      const list = scope.get(name);
      if (!list) return undefined;
      for (let k = list.length - 1; k >= 0; k--) if (list[k].from <= at) return list[k];
      return undefined;
    };
    /** The index of the `;` ending the statement that continues at `from`. */
    const endOfStatement = (from: number): number => {
      for (let m = from; m < close; m++) {
        if (tokens[m].k === 'p' && (tokens[m].t === '(' || tokens[m].t === '[' || tokens[m].t === '{') && match[m] > m) { m = match[m]; continue; }
        if (isP(m, ';')) return m;
      }
      return close;
    };
    /** The type a `let` initializer settles: `Type { … }`, `Type::new(…)`, `Type::default()`, `Type::f(…)` — and nothing else. */
    const inferred = (a: number, end: number): Omit<Typed, 'from'> | undefined => {
      // `self.field.clone()`, `Arc::clone(&self.field)`, `Rc::clone(&self.field)`: the field's type, read once the structs are.
      if (container !== undefined) {
        if (isId(a, 'self') && isP(a + 1, '.') && tokens[a + 2]?.k === 'id' && isP(a + 3, '.') && isId(a + 4, 'clone') && isP(a + 5, '(') && isP(a + 6, ')') && a + 7 === end) {
          return { type: undefined, fromField: tokens[a + 2].t };
        }
        if ((isId(a, 'Arc') || isId(a, 'Rc')) && isP(a + 1, '::') && isId(a + 2, 'clone') && isP(a + 3, '(') && isP(a + 4, '&') && isId(a + 5, 'self') && isP(a + 6, '.')
          && tokens[a + 7]?.k === 'id' && isP(a + 8, ')') && a + 9 === end) {
          return { type: undefined, fromField: tokens[a + 7].t };
        }
      }
      const path: string[] = [];
      let k = a;
      while (k < end && tokens[k].k === 'id') {
        path.push(tokens[k].t);
        if (isP(k + 1, '::') && tokens[k + 2]?.k === 'id') k += 2; else { k++; break; }
      }
      if (path.length === 0) return undefined;
      const selfFixed = (p: string[]): string[] | undefined => fixType(p[0] === 'Self' ? (container !== undefined ? [container, ...p.slice(1)] : undefined) : p);
      if (isP(k, '{')) {
        if (!/^[A-Z]/.test(path[path.length - 1]) || closeOf(k) + 1 !== end) return undefined;
        const type = selfFixed(path);
        return type ? { type } : undefined;
      }
      if (isP(k, '(') && path.length >= 2) {
        const fn = path[path.length - 1];
        const named = path.slice(0, -1);
        if (!/^[a-z_]/.test(fn) || !/^[A-Z]/.test(named[named.length - 1])) return undefined;
        let e = closeOf(k) + 1;
        let unwrap = false;
        if (isP(e, '.') && isId(e + 1, 'await')) e += 2;
        if (isP(e, '?')) { unwrap = true; e++; }
        if (e !== end) return undefined;
        const type = selfFixed(named);
        if (!type) return undefined;
        return fn === 'new' || fn === 'default' ? { type } : { type, inferredBy: { fn, unwrap } };
      }
      return undefined;
    };

    const writings = new Map<CallSiteFact, { awaited: boolean; neutral: boolean; guarded: boolean; macro?: boolean }[]>();
    const byKey = new Map<string, CallSiteFact>();

    // Ranges wrapped by catch_unwind: `catch_unwind(…)`, and `AssertUnwindSafe(…).catch_unwind()`.
    const caught: Array<[number, number]> = [];
    for (let i = open + 1; i < close; i++) {
      if (isId(i, 'catch_unwind') && isP(i + 1, '(')) caught.push([i + 1, closeOf(i + 1)]);
      else if (isId(i, 'AssertUnwindSafe') && isP(i + 1, '(')) {
        const after = closeOf(i + 1);
        if (isP(after + 1, '.') && isId(after + 2, 'catch_unwind')) caught.push([i + 1, after]);
      }
    }

    // Futures bound to a name that the body awaits by that name: `let f = call(); … f.await`.
    const awaitedNames = new Set<string>();
    for (let i = open + 1; i + 2 < close; i++) if (tokens[i].k === 'id' && isP(i + 1, '.') && isId(i + 2, 'await')) awaitedNames.add(tokens[i].t);

    const macros: Array<[number, number]> = [];
    const record = (site: CallSiteFact, writing: { awaited: boolean; neutral: boolean; guarded: boolean; macro?: boolean }): void => {
      const key = JSON.stringify(site);
      let kept = byKey.get(key);
      if (!kept) { kept = site; byKey.set(key, kept); body.sites.push(kept); }
      const list = writings.get(kept) ?? [];
      list.push(writing);
      writings.set(kept, list);
    };

    for (let i = open + 1; i < close; i++) {
      const tok = tokens[i];
      if (tok.k === 'p' && tok.t === '#' && (isP(i + 1, '[') || (isP(i + 1, '!') && isP(i + 2, '[')))) {
        i = closeOf(isP(i + 1, '[') ? i + 1 : i + 2);
        continue;
      }
      if (tok.k !== 'id') continue;
      // A nested item: its own body, never the outer function's.
      if (tok.t === 'fn' && tokens[i + 1]?.k === 'id') { i = parseFn(i, undefined, true) - 1; continue; }
      if (tok.t === 'impl') {
        const next = parseImpl(i, walkItems);
        if (next > i + 1) { i = next - 1; continue; }
      }
      // A macro's arguments are read for presence only: the calls are recorded, never with a manner.
      if (isP(i + 1, '!') && (isP(i + 2, '(') || isP(i + 2, '[') || isP(i + 2, '{'))) { macros.push([i + 2, closeOf(i + 2)]); continue; }
      // `let [mut] name: Type`: the declared type of a local, read as a parameter's is.
      if (tok.t === 'let' && !tok.raw) {
        const n = isId(i + 1, 'mut') ? i + 2 : i + 1;
        if (tokens[n]?.k === 'id' && (isP(n + 1, ':') || isP(n + 1, '=') || isP(n + 1, ';'))) {
          const stmtEnd = endOfStatement(n + 1);
          let entry: Omit<Typed, 'from'> = { type: undefined };
          if (isP(n + 1, ':')) {
            let e = n + 2;
            while (e < stmtEnd && !isP(e, '=')) {
              if (isP(e, '<')) { e = endOfAngles(e, close); continue; }
              if (tokens[e].k === 'p' && (tokens[e].t === '(' || tokens[e].t === '[') && match[e] > e) e = match[e];
              e++;
            }
            const declared = fixType(typePath(n + 2, e));
            const selfFixed = declared?.[0] === 'Self' ? (container !== undefined ? [container, ...declared.slice(1)] : undefined) : declared;
            entry = { type: selfFixed };
          } else if (isP(n + 1, '=')) {
            entry = inferred(n + 2, stmtEnd) ?? { type: undefined };
          }
          const list = scope.get(tokens[n].t) ?? [];
          list.push({ from: stmtEnd, ...entry });
          scope.set(tokens[n].t, list);
        }
      }
      // A `use` written in the body binds within this function only.
      if (tok.t === 'use' && !tok.raw && (i === open + 1 || isP(i - 1, ';') || isP(i - 1, '{') || isP(i - 1, '}') || isP(i - 1, ']'))) {
        let end = i + 1;
        while (end < close && !isP(end, ';')) { if (isP(end, '{')) end = closeOf(end); end++; }
        readUse(i + 1, end, localUses);
        i = end;
        continue;
      }
      if (NOT_A_CALL.has(tok.t) && !tok.raw) continue;
      // The open paren of the call: directly after the name, or after a turbofish.
      let p = i + 1;
      if (isP(p, '::') && isP(p + 1, '<')) p = endOfAngles(p + 1, close);
      if (!isP(p, '(')) continue;
      if (tokens[i - 1] && tokens[i - 1].k === 'id' && DEFINES.has(tokens[i - 1].t)) continue;
      const name = tok.t;

      // The receiver, read backward from the name.
      let site: CallSiteFact;
      let start = i;
      let j = i - 1;
      if (isP(j, '.')) {
        const chain: string[] = [];
        while (isP(j, '.') && tokens[j - 1]?.k === 'id' && tokens[j - 1].t !== 'await' && !isP(j - 2, '::') && !isP(j - 2, '?')) {
          chain.unshift(tokens[j - 1].t);
          start = j - 1;
          j -= 2;
        }
        if (isP(j, '.') || chain.length === 0) {
          site = { name, member: true };
        } else if (chain[0] === 'self' && container !== undefined) {
          site = chain.length === 1 ? { name, member: true, enclosingClass: container }
            : chain.length === 2 ? { name, member: true, field: chain[1] }
              : { name, member: true, receiverPath: ['this', ...chain.slice(1)] };
          if (chain.length === 2) deferredFields.push({ site, container, field: chain[1] });
        } else if (chain.length === 1) {
          site = { name, member: true, via: chain[0] };
          const typed = typeOfLocal(chain[0], i);
          if (typed?.fromField && container !== undefined) deferredFields.push({ site, container, field: typed.fromField });
          if (typed?.type) {
            site.receiverType = typed.type;
            if (typed.inferredBy) site.inferredBy = typed.inferredBy;
          }
        } else {
          site = { name, member: true, receiverPath: chain };
        }
      } else if (isP(j, '::')) {
        const path: string[] = [];
        let unresolved = false;
        while (isP(j, '::')) {
          let k = j - 1;
          if (isP(k, '>')) {
            // `Vec::<u8>::new` — the turbofish between two segments; `<A as B>::f` — a qualified path.
            let depth = 0;
            let m = k;
            for (; m >= 0; m--) { if (isP(m, '>')) depth++; else if (isP(m, '<')) { depth--; if (depth === 0) break; } }
            if (m > 0 && isP(m - 1, '::')) { k = m - 2; } else { unresolved = true; start = m >= 0 ? m : k; break; }
          }
          if (tokens[k]?.k !== 'id') { unresolved = true; break; }
          path.unshift(tokens[k].t);
          start = k;
          j = k - 1;
        }
        const head = path[path.length - 1];
        if (unresolved || head === undefined) site = { name, member: false };
        else if (head === 'Self' && container !== undefined) site = { name, member: true, enclosingClass: container };
        else if (/^[A-Z]/.test(head)) {
          site = { name, member: true, via: head };
          const written = path.length > 1 && path[0] !== 'Self' ? fixType(path) : undefined;
          if (written) site.receiverType = written;
        } else {
          site = { name, member: false };
          const written = inlineModules === 0 ? path : undefined;
          if (written) site.modulePath = written;
        }
      } else {
        site = { name, member: false };
      }

      // A call written in a macro's arguments: present, with no manner either way.
      if (macros.some(([a, b]) => i > a && i < b)) { record(site, { awaited: false, neutral: true, guarded: false, macro: true }); continue; }
      // How this writing runs.
      const after = closeOf(p);
      let end = after;
      let awaited = false;
      if (isP(end + 1, '.') && isId(end + 2, 'await')) { awaited = true; end += 2; }
      else if (isDirectArgumentOfAwaited(start, after, open)) awaited = true;
      let guarded = caught.some(([a, b]) => i > a && i < b);
      let neutral = false;
      if (!guarded) {
        if (isP(end + 1, '.') && tokens[end + 2]?.k === 'id' && HANDLERS.has(tokens[end + 2].t) && isP(end + 3, '(')) guarded = true;
        else if (!isP(end + 1, '?')) guarded = isScrutinee(start, end, open);
      }
      if (!awaited) {
        // `let fut = call(…); … fut.await` — the future is awaited by name, not here.
        let s = start - 1;
        while (isP(s, '&') || isP(s, '*')) s--;
        if (isP(s, '=') && isP(end + 1, ';')) {
          let bound: string | undefined;
          for (let m = s - 1; m > open && m > s - 14; m--) {
            if (isId(m, 'let')) { bound = isId(m + 1, 'mut') ? tokens[m + 2]?.t : tokens[m + 1]?.t; break; }
            if (isP(m, ';') || isP(m, '{') || isP(m, '}')) break;
          }
          if (bound !== undefined && awaitedNames.has(bound)) neutral = true;
        }
      }
      record(site, { awaited, neutral, guarded });
    }

    if (localUses.size > 0) body.importBindings = Object.fromEntries(localUses);
    for (const [site, list] of writings) {
      const have = list.filter(w => w.awaited).length;
      const neutrals = list.filter(w => w.neutral).length;
      let awaited = shareOf(have, list.length);
      if (!awaited && neutrals > 0) awaited = 'some';
      const macroWritings = list.filter(w => w.macro).length;
      let guarded = shareOf(list.filter(w => w.guarded).length, list.length);
      if (macroWritings > 0 && guarded !== 'some') guarded = 'some';
      if (awaited) site.awaited = awaited;
      if (guarded) site.guarded = guarded;
    }
  };

  /**
   * Whether the call written from `start` to `end` is the scrutinee of a
   * `match`, `if let`, `while let` or `let … else`: its own result is what the
   * construct inspects.
   */
  function isScrutinee(start: number, end: number, bodyOpen: number): boolean {
    let s = start - 1;
    while (isP(s, '&') || isP(s, '*') || isId(s, 'mut')) s--;
    const next = end + 1;
    if (isId(s, 'match')) return isP(next, '{');
    if (!isP(s, '=')) return false;
    // Back to where the statement begins, over balanced groups.
    let k = s - 1;
    while (k > bodyOpen) {
      if (isP(k, ')') || isP(k, ']') || isP(k, '}')) {
        if (isP(k, '}')) break;
        k = match[k] >= 0 ? match[k] - 1 : k - 1;
        continue;
      }
      if (isP(k, ';') || isP(k, '{')) break;
      k--;
    }
    let head = k + 1;
    if (isId(head, 'else')) head++;
    if ((isId(head, 'if') || isId(head, 'while')) && isId(head + 1, 'let')) return isP(next, '{');
    if (isId(head, 'let')) return isId(next, 'else') && isP(next + 1, '{');
    return false;
  }

  /**
   * Whether the call written from `start` to its closing paren `after` is a DIRECT
   * argument of a call that `.await` follows — `caught(x.f()).await`,
   * `timeout(d, x.f()).await`: the future is handed to a wrapper that is waited for.
   * Only the argument itself counts: not one nested deeper, not a closure body.
   */
  function isDirectArgumentOfAwaited(start: number, after: number, bodyOpen: number): boolean {
    if (!(isP(start - 1, '(') || isP(start - 1, ','))) return false;
    if (!(isP(after + 1, ',') || isP(after + 1, ')'))) return false;
    for (let j = start - 1; j > bodyOpen; j--) {
      if (tokens[j].k === 'p' && (tokens[j].t === ')' || tokens[j].t === ']' || tokens[j].t === '}')) {
        if (match[j] < 0) return false;
        j = match[j];
        continue;
      }
      if (isP(j, '(')) {
        const named = tokens[j - 1]?.k === 'id' && !NOT_A_CALL.has(tokens[j - 1].t);
        return named && isP(match[j] + 1, '.') && isId(match[j] + 2, 'await');
      }
      if (isP(j, '[') || isP(j, '{') || isP(j, ';')) return false;
    }
    return false;
  }

  walkItems(0, N, undefined);

  // `self.field.f()`: the type the field has in the struct the method is implemented for, and in no other.
  for (const { site, container, field } of deferredFields) {
    const declared = structFields.get(container)?.get(field);
    if (declared) site.receiverType = declared;
  }

  const bodiesByName = Object.fromEntries(functionBodies);
  return {
    functionParams: Object.fromEntries(functionParams),
    asyncFunctions,
    functionBodies: bodiesByName,
    functionCallSites: unionCallSites(bodiesByName),
    importBindings: Object.fromEntries(importBindings),
    imports: [...imports],
    reads: RUST_READS,
  };
}
