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

/** A name's words: split at `_`, `-` and case changes (an acronym stays one word). */
export function nameWords(name: string): string[] {
  return name
    .split(/[_-]+/)
    .flatMap((chunk) => chunk.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+|[0-9]+/g) ?? [])
    .filter((w) => w.length > 0);
}

/** Render a plain identifier in a convention, keeping a leading underscore. */
function render(name: string, convention: 'snake_case' | 'PascalCase' | 'camelCase'): string {
  const lead = /^_+/.exec(name)?.[0] ?? '';
  const words = nameWords(name.slice(lead.length));
  if (words.length === 0) return name;
  const upperFirst = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
  if (convention === 'snake_case') return lead + words.map((w) => w.toLowerCase()).join('_');
  if (convention === 'PascalCase') return lead + words.map(upperFirst).join('');
  return lead + words[0].toLowerCase() + words.slice(1).map(upperFirst).join('');
}

/**
 * naming_rule_config.methodCodeName — the ONE name a contract method is
 * rendered as in code written in this language: its symbol when set, else its
 * stored name, either one's words joined in the language's convention
 * (snake_case for rust, python, ruby, c and elixir; PascalCase for csharp, c#
 * and go; camelCase for any other language or none). A symbol that is not a
 * plain identifier (a CLI command, a qualified `<exportedVia>.<symbol>`) is
 * returned as written. Pure.
 */
export function methodCodeName(name: string, symbol?: string, language?: string): string {
  const source = symbol ?? name;
  if (!PLAIN_IDENTIFIER.test(source)) return source;
  return render(source, conventionOf(language));
}

/**
 * naming_rule_config.methodCodeNames — every name a contract method may carry
 * in code written in this language, the rendered one first: with a symbol, the
 * symbol rendered and as written (a symbol that is no plain identifier: as
 * written only); else the name rendered and the name as the spec stores it.
 * One entry when the two are equal. Pure.
 */
export function methodCodeNames(name: string, symbol?: string, language?: string): string[] {
  const written = symbol ?? name;
  const rendered = methodCodeName(name, symbol, language);
  return rendered === written ? [written] : [rendered, written];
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
 * drafts included, except the ones `skip` names — by default every method of
 * a contract that implements another project's extension point (an
 * `alias::name` entry), whose producer names those methods.
 */
export function ownContractMethodNames(
  contracts: readonly VotingContract[],
  skip: (contract: VotingContract, method: string) => boolean = (contract) => implementsEntries(contract).some((e) => e.includes('::')),
): string[] {
  const names: string[] = [];
  for (const contract of contracts) {
    if (contract.id.includes('::')) continue;
    for (const m of contract.methods ?? []) if (typeof m?.name === 'string' && !skip(contract, m.name)) names.push(m.name);
  }
  return names;
}

/** A contract's `implements` entries as a list. */
function implementsEntries(contract: VotingContract): readonly string[] {
  const value = contract.implements;
  return Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
}
