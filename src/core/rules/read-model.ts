import { posix } from 'path';
import {
  aliasTargetOf,
  bodySitesOf,
  codeLanguageOf,
  fieldTypesOf,
  implementationSourceFiles,
  importBindingOf,
  isPattern,
  localTypesOf,
  memberTypesOf,
  methodCodeNames,
  siblingIndex,
  type SiblingIndex,
  methodSourceFile,
  nameKey,
  pathKey,
  resolveImport,
  returnTypeOf,
  typeBindingOf,
  type CallSiteFact,
  type CodeModel,
  type ComponentSpec,
  type ForeignCallTargetFact,
  type ImplementationSpec,
  type InterfaceSpec,
  type MethodImplementation,
  type MemberSignatureFact,
  type ParameterFact,
  type SourceFileFacts,
  type TypeShapeFact,
} from '../../models/index.js';
import type {
  CodeIndex,
  ForwardedName,
  DependencyEdge,
  DependencyEdges,
  ImportGraph,
  OwnershipIndex,
  RealizationIndex,
  ResolvedMethod,
  RuleContext,
  SpecId,
} from './types.js';

// ---------------------------------------------------------------------------
// The validation run's shared derived read model.
//
// Four indexes were rebuilt inside individual rules — the same walk, in file
// after file, with subtly different shapes. They live here instead, behind the
// memoized rule_context methods that hand them out, so every rule reads ONE
// index and a rule can be split without rebuilding one twice.
//
// Everything here is PURE: it derives from the loaded specs and the code model
// and reports nothing. The semantics that decide findings (which ownership
// claims record an owner; which files an import may be resolved against) are
// stated once, here, rather than re-derived per rule.
// ---------------------------------------------------------------------------

/** The empty answer every "names at a path" accessor returns for a path the run never analyzed. */
const NO_NAMES: ReadonlySet<string> = new Set<string>();

/**
 * Every call site the function makes, closed transitively over the named
 * helpers it calls (so extract-helper refactors stay clean), each carrying the
 * file its names resolve in. Undefined when the file holds no BODY under `fn`
 * — the answer METHOD_BODY_NOT_FOUND reports, and never confused with an empty
 * list, which is a body that calls nothing.
 *
 * The function is read as the ONE body its anchor means — `container` is the
 * anchor's `exportedVia` handle — and each hop as the one body its call
 * reaches, told apart from same-named neighbours by where each is bound
 * (bodySitesOf). Where the code does not settle which body a name means, the
 * walk reads every body of that name, as it always has.
 *
 * `stopAt` says which callees the walk RECORDS but does not descend into — a
 * modelled method, whose own callees belong to its own narrative, so the
 * converse direction stops there instead of attributing them to the caller. It
 * is asked with the site and the identity of the body the site resolved to.
 */
export function closedCallSites(
  code: CodeIndex,
  file: string,
  fn: string,
  stopAt?: (site: CallSiteFact, bodyKey: string | undefined) => boolean,
  container?: string,
): CallSiteFact[] | undefined {
  const facts = code.factsAt(file);
  const direct = facts && bodySitesOf(facts, fn, container);
  if (!direct) return undefined;
  const here = pathKey(file);
  const out: CallSiteFact[] = [];
  const descended = new Set<string>([`${here}|${direct.key}`]);
  const queue: CallSiteFact[] = direct.sites.map(s => ({ ...s, from: s.from ?? here }));
  while (queue.length) {
    const site = queue.pop()!;
    out.push(site);
    // Descend into the body the scope file holds under that name — a member
    // call's plain-identifier receiver naming the container it may reach: the one
    // the call reaches where the code settles it, every one where it does
    // not. The union is permissive on purpose — a wider callee set can only
    // make the forward direction ACCEPT more, never accuse — so a
    // `this.helper()` hop into a same-file method stays closed over, as it
    // always was.
    const scope = code.factsAt(site.from!);
    const next = scope ? bodySitesOf(scope, site.name, site.via, site.member) : undefined;
    if (stopAt?.(site, next?.key)) continue;
    if (!next) continue;
    const key = `${site.from}|${next.key}`;
    if (descended.has(key)) continue;
    descended.add(key);
    queue.push(...next.sites.map(s => ({ ...s, from: s.from ?? site.from })));
  }
  return out;
}

function appendUnique<T>(map: Map<string, T[]>, key: string, value: T, same?: (a: T, b: T) => boolean): void {
  const list = map.get(key);
  if (!list) {
    map.set(key, [value]);
    return;
  }
  if (same ? list.some(v => same(v, value)) : list.includes(value)) return;
  list.push(value);
}

/**
 * code_index — the run's source-code model keyed for lookup: each analyzed
 * path's facts and its three anchor tiers, built once and read by every
 * conformance rule (and the open-complexity rule) instead of once per rule.
 */
export function buildCodeIndex(model: CodeModel): CodeIndex {
  // The repository's own packages: a specifier naming one resolves like a
  // relative import, everywhere this index or a rule resolves one.
  const packages: Readonly<Record<string, string>> = model.packages ?? {};
  const facts = new Map<string, SourceFileFacts>();
  const paths = new Set<string>();
  const exactPaths = new Set<string>();
  for (const f of model.files) {
    const key = pathKey(f.path);
    // The model holds one entry per key; were it to hold two, the later one
    // answers — exactly as the keyed maps the rules used to build did.
    facts.set(key, f);
    paths.add(key);
    if (f.status === 'analyzed' && f.analysisGrade === 'exact') exactPaths.add(key);
  }

  // The anchor tiers are built on first ask and kept: most runs read a handful
  // of paths, and a rule that reads them all pays for the walk once.
  const declarations = new Map<string, Set<string>>();
  const anchors = new Map<string, Set<string>>();
  const findingAnchors = new Map<string, Set<string>>();

  const namesAt = (
    cache: Map<string, Set<string>>,
    path: string,
    make: (f: SourceFileFacts) => Set<string>,
  ): ReadonlySet<string> => {
    const cached = cache.get(path);
    if (cached) return cached;
    const f = facts.get(path);
    if (!f) return NO_NAMES;
    const built = make(f);
    cache.set(path, built);
    return built;
  };

  // What a module REPUBLISHES, transitively and itself included: a call
  // resolved to a barrel lands in the file the barrel re-exports from, so the
  // hop is part of resolution rather than something each reader re-walks.
  const republished = new Map<string, ReadonlySet<string>>();
  const republishedFrom = (path: string): ReadonlySet<string> => {
    const cached = republished.get(path);
    if (cached) return cached;
    const out = new Set<string>([path]);
    const queue = [path];
    while (queue.length) {
      const from = queue.pop()!;
      const f = facts.get(from);
      if (f?.status !== 'analyzed') continue;
      for (const specifier of f.reexports) {
        const to = resolveImport(from, specifier, paths, packages);
        if (to && !out.has(to)) { out.add(to); queue.push(to); }
      }
    }
    republished.set(path, out);
    return out;
  };

  const NO_ORIGIN: ReadonlySet<string> = new Set<string>();

  /** Where a module specifier LANDS from a file: the module, widened by what it republishes. */
  const landingFrom = (scope: string, specifier: string): ReadonlySet<string> => {
    const to = resolveImport(scope, specifier, paths, packages);
    return to ? republishedFrom(to) : NO_ORIGIN;
  };

  /**
   * The file a site's names resolve in, and its facts — but only at EXACT
   * grade, since a weaker grade records no bindings to resolve WITH. A carried
   * site names the file it was READ in; its names resolve in that file's
   * scope, never in the barrel that republished it.
   */
  const scopeOf = (site: CallSiteFact, from: string): { path: string; facts: SourceFileFacts } | undefined => {
    const path = pathKey(site.from ?? from);
    const f = facts.get(path);
    return f?.status === 'analyzed' && f.analysisGrade === 'exact' ? { path, facts: f } : undefined;
  };

  const originOf = (site: CallSiteFact, from: string): ReadonlySet<string> => {
    const resolved = scopeOf(site, from);
    // An empty answer says exactly that a pure model cannot say — never that
    // the call is absent.
    if (!resolved) return NO_ORIGIN;
    const { path: scope, facts: f } = resolved;
    const landing = (specifier: string): ReadonlySet<string> => landingFrom(scope, specifier);
    if (!site.member) {
      const binding = importBindingOf(f, site.name);
      if (binding) return landing(binding.from);
      // Declared here and imported from nowhere: the function is this file's
      // own. Anything else is a global, an ambient or an injected name.
      return declarationsAt(scope).has(site.name) ? republishedFrom(scope) : NO_ORIGIN;
    }
    // `ns.save()` is that module's own export whenever `ns` is a NAMESPACE
    // binding: its properties are that module's exports, nothing else.
    if (!site.via) return NO_ORIGIN;
    const receiver = importBindingOf(f, site.via);
    if (!receiver) return NO_ORIGIN;
    if (receiver.namespace) return landing(receiver.from);
    // Through a VALUE the module handed over (`hostCore.renderDiagram()`) the
    // property could have been attached anywhere, so the module alone is not
    // an answer — it becomes one only when that module declares the invoked
    // name as well (the object literal's own key, the function it holds).
    // Where it does not, the value was assembled elsewhere and this resolves
    // to nothing rather than to the nearest module in sight.
    const through = landing(receiver.from);
    for (const candidate of through) {
      if (declarationsAt(candidate).has(site.name)) return through;
    }
    return NO_ORIGIN;
  };

  /**
   * The same question, asked one tier weaker: every file the callee CAN have
   * been written in. Three receivers are followed, and every one of them
   * through a NAME the code writes down rather than through a value it holds.
   *
   *   `this.<field>.save()`  through the TYPE the class declares that field
   *                          with — its import binding (type-only or runtime
   *                          alike, since a declared type may be spelled
   *                          either way), else this file when it declares that
   *                          name itself.
   *   `new Class().save()`   through the module the CLASS NAME came from — its
   *                          RUNTIME import binding only, because a
   *                          constructed class is a value and a type-only
   *                          binding could never have built one — else this
   *                          file when it declares that class.
   *   `store.save()`         through the type the file ANNOTATES that name
   *                          with — a parameter's, or an annotated variable
   *                          declaration's — resolved exactly as a field's
   *                          declared type is. A module that wires its
   *                          collaborators as closures (`storeOver(adapter,
   *                          root)`) writes every one of its calls this way,
   *                          and the name it calls through is a plain
   *                          identifier the file declared what it is.
   *
   * All three are POSSIBILITIES and not facts. A declared type says what a
   * collaborator IS, never which class ships the body, so an interface's
   * implementor may live anywhere; a constructed class says where the CLASS
   * was written, never where a method it INHERITS was, and a base class lives
   * in whatever module it likes. The annotated name adds one more reason:
   * these facts are keyed per FILE, so same-named bindings in different
   * functions union their declared types and the answer is wider still. Which
   * is why this tier is separate rather than folded into originOf — a rule may
   * ACCEPT a call on it, and must never accuse one on it. A field or a name
   * the file annotates with nothing, and a class name it cannot place, resolve
   * to nothing, exactly as the proven tier does.
   *
   * A RECEIVER CHAIN (`this.deps.tracker.save()`, `deps.tracker.save()`) is
   * the bag-of-collaborators shape, followed link by link: the root as a
   * field or annotated name is, then each property through the type the
   * shape declaring it writes down for it (memberTypesOf).
   *
   * What a type name is READ as stays the name the code writes. A
   * member-preserving utility (`Pick<Repo, 'find'>`, `Readonly<Repo>`) is read
   * at analysis as the type it wraps, because its members ARE that type's by
   * the language's definition; and an alias that names one type outright is
   * followed ONE hop (aliasTargetOf), since `type Contract = Pick<Repo, …>`
   * is the commonest way a narrowed collaborator is spelled. Nothing further
   * is expanded — a union, an intersection, a mapped type, an alias of an
   * alias — because that would be inference rather than a record of what the
   * code says.
   */
  const possibleOriginsOf = (site: CallSiteFact, from: string): ReadonlySet<string> => {
    const proven = originOf(site, from);
    if (!site.field && !site.constructed && !site.via && !site.returnedBy && !site.enclosingClass && !site.receiverPath) {
      return proven;
    }
    const resolved = scopeOf(site, from);
    if (!resolved) return proven;
    const { path: scope, facts: f } = resolved;
    const out = new Set(proven);
    /** Where a NAME a file writes down leads: its module, else that file when it declares it. */
    const widenThroughAt = (at: string, name: string, specifier: string | undefined): void => {
      const landings = specifier !== undefined
        ? landingFrom(at, specifier)
        : declarationsAt(at).has(name) ? republishedFrom(at) : NO_ORIGIN;
      for (const candidate of landings) out.add(candidate);
    };
    const widenThrough = (name: string, specifier: string | undefined): void => widenThroughAt(scope, name, specifier);
    /**
     * A declared type name, followed wherever it was written down — and, where
     * the module declaring it declares it as an ALIAS naming one type outright
     * (`type Contract = Pick<Repository, 'find'>`), one hop further to the
     * module that type leads to. One hop, as the facts record it: an alias of
     * an alias is not chased.
     */
    const widenThroughType = (typeName: string, at: string = scope, atFacts: SourceFileFacts = f): void => {
      widenThroughAt(at, typeName, typeBindingOf(atFacts, typeName));
      for (const decl of typeDeclarationsOf(at, atFacts, typeName)) {
        const target = aliasTargetOf(decl.facts, decl.name);
        if (target !== undefined) widenThroughAt(decl.path, target, typeBindingOf(decl.facts, target));
      }
      // An interface declared apart from the classes that realize it — the
      // shared contracts file, which no spec need name — leads on to every
      // class implementing it, wherever that class lives.
      const declared = declaringModule(at, atFacts, typeName);
      if (declared) for (const implementor of implementorsOf(declared.path, declared.name)) out.add(implementor);
    };
    if (site.field) for (const typeName of fieldTypesOf(f, site.field)) widenThroughType(typeName);
    // A receiver CHAIN — `this.deps.tracker.save()`, `deps.tracker.save()` —
    // followed link by link through what the code DECLARES each link to be:
    // the root's field or annotated type, then each property's declared type
    // on the shape that declares it, read in the module the shape's name leads
    // to (and one alias hop past it). A link nothing declares ends the walk,
    // so the answer is empty rather than a guess.
    if (site.receiverPath && site.receiverPath.length >= 2) {
      const [root, ...rest] = site.receiverPath;
      const links = [...rest];
      let current: { at: string; facts: SourceFileFacts; type: string }[] = [];
      if (root === 'this') {
        const field = links.shift();
        if (field !== undefined) current = fieldTypesOf(f, field).map(type => ({ at: scope, facts: f, type }));
      } else {
        current = localTypesOf(f, root).map(type => ({ at: scope, facts: f, type }));
      }
      for (const link of links) {
        const next: typeof current = [];
        for (const c of current) {
          for (const decl of typeDeclarationsOf(c.at, c.facts, c.type, true)) {
            for (const type of memberTypesOf(decl.facts, decl.name, link)) next.push({ at: decl.path, facts: decl.facts, type });
          }
        }
        current = next;
      }
      for (const c of current) widenThroughType(c.type, c.at, c.facts);
    }
    if (site.constructed) widenThrough(site.constructed, importBindingOf(f, site.constructed)?.from);
    // A receiver that is a plain identifier the file ANNOTATED. It is asked
    // on top of whatever originOf already proved through an import binding of
    // the same name, never instead of it: both readings are things the file
    // writes down, and this tier's question is what a call CAN have reached.
    if (site.via) for (const typeName of localTypesOf(f, site.via)) widenThroughType(typeName);
    // `this.name()` inside a class's own method: this file, where the class
    // holds a body under the name. A subclass may override it, which is why
    // this is a possibility and never a landing.
    if (site.enclosingClass !== undefined && holdsMemberBody(f, site.name, site.enclosingClass)) {
      for (const candidate of republishedFrom(scope)) out.add(candidate);
    }
    // `fn().name()`: the type fn RETURNS, read where fn itself is written,
    // and followed to the module that declares it — but only to a module
    // holding a body of the name under that type, so an interface's
    // signature never counts and a return the code does not settle reaches
    // nothing.
    if (site.returnedBy !== undefined) {
      for (const fnFile of originOf({ name: site.returnedBy, member: false }, scope)) {
        const at = facts.get(fnFile);
        if (at?.status !== 'analyzed' || at.analysisGrade !== 'exact') continue;
        const typeName = returnTypeOf(at, site.returnedBy);
        if (typeName === undefined) continue;
        const specifier = typeBindingOf(at, typeName);
        const landings = specifier !== undefined
          ? landingFrom(fnFile, specifier)
          : declarationsAt(fnFile).has(typeName) ? republishedFrom(fnFile) : NO_ORIGIN;
        for (const candidate of landings) {
          const there = facts.get(candidate);
          if (there && holdsMemberBody(there, site.name, typeName)) out.add(candidate);
        }
      }
    }
    return out;
  };

  /**
   * Where a type NAME written in a file is DECLARED: that file, when it
   * declares the name, else each module its import binding lands in that
   * declares it (under the name it was published by). Exact grade only. With
   * `throughAlias`, a declaration that is an alias naming one type outright is
   * followed that ONE hop to the declarations of the type it names.
   */
  const typeDeclarationsOf = (
    at: string,
    atFacts: SourceFileFacts,
    typeName: string,
    throughAlias = false,
  ): { path: string; facts: SourceFileFacts; name: string }[] => {
    const found: { path: string; facts: SourceFileFacts; name: string }[] = [];
    const exactFacts = (p: string): SourceFileFacts | undefined => {
      const x = facts.get(p);
      return x?.status === 'analyzed' && x.analysisGrade === 'exact' ? x : undefined;
    };
    const direct = (where: string, whereFacts: SourceFileFacts, name: string): { path: string; facts: SourceFileFacts; name: string }[] => {
      if (whereFacts.declaredNames.includes(name) && typeBindingOf(whereFacts, name) === undefined) {
        return [{ path: where, facts: whereFacts, name }];
      }
      const specifier = typeBindingOf(whereFacts, name);
      if (specifier === undefined) return [];
      const published = importBindingOf(whereFacts, name)?.imported ?? name;
      const out: { path: string; facts: SourceFileFacts; name: string }[] = [];
      for (const candidate of landingFrom(where, specifier)) {
        const there = exactFacts(candidate);
        if (there && there.declaredNames.includes(published)) out.push({ path: candidate, facts: there, name: published });
      }
      return out;
    };
    for (const decl of direct(at, atFacts, typeName)) {
      found.push(decl);
      if (!throughAlias) continue;
      const target = aliasTargetOf(decl.facts, decl.name);
      if (target !== undefined) found.push(...direct(decl.path, decl.facts, target));
    }
    return found;
  };

  /**
   * A module's identity whether or not the run analyzed it: its path with
   * the source extension and a trailing `/index` dropped, so `./contracts.js`
   * written in one file and `../x/contracts` in another meet.
   */
  const moduleKey = (p: string): string =>
    pathKey(p).replace(/\.(d\.)?(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '').replace(/\/index$/, '');
  /**
   * The module a type name written in a file is DECLARED in, and the name that
   * module publishes it under: the module its import binding (type-only or
   * runtime) names, resolved by path — a shared contracts file no spec names is
   * never analyzed, and must still be met — else the file itself.
   */
  const declaringModule = (at: string, atFacts: SourceFileFacts, typeName: string): { path: string; name: string } | undefined => {
    const specifier = typeBindingOf(atFacts, typeName);
    if (specifier === undefined) return { path: at, name: typeName };
    const name = importBindingOf(atFacts, typeName)?.imported ?? typeName;
    const resolved = resolveImport(at, specifier, paths, packages);
    if (resolved) return { path: resolved, name };
    if (!specifier.startsWith('.')) return undefined;
    const dir = pathKey(at).split('/').slice(0, -1);
    for (const part of specifier.split('/')) {
      if (part === '..') dir.pop();
      else if (part !== '.' && part !== '') dir.push(part);
    }
    return { path: dir.join('/'), name };
  };
  /**
   * The files declaring a named class whose `implements` clause names the
   * type `typeName` declared in `path` (analyzed or not), each clause name
   * resolved where the class's own file writes it. Built once, on first ask,
   * over every exact file that records an implements clause.
   */
  let implementors: Map<string, Set<string>> | undefined;
  const implementorsOf = (path: string, typeName: string): ReadonlySet<string> => {
    if (!implementors) {
      implementors = new Map();
      for (const [file, f] of facts) {
        if (f.status !== 'analyzed' || f.analysisGrade !== 'exact' || !f.implementsClauses) continue;
        for (const names of Object.values(f.implementsClauses)) {
          for (const name of names) {
            const declared = declaringModule(file, f, name);
            if (!declared) continue;
            const key = `${moduleKey(declared.path)}#${declared.name}`;
            const set = implementors.get(key) ?? new Set<string>();
            set.add(file);
            implementors.set(key, set);
          }
        }
      }
    }
    return implementors.get(`${moduleKey(path)}#${typeName}`) ?? NO_NAMES;
  };

  /** Whether a file holds a body of `name` bound as a member of `container` — a class's own method, or an object's property. */
  const holdsMemberBody = (f: SourceFileFacts, name: string, container: string): boolean =>
    f.status === 'analyzed' && f.analysisGrade === 'exact'
    && !!f.functionBodies && Object.prototype.hasOwnProperty.call(f.functionBodies, name)
    && f.functionBodies[name].some(b => b.container === container);

  const declarationsAt = (path: string): ReadonlySet<string> =>
    namesAt(declarations, pathKey(path), f => new Set([...f.declaredNames, ...f.exportedNames]));

  const forwardsOf = (start: string, name: string, container?: string): ForwardedName[] => {
    const out: ForwardedName[] = [];
    const listed = new Set<string>();
    const seen = new Set<string>();
    // A hop is a name the file PUBLISHES (optionally as a property of an
    // exported object), or — after an export alias — a name of the file's own
    // SCOPE, which is either its own declaration or an import binding that
    // leads on to the module it came from.
    type Hop = { file: string; name: string; container?: string; scope?: boolean };
    const queue: Hop[] = [{ file: pathKey(start), name, container }];
    while (queue.length) {
      const at = queue.shift()!;
      const key = `${at.scope ? 's' : 'p'}|${at.container ?? ''}|${at.file}#${at.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!listed.has(`${at.file}#${at.name}`)) {
        listed.add(`${at.file}#${at.name}`);
        out.push({ file: at.file, name: at.name });
      }
      const f = facts.get(at.file);
      if (at.scope) {
        const binding = f ? importBindingOf(f, at.name) : undefined;
        if (!binding || binding.namespace) continue;
        const to = resolveImport(at.file, binding.from, paths, packages);
        if (to) queue.push({ file: to, name: binding.imported ?? at.name });
        continue;
      }
      for (const alias of f?.exportAliases ?? []) {
        if (alias.exported !== at.name || alias.container !== at.container) continue;
        queue.push({ file: at.file, name: alias.local, scope: true });
      }
      // An export-from republishes a module binding, never a member.
      if (at.container !== undefined) continue;
      for (const binding of f?.reexportBindings ?? []) {
        const star = binding.exported === '*';
        if (!star && binding.exported !== at.name) continue;
        // A star re-export never republishes a module's default export.
        if (star && at.name === 'default') continue;
        const to = resolveImport(at.file, binding.from, paths, packages);
        if (!to) continue;
        // A star forwards only the names its module actually publishes.
        if (star && !facts.get(to)?.exportedNames.includes(at.name)) continue;
        queue.push({ file: to, name: star ? at.name : binding.local });
      }
    }
    return out;
  };

  return {
    paths,
    exactPaths,
    packages,
    factsAt: (path) => facts.get(pathKey(path)),
    declarationsAt,
    anchorsAt: (path) =>
      namesAt(anchors, pathKey(path), f => new Set([...f.declaredNames, ...f.exportedNames, ...f.anchoredNames])),
    findingAnchorsAt: (path) => namesAt(findingAnchors, pathKey(path), f => new Set(f.anchoredNames)),
    originOf,
    possibleOriginsOf,
    implementorsOf,
    forwardsOf,
    // Realization has begun once any named file is one the run analyzed or
    // could read: missing and escaped are the only statuses that hold nothing.
    holdsAny: (files) => files.some((file) => {
      const status = facts.get(pathKey(file))?.status;
      return status !== undefined && status !== 'missing' && status !== 'escaped';
    }),
  };
}

/**
 * realization_index — which source files realize which components, both ways.
 * ONE walk of the implementations whose contract and component resolve and
 * that do not sit in a chained subproject (a chained child's sourcePaths are
 * relative to its own root, and the child validates them in its own run).
 *
 * The relation is unfiltered on purpose: which files may ACCUSE (exact grade)
 * or count as present (analyzed or unreadable) is rule doctrine, applied by
 * the rule against the code index — not a property of who realizes what.
 */
export function buildRealizationIndex(ctx: RuleContext): RealizationIndex {
  const implsByComponent = new Map<string, ImplementationSpec[]>();
  const implsByPath = new Map<string, ImplementationSpec[]>();
  const filesByComponent = new Map<string, string[]>();
  const filesBySubsystem = new Map<string, string[]>();
  const componentsByPath = new Map<string, ComponentSpec[]>();
  const paths: string[] = [];
  const seenPaths = new Set<string>();

  for (const impl of ctx.implementations) {
    const contract = ctx.interfaceMap.get(impl.contract);
    if (!contract) continue;
    const component = ctx.componentMap.get(contract.component);
    if (!component) continue;
    if (ctx.isInChainedSubproject(component.subsystem)) continue;

    appendUnique(implsByComponent, component.id, impl);
    for (const file of implementationSourceFiles(impl)) {
      const p = pathKey(file);
      if (!seenPaths.has(p)) { seenPaths.add(p); paths.push(p); }
      appendUnique(implsByPath, p, impl);
      appendUnique(filesByComponent, component.id, p);
      appendUnique(filesBySubsystem, component.subsystem, p);
      appendUnique(componentsByPath, p, component, (a, b) => a.id === b.id);
    }
  }

  const NONE_IMPL: ImplementationSpec[] = [];
  const NONE_COMP: ComponentSpec[] = [];
  const NONE_PATH: string[] = [];
  return {
    paths,
    implementationsOf: (compId) => implsByComponent.get(compId) ?? NONE_IMPL,
    implementationsAt: (path) => implsByPath.get(pathKey(path)) ?? NONE_IMPL,
    filesOf: (compId) => filesByComponent.get(compId) ?? NONE_PATH,
    filesIn: (subsystemId) => filesBySubsystem.get(subsystemId) ?? NONE_PATH,
    componentsAt: (path) => componentsByPath.get(pathKey(path)) ?? NONE_COMP,
  };
}

/**
 * import_graph — the resolved import graph over a CLOSED set of source paths.
 * Resolution is pure string matching against that set, so the set is part of
 * the graph's identity: dependency conformance accuses only between
 * component-mapped exact-grade files, while an integration harness is walked
 * over every path the run analyzed.
 *
 * A file's runtime imports are collaboration; its export-from re-exports are
 * surface republication. Together they are the file's TRACES: never an
 * accusation on their own, but enough to realize a declared forwarding edge.
 */
export function buildImportGraph(index: CodeIndex, universe: Set<string>): ImportGraph {
  const imports = new Map<string, Set<string>>();
  const traces = new Map<string, Set<string>>();

  const resolveAll = (from: string, specifiers: string[], into: Set<string>): void => {
    for (const specifier of specifiers) {
      const to = resolveImport(from, specifier, universe, index.packages);
      if (to && to !== from) into.add(to);
    }
  };

  const importsOf = (path: string): ReadonlySet<string> => {
    const cached = imports.get(path);
    if (cached) return cached;
    const facts = index.factsAt(path);
    const out = new Set<string>();
    if (facts?.status === 'analyzed') resolveAll(path, facts.imports, out);
    imports.set(path, out);
    return out;
  };

  const tracesOf = (path: string): ReadonlySet<string> => {
    const cached = traces.get(path);
    if (cached) return cached;
    const facts = index.factsAt(path);
    const out = new Set<string>(importsOf(path));
    if (facts?.status === 'analyzed') resolveAll(path, facts.reexports, out);
    traces.set(path, out);
    return out;
  };

  return {
    paths: [...universe],
    importsOf,
    tracesOf,
    connects: (from, to, allowReverse) => {
      for (const f of from) {
        const forward = tracesOf(f);
        for (const t of to) if (forward.has(t)) return true;
      }
      if (allowReverse) {
        for (const t of to) {
          const reverse = tracesOf(t);
          for (const f of from) if (reverse.has(f)) return true;
        }
      }
      return false;
    },
    reachFrom: (start) => {
      const seen = new Set<string>([start]);
      const stack = [start];
      while (stack.length) {
        const from = stack.pop()!;
        for (const to of tracesOf(from)) {
          if (seen.has(to)) continue;
          seen.add(to);
          stack.push(to);
        }
      }
      return seen;
    },
  };
}

/**
 * ownership_index — which owner privately owns each member block — a pattern,
 * or a Supervisor owning its supervision state — the tree's ONE ownership
 * reading.
 *
 * A claim records an owner only when it is a legal one, and each skip is a
 * finding somewhere else rather than a silent default:
 *  - a RETIRED component records nothing (its migration decides what its owns
 *    becomes, and retired-stereotypes reports it once);
 *  - a claim by a BLOCK other than a Supervisor records nothing
 *    (BLOCK_OWNS_MEMBERS is the whole finding,
 *    so the member it named stays standalone and its dependants are judged as
 *    if the claim were absent);
 *  - an UNRESOLVED member records nothing (INVALID_OWNED_MEMBER);
 *  - an INNER PATTERN records nothing (PATTERN_OWNS_PATTERN, or
 *    SUPERVISOR_CONTAINMENT for a Supervisor claimant — patterns compose at
 *    L1, so its dependants get no visibility finding on top);
 *  - and where two owners claim one block the FIRST claimant stays the
 *    owner, so every later claim is reported against that first owner.
 */
export function buildOwnershipIndex(ctx: RuleContext): OwnershipIndex {
  const ownedBy = new Map<string, string>();
  for (const comp of ctx.components) {
    if (!(isPattern(comp) || comp.componentType === 'Supervisor')) continue;
    for (const memberId of comp.owns) {
      const member = ctx.componentMap.get(memberId);
      if (!member || isPattern(member)) continue;
      if (!ownedBy.has(memberId)) ownedBy.set(memberId, comp.id);
    }
  }
  return {
    ownedMembers: new Set(ownedBy.keys()),
    ownerOf: (memberId) => ownedBy.get(memberId),
  };
}

/**
 * dependency_edges — every dependsOn edge in the tree, resolved once.
 *
 * Five doctrine rules judge these edges, and each of them used to re-pay the
 * same prologue before it could judge anything: walk the components, walk
 * their dependsOn, resolve the id, decide what an unresolved one means, skip
 * an edge with a retired end, tell an intra-subsystem edge from a boundary
 * crossing, and let the governing pack profile license the pair. That prologue
 * is the edge, here, so each rule starts at its own question.
 *
 * The pack `allowedEdges` escape is why this must be ONE reading: it relaxes
 * the whole intra-subsystem matrix, and a matrix split five ways would
 * otherwise repeat the escape five times — where a licensed edge would escape
 * some parts of it and not others.
 */
export function buildDependencyEdges(ctx: RuleContext): DependencyEdges {
  const all: DependencyEdge[] = [];
  const matrix: (DependencyEdge & { to: ComponentSpec })[] = [];

  for (const from of ctx.components) {
    const fromDraft = ctx.isComponentDraft(from.id);
    // The governing profile is a property of the SOURCE component, so it is
    // read once per component rather than once per edge.
    const profile = ctx.ext.profiles[ctx.getComponentProfile(from.id)];

    for (const ref of from.dependsOn) {
      const to = ctx.componentMap.get(ref);
      if (!to) {
        all.push(offTreeEdge(ctx, from, ref, fromDraft));
        continue;
      }
      const edge = resolvedEdge(ctx, from, ref, to, fromDraft, profile);
      all.push(edge);
      if ((edge.reach === 'internal' || edge.reach === 'shared') && !edge.licensed) matrix.push(edge);
    }
  }

  return { all, matrix };
}

/**
 * One edge whose ref names a component of this tree, classified exactly as the
 * tree's own edges are: a library call, an intra-subsystem edge or a boundary
 * crossing, with its retirement, draft context and pack licence.
 *
 * Exported because the same reading answers a HYPOTHETICAL edge — the one a
 * forwarder's caller would need to reach the target directly — and a second
 * classification for that question would be the drift this one exists to
 * prevent. The governing profile may be handed in when the caller already
 * read it; it is read from the source component otherwise.
 */
export function resolvedEdge(
  ctx: RuleContext,
  from: ComponentSpec,
  ref: string,
  to: ComponentSpec,
  fromDraft: boolean = ctx.isComponentDraft(from.id),
  profile: RuleContext['ext']['profiles'][string] | undefined = ctx.ext.profiles[ctx.getComponentProfile(from.id)],
): DependencyEdge & { to: ComponentSpec } {
  // A library call: the target is an InProcess Portal of ANOTHER project
  // (a contained member). Classified once, here, so no boundary or matrix
  // rule needs its own exemption; library-calls judges it alone.
  if (isLibraryTarget(to) && ctx.projectOf(to.id) !== ctx.projectOf(from.id)) {
    const resolution = ctx.resolveCrossProject(from.id, 'dependsOn', ref);
    return {
      from, ref, to, reach: 'library',
      ...(resolution ? { resolution } : {}),
      draftContext: fromDraft || ctx.isComponentDraft(to.id),
      licensed: false,
    };
  }
  return {
    from,
    ref,
    to,
    reach: edgeReachInTree(ctx, from, to),
    draftContext: fromDraft || ctx.isComponentDraft(to.id),
    licensed: profile?.allowedEdges?.some(
      e => e.from.includes(from.componentType) && e.to.includes(to.componentType),
    ) ?? false,
  };
}

/**
 * spec_ids — every spec id in the tree, each carrying the kind label its
 * findings name it by, in subsystem, component, interface, implementation,
 * type order.
 *
 * The id hygiene rules judge ids and nothing else. Reaching them meant
 * unrolling the same check across five typed collections, once per rule — the
 * walk was most of what those narratives said. It is one list here, so each
 * rule is one loop over one question.
 *
 * Every id is returned, in scope or not: which specs a rule may ACCUSE is the
 * stance that rule states for itself (ctx.isSpecInScope), never a filter the
 * read model applies on its behalf.
 */
export function buildSpecIds(ctx: RuleContext): SpecId[] {
  const out: SpecId[] = [];
  for (const s of ctx.subsystems) out.push({ id: s.id, kind: 'Subsystem' });
  for (const c of ctx.components) out.push({ id: c.id, kind: 'Component' });
  for (const i of ctx.interfaces) out.push({ id: i.id, kind: 'Interface' });
  for (const im of ctx.implementations) out.push({ id: im.id, kind: 'Implementation' });
  for (const t of ctx.types) out.push({ id: t.id, kind: 'Type' });
  return out;
}

/**
 * resolved_methods — every implementation method whose descent resolves, in
 * implementation order then method order, each with the component it realizes,
 * the file that realizes it (the method's sourcePath, else the
 * implementation's) and the draft context a finding on it takes.
 *
 * The descent is the same six hops in rule after rule — implementation,
 * contract, component, chained-subproject skip, method, source file — and it
 * is plumbing in all of them: an implementation whose contract or component
 * does not resolve is a hierarchy finding, and a chained child's sourcePaths
 * are relative to its own root, so the child validates them in its own run.
 *
 * The file is handed over RAW, exactly as the spec names it, because that is
 * the string a finding quotes. Whether it exists, what grade it was analyzed
 * at and whether the conformance dial lets the method be judged at all are
 * NOT decided here: that is the honesty stance each rule owes its reader, and
 * it stays written where the reader reads the accusation.
 */
export function buildImplementationMethods(ctx: RuleContext): ResolvedMethod[] {
  const out: ResolvedMethod[] = [];
  for (const impl of ctx.implementations) {
    const contract = ctx.interfaceMap.get(impl.contract);
    if (!contract) continue;
    const component = ctx.componentMap.get(contract.component);
    if (!component) continue;
    if (ctx.isInChainedSubproject(component.subsystem)) continue;

    const draftContext = ctx.isImplementationDraft(impl);
    for (const method of impl.methods) {
      const sourceFile = methodSourceFile(method, impl.sourcePath);
      out.push({
        implementation: impl,
        method,
        component,
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        draftContext,
      });
    }
  }
  return out;
}

/**
 * The implementation methods a signature rule judges: every method an
 * implementation lists, and, for an abstraction's implementation, every
 * contract method it does not list as well. An abstraction's L4 carries code
 * linkage only and its methods are realized by declaration, so it may list
 * none of them (contract-symmetry); its declaration is still compared with
 * each, under the method's own name, from the implementation's file.
 */
export function signatureMethods(ctx: RuleContext): ResolvedMethod[] {
  const listed = ctx.implementationMethods();
  const out = [...listed];
  const seen = new Set(listed.map(m => `${m.implementation.id}#${m.method.name}`));
  for (const impl of ctx.implementations) {
    const contract = ctx.interfaceMap.get(impl.contract);
    if (!contract) continue;
    const component = ctx.componentMap.get(contract.component);
    if (!component || component.abstract !== true) continue;
    if (ctx.isInChainedSubproject(component.subsystem)) continue;
    const draftContext = ctx.isImplementationDraft(impl);
    for (const contractMethod of contract.methods) {
      if (seen.has(`${impl.id}#${contractMethod.name}`)) continue;
      const method = { name: contractMethod.name, narrative: [] } as MethodImplementation;
      out.push({
        implementation: impl,
        method,
        component,
        ...(impl.sourcePath !== undefined ? { sourceFile: impl.sourcePath } : {}),
        draftContext,
      });
    }
  }
  return out;
}

/** The three reaches a ref that resolved in this tree (and stayed a tree edge) can have. */
type EdgeReachResolved = 'internal' | 'shared' | 'cross-subsystem';

/** Inside one subsystem, into another's shared Adapter, or across a boundary. */
function edgeReachInTree(ctx: RuleContext, from: ComponentSpec, to: ComponentSpec): EdgeReachResolved {
  if (to.subsystem === from.subsystem) return 'internal';
  return ctx.sharedSet.get(to.subsystem)?.has(to.id) ? 'shared' : 'cross-subsystem';
}

/** Whether a component is a library surface: a Portal entered in-process. */
function isLibraryTarget(to: ComponentSpec): boolean {
  return to.componentType === 'Portal' && to.transport === 'InProcess';
}

/**
 * A ref that names no component in this tree. A ref that leaves the project
 * carries the owner's resolution (resolveCrossProject): resolved, it is judged
 * on the contract entry it lands on — a declared external's pin or a foreign
 * snapshot (`surface`); foreign snapshots that disagree make it `ambiguous`;
 * any other outcome is `cross-project`, project-boundaries' single finding. A
 * local id that names nothing is `missing`, the typo it always was.
 */
function offTreeEdge(ctx: RuleContext, from: ComponentSpec, ref: string, fromDraft: boolean): DependencyEdge {
  const base = { from, ref, draftContext: fromDraft, licensed: false };
  const resolution = ctx.resolveCrossProject(from.id, 'dependsOn', ref);
  if (!resolution) return { ...base, reach: 'missing' };
  const surface = ctx.resolveSurfaceRef(ref, from.subsystem);
  if (surface.kind === 'ambiguous' && resolution.outcome === 'ambiguous') return { ...base, reach: 'ambiguous', surface, resolution };
  if (surface.kind === 'resolved' && resolution.outcome === 'resolved') {
    // A contract entry backed by an InProcess Portal is a library: any
    // component may call it directly, and library-calls judges it.
    const reach = surface.entry.transport === 'InProcess' ? 'library' : 'surface';
    return { ...base, reach, surface, resolution };
  }
  return { ...base, reach: 'cross-project', resolution };
}

// ---------------------------------------------------------------------------
// An abstraction's implements chain (rule_context.abstractionsOf / implementersOf).
// ---------------------------------------------------------------------------

/**
 * Whether an `implements` entry is local to the project that writes it. A bare
 * id always is. A qualified one is only when it is the key the loader bound a
 * contained project's own component to: the same project as the contract's.
 * Every other qualified entry is another project's `alias::name` extension point.
 */
export function isLocalEntry(
  components: ReadonlyMap<string, ComponentSpec>,
  projectOf: (specId: string) => string,
  specId: string,
  entry: string,
): boolean {
  return !entry.includes('::') || (components.has(entry) && projectOf(entry) === projectOf(specId));
}

/**
 * Whether a method's signature source (`signatureFrom`) reaches a project this
 * run could not read: signature-sources' step unread-producer, which leaves the
 * source unjudged, and the reason implements-contracts and
 * implements-consistency compare nothing it would have carried. The run's own
 * resolution decides, asked for the contract that stores the method as the scan
 * recorded the reference: at `signatureFrom` with the source up to its method,
 * or at `type` with the whole of one that names no method. A source inside this
 * project has none recorded, and is never unread.
 */
export function signatureSourceUnread(ctx: RuleContext, interfaceId: string, source: string | undefined): boolean {
  if (source === undefined) return false;
  const dot = source.lastIndexOf('.');
  const namesMethod = dot > 0 && dot < source.length - 1;
  const outcome = (namesMethod
    ? ctx.resolveCrossProject(interfaceId, 'signatureFrom', source.slice(0, dot))
    : ctx.resolveCrossProject(interfaceId, 'type', source))?.outcome;
  return outcome === 'unavailable' || outcome === 'unpinned';
}

/**
 * The two chain queries of rule_context, read from the contracts' `implements`
 * entries on first ask and kept. A path stops at a component already visited,
 * so a cyclic design answers instead of looping.
 */
export function implementsChain(
  components: ReadonlyMap<string, ComponentSpec>,
  interfaces: readonly InterfaceSpec[],
  projectOf: (specId: string) => string,
): { abstractionsOf(componentId: string): string[]; implementersOf(abstractionId: string): string[] } {
  let edges: { up: Map<string, Set<string>>; down: Map<string, Set<string>> } | undefined;
  const link = (map: Map<string, Set<string>>, from: string, to: string): void => {
    map.set(from, (map.get(from) ?? new Set<string>()).add(to));
  };
  const read = (): NonNullable<typeof edges> => {
    if (edges) return edges;
    const up = new Map<string, Set<string>>();
    const down = new Map<string, Set<string>>();
    for (const intf of interfaces) {
      for (const entry of intf.implements ?? []) {
        if (!isLocalEntry(components, projectOf, intf.id, entry)) {
          link(up, intf.component, entry); // an extension point is answered and never walked past
        } else if (components.get(entry)?.abstract === true) {
          link(up, intf.component, entry);
          if (components.has(intf.component)) link(down, entry, intf.component);
        }
      }
    }
    edges = { up, down };
    return edges;
  };
  const closure = (next: Map<string, Set<string>>, from: string, walks: (id: string) => boolean): string[] => {
    const found = new Set<string>();
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      for (const id of next.get(queue[i]) ?? []) {
        if (found.has(id)) continue;
        found.add(id);
        if (walks(id)) queue.push(id);
      }
    }
    return [...found];
  };
  const isAbstract = (id: string): boolean => components.get(id)?.abstract === true;
  const above = new Map<string, string[]>();
  const below = new Map<string, string[]>();
  return {
    abstractionsOf(componentId) {
      if (!above.has(componentId)) above.set(componentId, closure(read().up, componentId, isAbstract));
      return above.get(componentId)!;
    },
    implementersOf(abstractionId) {
      if (!below.has(abstractionId)) below.set(abstractionId, closure(read().down, abstractionId, isAbstract));
      return below.get(abstractionId)!;
    },
  };
}

// ---------------------------------------------------------------------------
// An abstraction's declaration, as the code conformance rules read it.
//
// An abstraction (a component marked abstract) has no body: its methods are
// the members of the interface, trait, Protocol or abstract class its file
// declares. That declaration is compared with its contract where a body would
// be (param-conformance, async-conformance, the return annotation), and is
// promised surface of its file (export-conformance). All three read the shape
// the same way, here.
// ---------------------------------------------------------------------------

/** The class name a component id is written as in code: notice-sender → NoticeSender. */
function componentCodeName(componentId: string): string {
  const local = componentId.slice(componentId.lastIndexOf('::') + 1);
  return local.split(/[_\-]/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join('');
}

const holdsOwn = (record: object | undefined, name: string): boolean => !!record && Object.prototype.hasOwnProperty.call(record, name);

/**
 * The shapes of a file a data-model or realization check may judge. A Python
 * Protocol is read for its signatures only (its shape carries them, which no
 * declarative class's does): it is no record of fields, so the type checks and
 * the realization's table-only reading see the file as they did before.
 */
export function judgedShapes(facts: SourceFileFacts): Record<string, TypeShapeFact> {
  const shapes = facts.typeShapes ?? {};
  if (facts.language !== 'python') return shapes;
  return Object.fromEntries(Object.entries(shapes).filter(([, shape]) => shape.signatures === undefined));
}

/**
 * Whether a shape is a DECLARATION, as the reader that read it says
 * (type_shape_fact.declaration): an interface, a trait, a Protocol, a type
 * literal, or an abstract class, whatever constructor, helpers or default
 * bodies the class also holds. A concrete class is behaviour, and declares
 * nothing a caller holds.
 */
function isDeclaration(shape: TypeShapeFact): boolean {
  return shape.declaration === true;
}

/**
 * The shapes of a file that declare a member: those whose signatures hold it by
 * its own name (never an Object.prototype name it does not declare). Where the
 * file declares several that hold it, the one named as the component's code name
 * is the abstraction's own; where none is, every one stays a candidate, and
 * what a caller judges is only what they all say.
 */
function holdingShapes(facts: SourceFileFacts, member: string, component: Pick<ComponentSpec, 'id'>, byMethods = false): [string, TypeShapeFact][] {
  const shapes = facts.typeShapes ?? {};
  const holding = Object.entries(shapes).filter(([, shape]) => (holdsOwn(shape.signatures, member) || (byMethods && shape.methods.includes(member))) && isDeclaration(shape));
  if (holding.length <= 1) return holding;
  const wanted = nameKey(componentCodeName(component.id));
  const named = holding.filter(([name]) => nameKey(name) === wanted);
  return named.length > 0 ? named : holding;
}

/** What an abstraction's method says in its declaration, one entry per signature (per overload, per candidate shape). */
export interface DeclaredReading {
  /** Each signature's parameters. */
  params: ParameterFact[][];
  /** Each signature's return annotation as written, null where it states none. */
  returns: (string | null)[];
  /** How many of the signatures complete later. */
  completing: number;
}

/**
 * The signatures a file's declaration states for an abstraction's method: the
 * member of the shape it declares under the method's code name. Undefined where
 * the file was read by no reader that records member signatures (below exact
 * grade, a language without one), or declares no such member: nothing is then
 * compared, and nothing guessed from a name.
 */
export function declaredReading(facts: SourceFileFacts, symbol: string, component: Pick<ComponentSpec, 'id'>): DeclaredReading | undefined {
  const signatures: MemberSignatureFact[] = holdingShapes(facts, symbol, component)
    .flatMap(([, shape]) => (shape.signatures as Record<string, MemberSignatureFact[]>)[symbol]);
  if (signatures.length === 0) return undefined;
  return {
    params: signatures.map(s => s.params),
    returns: signatures.map(s => s.returns ?? null),
    completing: signatures.filter(s => s.completesLater).length,
  };
}

/**
 * The names of the shapes a file declares that realize an abstraction: for each
 * of its methods (by code name), the interface, trait, Protocol or class holding
 * it, selected as declaredReading selects. What export-conformance promises.
 */
export function declaringShapeNames(facts: SourceFileFacts, symbols: Iterable<string>, component: Pick<ComponentSpec, 'id'>): Set<string> {
  const names = new Set<string>();
  for (const symbol of symbols) for (const [name] of holdingShapes(facts, symbol, component, true)) names.add(name);
  return names;
}

// ---------------------------------------------------------------------------
// A contract method's names in one file's code: naming_rule_config.
// methodCodeNames in the language the code model read that file as (else its
// extension's, else the fallback — the subsystem's targetLanguage). Every
// conformance lookup of a contract or type method asks here, so add_parcel in
// a Rust file and AddParcel in a C# file are the contract's addParcel.
// ---------------------------------------------------------------------------

/**
 * The names a method may carry in `file`, the rendered one first, its
 * siblings (the stored names and declared symbols of its contract's or type's
 * other methods, siblingsIn) deciding clashes.
 */
export function codeNamesAt(code: CodeIndex | undefined, file: string | undefined, name: string, symbol?: string, fallbackLanguage?: string, siblings?: ReadonlySet<string>): string[] {
  return methodCodeNames(name, symbol, codeLanguageOf(code, file, fallbackLanguage), siblings);
}

/**
 * The language a file of an implementation is read as when neither the code
 * model nor the extension names one: the target language of the subsystem its
 * contract's component sits in — the fallback every code-name lookup passes.
 */
export function implementationTargetLanguage(ctx: RuleContext, impl: { contract: string }): string | undefined {
  const component = ctx.interfaceMap.get(impl.contract)?.component;
  return ctx.targetLanguageFor(component !== undefined ? ctx.componentMap.get(component)?.subsystem : undefined);
}

const siblingMemo = new WeakMap<RuleContext, Map<string, SiblingIndex>>();

/**
 * The siblings naming_rule_config.methodCodeNames is given for one method of
 * a contract, by the one set rule (siblingIndex): `contract` is the
 * contract's id (the implementation's `contract`), else the component whose
 * contract declares the method; `declared` the implementation (its rows and
 * its sourcePath), else the contract's stored names alone. Only siblings
 * looked up in the method's own file count, and names render in the language
 * the lookup reads that file as (the code model's, else the extension's, else
 * the subsystem's targetLanguage). One index per contract and realization per
 * run, each method's set computed once.
 */
export function siblingsIn(
  ctx: RuleContext,
  at: { contract?: string; component?: string },
  method: string,
  declared?: { id?: string; sourcePath?: string; methods: readonly { name: string; symbol?: string; sourcePath?: string }[] },
): ReadonlySet<string> {
  let perRun = siblingMemo.get(ctx);
  if (!perRun) siblingMemo.set(ctx, (perRun = new Map()));
  const contract = at.contract !== undefined
    ? ctx.interfaceMap.get(at.contract)
    : (ctx.interfacesByComponent.get(at.component ?? '') ?? []).find((i) => i.methods.some((m) => m.name === method));
  const memo = declared === undefined || declared.id !== undefined;
  const key = `${contract?.id ?? at.component ?? ''}|${declared?.id ?? ''}`;
  let index = memo ? perRun.get(key) : undefined;
  if (!index) {
    const code = ctx.codeIndex();
    const target = ctx.targetLanguageFor(contract ? ctx.componentMap.get(contract.component)?.subsystem : at.component ? ctx.componentMap.get(at.component)?.subsystem : undefined);
    // One realization at a time: with none named, the contract's stored names alone.
    index = siblingIndex(contract?.methods, declared?.methods ?? [], {
      defaultFile: declared?.sourcePath || undefined,
      languageOf: (file) => codeLanguageOf(code, file ? pathKey(file) : undefined, target),
    });
    if (memo) perRun.set(key, index);
  }
  return index.of(method);
}

/** The one of `names` the file holds a function body under, else the first (the rendered one). */
export function bodyNameAt(code: CodeIndex, file: string, names: readonly string[]): string {
  const bodies = code.factsAt(file)?.functionBodies;
  if (bodies) {
    const held = names.find((n) => Object.prototype.hasOwnProperty.call(bodies, n));
    if (held !== undefined) return held;
  }
  return names[0];
}

const byCodeNameMemo = new WeakMap<RuleContext, Map<string, ReadonlyMap<string, string>>>();

/**
 * Every name a component's contract methods answer to in code, mapped to the
 * contract method's own name: for each method, its name as the contract
 * writes it and every name naming_rule_config.methodCodeNames gives it in each
 * realizing implementation's file (a per-method symbol as written and
 * rendered, else the name rendered in that file's language). Memoized per run.
 */
export function contractMethodsByCodeName(ctx: RuleContext, componentId: string): ReadonlyMap<string, string> {
  let perRun = byCodeNameMemo.get(ctx);
  if (!perRun) byCodeNameMemo.set(ctx, (perRun = new Map()));
  const known = perRun.get(componentId);
  if (known) return known;
  const out = new Map<string, string>();
  const code = ctx.codeIndex();
  const fallback = ctx.targetLanguageFor(ctx.componentMap.get(componentId)?.subsystem);
  // The stored names first: no method's code name may take another's own name.
  for (const m of ctx.interfaceMethodsOf(componentId)) if (!out.has(m.name)) out.set(m.name, m.name);
  for (const contract of ctx.interfacesByComponent.get(componentId) ?? []) {
    for (const impl of ctx.implementationsByContract.get(contract.id) ?? []) {
      for (const m of contract.methods) {
        const entry = impl.methods.find((x) => x.name === m.name);
        const file = methodSourceFile(entry ?? {}, impl.sourcePath);
        const siblings = siblingsIn(ctx, { contract: contract.id }, m.name, impl);
        for (const name of codeNamesAt(code, file ? pathKey(file) : undefined, m.name, entry?.symbol, fallback, siblings)) {
          if (!out.has(name)) out.set(name, m.name);
        }
      }
    }
  }
  perRun.set(componentId, out);
  return out;
}

/**
 * The anchor a method's function is read under in `file`: the first of its
 * code names (naming_rule_config.methodCodeNames in that file's language) the
 * file holds a body under, else the rendered one.
 */
export function methodAnchorAt(code: CodeIndex, file: string, name: string, symbol?: string, fallbackLanguage?: string, siblings?: ReadonlySet<string>): string {
  return bodyNameAt(code, file, codeNamesAt(code, file, name, symbol, fallbackLanguage, siblings));
}

/**
 * The name a method's signature is read under in a file: the first of its
 * code names (naming_rule_config.methodCodeNames in that file's language) the
 * file records a signature for — for an abstraction, its declaration's member
 * signatures (declaredReading); else a function's parameters — else the
 * rendered one.
 */
export function signatureNameAt(
  code: CodeIndex,
  file: string,
  facts: SourceFileFacts,
  method: { name: string; symbol?: string },
  component: Pick<ComponentSpec, 'id' | 'abstract'> | undefined,
  siblings?: ReadonlySet<string>,
  fallbackLanguage?: string,
): string {
  const names = codeNamesAt(code, file, method.name, method.symbol, fallbackLanguage, siblings);
  return names.find((n) => (component?.abstract === true
    ? declaredReading(facts, n, component) !== undefined
    : facts.functionParams !== undefined && Object.prototype.hasOwnProperty.call(facts.functionParams, n))) ?? names[0];
}

/** The projects of the family by their folder, per run: what a landing in another project's code is looked up by. */
const projectsByFolderMemo = new WeakMap<RuleContext, Map<string, string>>();
const folderKey = (dir: string): string => posix.normalize(dir.replace(/\\/g, '/')).replace(/\/$/, '').toLowerCase();

/** Whether a file, by its path from the analyzed root, is another project's: outside the root, or in a member project's folder inside it (a part's folder is this project's own). */
const memberFoldersMemo = new WeakMap<RuleContext, string[]>();
export function inAnotherProject(ctx: RuleContext, file: string): boolean {
  if (file.startsWith('../')) return true;
  let members = memberFoldersMemo.get(ctx);
  if (!members) {
    const root = `${folderKey(ctx.codeModel.projectRoot)}/`;
    members = (ctx.projectFamily?.nodes ?? []).flatMap((node) => {
      const at = node.namespace !== '' && node.directory ? `${folderKey(node.directory)}/` : '';
      return at.length > root.length && at.startsWith(root) ? [at.slice(root.length)] : [];
    });
    memberFoldersMemo.set(ctx, members);
  }
  const path = file.toLowerCase();
  return members.some((folder) => path.startsWith(folder));
}

/**
 * The verbs another project exports under the name of a call into its code (resolved_call_fact.foreign), each as
 * `component.method`: the project by its folder in the family, its components by its L0 export table as this run
 * loaded it, the method under one of its code names. The NAME only: that project's code is not read, so whether the
 * call is one of them is not known here, and no component of that project is accused on it. Empty when no exported verb has that name.
 */
export function foreignVerbsNamed(ctx: RuleContext, target: ForeignCallTargetFact): string[] {
  let projects = projectsByFolderMemo.get(ctx);
  if (!projects) {
    projects = new Map((ctx.projectFamily?.nodes ?? []).flatMap((node) => (node.namespace !== '' && node.directory ? [[folderKey(node.directory), node.namespace] as const] : [])));
    projectsByFolderMemo.set(ctx, projects);
  }
  const project = projects.get(folderKey(posix.join(ctx.codeModel.projectRoot.replace(/\\/g, '/'), target.project)));
  if (project === undefined) return [];
  const table = (ctx.exportTables ?? []).find((t) => t.level === 'project' && t.owner === project);
  return [...new Set((table?.entries ?? []).flatMap((entry) => (entry.component ? [entry.component] : [])))].flatMap((id) => {
    const verb = contractMethodsByCodeName(ctx, id).get(target.member);
    return verb === undefined ? [] : [`${id}.${verb}`];
  });
}
