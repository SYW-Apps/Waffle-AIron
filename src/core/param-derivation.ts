// ---------------------------------------------------------------------------
// core_orchestrator.deriveParams — structured params from prose signatures.
//
// A contract method that carries only a prose signature (no params, no
// signatureFrom) states its param list in text. This module reads that list
// under the type grammar and, on request, writes it as structured params
// through the ordinary spec writer. A method is adopted whole or not at all.
// The prose `-> R` part is never read: `returns` stays as stored.
// ---------------------------------------------------------------------------
import { parseTypePosition } from '../models/type-grammar.js';
import { fitsMethodCasing } from '../models/project.js';
import { identifierProblem, reservedWordProblem } from '../models/identifiers.js';
import { projectMethodCasing } from './provision.js';
import type { InterfaceSpec } from '../models/index.js';
import { WaironError } from '../utils/errors.js';
import {
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadSubsystemSpec,
  loadSystemSpec,
  saveInterfaceSpec,
  invalidateSpecCache,
} from './specs.js';

/** One derived param, as the writer stores it. */
export interface DerivedParam {
  name: string;
  type: string;
  optional: boolean;
}

/** param_derivation — one prose-only contract method and what its prose param list derives. */
export interface ParamDerivation {
  contract: string;
  method: string;
  prose: string;
  params: DerivedParam[];
  blocked: string[];
  adopted: boolean;
}

/** param_derivation_report — what deriving found and did in the scope asked. */
export interface ParamDerivationReport {
  proseOnly: number;
  derivable: number;
  adopted: number;
  methods: ParamDerivation[];
  unusedReplacements: string[];
}

const RECEIVERS = new Set(['self', '&self', '&mut self', 'mut self', 'this']);
const OPENERS = '(<[{';
const CLOSERS = ')>]}';

/** Per-method reading context: the tree's language and method casing, and the replacement map in use. */
interface Reading {
  language: string | undefined;
  casing: string;
  /** Lowercased replacement key -> written type. */
  map: Map<string, string>;
  used: Set<string>;
}

// ---- text cutting ----------------------------------------------------------

/** Whether the `>` at `i` closes a `->` arrow rather than a generic. */
function isArrow(text: string, i: number): boolean {
  return text[i] === '>' && text[i - 1] === '-';
}

/** The text between the first `(` and its matching `)`; null when there is none. */
export function paramListOf(signature: string): string | null {
  const start = signature.indexOf('(');
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < signature.length; i++) {
    const c = signature[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return signature.slice(start + 1, i);
  }
  return null;
}

/** Split a param list at top-level commas, respecting <> () [] {} nesting. */
export function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (OPENERS.includes(c)) depth++;
    else if (CLOSERS.includes(c) && !isArrow(list, i)) depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(list.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(list.slice(from));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** The index of the first colon outside any nesting; -1 when none. */
function topLevelColon(entry: string): number {
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i];
    if (OPENERS.includes(c)) depth++;
    else if (CLOSERS.includes(c) && !isArrow(entry, i)) depth = Math.max(0, depth - 1);
    else if (c === ':' && depth === 0) return i;
  }
  return -1;
}

// ---- type reading ----------------------------------------------------------

/** Replace every token the map names (ignoring case), at any depth; records the keys used. */
function replaceNamed(text: string, reading: Reading): string {
  return text.replace(/[A-Za-z_][A-Za-z0-9_-]*/g, (token) => {
    const replacement = reading.map.get(token.toLowerCase());
    if (replacement === undefined) return token;
    reading.used.add(token.toLowerCase());
    return replacement;
  });
}

/**
 * A type with its borrow markers dropped: `&`, `&mut` and a lifetime (`'a`), anywhere in it.
 * Passing by reference is how a language hands the value over, never part of the contract.
 */
export function withoutBorrows(typeText: string): string {
  return typeText
    .replace(/&\s*(?:'[A-Za-z_]\w*\s+)?(?:mut\s+)?/g, '')
    .replace(/'[A-Za-z_]\w*\s*,\s*/g, '')
    .trim();
}

/** Read one written type; a block sentence when it does not read, else its canonical text. */
function readType(name: string, typeText: string, optional: boolean, reading: Reading): { type?: string; block?: string } {
  const replaced = replaceNamed(withoutBorrows(typeText), reading);
  const parse = parseTypePosition(replaced, 'param', optional);
  if (parse.expression === null || parse.problem !== null) {
    const problem = parse.problem;
    const detail = problem?.code === 'TYPE_NOT_NEUTRAL'
      ? `${problem.detail} Name it in the replacement map to adopt this method.`
      : (problem?.detail ?? `"${typeText}" does not read as a type`);
    return { block: `parameter "${name}": ${problem?.code ?? 'TYPE_EXPRESSION_INVALID'}: ${detail}` };
  }
  return { type: parse.canonical };
}

/** Why a param name is not acceptable in this tree, or null. */
function nameBlock(name: string, reading: Reading): string | null {
  const refusal = identifierProblem(name, 'param') ?? reservedWordProblem(name, 'param', reading.language, reading.casing);
  if (refusal !== null) return `parameter "${name}": not a usable name — ${refusal}`;
  if (!fitsMethodCasing(name, reading.casing)) {
    return `parameter "${name}": not an identifier in this project's method casing (${reading.casing}); rename it in the prose first`;
  }
  return null;
}

/** Read one `name: type` / `name?: type` entry: the param, or the block that stops it. */
function readEntry(entry: string, reading: Reading): { param?: DerivedParam; block?: string } {
  const cut = topLevelColon(entry);
  if (cut < 0) return { block: `parameter "${entry}": no type — write it as \`name: type\`` };
  // A Rust binding's `mut` is how the body holds the value, not part of its name.
  let name = entry.slice(0, cut).trim().replace(/^mut\s+/, '');
  const optional = name.endsWith('?');
  if (optional) name = name.slice(0, -1).trim();
  const typeText = entry.slice(cut + 1).trim();
  if (typeText.length === 0) return { block: `parameter "${name}": no type — write it as \`name: type\`` };
  const bad = nameBlock(name, reading);
  if (bad !== null) return { block: bad };
  const read = readType(name, typeText, optional, reading);
  if (read.block !== undefined) return { block: read.block };
  return { param: { name, type: read.type!, optional } };
}

/** Read every param of one prose signature. */
function deriveOne(contract: string, method: string, prose: string, reading: Reading): ParamDerivation {
  const out: ParamDerivation = { contract, method, prose, params: [], blocked: [], adopted: false };
  const list = paramListOf(prose);
  if (list === null) {
    out.blocked.push('signature: no parameter list — expected `name(param: type, ...)`');
    return out;
  }
  const seen = new Set<string>();
  for (const entry of splitTopLevel(list)) {
    if (RECEIVERS.has(entry)) continue;
    const read = readEntry(entry, reading);
    if (read.block !== undefined) {
      out.blocked.push(read.block);
      continue;
    }
    const param = read.param!;
    if (seen.has(param.name)) out.blocked.push(`parameter "${param.name}": declared twice`);
    seen.add(param.name);
    out.params.push(param);
  }
  if (out.blocked.length > 0) out.params = [];
  return out;
}

// ---- scope and reading context --------------------------------------------

/** The effective targetLanguage of a subsystem (else the system's), lowercased. */
function languageOf(subsystem: string | undefined): string | undefined {
  const language = (subsystem !== undefined ? loadSubsystemSpec(subsystem)?.targetLanguage : undefined) ?? loadSystemSpec()?.targetLanguage;
  return language?.trim().toLowerCase() || undefined;
}

/** The replacement map, keys lowercased; a value that does not read refuses the whole call. */
function replacementMap(replacements: Record<string, string> | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(replacements ?? {})) {
    const parse = parseTypePosition(value, 'param');
    if (parse.expression === null || parse.problem !== null) {
      throw new WaironError(`invalid-replacement: the value "${value}" for "${key}" does not read as a type (${parse.problem?.detail ?? 'unreadable'}). Nothing was derived.`);
    }
    map.set(key.toLowerCase(), value);
  }
  return map;
}

interface ProseOnly {
  contract: InterfaceSpec;
  method: string;
  prose: string;
  subsystem: string | undefined;
}

/** Every prose-only method of the bound project's own components in scope. */
function collectProseOnly(scope: string[] | undefined): ProseOnly[] {
  const components = loadComponentSpecs().filter((c) => !c.id.includes('::'));
  const inScope = new Map(components
    .filter((c) => scope === undefined || scope.length === 0 || scope.includes(c.id) || scope.includes(c.subsystem))
    .map((c) => [c.id, c.subsystem as string | undefined]));
  const found: ProseOnly[] = [];
  for (const contract of loadInterfaceSpecs()) {
    if (!inScope.has(contract.component)) continue;
    for (const m of contract.methods ?? []) {
      if (m.params !== undefined || m.signatureFrom !== undefined || typeof m.signature !== 'string' || m.signature.trim() === '') continue;
      found.push({ contract, method: m.name, prose: m.signature, subsystem: inScope.get(contract.component) });
    }
  }
  return found;
}

// ---- writing ---------------------------------------------------------------

/** Give each adopted method its params, drop its stored prose signature, and save the contract. */
function writeContract(contract: InterfaceSpec, derived: Map<string, ParamDerivation>): void {
  const methods = contract.methods.map((m) => {
    const d = derived.get(m.name);
    if (d === undefined) return m;
    const { signature: _prose, ...rest } = m;
    return { ...rest, params: d.params };
  });
  saveInterfaceSpec({ ...contract, methods } as InterfaceSpec);
}

/** Write every derivable method, one save per contract; marks the methods adopted. */
function adopt(found: ProseOnly[], results: ParamDerivation[]): void {
  const byContract = new Map<string, { contract: InterfaceSpec; derived: Map<string, ParamDerivation> }>();
  results.forEach((r, i) => {
    if (r.blocked.length > 0) return;
    const entry = byContract.get(r.contract) ?? { contract: found[i].contract, derived: new Map() };
    entry.derived.set(r.method, r);
    byContract.set(r.contract, entry);
  });
  for (const { contract, derived } of byContract.values()) {
    writeContract(contract, derived);
    for (const d of derived.values()) d.adopted = true;
  }
  if (byContract.size > 0) invalidateSpecCache();
}

// ---- the operation ---------------------------------------------------------

/**
 * core_orchestrator.deriveParams — plan, and with apply write, structured
 * params for contract methods that carry only a prose signature.
 */
export function deriveParams(apply: boolean, replacements?: Record<string, string>, scope?: string[]): ParamDerivationReport {
  const map = replacementMap(replacements);
  const used = new Set<string>();
  const found = collectProseOnly(scope);
  // The project's method casing over the one voter set every caller gives it:
  // its own contract method names, drafts included, minus the methods an
  // `alias::name` extension point declares and externals' and members'
  // contracts. A derivation writes no method name, so none is left out.
  const casing = projectMethodCasing(loadInterfaceSpecs());
  const results = found.map((f) => deriveOne(f.contract.id, f.method, f.prose, { language: languageOf(f.subsystem), casing, map, used }));
  if (apply) adopt(found, results);
  return {
    proseOnly: results.length,
    derivable: results.filter((r) => r.blocked.length === 0).length,
    adopted: results.filter((r) => r.adopted).length,
    methods: results,
    unusedReplacements: Object.keys(replacements ?? {}).filter((k) => !used.has(k.toLowerCase())),
  };
}
