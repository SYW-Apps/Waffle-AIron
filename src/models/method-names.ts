import { languageOfSourcePath } from './code-model.js';

// ---------------------------------------------------------------------------
// Neutral contract method names. A contract stores one name per method in the
// project's own casing; the code that realizes it spells that name in its
// language's convention. methodCodeName is the one spelling a brief asks for,
// methodCodeNames every spelling a lookup in code accepts.
// ---------------------------------------------------------------------------

/** The method-name convention each language's code follows, by lowercased language key. */
const LANGUAGE_CONVENTION: Readonly<Record<string, 'snake_case' | 'PascalCase'>> = {
  rust: 'snake_case',
  python: 'snake_case',
  ruby: 'snake_case',
  c: 'snake_case',
  elixir: 'snake_case',
  csharp: 'PascalCase',
  'c#': 'PascalCase',
  go: 'PascalCase',
};

/** Short spellings of a language name, read as the key above. */
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  rs: 'rust', py: 'python', rb: 'ruby', cs: 'csharp', dotnet: 'csharp', golang: 'go', ex: 'elixir',
};

/** A plain identifier: what a rendering may respell. Anything else is kept as written. */
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The convention a language's code spells method names in; camelCase for any other language or none. */
function conventionOf(language: string | undefined): 'snake_case' | 'PascalCase' | 'camelCase' {
  const key = language?.trim().toLowerCase();
  if (!key) return 'camelCase';
  const resolved = Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, key) ? LANGUAGE_ALIASES[key] : key;
  return Object.prototype.hasOwnProperty.call(LANGUAGE_CONVENTION, resolved) ? LANGUAGE_CONVENTION[resolved] : 'camelCase';
}

const isUpper = (c: string): boolean => c >= 'A' && c <= 'Z';
const isLowerOrDigit = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');

/**
 * One chunk's words, in one linear scan (no backtracking regex, so a long run
 * of capitals costs linear time): a run of capitals not followed by a
 * lowercase letter is one word with its trailing digits (SHA256, V7); before a
 * lowercase letter the run's last capital starts the next word (HTTPServer is
 * HTTP + Server); a lowercase or digit run is a word, with one capital before it.
 */
function chunkWords(chunk: string): string[] {
  const words: string[] = [];
  const n = chunk.length;
  let i = 0;
  while (i < n) {
    const c = chunk[i];
    if (isUpper(c)) {
      let j = i;
      while (j < n && isUpper(chunk[j])) j++;
      const beforeLower = j < n && chunk[j] >= 'a' && chunk[j] <= 'z';
      if (beforeLower && j - i > 1) {
        words.push(chunk.slice(i, j - 1));
        i = j - 1;
        continue;
      }
      let m = j;
      if (beforeLower) while (m < n && isLowerOrDigit(chunk[m])) m++;
      else while (m < n && chunk[m] >= '0' && chunk[m] <= '9') m++;
      words.push(chunk.slice(i, m));
      i = m;
      continue;
    }
    if (isLowerOrDigit(c)) {
      let m = i;
      while (m < n && isLowerOrDigit(chunk[m])) m++;
      words.push(chunk.slice(i, m));
      i = m;
      continue;
    }
    i++;
  }
  return words;
}

/**
 * A name's words: split at `_`, `-` and case changes. An acronym stays one
 * word, and digits stay with the word before them, a capital's included
 * (toV7 is to + V7, SHA256Hex is SHA256 + Hex), so a rendering round-trips
 * (to_v7 and toV7 are one name).
 */
export function nameWords(name: string): string[] {
  return name
    .split(/[_-]+/)
    .flatMap(chunkWords)
    .filter((w) => w.length > 0);
}

/**
 * Render a plain identifier in a convention. Leading and trailing underscores
 * are kept as written (`_private`, `class_`, `__call__`), so an escape a name
 * carries survives the rendering and its reserved-word check; a run of
 * separators inside the name is kept in snake_case (`a__b`) and is a word
 * break in the other two.
 */
function render(name: string, convention: 'snake_case' | 'PascalCase' | 'camelCase'): string {
  const key = `${convention} ${name}`;
  let rendered = renderings.get(key);
  if (rendered === undefined) {
    rendered = renderOnce(name, convention);
    if (renderings.size >= RENDERINGS_MAX) renderings.clear();
    renderings.set(key, rendered);
  }
  return rendered;
}

/** The renderings made, by convention and name: a gate renders the same few thousand names many times over. */
const renderings = new Map<string, string>();
/** Past this many they are forgotten together; forgetting only costs rendering again. */
const RENDERINGS_MAX = 50_000;

/** One rendering, made anew. */
function renderOnce(name: string, convention: 'snake_case' | 'PascalCase' | 'camelCase'): string {
  let leadEnd = 0;
  while (leadEnd < name.length && name[leadEnd] === '_') leadEnd++;
  let trailStart = name.length;
  while (trailStart > leadEnd && name[trailStart - 1] === '_') trailStart--;
  const lead = name.slice(0, leadEnd);
  const trail = name.slice(trailStart);
  const inner = name.slice(lead.length, name.length - trail.length);
  const parts = inner.split(/([_-]+)/);
  const chunks = parts.filter((_, i) => i % 2 === 0).map((chunk) => nameWords(chunk));
  const words = chunks.flat();
  if (words.length === 0) return name;
  const upperFirst = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
  if (convention === 'snake_case') {
    let out = '';
    chunks.forEach((chunk, i) => {
      if (i > 0 && chunk.length > 0 && out.length > 0) out += parts[2 * i - 1].replace(/-/g, '_');
      out += chunk.map((w) => w.toLowerCase()).join('_');
    });
    return lead + out + trail;
  }
  if (convention === 'PascalCase') return lead + words.map(upperFirst).join('') + trail;
  return lead + words[0].toLowerCase() + words.slice(1).map(upperFirst).join('') + trail;
}

/**
 * naming_rule_config.methodCodeName — the ONE name a contract method is
 * rendered as in code written in this language: its symbol when set, else its
 * stored name, either one's words joined in the language's convention
 * (snake_case for rust, python, ruby, c and elixir; PascalCase for csharp, c#
 * and go; camelCase for any other language or none). A symbol that is not a
 * plain identifier (a CLI command, a qualified `<exportedVia>.<symbol>`) is
 * returned as written. What reserved words are judged against; a brief, which
 * knows the contract, writes the first entry of methodCodeNames with the
 * contract's siblings instead. Pure.
 */
export function methodCodeName(name: string, symbol?: string, language?: string): string {
  const source = symbol ?? name;
  if (!PLAIN_IDENTIFIER.test(source)) return source;
  return render(source, conventionOf(language));
}

/** Whether a language's code is Go, where a name's first letter only says whether it is exported. */
function isGo(language: string | undefined): boolean {
  const key = language?.trim().toLowerCase();
  return key === 'go' || key === 'golang';
}

/** Entries in order, each once. */
function unique(entries: readonly string[]): string[] {
  return entries.filter((e, i) => entries.indexOf(e) === i);
}

/**
 * A stored name's full entries, the ones a method has with no symbol: the name
 * rendered in the language's convention, the name as written and, in Go, its
 * camelCase rendering — each once, in that order.
 */
function nameEntries(name: string, language: string | undefined): string[] {
  const entries = [methodCodeName(name, undefined, language), name];
  if (isGo(language) && PLAIN_IDENTIFIER.test(name)) entries.push(render(name, 'camelCase'));
  return unique(entries);
}

/** A symbol's entries: rendered and as written; a symbol that is no plain identifier, as written only. */
function symbolEntries(name: string, symbol: string, language: string | undefined): string[] {
  return unique([methodCodeName(name, symbol, language), symbol]);
}

/**
 * The renderings a sibling name produces in a language: its convention's
 * rendering and, in Go, its camelCase rendering. A name that is no plain
 * identifier renders as itself only.
 */
function renderingsOf(name: string, language: string | undefined): string[] {
  if (!PLAIN_IDENTIFIER.test(name)) return [];
  const out = [methodCodeName(name, undefined, language)];
  if (isGo(language)) out.push(render(name, 'camelCase'));
  return out;
}

/**
 * naming_rule_config.methodCodeNames — every name a contract method may carry
 * in code written in this language, the rendered one first: with a symbol, the
 * symbol rendered and as written (a symbol that is no plain identifier: as
 * written only); else the name rendered, the name as the spec stores it and,
 * in Go, its camelCase rendering. Each entry once. When one file declares
 * several of them, the first in this order is the method.
 *
 * `siblingNames` — the stored names and symbols of the contract's (or type's)
 * other methods — decide clashes: the method's own stored name as written is
 * never dropped; any other entry equal to a sibling as written, or to a
 * sibling's rendering in this language, is dropped (a rendering two methods
 * both produce, neither storing it as written, binds neither). When an entry of
 * the method's own symbol is dropped, the symbol goes whole and the method
 * falls back to its stored name's full entries, the same rules applied again —
 * so the list is never empty. Pure.
 */
export function methodCodeNames(name: string, symbol?: string, language?: string, siblingNames?: Iterable<string>): string[] {
  const entries = symbol !== undefined ? symbolEntries(name, symbol, language) : nameEntries(name, language);
  const siblings = siblingNames ? [...siblingNames] : [];
  if (siblings.length === 0) return entries;
  const written = new Set(siblings);
  const rendered = new Set(siblings.flatMap((s) => renderingsOf(s, language)));
  const kept = (entry: string): boolean => entry === name || (!written.has(entry) && !rendered.has(entry));
  if (symbol !== undefined) {
    if (entries.every(kept)) return entries;
    return nameEntries(name, language).filter(kept);
  }
  return entries.filter(kept);
}

/** Where a sibling set is read: the implementation's (or type's) own file, and the language a name renders in. */
export interface SiblingScope {
  /** The file a method naming no sourcePath of its own is looked up in: its implementation's, or its type's. */
  defaultFile?: string;
  /** The language names render in when the method's file names none by its extension. */
  language?: string;
  /**
   * The language a file's names render in, when the caller reads it as its
   * lookups do (the code model's reading, else the extension's, else the
   * target language); by default the extension's, else `language`.
   */
  languageOf?: (file: string | undefined) => string | undefined;
}

/** A project-relative path as a comparable key. */
function fileKey(file: string | undefined): string | undefined {
  return file?.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Every method's sibling set of one contract (or type) read in one realization: siblingIndex. */
export interface SiblingIndex {
  /** The sibling set of one method (empty for a name the contract does not hold). */
  of(method: string): Set<string>;
}

/**
 * The sibling sets of every method of one contract (or type) in one
 * realization, built once: a name-to-row map, the methods grouped by file,
 * and, per language, the holders of each spelling — stored names and symbols,
 * as written and rendered — so whether a sibling's symbol is safe is a lookup.
 * Each method's set is the one siblingNamesOf describes, computed on first ask
 * and kept.
 */
export function siblingIndex(
  contractMethods: readonly { name: string }[] | undefined,
  declared?: readonly { name: string; symbol?: string; sourcePath?: string }[],
  scope: SiblingScope = {},
): SiblingIndex {
  const rows = new Map<string, { name: string; symbol?: string; sourcePath?: string }>();
  for (const m of declared ?? []) if (m && typeof m.name === 'string' && !rows.has(m.name)) rows.set(m.name, m);
  const names = contractMethods
    ? contractMethods.map((m) => m?.name).filter((n): n is string => typeof n === 'string')
    : [...rows.keys()];
  const symbolOf = (name: string): string | undefined => rows.get(name)?.symbol;
  const fileOf = (name: string): string | undefined => fileKey(rows.get(name)?.sourcePath || scope.defaultFile);
  const byFile = new Map<string | undefined, string[]>();
  for (const n of names) {
    const f = fileOf(n);
    const list = byFile.get(f);
    if (list) list.push(n); else byFile.set(f, [n]);
  }
  /** Per language: who holds each spelling, as a stored name or as a symbol, written and rendered. */
  interface Holders { nameWritten: Map<string, string[]>; nameRendered: Map<string, string[]>; symWritten: Map<string, string[]>; symRendered: Map<string, string[]>; render(text: string): string }
  const holdersByLanguage = new Map<string | undefined, Holders>();
  const holdersFor = (language: string | undefined): Holders => {
    let h = holdersByLanguage.get(language);
    if (h) return h;
    const render = (text: string): string => methodCodeName(text, undefined, language);
    const push = (map: Map<string, string[]>, key: string, who: string): void => {
      const list = map.get(key);
      if (list) list.push(who); else map.set(key, [who]);
    };
    h = { nameWritten: new Map(), nameRendered: new Map(), symWritten: new Map(), symRendered: new Map(), render };
    for (const n of names) {
      push(h.nameWritten, n, n);
      push(h.nameRendered, render(n), n);
      const sym = symbolOf(n);
      if (sym !== undefined) { push(h.symWritten, sym, n); push(h.symRendered, render(sym), n); }
    }
    holdersByLanguage.set(language, h);
    return h;
  };
  const sets = new Map<string, Set<string>>();
  return {
    of(method: string): Set<string> {
      const known = sets.get(method);
      if (known) return known;
      const out = new Set<string>();
      sets.set(method, out);
      const ownFile = fileOf(method);
      const ownSymbol = symbolOf(method);
      const language = scope.languageOf ? scope.languageOf(ownFile) : languageOfSourcePath(ownFile ?? '') ?? scope.language;
      let holders: Holders | undefined;
      // Whether a sibling's symbol is safe: no method but that sibling holds
      // it, as a stored name or a symbol, as written or rendered — the judged
      // method's own symbol equal to it as written being a share, which never counts.
      const safe = (sibling: string, symbol: string): boolean => {
        holders ??= holdersFor(language);
        const r = holders.render(symbol);
        const others = (list: string[] | undefined): string[] => (list ?? []).filter((n) => n !== sibling);
        if (others(holders.nameWritten.get(symbol)).length > 0 || others(holders.nameRendered.get(r)).length > 0) return false;
        const share = (n: string): boolean => n === method && ownSymbol === symbol;
        return [...others(holders.symWritten.get(symbol)), ...others(holders.symRendered.get(r))].every(share);
      };
      for (const sibling of byFile.get(ownFile) ?? []) {
        if (sibling === method) continue;
        const symbol = symbolOf(sibling);
        if (symbol === undefined) { out.add(sibling); continue; }
        if (symbol !== ownSymbol) out.add(symbol);
        if (!safe(sibling, symbol)) out.add(sibling);
      }
      return out;
    },
  };
}

/**
 * The siblings of one method for naming_rule_config.methodCodeNames — the one
 * rule every caller builds the set by. Only siblings looked up in the same
 * file count: the contract's (or type's) other methods whose file (their own
 * sourcePath in `declared`, else `scope.defaultFile`) is this method's file.
 * Each contributes its symbol as written, and its stored name — always when it
 * has no symbol, and when it has one unless that symbol is safe: no other
 * method of the contract holds a stored name or a symbol equal to it, as
 * written or rendered in this language (raw names, no fixpoint), so a name in
 * doubt stays in and this method yields. A sibling symbol equal to this
 * method's own symbol as written is a share, not a clash: it is left out, and
 * the judged method's equal symbol does not make it unsafe (every rule's
 * `check` behind its own exportedVia, one runProduce realizing two verbs).
 * Empty when the contract names no other method. A caller asking for several
 * methods of one realization builds one siblingIndex instead.
 */
export function siblingNamesOf(
  method: string,
  contractMethods: readonly { name: string }[] | undefined,
  declared?: readonly { name: string; symbol?: string; sourcePath?: string }[],
  scope: SiblingScope = {},
): Set<string> {
  return siblingIndex(contractMethods, declared, scope).of(method);
}

/**
 * The language a source file is read as for its method names: the code
 * model's reading of it, else its extension's. Undefined when neither knows.
 */
export function codeLanguageOf(
  code: { factsAt(path: string): { language?: string } | undefined } | undefined,
  file: string | undefined,
  fallback?: string,
): string | undefined {
  if (!file) return fallback;
  const read = code?.factsAt(file)?.language;
  if (read) return read;
  return languageOfSourcePath(file) ?? fallback;
}

/**
 * The one of a method's code names a file holds: the first among its
 * declarations, else the first among its other anchors, else the first name
 * (the rendered one).
 */
export function codeNameIn(names: readonly string[], declared: ReadonlySet<string>, anchored?: ReadonlySet<string>): string {
  return names.find((n) => declared.has(n)) ?? (anchored ? names.find((n) => anchored.has(n)) : undefined) ?? names[0];
}

/** A contract as the method-casing vote reads it. */
export interface VotingContract {
  id: string;
  component?: string;
  methods?: readonly { name: string }[];
  implements?: string | readonly string[];
}

/**
 * The bound project's OWN contract method names, as the method-casing vote
 * (naming_rule_config.methodCasingFor) reads them outside a validation run:
 * every method of a contract the project itself holds (an id without `::`),
 * drafts included, except the ones `skip` names: the methods an `alias::name`
 * extension-point entry declares, per method (the caller reads them, so no
 * caller can fall back to exempting a whole contract).
 */
export function ownContractMethodNames(
  contracts: readonly VotingContract[],
  skip: (contract: VotingContract, method: string) => boolean,
): string[] {
  const names: string[] = [];
  for (const contract of contracts) {
    if (contract.id.includes('::')) continue;
    for (const m of contract.methods ?? []) if (typeof m?.name === 'string' && !skip(contract, m.name)) names.push(m.name);
  }
  return names;
}

/**
 * The method names a project's own types hold — voters of
 * naming_rule_config.methodCasingFor beside its contracts' methods. A type of
 * another project (an `alias::` id) never votes; `skip` leaves out the names a
 * write is introducing.
 */
export function ownTypeMethodNames(
  types: readonly { id: string; methods?: readonly { name?: unknown }[] }[],
  skip: (typeId: string, method: string) => boolean = () => false,
): string[] {
  const names: string[] = [];
  for (const type of types) {
    if (type.id.includes('::')) continue;
    for (const m of type.methods ?? []) if (typeof m?.name === 'string' && !skip(type.id, m.name)) names.push(m.name);
  }
  return names;
}

/**
 * The voters naming_rule_config.methodCasingFor is given when a write
 * introduces names: the project's other method names (`others`, the stored
 * ones a write keeps), and the names being written (`writing`: new names and
 * names a write renames to) only when those others hold no multi-word name —
 * a name never votes for itself, except to decide a project that has no
 * casing yet (a new Rust project's first snake_case contract is accepted).
 */
export function castingVoters(others: readonly string[], writing: readonly string[]): string[] {
  return others.some((n) => nameWords(n).length > 1) ? [...others] : [...others, ...writing];
}
