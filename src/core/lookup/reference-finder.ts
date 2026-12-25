import * as path from 'path';
import {
  scanAllSpecs,
  projectFamily,
  exportUsage,
  loadProjectConfig,
  resolveProjectExports,
} from '../adapters/validator-core.js';
import { current } from './code-model-loader.js';
import { find } from './spec-search.js';
import { findTestsReferencing } from '../source-analysis.js';
import { buildCodeIndex, closedCallSites } from '../rules/read-model.js';
import { getProjectRoot } from '../../utils/fs.js';
import { callSitesOf, factsFor, languageOfSourcePath, pathKey, type CodeModel, type ResolvedCallFact, type SourceFileFacts } from '../../models/code-model.js';
import { methodCodeNames, siblingIndex, siblingNamesOf, type SiblingIndex } from '../../models/method-names.js';
import { specIndexReferencesTo, specIndexMethodReferences, type SpecRef, type SpecReference } from '../../models/specs.js';
import type { ResolvedExport } from '../../models/exports.js';
import type {
  LookupAgreement,
  LookupImpact,
  LookupMatch,
  LookupPlace,
  LookupReference,
  LookupReferencesResult,
  LookupWaiver,
} from '../../models/lookup.js';

type Index = ReturnType<typeof scanAllSpecs>;

/** One method as its code is searched: its stored name, symbol and file, and its siblings (the stored names and declared symbols of its contract's or type's other methods). */
interface Searched {
  name: string;
  symbol?: string;
  sourcePath?: string;
  siblings?: ReadonlySet<string>;
}

/** One lookup's sibling indexes, one per implementation: every method's set built in one pass and kept for that lookup. */
type SiblingMemo = Map<Index['implementations'][number], SiblingIndex>;

/** The siblings of one method of an implementation, by the one set rule (siblingIndex over its contract and its rows). */
function implSiblings(index: Index, impl: Index['implementations'][number], name: string, memo: SiblingMemo): Set<string> {
  let siblings = memo.get(impl);
  if (!siblings) {
    siblings = siblingIndex(index.interfaces.find((i) => i.id === impl.contract)?.methods, impl.methods, { defaultFile: impl.sourcePath });
    memo.set(impl, siblings);
  }
  return siblings.of(name);
}

/** What a target is realized as: the files and symbol the code is searched for, and the specs that speak for it. */
interface Subject {
  refs: SpecRef[];
  method?: { component: string; name: string };
  /** A field's references are its type's: they name the type, not the field. */
  viaType: boolean;
  files: string[];
  symbol?: string;
  /** The code names a call must land on to count; absent for a file, where any call into it does. */
  symbols?: Set<string>;
  searched: Searched[];
  specIds: Set<string>;
  /** Ids the design's prose may name, and the bare names it may use instead. */
  ids: string[];
  names: string[];
  methodName?: string;
  /** For a method of an abstraction: each abstraction below it that restates it, and the contracts below it (any depth) restating it. */
  below?: { abstractions: string[]; contracts: { id: string; component: string }[] };
}

/**
 * The components implementing `component` through a local implements entry, at
 * any depth: the abstractions among them (the ones callers may reach it
 * through) and every contract of theirs that restates `method`.
 */
function implementersBelow(index: Index, component: string, method: string): NonNullable<Subject['below']> {
  const abstractions: string[] = [];
  const contracts: { id: string; component: string }[] = [];
  const seen = new Set<string>([component]);
  let frontier = [component];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const intf of index.interfaces) {
      if (!(intf.implements ?? []).some((e) => frontier.includes(e))) continue;
      if (!intf.methods.some((m) => m.name === method)) continue;
      if (!contracts.some((c) => c.id === intf.id)) contracts.push({ id: intf.id, component: intf.component });
      if (!seen.has(intf.component)) {
        seen.add(intf.component);
        next.push(intf.component);
        if (index.components.find((c) => c.id === intf.component)?.abstract === true) abstractions.push(intf.component);
      }
    }
    frontier = next;
  }
  return { abstractions, contracts };
}

const LEVEL: Record<Exclude<LookupImpact, 'none' | 'public'>, number> = { component: 0, subsystem: 1, project: 2, family: 3 };

/**
 * The names a method may carry in its realizing file's code
 * (naming_rule_config.methodCodeNames in that file's language), so add_parcel
 * in a Rust file and AddParcel in a C# file are the contract's addParcel.
 */
function codeNamesOf(searched: Searched): string[] {
  return methodCodeNames(searched.name, searched.symbol, searched.sourcePath ? languageOfSourcePath(searched.sourcePath) : undefined, searched.siblings);
}

/** The siblingNames map a test search is given: keyed by stored name, the intersection of the sibling sets of every searched method sharing it. */
function siblingNamesMap(searched: readonly Searched[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const s of searched) {
    if (!s.siblings) continue;
    const held = out.get(s.name);
    out.set(s.name, held ? new Set([...held].filter((n) => s.siblings!.has(n))) : new Set(s.siblings));
  }
  return out;
}

function subjectOf(index: Index, target: LookupMatch, memo: SiblingMemo): Subject {
  const subject = subjectFor(index, target, memo);
  if (target.kind === 'file') return subject;
  // A type is found under its own code name; a method (a contract's or a type's) under each of its code names.
  if (target.kind === 'type') return { ...subject, symbols: subject.symbol !== undefined ? new Set([subject.symbol]) : new Set(subject.searched.map((s) => s.symbol ?? s.name)) };
  return { ...subject, symbols: new Set(subject.searched.flatMap(codeNamesOf)) };
}

function subjectFor(index: Index, target: LookupMatch, memo: SiblingMemo): Subject {
  const empty: Subject = { refs: [], viaType: false, files: [], searched: [], specIds: new Set([target.id]), ids: [target.id], names: [target.name] };
  const implsOfComponent = (component: string) =>
    index.implementations.filter((impl) => index.interfaces.some((i) => i.id === impl.contract && i.component === component));
  const searchedOf = (impls: Index['implementations']) =>
    impls.flatMap((impl) => impl.methods.map((m) => ({ name: m.name, symbol: m.symbol, sourcePath: m.sourcePath ?? impl.sourcePath, siblings: implSiblings(index, impl, m.name, memo) })));
  const filesOf = (impls: Index['implementations']): string[] => [...new Set(impls.flatMap((impl) =>
    [impl.sourcePath, ...impl.methods.map((m) => m.sourcePath)].filter((p): p is string => !!p).map(pathKey)))];

  switch (target.kind) {
    case 'file':
      return { ...empty, files: [pathKey(target.id)], names: [] };
    case 'component': {
      const impls = implsOfComponent(target.id);
      return {
        ...empty, refs: [{ kind: 'component', id: target.id }], files: filesOf(impls), searched: searchedOf(impls),
        specIds: new Set([target.id, ...index.interfaces.filter((i) => i.component === target.id).map((i) => i.id), ...impls.map((i) => i.id)]),
      };
    }
    case 'interface': {
      const impls = index.implementations.filter((i) => i.contract === target.id);
      const component = index.interfaces.find((i) => i.id === target.id)?.component;
      return {
        ...empty, refs: [{ kind: 'interface', id: target.id }], files: filesOf(impls), searched: searchedOf(impls),
        specIds: new Set([target.id, ...(component ? [component] : []), ...impls.map((i) => i.id)]),
      };
    }
    case 'implementation': {
      // Nothing in a design refers to an implementation: who uses it uses the component it realizes, through its contract.
      const impl = index.implementations.find((i) => i.id === target.id);
      const component = index.interfaces.find((i) => i.id === impl?.contract)?.component;
      const realized: SpecRef[] = [
        ...(component ? [{ kind: 'component' as const, id: component }] : []),
        ...(impl?.contract ? [{ kind: 'interface' as const, id: impl.contract }] : []),
      ];
      return {
        ...empty, refs: [{ kind: 'implementation', id: target.id }, ...realized], files: impl ? filesOf([impl]) : [], searched: impl ? searchedOf([impl]) : [],
        specIds: new Set([target.id, ...realized.map((r) => r.id)]),
      };
    }
    case 'type': {
      const type = index.types.find((t) => t.id === target.id);
      const symbol = type?.symbol ?? type?.name;
      return {
        ...empty, refs: [{ kind: 'type', id: target.id }], files: type?.sourcePath ? [pathKey(type.sourcePath)] : [], symbol,
        searched: type && symbol ? [{ name: type.name, symbol, sourcePath: type.sourcePath }] : [],
      };
    }
    case 'field': {
      const owner = target.id.slice(0, target.id.lastIndexOf('.'));
      return { ...empty, refs: [{ kind: 'type', id: owner }], viaType: true, names: [] };
    }
    case 'group': return { ...empty, refs: [{ kind: 'group', id: target.id }] };
    case 'subsystem': return { ...empty, refs: [{ kind: 'subsystem', id: target.id }] };
    case 'method':
    case 'endpoint': {
      const cut = target.id.lastIndexOf('.');
      const owner = target.id.slice(0, cut);
      const name = target.id.slice(cut + 1);
      const type = index.types.find((t) => t.id === owner);
      if (type) {
        const m = (type.methods ?? []).find((tm) => tm.name === name);
        const file = m?.sourcePath ?? type.sourcePath;
        const symbol = m?.symbol ?? name;
        return {
          ...empty, refs: [{ kind: 'type', id: owner }], viaType: true, files: file ? [pathKey(file)] : [], symbol,
          searched: [{ name, symbol, sourcePath: file, siblings: siblingNamesOf(name, type.methods, type.methods, { defaultFile: type.sourcePath }) }], specIds: new Set([owner]), methodName: name, names: name.length >= 5 ? [name] : [],
        };
      }
      const contracts = index.interfaces.filter((i) => i.component === owner && i.methods.some((m) => m.name === name));
      // An implementation realizes the method in its own sourcePath unless a method entry names another
      // file: an abstraction's implementation often lists no methods at all (code linkage only).
      const realizes = (impl: Index['implementations'][number]): boolean => impl.methods.some((m) => m.name === name) || !!impl.sourcePath;
      const impls = index.implementations.filter((impl) => contracts.some((c) => c.id === impl.contract) && realizes(impl));
      // The same-named method of every abstraction below it is this one's too: its code is searched with it.
      const below = implementersBelow(index, owner, name);
      const belowImpls = index.implementations.filter((impl) => below.abstractions.some((a) => index.interfaces.some((i) => i.id === impl.contract && i.component === a)) && realizes(impl));
      const realized = [...impls, ...belowImpls].flatMap((impl) => {
        const entries = impl.methods.filter((m) => m.name === name);
        const siblings = implSiblings(index, impl, name, memo);
        return entries.length > 0
          ? entries.map((m) => ({ m: m as { symbol?: string }, file: m.sourcePath ?? impl.sourcePath, siblings }))
          : [{ m: {} as { symbol?: string }, file: impl.sourcePath, siblings }];
      });
      return {
        ...empty, refs: [], method: { component: owner, name }, below,
        files: [...new Set(realized.map((r) => r.file).filter((f): f is string => !!f).map(pathKey))],
        symbol: realized.map((r) => r.m.symbol).find((s) => !!s) ?? name,
        searched: realized.map((r) => ({ name, symbol: r.m.symbol, sourcePath: r.file, siblings: r.siblings })),
        specIds: new Set([owner, ...contracts.map((c) => c.id), ...impls.map((i) => i.id)]),
        methodName: name, names: name.length >= 5 ? [name] : [],
      };
    }
    default:
      return empty;
  }
}

function placeOfSpec(index: Index, project: string, ref: SpecRef): LookupPlace {
  const member = ref.id.includes('::') ? { member: ref.id.slice(0, ref.id.indexOf('::')) } : {};
  const subsystemOf = (component: string | undefined) => index.components.find((c) => c.id === component)?.subsystem;
  switch (ref.kind) {
    case 'subsystem': return { project, ...member, subsystem: ref.id };
    case 'component': return { project, ...member, subsystem: subsystemOf(ref.id), component: ref.id };
    case 'interface': {
      const component = index.interfaces.find((i) => i.id === ref.id)?.component;
      return { project, ...member, subsystem: subsystemOf(component), component, container: ref.id };
    }
    case 'implementation': {
      const impl = index.implementations.find((i) => i.id === ref.id);
      const component = index.interfaces.find((i) => i.id === impl?.contract)?.component;
      return { project, ...member, subsystem: subsystemOf(component), component, container: ref.id };
    }
    case 'type': return { project, ...member, subsystem: index.types.find((t) => t.id === ref.id)?.subsystem, container: ref.id };
    case 'group': return { project, ...member, subsystem: index.groups.find((g) => g.id === ref.id)?.subsystem, container: ref.id };
    default: return { project };
  }
}

function kindOfPosition(position: string, holder: SpecRef['kind']): LookupReference['kind'] {
  // A Portal's guards entry: the pipeline runs the guard method for its verbs, as a dispatch table routes a capability.
  if (/narrative\.step|\.calls$|^dispatch$|^lifecycle$|^guards\[/.test(position)) return 'call-step';
  // A setting's type (settings.<name>.type) is a type use, never a depends-on reference, though a component holds it.
  if (holder === 'type' || /^fields\.|^signature$|^methods\.[^.]+$|^settings\./.test(position)) return 'type-position';
  if (position === 'implements') return 'implements';
  return 'depends-on';
}

/** Does `specifier`, written in `from`, name the file `target`? */
function importsFile(model: CodeModel, from: string, specifier: string, target: string): boolean {
  const strip = (p: string): string => p.replace(/\.(?:[cm]?[jt]sx?)$/, '');
  if (specifier.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(pathKey(from)), specifier));
    const bare = strip(joined);
    const t = strip(pathKey(target));
    return bare === t || `${bare}/index` === t;
  }
  const packaged = own(model.packages, specifier);
  return packaged !== undefined && pathKey(packaged) === pathKey(target);
}

function mention(text: string | undefined, ids: string[], names: string[]): 'linked' | 'bare' | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (ids.some((id) => lower.includes(id.toLowerCase()))) return 'linked';
  for (const name of names) {
    if (name.length < 4) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i').test(text)) return 'bare';
  }
  return null;
}

/**
 * reference_finder.collect — resolve the target through the spec search, then
 * gather the design's references, the code's and the tests', join them, and
 * read the waivers and the impact.
 */
/** The bound project's id, as the search names it: the family's root node, else the folder name. */
function boundProjectId(): string {
  const family = projectFamily();
  const own = family.nodes.find((n) => n.namespace === '') ?? family.nodes[0];
  return own?.id ?? own?.name ?? path.basename(getProjectRoot());
}

export function collect(target: string, includeText?: boolean): LookupReferencesResult {
  // Step 1: search for the target.
  const found = find(target, 10);
  // Step 2: does it name one element?
  const [top, next] = found.matches;
  const single = top !== undefined && (next === undefined || next.evidence !== top.evidence);
  if (!single) {
    // Step 3: the matches as candidates, no references, impact none.
    return { target: null, candidates: found.matches, references: [], waivers: [], impact: 'none', snapshot: found.snapshot };
  }

  // Step 4: the spec index.
  const index = scanAllSpecs();
  // Every reference the walk finds sits in the BOUND project's tree (a member's spec is relabelled
  // below), never in the target's project: a qualified target (alias::name) lives elsewhere.
  const project = boundProjectId();
  // The sibling indexes this lookup builds, one per implementation.
  const memo: SiblingMemo = new Map();
  const subject = subjectOf(index, top, memo);

  // Step 5: the design's references through the index's own walk.
  const walked: SpecReference[] = subject.method
    ? specIndexMethodReferences(index, subject.method.component, [subject.method.name])
    : specIndexReferencesTo(index, subject.refs);
  const references: LookupReference[] = [];
  // A method of an abstraction is reached through each abstraction below it that restates it.
  const viaAbstraction: { ref: SpecReference; through: string }[] = [];
  if (subject.method && subject.below) {
    for (const abstraction of subject.below.abstractions) {
      for (const ref of specIndexMethodReferences(index, abstraction, [subject.method.name])) viaAbstraction.push({ ref, through: abstraction });
    }
    for (const contract of subject.below.contracts) {
      references.push({
        kind: 'implements', evidence: 'declared', agreement: 'unjudged', fromSpec: contract.id, fromMember: subject.method.name,
        place: placeOfSpec(index, project, { kind: 'interface', id: contract.id }), inTest: false, linked: true,
      });
    }
  }
  const callerFiles = new Map<LookupReference, string[]>();
  /** Every code name each declared caller may be realized by, to tell a caller that only forwards to the target. */
  const callerSymbols = new Map<LookupReference, string[]>();
  for (const { ref, through } of [...walked.map((w) => ({ ref: w, through: undefined as string | undefined })), ...viaAbstraction]) {
    // The target's own component and contract are part of it, not references to it; its
    // implementation stays, since one of its methods calling another is a real (component-wide) use.
    // A Portal's own guards naming one of its verbs are a reference to that verb all the same.
    if (subject.specIds.has(ref.id) && ref.kind !== 'implementation' && !ref.position.startsWith('guards[')) continue;
    const member = /^methods\.([^.]+)/.exec(ref.position)?.[1];
    const entry: LookupReference = {
      kind: kindOfPosition(ref.position, ref.kind),
      evidence: 'declared',
      agreement: 'unjudged',
      fromSpec: ref.id,
      ...(member ? { fromMember: member } : {}),
      place: placeOfSpec(index, project, ref),
      inTest: false,
      linked: !subject.viaType,
      ...(through !== undefined ? { through } : {}),
    };
    references.push(entry);
    if (entry.kind === 'call-step' && ref.kind === 'implementation' && member) {
      const impl = index.implementations.find((i) => i.id === ref.id);
      const method = impl?.methods.find((m) => m.name === member);
      const own = method?.sourcePath ?? impl?.sourcePath;
      if (own) callerFiles.set(entry, [pathKey(own)]);
      callerSymbols.set(entry, codeNamesOf({ name: member, symbol: method?.symbol, sourcePath: own, ...(impl ? { siblings: implSiblings(index, impl, member, memo) } : {}) }));
    }
  }

  // Step 6: the L0 export table, for the public names the target is exported under.
  const exported = resolveProjectExports().entries.filter((e) => exportsTarget(index, e, top, subject));
  const publicNames = new Set(exported.map((e) => e.publicName));

  // Step 7: the family, for the projects in reach that consume this one.
  const family = projectFamily();
  const consumers = family.nodes.filter((n) => n.namespace !== '' && (n.parent === '' || n.externals.some((e) => e.producer === '')));
  // Step 8: for each consumer in reach.
  for (const consumer of publicNames.size > 0 ? consumers : []) {
    // Step 9: the exported names it uses, each use of one of the target's public names.
    const usage = exportUsage(consumer.namespace, '');
    for (const use of usage.used) {
      if (!publicNames.has(use.publicName)) continue;
      if (subject.method && !use.members.includes(subject.method.name)) continue;
      const specs = subject.method ? own(use.memberSpecs, subject.method.name) ?? use.specs : use.specs;
      for (const spec of specs ?? [undefined]) {
        references.push({
          kind: 'export-use', evidence: 'declared', agreement: 'unjudged',
          ...(spec ? { fromSpec: spec } : {}),
          place: { project: consumer.id ?? consumer.name ?? consumer.namespace },
          inTest: false, linked: true,
        });
      }
    }
  }

  // Step 10: the project configuration: the test roots, the unclaimed and carried registers.
  const conformance = loadProjectConfig()?.rules?.conformance;
  const testRoots = conformance?.testRoots ?? [];

  // Step 11: the code model, current for the files on disk.
  const model = current().model;

  // Step 12: the code's references to the realizing symbol in its sourcePath.
  const targetFiles = new Set(subject.files);
  const owners = (file: string) => index.implementations.filter((impl) =>
    pathKey(impl.sourcePath ?? '') === file || impl.methods.some((m) => pathKey(m.sourcePath ?? '') === file));
  const codeCalls: LookupReference[] = [];
  const codeCallFiles = new Map<LookupReference, string>();
  /** The one modelled method each code-call entry stands for, when a method makes it (read off the function the compiler says encloses the call). */
  const codeCallCaller = new Map<LookupReference, { impl: string; method: string }>();
  /** Calls written inside the target's own files: they confirm a declared caller living there, and are never observed-only news. */
  const ownCalls = new Set<LookupReference>();
  const code = buildCodeIndex(model);
  /**
   * Each method realized in a file, with the bodies a call in it may be
   * written in — the method's own function and the same-file helpers its body
   * reaches, stopping at another modelled method of the file — exactly the
   * reading call conformance takes (closedCallSites). `bodies` is undefined
   * when the file holds no body under any of the method's code names.
   */
  const bodiesMemo = new Map<string, { impl: string; method: string; bodies: Set<string> | undefined }[]>();
  const methodBodiesAt = (file: string): { impl: string; method: string; bodies: Set<string> | undefined }[] => {
    const held = bodiesMemo.get(file);
    if (held) return held;
    const named = owners(file).flatMap((impl) => impl.methods
      .filter((m) => pathKey(m.sourcePath ?? impl.sourcePath ?? '') === file)
      .map((m) => ({ impl, m, names: codeNamesOf({ name: m.name, symbol: m.symbol, sourcePath: m.sourcePath ?? impl.sourcePath, siblings: implSiblings(index, impl, m.name, memo) }) })));
    const modelled = new Set(named.flatMap((n) => n.names));
    const out = named.map(({ impl, m, names }) => {
      const another = (name: string): boolean => modelled.has(name) && !names.includes(name);
      let bodies: Set<string> | undefined;
      for (const fn of names) {
        const sites = closedCallSites(code, file, fn, (site) => pathKey(site.from ?? file) === file && another(site.name), (m as { exportedVia?: string }).exportedVia);
        if (!sites) continue;
        bodies ??= new Set<string>();
        bodies.add(fn);
        for (const site of sites) {
          if (another(site.name)) continue;
          if (pathKey(site.from ?? file) === file && (!site.member || site.enclosingClass)) bodies.add(site.name);
        }
      }
      return { impl: impl.id, method: m.name, bodies };
    });
    bodiesMemo.set(file, out);
    return out;
  };
  /** The methods a call written in `enclosing` of `file` is a call of: none when the compiler names no enclosing function, or no method's body reaches it. */
  const methodsCalling = (file: string, enclosing: string | undefined): { impl: string; method: string }[] =>
    enclosing === undefined ? [] : methodBodiesAt(file).filter((b) => b.bodies?.has(enclosing)).map(({ impl, method }) => ({ impl, method }));
  const landings = landingsOf(code, model, targetFiles, subject.symbols);
  const seenSites = new Set<string>();
  if (targetFiles.size > 0) {
    for (const facts of model.files) {
      const file = pathKey(facts.path);
      if (facts.status !== 'analyzed') continue;
      const own = targetFiles.has(file);
      const holder = owners(file)[0];
      const importsTarget = !own && (facts.imports ?? []).some((spec) => [...targetFiles].some((t) => importsFile(model, file, spec, t)));
      for (const rc of facts.resolvedCalls ?? []) {
        // A call lands on the target in its own files, or — through a file that
        // only republishes it (an adapter of identity re-exports) — on what the
        // target forwards to, from a file that imports the target's.
        const resolved = rc.targets.some((t) => {
          const at = pathKey(t.path);
          if (targetFiles.has(at)) return subject.symbols === undefined || subject.symbols.has(t.member);
          return importsTarget && landings.has(`${at}#${t.member}`);
        });
        const unresolved = !resolved && rc.unresolved === true && rc.targets.length === 0 && subject.symbol !== undefined && (subject.symbols?.has(rc.name) ?? rc.name === subject.symbol);
        if (!resolved && !unresolved) continue;
        const lines = unresolved ? [] : linesOf(facts, rc);
        for (const line of lines.length > 0 ? lines : [undefined]) {
          // Two resolved calls written alike in one function share their lines: one entry per site.
          const site = `${file}|${line ?? `${rc.enclosing ?? ''}|${rc.written}`}`;
          if (seenSites.has(site)) continue;
          seenSites.add(site);
          // The methods the call is made in, read as call conformance reads it:
          // each method whose body, or a same-file helper it reaches, encloses
          // the call. A helper two methods share is a call of each, so each gets
          // its own entry: one declaring the call never hides one that does not.
          const callers = methodsCalling(file, rc.enclosing);
          const froms: ({ impl: string; method: string | undefined } | undefined)[] = callers.length > 0
            ? callers
            : [holder ? { impl: holder.id, method: undefined } : undefined];
          for (const from of froms) {
            const entry: LookupReference = {
              kind: 'code-call', evidence: resolved ? 'resolved' : 'unresolved', agreement: 'unjudged',
              ...(from ? { fromSpec: from.impl } : {}),
              ...(from?.method ? { fromMember: from.method } : {}),
              file: facts.path, ...(line !== undefined ? { line } : {}),
              place: from ? placeOfSpec(index, project, { kind: 'implementation', id: from.impl }) : { project },
              inTest: isTest(facts.path, testRoots), linked: resolved,
            };
            codeCalls.push(entry);
            codeCallFiles.set(entry, file);
            if (from?.method !== undefined) codeCallCaller.set(entry, { impl: from.impl, method: from.method });
            if (own) ownCalls.add(entry);
          }
        }
      }
      if (importsTarget) {
        references.push({
          kind: 'import', evidence: 'syntactic', agreement: 'unjudged',
          ...(holder ? { fromSpec: holder.id } : {}),
          file: facts.path, place: holder ? placeOfSpec(index, project, { kind: 'implementation', id: holder.id }) : { project },
          inTest: isTest(facts.path, testRoots), linked: true,
        });
      }
    }
  }

  // Step 13: the tests that import or name the target's methods.
  const tests = subject.searched.length > 0 ? findTestsReferencing(subject.searched, getProjectRoot(), testRoots, [], siblingNamesMap(subject.searched)) : [];
  const testPlace: LookupPlace = { project };
  // A test file the code scan already listed as an import is not listed twice.
  const seenTests = new Set<string>(references.filter((r) => r.kind === 'import' && r.inTest && r.file).map((r) => `i|${pathKey(r.file!)}`));
  for (const t of tests) {
    for (const file of t.imported) if (!seenTests.has(`i|${pathKey(file)}`) && seenTests.add(`i|${pathKey(file)}`)) references.push({ kind: 'import', evidence: 'syntactic', agreement: 'unjudged', file, place: testPlace, inTest: true, linked: true });
    for (const file of t.mentioned) if (!seenTests.has(`m|${file}`) && seenTests.add(`m|${file}`)) references.push({ kind: 'mention', evidence: 'text', agreement: 'unjudged', file, place: testPlace, inTest: true, linked: false });
  }

  // Step 14: were text mentions asked for?
  if (includeText !== false) {
    // Step 15: the mentions in the design's own prose.
    const seen = new Set<string>();
    const note = (spec: SpecRef, member: string | undefined, texts: (string | undefined)[]): void => {
      if (subject.specIds.has(spec.id) && (spec.kind !== 'implementation' || member === subject.methodName || subject.methodName === undefined)) return;
      for (const text of texts) {
        const hit = mention(text, subject.ids, subject.names);
        if (!hit) continue;
        const key = `${spec.id}|${member ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        references.push({
          kind: 'mention', evidence: 'text', agreement: 'unjudged', fromSpec: spec.id, ...(member ? { fromMember: member } : {}),
          place: placeOfSpec(index, project, spec), inTest: false, linked: hit === 'linked',
        });
        return;
      }
    };
    for (const c of index.components) note({ kind: 'component', id: c.id }, undefined, [c.description]);
    for (const i of index.interfaces) {
      note({ kind: 'interface', id: i.id }, undefined, [i.description]);
      for (const m of i.methods) note({ kind: 'interface', id: i.id }, m.name, [m.description]);
    }
    for (const impl of index.implementations) {
      note({ kind: 'implementation', id: impl.id }, undefined, [impl.description]);
      for (const m of impl.methods) {
        note({ kind: 'implementation', id: impl.id }, m.name, [m.intent, ...(m.narrative ?? []).map((s) => s.description)]);
      }
    }
    for (const t of index.types) {
      note({ kind: 'type', id: t.id }, undefined, [t.description]);
    }
  }

  // Step 16: join the design with the code, METHOD by method: a declared call
  // is confirmed only by a call the code makes in that very method (its body or
  // the same-file helpers it reaches, as call conformance reads it), never by
  // another call in the same file.
  const gradeExact = (file: string): boolean => {
    const facts = factsFor(model, file);
    return facts?.status === 'analyzed' && facts.analysisGrade === 'exact' && facts.resolvedCalls !== undefined;
  };
  /** The code calls, resolved and outside tests, each with the one method its entry stands for (none when no method makes it). */
  const attributed = new Map<LookupReference, { impl: string; method: string }[]>();
  for (const entry of codeCalls) {
    if (entry.evidence !== 'resolved' || entry.inTest) continue;
    const caller = codeCallCaller.get(entry);
    attributed.set(entry, caller ? [caller] : []);
  }
  const makes = (entry: LookupReference, impl: string | undefined, method: string | undefined): boolean =>
    (attributed.get(entry) ?? []).some((c) => c.impl === impl && c.method === method);
  /** The declared call steps of one method: the methods a code call confirms. */
  const declaredBy = new Set<string>();
  for (const [ref, files] of callerFiles) {
    declaredBy.add(`${ref.fromSpec}|${ref.fromMember}`);
    let agreement: LookupAgreement = 'unjudged';
    // The method's body must be found to say anything about what it calls.
    const found = files.every((f) => methodBodiesAt(f).some((b) => b.impl === ref.fromSpec && b.method === ref.fromMember && b.bodies !== undefined));
    if (files.every(gradeExact) && found) {
      const confirmed = [...attributed.keys()].some((e) => files.includes(codeCallFiles.get(e)!) && makes(e, ref.fromSpec, ref.fromMember));
      agreement = confirmed ? 'confirmed' : 'declared-only';
    }
    ref.agreement = agreement;
  }
  const declaredFiles = new Set([...callerFiles.values()].flat());
  // A method elsewhere whose code only republishes the target IS the target
  // (N:1 identity): a declared call to it covers the target, and a declared
  // call it makes to the target is proven by the forwarding itself.
  const bodies = new Set([...targetFiles].flatMap((f) => [...(subject.symbols ?? factsFor(model, f)?.exportedNames ?? [])].map((n) => `${f}#${n}`)));
  const forwards = (file: string, symbol: string): boolean =>
    !targetFiles.has(file) && code.forwardsOf(file, symbol).some((p) => bodies.has(`${p.file}#${p.name}`));
  for (const [ref, files] of callerFiles) {
    const symbols = callerSymbols.get(ref) ?? [];
    if (symbols.some((symbol) => files.some((f) => forwards(f, symbol)))) ref.agreement = 'confirmed';
  }
  const viaForwarder = new Set<string>();
  for (const impl of index.implementations) {
    if (subject.specIds.has(impl.id)) continue;
    const component = index.interfaces.find((i) => i.id === impl.contract)?.component;
    for (const m of impl.methods) {
      const file = m.sourcePath ?? impl.sourcePath;
      if (!component || !file || !codeNamesOf({ name: m.name, symbol: m.symbol, sourcePath: file, siblings: implSiblings(index, impl, m.name, memo) }).some((n) => forwards(pathKey(file), n))) continue;
      for (const ref of specIndexMethodReferences(index, component, [m.name])) {
        const member = /^methods.([^.]+)/.exec(ref.position)?.[1];
        if (ref.kind !== 'implementation' || !member || kindOfPosition(ref.position, ref.kind) !== 'call-step') continue;
        const caller = index.implementations.find((i) => i.id === ref.id);
        const callerFile = caller?.methods.find((cm) => cm.name === member)?.sourcePath ?? caller?.sourcePath;
        if (callerFile) viaForwarder.add(pathKey(callerFile));
      }
    }
  }
  for (const entry of codeCalls) {
    const file = codeCallFiles.get(entry)!;
    if (ownCalls.has(entry) && !declaredFiles.has(file)) continue;
    const callers = attributed.get(entry) ?? [];
    // A test is no part of the design, so its calls are never a disagreement with it.
    if (entry.evidence !== 'resolved' || entry.inTest) entry.agreement = 'unjudged';
    // Made in a method that declares the call.
    else if (callers.some((c) => declaredBy.has(`${c.impl}|${c.method}`))) entry.agreement = 'confirmed';
    else if (viaForwarder.has(file)) entry.agreement = 'confirmed';
    // A file no spec realizes: a caller the design does not model at all.
    else if (owners(file).length === 0) entry.agreement = gradeExact(file) ? 'observed-only' : 'unjudged';
    // A realized file, but no modelled method's body makes the call (top-level
    // code, an unreached helper): the caller cannot be named, so the call is
    // unjudged, its file and line the evidence.
    else if (callers.length === 0) entry.agreement = 'unjudged';
    else entry.agreement = gradeExact(file) ? 'observed-only' : 'unjudged';
    references.push(entry);
  }

  // Step 17: the waivers and the impact.
  const waivers: LookupWaiver[] = [];
  const unclaimed = new Set((conformance?.unclaimed ?? []).map(pathKey));
  for (const file of subject.files) {
    if (unclaimed.has(file)) waivers.push({ kind: 'unclaimed', subject: file, reason: 'listed in rules.conformance.unclaimed: no spec names this file yet' });
  }
  for (const debt of conformance?.carried ?? []) {
    for (const finding of debt.findings) {
      if (!subject.specIds.has(finding.spec)) continue;
      if (subject.methodName !== undefined && finding.at !== subject.methodName) continue;
      waivers.push({ kind: 'carried', subject: `${finding.code} at ${finding.at}`, reason: debt.why });
    }
  }
  const lintHolders: { id: string; allow?: { code: string; at?: string; reason: string }[] }[] = [
    ...index.components, ...index.interfaces, ...index.implementations, ...index.types, ...index.subsystems,
  ].filter((s) => subject.specIds.has(s.id)).map((s) => ({ id: s.id, allow: (s as { lint?: { allow?: { code: string; at?: string; reason: string }[] } }).lint?.allow }));
  for (const holder of lintHolders) {
    for (const allow of holder.allow ?? []) {
      if (subject.methodName !== undefined && allow.at !== undefined && allow.at !== subject.methodName) continue;
      waivers.push({ kind: 'lint-allow', subject: `${allow.code}${allow.at ? ` at ${allow.at}` : ''} in ${holder.id}`, reason: allow.reason });
    }
  }
  // A member project's spec sits in that project, under the member key it is reached by.
  for (const ref of references) {
    if (ref.place.member === undefined) continue;
    const node = family.nodes.find((n) => n.namespace === ref.place.member);
    ref.place = { ...ref.place, project: node?.id ?? node?.name ?? ref.place.member };
  }
  // Exported beyond the family, consumers outside it may break whatever the references show.
  const impact = exported.some((e) => e.audience !== 'project') ? 'public' : impactOf(references, top.place);

  return { target: top, candidates: [], references, waivers, impact, snapshot: found.snapshot };
}

/**
 * Every `file#name` a call may land on and still be a call of the target: each
 * name the target's files publish (its symbols, or every export of a file
 * target), followed through the re-exports and export aliases the code writes
 * down — the same forwarding the call conformance rule judges N:1 identity by.
 */
function landingsOf(code: ReturnType<typeof buildCodeIndex>, model: CodeModel, files: ReadonlySet<string>, symbols: ReadonlySet<string> | undefined): Set<string> {
  const out = new Set<string>();
  if (files.size === 0) return out;
  for (const file of files) {
    const names = symbols ?? new Set(factsFor(model, file)?.exportedNames ?? []);
    for (const name of names) for (const p of code.forwardsOf(file, name)) out.add(`${p.file}#${p.name}`);
  }
  return out;
}

/** Does one entry of the L0 export table publish the target: its component (narrowed to its interface or not), or its type? */
function exportsTarget(index: Index, entry: ResolvedExport, target: LookupMatch, subject: Subject): boolean {
  const componentOf = (contract: string | undefined) => index.interfaces.find((i) => i.id === contract)?.component;
  const narrowsTo = (component: string, contract: string | undefined): boolean =>
    entry.kind === 'component' && entry.component === component && (entry.interface === undefined || contract === undefined || entry.interface === contract);
  switch (target.kind) {
    case 'component': return narrowsTo(target.id, undefined);
    case 'interface': return narrowsTo(componentOf(target.id) ?? '', target.id);
    case 'implementation': {
      const contract = index.implementations.find((i) => i.id === target.id)?.contract;
      return narrowsTo(componentOf(contract) ?? '', contract);
    }
    case 'method':
    case 'endpoint': {
      if (subject.method === undefined) return entry.kind === 'type' && subject.specIds.has(entry.typeDef ?? '');
      const { component, name } = subject.method;
      if (entry.kind !== 'component' || entry.component !== component) return false;
      return entry.interface === undefined || index.interfaces.some((i) => i.id === entry.interface && i.methods.some((m) => m.name === name));
    }
    case 'type':
    case 'field': return entry.kind === 'type' && subject.refs.some((r) => r.kind === 'type' && r.id === entry.typeDef);
    default: return false;
  }
}

/**
 * A record's OWN entry under a key, or undefined. Keys here are names from
 * code and specs (a method, a package specifier), and `constructor`,
 * `toString` or `hasOwnProperty` are ordinary ones: a plain `record[key]`
 * would answer the object prototype's member instead.
 */
function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function isTest(file: string, testRoots: readonly string[]): boolean {
  const k = pathKey(file);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(k) || testRoots.some((r) => k.startsWith(`${pathKey(r).replace(/\/$/, '')}/`));
}

/**
 * The lines a resolved call's sites were recorded at (exact grade only): the
 * sites in its function spelled as it is written — a bare call only by bare
 * sites, a member call only by member sites on the same plain receiver — so an
 * `items.find(…)` never lends its line to a call of an imported `find`.
 */
function linesOf(facts: SourceFileFacts, rc: ResolvedCallFact): number[] {
  if (rc.enclosing === undefined) return [];
  const callee = rc.written.split('(')[0].trim();
  const name = /([A-Za-z_$][\w$]*)$/.exec(callee)?.[1] ?? rc.name;
  const member = callee.includes('.');
  const receiver = member ? /^([A-Za-z_$][\w$]*)\.[A-Za-z_$][\w$]*$/.exec(callee)?.[1] : undefined;
  // Read as an own entry: `constructor`, `toString` and every other name the
  // object prototype carries are ordinary function names in code.
  const sites = callSitesOf(facts, rc.enclosing) ?? [];
  return [...new Set(sites
    .filter((s) => s.name === name && s.member === member && (receiver === undefined || s.via === undefined || s.via === receiver) && s.line !== undefined)
    .map((s) => s.line as number))].sort((a, b) => a - b);
}

/** The widest place any reference sits relative to the target. */
function impactOf(references: LookupReference[], at: LookupPlace): LookupImpact {
  if (references.length === 0) return 'none';
  let widest: Exclude<LookupImpact, 'none' | 'public'> = 'component';
  for (const ref of references) {
    if (ref.inTest || ref.kind === 'mention') continue;
    let level: Exclude<LookupImpact, 'none' | 'public'>;
    if (ref.place.project !== at.project) level = 'family';
    else if (ref.place.member !== at.member) level = 'family';
    else if (ref.place.subsystem === undefined) level = 'project';
    else if (ref.place.subsystem !== at.subsystem) level = 'project';
    else if (ref.place.component !== at.component) level = 'subsystem';
    else level = 'component';
    if (LEVEL[level] > LEVEL[widest]) widest = level;
  }
  return widest;
}

