import { SddRule } from '../types.js';
import {
  externalSystemTokens, implementationReaches, implementationSourceFiles, isDraftSubsystem, isRuntimeSystem, MIN_TOKEN_LENGTH,
  type ComponentSpec, type ImplementationSpec, type MethodSignature,
} from '../../../models/index.js';

/**
 * External-boundary rules: in each project, an L4 that declares `reaches`
 * (e.g. ["postnl@v5"]) makes its component's ownership tree the external
 * system's home in that project. The rest of the project may only know the
 * boundary's intent interface — that is what makes the implementation
 * swappable (mysql → postgresql) without contract change. No hardcoded vendor
 * lists: only the tokens of catalogue entries a design reaches are policed, so
 * the rule never fires on a tree that doesn't opt in. WHICH stereotype may
 * reach one at all is external-binding's question.
 *
 * A home is per project, keyed by (project, entry id): a reach is resolved in
 * its own project's catalogue and a spec is judged only against the homes of
 * its own project. The tokens are the catalogue entry's (external_system.tokens:
 * its `matches`, else its id), defined once there — a package named after an
 * ordinary word of the tree (the `yaml` package and the YAML format every spec
 * names) says so in its entry's `matches`, and the id is then only the label
 * findings carry.
 */

const LOWER = /^\p{Ll}$/u;
const UPPER = /^\p{Lu}$/u;
const LETTER = /^\p{L}$/u;
const DIGIT = /^\p{N}$/u;

/**
 * The parts of one identifier, lower-cased: split at `_` and `-`, where a
 * lower-case letter meets an upper-case one, where a letter meets a digit or a
 * digit a letter, and before the last capital of an upper-case run a
 * lower-case letter follows (POSTNLClient: postnl, client; Postgres14Store:
 * postgres, 14, store; put_dynamo_db_item: put, dynamo, db, item).
 */
function identifierParts(identifier: string): string[] {
  const parts: string[] = [];
  for (const chunk of identifier.split(/[_-]+/)) {
    const chars = [...chunk];
    // Each character classified once: lower, upper, other letter, digit.
    const kinds = chars.map(charKind);
    let cur = '';
    for (let i = 0; i < chars.length; i++) {
      const prev = i > 0 ? kinds[i - 1] : undefined;
      const c = kinds[i];
      const next = kinds[i + 1];
      const boundary = prev !== undefined && (
        (prev === 'lower' && c === 'upper')
        || (isLetter(prev) && c === 'digit')
        || (prev === 'digit' && isLetter(c))
        || (prev === 'upper' && c === 'upper' && next === 'lower')
      );
      if (boundary && cur) { parts.push(cur.toLowerCase()); cur = ''; }
      cur += chars[i];
    }
    if (cur) parts.push(cur.toLowerCase());
  }
  return parts;
}

type CharKind = 'lower' | 'upper' | 'letter' | 'digit' | 'other';

/** The class of one character: ASCII answered directly, the rest by its Unicode category. */
function charKind(c: string): CharKind {
  if (c >= 'a' && c <= 'z') return 'lower';
  if (c >= 'A' && c <= 'Z') return 'upper';
  if (c >= '0' && c <= '9') return 'digit';
  if (c.charCodeAt(0) < 0x80) return 'other';
  if (LOWER.test(c)) return 'lower';
  if (UPPER.test(c)) return 'upper';
  if (LETTER.test(c)) return 'letter';
  if (DIGIT.test(c)) return 'digit';
  return 'other';
}

function isLetter(kind: CharKind): boolean {
  return kind === 'lower' || kind === 'upper' || kind === 'letter';
}

/** One text read once for matching: its identifiers as their parts, and each identifier's parts joined. */
export interface ParsedText {
  identifiers: string[][];
  words: string[];
}

/**
 * The identifiers of a text, each as its parts (identifierParts): the text,
 * NFC-normalized, splits into identifiers at every character that is not a
 * Unicode letter, a digit, `_` or `-` (a space, an apostrophe, a dot, a
 * slash, a quote).
 */
export function parseText(text: string): ParsedText {
  const identifiers = text.normalize('NFC').split(/[^\p{L}\p{N}_-]+/u).filter(Boolean).map(identifierParts).filter((p) => p.length > 0);
  return { identifiers, words: identifiers.map((parts) => parts.join('')) };
}

/**
 * A reader that parses each distinct text once, however many homes and tokens
 * match it (`parse` is the parser, replaceable to count the parses).
 */
export function textReader(parse: (text: string) => ParsedText = parseText): (text: string) => ParsedText {
  const parsed = new Map<string, ParsedText>();
  return (text) => {
    let read = parsed.get(text);
    if (!read) { read = parse(text); parsed.set(text, read); }
    return read;
  };
}

/**
 * Whole-word matcher for one catalogue token. The token splits into parts only
 * at characters that are not Unicode letters or digits (google-sheets: google,
 * sheets; readValue and oauth2 are one part each), lower-cased, and its parts
 * fused are what it matches. A text hits when consecutive parts of ONE of its
 * identifiers fuse to exactly that, or to it followed by a plural s
 * (MySqlCustomerStore and my_sql_client hit mysql, validateJWTs hits jwt); a
 * token of two or more parts also hits as many consecutive identifiers equal
 * to its parts in order, the last allowing a plural s (the prose "Google
 * Sheets" hits google-sheets; "read value" never hits readValue). A fusion
 * never crosses identifiers otherwise: "the user's entry" never hits sentry,
 * "a WS link" never hits aws, synchronous never hits chrono and postgresql
 * never hits postgres. Returns null for a token under 3 significant
 * characters — too noisy to police. Each surface is matched on its own: a
 * caller never joins surfaces into one text. Token and text are both
 * NFC-normalized, and every text is parsed through `read` (one parse per
 * distinct text when the caller shares one textReader).
 */
export function makeMatcher(tech: string, read: (text: string) => ParsedText = parseText): ((text: string | undefined | null) => boolean) | null {
  const tokenParts = tech.normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter(Boolean).map((p) => p.toLowerCase());
  const joined = tokenParts.join('');
  if ([...joined].length < MIN_TOKEN_LENGTH) return null;
  const plural = `${joined}s`;
  return (text) => {
    if (!text) return false;
    const { identifiers, words } = read(text);
    for (const parts of identifiers) {
      for (let i = 0; i < parts.length; i++) {
        let fused = '';
        for (let j = i; j < parts.length && fused.length < plural.length; j++) {
          fused += parts[j];
          if (fused === joined || fused === plural) return true;
        }
      }
    }
    if (tokenParts.length < 2) return false;
    const last = tokenParts.length - 1;
    for (let i = 0; i + last < words.length; i++) {
      let hit = true;
      for (let k = 0; k <= last && hit; k++) {
        const word = words[i + k];
        hit = word === tokenParts[k] || (k === last && word === `${tokenParts[k]}s`);
      }
      if (hit) return true;
    }
    return false;
  };
}

/** An empty home for one external system in one project: it matches a text when any matcher added to it later does. */
function newHome(label: string, project: string): TechHome {
  const home: TechHome = {
    label,
    project,
    matchers: [],
    match: (text) => home.matchers.some((m) => m(text)),
    matchAny: (texts) => texts.some((t) => home.match(t)),
    ownerComponents: new Set<string>(),
    scope: new Set<string>(),
  };
  return home;
}

/** The identifier surfaces of a contract method (prose descriptions excluded), each matched on its own. */
function contractIdentifiers(m: MethodSignature): string[] {
  const parts: string[] = [m.name, m.signature, m.returns];
  for (const p of m.params ?? []) parts.push(p.name, p.type);
  if (m.endpoint) parts.push(...Object.values(m.endpoint).map(String));
  return parts;
}

/**
 * The stereotypes that may reach an external system at all (external-binding's
 * DATA_LAYER). Their PROSE naming an external system describes their own
 * realization — "in memory now, Redis later" — which is no binding and no
 * leak; their identifiers still are.
 */
const SEAMS = new Set(['Adapter', 'Store', 'Registry', 'Index', 'Observer']);

/** One reach an implementation declares — the entry id and the tokens it is matched by — with the declaring component and its project. */
interface ReachDeclaration {
  comp: ComponentSpec;
  project: string;
  name: string;
  tokens: string[];
}

/** The scope one external system is at home in within one project, the matchers of its tokens, and who declared it. */
interface TechHome {
  label: string;
  project: string;
  matchers: ((text: string | undefined | null) => boolean)[];
  match: (text: string | undefined | null) => boolean;
  /** Whether any one of the surfaces matches, each matched on its own: surfaces are never joined into one text. */
  matchAny: (texts: readonly (string | undefined | null)[]) => boolean;
  ownerComponents: Set<string>;
  scope: Set<string>;
}

export const externalBoundariesRule: SddRule = {
  name: 'external-boundaries',
  judges: 'design',
  description: "An external system stays behind the boundary that reaches it: in each project, an L4 that declares `reaches` (e.g. [postnl@v5]) makes its component's ownership tree the system's home in that project. A home is per project: another project's declaration never widens or narrows it, so a family run judges each project against its own declarations only, and a spec is judged only against the homes of its own project. References outside the home are leakage, and L3 contract identifiers must stay intent-language — the contract is the swap seam, so the system's name is wrong even on the owning component's own interface. A word in prose is not a reach: the PROSE of a seam (an Adapter, Store, Registry or Index, or an Observer subscribing to a messaging system — the stereotypes that may reach one at all) — its component description, its contract's descriptions and its implementations' descriptions, intents and step prose — names the system about its own realization (\"in memory now, Redis later\"), so it is not leakage; its identifiers (id, name, dependsOn, owns, basePath, a step's call target, a source file) still are, and every surface of any other stereotype still is. Only the catalogue entry's tokens are policed (external_system.tokens: its `matches`, else its id), defined once in the catalogue; a reach naming an entry the catalogue lacks polices nothing (external-reaches reports it), a word no entry names is policed nowhere, and a runtime entry (external_system_kind runtime) is never a home, its tokens policed nowhere. A token matches whole words only. A token splits into parts only at characters that are not Unicode letters or digits (google-sheets is two parts, readValue and oauth2 one each), its parts fused being what it matches. Text splits into identifiers at every character that is not a Unicode letter, a digit, `_` or `-`, and each identifier into parts at `_` and `-`, where a lower-case letter meets an upper-case one, where a letter meets a digit or a digit a letter, and before the last capital of an upper-case run a lower-case letter follows (POSTNLClient: postnl, client; Postgres14Store: postgres, 14, store; put_dynamo_db_item: put, dynamo, db, item), lower-cased. A token hits when a run of consecutive parts of one identifier fuses to exactly it or to it followed by a plural s (MySqlCustomerStore and my_sql_client hit mysql, validateJWTs hits jwt); a token of two or more parts also hits when as many consecutive identifiers equal its parts in order, the last allowing a plural s (the prose \"Google Sheets\" hits google-sheets). A fusion never crosses identifiers otherwise, and each surface is matched on its own: `the user's entry` never hits sentry, `a WS link` never hits aws, synchronous never hits chrono and postgresql never hits postgres — an entry lists every spelling its system goes by in its matches. Tokens under 3 characters are not policed. Two reaches of one entry in a project, whatever versions they name, are one home. The catalogue declares the findings contract these codes keep: EXTERNAL_LEAKAGE is recoded from TECH_LEAKAGE and EXTERNAL_NAME_IN_CONTRACT from VENDOR_NAME_IN_CONTRACT since 7.0.0, at the same sites.",
  codes: [
    { code: 'EXTERNAL_LEAKAGE', defaultSeverity: 'warning', summary: 'An external system referenced outside the boundary that reaches it', recodedFrom: [{ code: 'TECH_LEAKAGE', since: '7.0.0' }] },
    { code: 'EXTERNAL_NAME_IN_CONTRACT', defaultSeverity: 'warning', summary: 'An external system\'s name in L3 contract identifiers', recodedFrom: [{ code: 'VENDOR_NAME_IN_CONTRACT', since: '7.0.0' }] },
  ],
  check(ctx) {
    // -- ownership helpers ----------------------------------------------------
    // A PLAIN owner map: every `owns` claim, last claimant winning, including
    // the ones pattern-membership reports as illegal. ctx.ownershipIndex()
    // reads only LEGAL claims, and swapping this for it would widen a home's
    // scope on a tree that already carries an ownership error — turning one
    // finding into two. That is a doctrine decision, not a refactor.
    const ownerOf = new Map<string, string>();
    for (const c of ctx.components) for (const m of c.owns) ownerOf.set(m, c.id);

    const ownershipRoot = (id: string): string => {
      const seen = new Set<string>();
      let cur = id;
      while (ownerOf.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = ownerOf.get(cur)!;
      }
      return cur;
    };

    const ownsClosure = (rootId: string): Set<string> => {
      const out = new Set<string>([rootId]);
      const queue = [rootId];
      while (queue.length) {
        const c = ctx.componentMap.get(queue.shift()!);
        for (const m of c?.owns ?? []) {
          if (!out.has(m)) { out.add(m); queue.push(m); }
        }
      }
      return out;
    };

    // -- collect declarations → per-project, per-entry owning scopes -----------
    // Every reach, paired with the component that declares it, its project and
    // the tokens of the entry its project's catalogue holds under that id: a
    // dangling contract declares nothing (the hierarchy rule reports it), and a
    // reach whose entry the catalogue lacks carries no tokens (external-reaches
    // reports it).
    const declarations: ReachDeclaration[] = [];
    for (const impl of ctx.implementations) {
      if (!impl.reaches?.length) continue;
      const intf = ctx.interfaceMap.get(impl.contract);
      const comp = intf ? ctx.componentMap.get(intf.component) : undefined;
      // An abstraction declares no home: its non-runtime reaches are
      // abstraction-shape's finding, its runtime reaches police nothing.
      if (!comp || comp.abstract === true) continue;
      for (const reach of implementationReaches(impl)) {
        const entry = ctx.externalSystemOf(impl.id, reach.system);
        // A runtime entry declares nothing: it is never a home, its tokens policed nowhere.
        if (isRuntimeSystem(entry)) continue;
        declarations.push({ comp, project: ctx.projectOf(impl.id), name: reach.system, tokens: entry ? externalSystemTokens(entry) : [] });
      }
    }

    // The owning scope of a declaring component: the whole ownership tree
    // containing it (pattern root + members), those components' contracts and
    // implementations, and the ancestor subsystem chain. Memoized, because a
    // component that declares several tokens has one scope.
    const scopes = new Map<string, Set<string>>();
    const scopeOf = (comp: ComponentSpec): Set<string> => {
      const cached = scopes.get(comp.id);
      if (cached) return cached;
      const compSet = ownsClosure(ownershipRoot(comp.id));
      const scope = new Set<string>(compSet);
      for (const i of ctx.interfaces) if (compSet.has(i.component)) scope.add(i.id);
      for (const im of ctx.implementations) {
        const owner = ctx.interfaceMap.get(im.contract)?.component;
        if (owner && compSet.has(owner)) scope.add(im.id);
      }
      for (const cid of compSet) {
        const subId = ctx.componentMap.get(cid)?.subsystem;
        if (!subId) continue;
        for (const s of ctx.subsystems) {
          if (subId === s.id || subId.startsWith(`${s.id}::`)) scope.add(s.id);
        }
      }
      scopes.set(comp.id, scope);
      return scope;
    };

    // Keyed by the project and the entry id, so two reaches of one entry in a
    // project share a home whatever versions they name, and one project's reach
    // never widens another's; a home matches a text when any of its tokens does.
    const homes = new Map<string, TechHome>();
    // Every text is parsed once per run, whichever homes and tokens match it.
    const read = textReader();
    for (const { comp, project, name, tokens } of declarations) {
      // A reach whose tokens police nothing (a 2-letter package name) still
      // puts its component INSIDE the home.
      const matchers = tokens.map((token) => makeMatcher(token, read)).filter((m): m is NonNullable<typeof m> => m !== null);
      const key = JSON.stringify([project, name]);
      const home = homes.get(key) ?? newHome(name, project);
      home.matchers.push(...matchers);
      home.ownerComponents.add(comp.id);
      for (const id of scopeOf(comp)) home.scope.add(id);
      homes.set(key, home);
    }
    // A home none of whose declarations brought a policeable token cannot be
    // matched without drowning in noise.
    for (const [key, home] of homes) if (home.matchers.length === 0) homes.delete(key);
    if (homes.size === 0) return;

    const ownersDesc = (h: TechHome): string => [...h.ownerComponents].map(c => `"${c}"`).join(', ');
    // A word in a seam's prose is not a binding (see SEAMS).
    const isSeam = (componentId: string | undefined): boolean =>
      componentId !== undefined && SEAMS.has(ctx.componentMap.get(componentId)?.componentType ?? '');

    for (const home of homes.values()) {
      // L3 identifier surfaces — ALL interfaces, including the owning
      // component's own: the contract is the swap seam, so the vendor name
      // is wrong even there. (Prose descriptions inside the owning scope may
      // name the tech — that is honest documentation, not coupling.)
      for (const intf of ctx.interfaces) {
        if (ctx.projectOf(intf.id) !== home.project) continue;
        const offending = intf.methods.filter(m => home.matchAny(contractIdentifiers(m))).map(m => m.name);
        if (offending.length) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_NAME_IN_CONTRACT',
            `Interface "${intf.id}" exposes external system "${home.label}" in contract identifiers (method${offending.length > 1 ? 's' : ''}: ${offending.join(', ')}). Name the intent, not the vendor — the external system is reached by component ${ownersDesc(home)} and must stay swappable behind this contract.`,
            intf.id,
            ctx.isComponentDraft(intf.component) || intf.status === 'draft' || intf.status === 'design',
          );
        }
      }

      // Leakage — every spec outside the owning scope, all text surfaces.
      for (const comp of ctx.components) {
        if (home.scope.has(comp.id) || ctx.projectOf(comp.id) !== home.project) continue;
        const surfaces: [string, (string | undefined)[]][] = [
          ['id/name', [comp.id, comp.name]],
          ['description', [isSeam(comp.id) ? undefined : comp.description]],
          ['dependsOn', comp.dependsOn],
          ['owns', comp.owns],
          ['basePath', [comp.basePath]],
        ];
        const found = surfaces.filter(([, t]) => home.matchAny(t)).map(([s]) => s);
        if (found.length) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Component "${comp.id}" references "${home.label}" (${found.join(', ')}) outside its owning boundary — the external system lives behind component ${ownersDesc(home)}. Route through that boundary's intent interface.`,
            comp.id,
            ctx.isComponentDraft(comp.id),
          );
        }
      }

      for (const sub of ctx.subsystems) {
        if (home.scope.has(sub.id) || ctx.projectOf(sub.id) !== home.project) continue;
        if (home.matchAny([sub.id, sub.name, sub.description])) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Subsystem "${sub.id}" references "${home.label}" outside the external system's owning boundary (component ${ownersDesc(home)}).`,
            sub.id,
            isDraftSubsystem(sub),
          );
        }
      }

      for (const intf of ctx.interfaces) {
        if (home.scope.has(intf.id) || ctx.projectOf(intf.id) !== home.project || isSeam(intf.component)) continue;
        if (home.matchAny([intf.description, ...intf.methods.map(m => m.description)])) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Interface "${intf.id}" describes "${home.label}" outside its owning boundary (component ${ownersDesc(home)}) — consumers must not know backend specifics.`,
            intf.id,
            ctx.isComponentDraft(intf.component) || intf.status === 'draft' || intf.status === 'design',
          );
        }
      }

      for (const impl of ctx.implementations) {
        if (home.scope.has(impl.id) || ctx.projectOf(impl.id) !== home.project) continue;
        if (home.matchAny(implementationText(impl, !isSeam(ctx.interfaceMap.get(impl.contract)?.component)))) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Implementation "${impl.id}" references "${home.label}" outside its owning boundary — call the intent interface of component ${ownersDesc(home)} instead of naming its external system.`,
            impl.id,
            ctx.isImplementationDraft(impl),
          );
        }
      }

      // Types are shared data space — vendor-specific shapes don't belong in
      // it at all, so every type is scanned (there is no owning exemption).
      for (const t of ctx.types) {
        if (ctx.projectOf(t.id) !== home.project) continue;
        const parts: string[] = [t.id, t.name, t.description ?? ''];
        for (const f of t.fields ?? []) parts.push(f.name, f.type);
        for (const m of t.methods ?? []) parts.push(m.name, m.signature, m.returns);
        if (home.matchAny(parts)) {
          ctx.addIssue(
            'warning',
            'EXTERNAL_LEAKAGE',
            `Type "${t.id}" carries external system "${home.label}" in the shared type space — vendor-specific shapes belong inside the owning boundary (component ${ownersDesc(home)}), or the type should be renamed to its intent.`,
            t.id,
          );
        }
      }
    }
  },
};

/**
 * The text surfaces of an implementation, each matched on its own: its files
 * and every narrative step's call target, and — with `prose` — its own
 * description, its methods' intents and every step's prose fields (a seam's
 * implementation passes false).
 */
function implementationText(impl: ImplementationSpec, prose: boolean): (string | undefined)[] {
  const parts: (string | undefined)[] = [...implementationSourceFiles(impl)];
  if (prose) parts.push(impl.description);
  for (const m of impl.methods) {
    if (prose) parts.push(m.intent);
    for (const s of m.narrative ?? []) {
      parts.push(s.targetComponent, s.targetMethod);
      if (!prose) continue;
      parts.push(s.description, s.condition, s.over, s.on, s.outcome, s.error);
      for (const c of s.cases ?? []) parts.push(c.value);
      for (const c of s.catches ?? []) parts.push(c.error);
    }
  }
  return parts;
}
