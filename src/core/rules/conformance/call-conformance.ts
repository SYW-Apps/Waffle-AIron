import {
  bodySitesOf,
  callClaims,
  statesCalls,
  defaultConformanceTier,
  fieldTypesOf,
  localTypesOf,
  implementationSourceFiles,
  type ForeignCallTargetFact,
  importBindingOf,
  nameKey,
  languageOfSourcePath,
  methodSourceFile,
  parseDeclaredCall,
  pathKey,
  resolveImport,
  routerLinkage,
  type CallSiteFact,
  type CallTargetFact,
  type ComponentSpec,
  type MethodImplementation,
  type ResolvedCallFact,
  type SourceFileFacts,
} from '../../../models/index.js';
import { ownGet } from '../../../utils/own.js';
import { CodeIndex, ForwardedName, ResolvedMethod, RuleContext, SddRule } from '../types.js';
import { dispatchBindingsOf } from '../../../models/index.js';
import { signatureDrifts } from './param-conformance.js';
import { guardRunsFor } from '../request-pipeline.js';
import { bodyNameAt, closedCallSites, codeNamesAt, contractMethodsByCodeName, foreignVerbsNamed, inAnotherProject, siblingsIn } from '../read-model.js';

// ---------------------------------------------------------------------------
// Call realization (code↔spec Level 3), both directions.
//
// Levels 1–2 prove the code matches the spec's SHAPE (files, symbols, import
// graph). This rule reads INTENT, over one relation — a call the method CLAIMS
// and the call that realizes it — asked both ways, exactly as Level 2 asks
// about imports both ways.
//
// A method claims a call two ways, and they are ONE subject here. A narrative
// `call` step names a target and where in the flow it is reached; an entry of
// the method's declared `calls` names the same target with no flow to place it
// in, because its narrative shows no steps. This check never reads order, so
// the step number is not part of the claim it judges — it is only how a
// finding POINTS at the claim. Two claims, one question, one verdict: a
// declaration that bought reachability in the graph is worth no more than a
// step that did, and until this rule read them both, one of them was free.
//
//   forward   every claim must be realized by a call that RESOLVES TO
//             the target's own source file. Matching the callee's NAME alone
//             was the old answer, and it let a `save` in an unrelated module
//             satisfy a claim that named the billing store's `save`. When the
//             call is there but a pure model cannot say where it lands, that
//             is CALL_ORIGIN_UNRESOLVED — a different answer from "the call is
//             missing", and keeping them apart is the point: only what
//             resolved may accuse. A `this.store.save()` receiver is followed
//             through the TYPE the class declares that field with, a
//             `new Registry(store).save()` receiver through the module its
//             CLASS NAME came from, and a plain `store.save()` receiver
//             through the type the file ANNOTATES that name with — each says
//             where the callee CAN have been written and never where it was:
//             so those readings accept a claim, and a landing a finding names
//             still comes from what was proven. A call the type checker
//             follows into a member of ANOTHER component's class that its
//             contract does not declare calls that component: what the member
//             goes on to call never realizes this claim.
//   converse  a call to a modelled method of ANOTHER component that lives in
//             the SAME FILE crosses a component boundary while looking local,
//             so the method must claim it (UNDECLARED_COLOCATED_CALL) — in a
//             narrative step, or in its declared `calls`. The file-level
//             checks structurally cannot see that hop: nothing is imported,
//             and Level 2 judges edges BETWEEN files.
//
// What the forward direction still does not prove: order, arguments and
// conditions stay deliberately unverified — this is reachability of a call
// site, not behavioral equivalence, and the finding text says so. `dispatch`
// steps are skipped: they route through runtime tables, so the bound method's
// name legitimately never appears at the call site. A declared reference that
// is not `<component>.<method>` names no target at all, which is
// MALFORMED_DECLARED_CALL's finding and never a silent acceptance here.
// ---------------------------------------------------------------------------


// closedCallSites lives in the shared read model, so lookup (reference_finder)
// attributes a call to a method exactly as these rules do.
export { closedCallSites } from '../read-model.js';

/**
 * A method of a component's code its contract does not declare: a member of
 * the CLASS the component is realized by that is none of its modelled methods
 * — renamed in the code, left behind by a change of the design, or never
 * designed.
 */
export interface UndeclaredMember {
  component: string;
  /** The class, or the object literal, the member belongs to. */
  container: string;
  member: string;
}

/** One resolved call or reference a component's code makes, with the unowned functions it was reached through, outermost first. */
export interface ReachedCall {
  call: ResolvedCallFact;
  /** Each unowned function the call sits in, as `name (path)`; empty for a call written in the component's own body. */
  through: string[];
  /**
   * Set when the call lands on an undeclared member of a WORKFLOW component's
   * class (Orchestrator, Supervisor, Actor). It is the component's code, not
   * unowned: the walk stops there.
   */
  into?: UndeclaredMember;
  /**
   * The first undeclared member of another component's class, of any other
   * stereotype, the call was reached through. The walk reads on past one,
   * since the converse direction needs what it writes; the forward direction
   * alone reads this mark, as the calls that realize no claim of the caller.
   * Never set for a member in a file several components realize, where the
   * names alone do not say whose class it is.
   */
  undeclared?: UndeclaredMember;
}

/** The components whose code a call into an undeclared member of their class stops at. */
const WORKFLOW_TYPES = new Set(['Orchestrator', 'Supervisor', 'Actor']);

/** How deep a chain of unowned helpers is followed: far past any honest factoring, and a hard stop for a cycle the visited set misses. */
const UNOWNED_DEPTH = 8;

/** Every resolved call and reference of the run, by the file it is written in: a source file's facts, else what the run reached beyond them. */
function resolvedCallsByFile(ctx: RuleContext): (file: string) => readonly ResolvedCallFact[] {
  const model = ctx.codeModel;
  const byFile = new Map<string, ResolvedCallFact[]>();
  for (const facts of model.files) if (facts.resolvedCalls) byFile.set(pathKey(facts.path), facts.resolvedCalls);
  for (const [key, calls] of Object.entries(model.reachedCalls ?? {})) if (!byFile.has(key)) byFile.set(key, calls);
  return (file) => byFile.get(file) ?? [];
}

/**
 * Whether a target is a member of the CLASS a component is realized by: a
 * class at that file holding one of the component's modelled methods. What
 * the class declares beside them is still that component's code.
 */
function isMemberOfClassOf(ctx: RuleContext, component: ComponentSpec, target: CallTargetFact): boolean {
  const bodies = target.container === undefined ? undefined : ctx.codeIndex().factsAt(target.path)?.functionBodies;
  if (!bodies) return false;
  return [...contractMethodsByCodeName(ctx, component.id).keys()]
    .some(name => ownGet(bodies, name)?.some(b => b.container === target.container) ?? false);
}

/**
 * The undeclared member of ANOTHER component's class a target is, whatever
 * that component's stereotype: a member of its class that is none of its
 * modelled methods. `origin` is the file the caller is written in, whose own
 * components are never another's. Answered only in a file that component
 * alone realizes: in a shared one the names do not say whose class it is.
 */
function undeclaredMemberAt(ctx: RuleContext, target: CallTargetFact, origin: string): UndeclaredMember | undefined {
  const realization = ctx.realizationIndex();
  const [component, ...others] = realization.componentsAt(target.path);
  if (!component || others.length > 0 || target.container === undefined) return undefined;
  if (realization.componentsAt(origin).some(c => c.id === component.id)) return undefined;
  if (contractMethodsByCodeName(ctx, component.id).has(target.member) || !isMemberOfClassOf(ctx, component, target)) return undefined;
  return { component: component.id, container: target.container, member: target.member };
}

/**
 * The resolved calls a call site stands for, among its file's (step 12): the
 * ones under its name on its line, and — since a site keeps one line alone —
 * every other call of that name in the body it was read in. A helper is read
 * by its name, so that body is any function of that name, whatever class or
 * object holds it. `inOwnBody` says a call is written in the method's OWN
 * body, where the code tells that body apart: a site written there alone
 * stands for the calls of that body alone. Empty where the type checker
 * recorded none on the site's line.
 */
function callsOfSite(site: CallSiteFact, calls: readonly ResolvedCallFact[], inOwnBody?: (call: ResolvedCallFact) => boolean): ResolvedCallFact[] {
  const named = calls.filter(c => !c.reference && c.name === site.name);
  const written = named.filter(c => c.line !== undefined && c.line === site.line);
  if (written.length === 0) return [];
  if (inOwnBody && written.every(inOwnBody)) return named.filter(inOwnBody);
  const functions = new Set(written.map(c => c.enclosing));
  return named.filter(c => functions.has(c.enclosing));
}

/**
 * Reads UNOWNED code as part of whoever calls it. Code is unowned when it sits
 * in a file no component realizes, or is a function of a realized file that is
 * none of its components' modelled methods — a persistence helper module, a
 * utility exported beside a class. A call resolving to such a function is
 * expanded into the calls that function's body makes, transitively (visited
 * set, depth bound), each kept with the path it was reached through, so a
 * finding reports at the original call site naming the hops. A call landing
 * on a modelled method stops there: what that method calls is its own
 * narrative's. A landing in `origin` itself is left to the caller, whose own
 * body walk already covers its file. A landing in `claimed` (`path#member` pairs a
 * claim names or forwards to by identity) stops there too: it IS the claimed method.
 * A landing on an undeclared member of a workflow component's class stops there
 * (`into`); past one of any other component's class the walk reads on, each call
 * marked with the first such member it was reached through (`undeclared`).
 */
export function unownedReach(ctx: RuleContext): (calls: readonly ResolvedCallFact[], origin: string, claimed?: ReadonlySet<string>) => ReachedCall[] {
  const realization = ctx.realizationIndex();
  const callsAt = resolvedCallsByFile(ctx);
  const modelledAt = new Map<string, Set<string>>();
  const modelled = (file: string): Set<string> => {
    let names = modelledAt.get(file);
    if (names) return names;
    names = new Set<string>();
    // A modelled method answers to each of its code names (naming_rule_config.methodCodeNames).
    for (const component of realization.componentsAt(file)) {
      for (const name of contractMethodsByCodeName(ctx, component.id).keys()) names.add(name);
    }
    modelledAt.set(file, names);
    return names;
  };
  const owned = (target: CallTargetFact): boolean => modelled(target.path).has(target.member);
  /** The workflow component whose realizing CLASS a target is a member of, in a shared file as in any other. */
  const workflowOwner = (target: CallTargetFact): ComponentSpec | undefined =>
    realization.componentsAt(target.path).find(c => WORKFLOW_TYPES.has(c.componentType) && isMemberOfClassOf(ctx, c, target));
  const routers = portalRouterEntries(ctx);
  const routerOf = (target: CallTargetFact): string | undefined => routers.find((r) => r.files.has(pathKey(target.path))
    && r.name === target.member && (r.owner === undefined ? target.container === undefined : target.container === r.owner))?.portal;
  return (calls, origin, claimed) => {
    const out: ReachedCall[] = [];
    // The bodies read, apart by how each was reached: one reached first
    // through an undeclared member and again without one is read again, so
    // the visited set never hides a clean path.
    const readClean = new Set<string>();
    const readPast = new Set<string>();
    const queue: ReachedCall[] = calls.map(call => ({ call, through: [] }));
    while (queue.length) {
      const reached = queue.shift()!;
      out.push(reached);
      if (reached.through.length >= UNOWNED_DEPTH) continue;
      for (const target of reached.call.targets) {
        // A landing a claim names (`path#member`, its identity forwards included) IS that claimed
        // method: what it calls is the claimed method's narrative, never this caller's.
        if (target.path === origin || owned(target) || claimed?.has(`${target.path}#${target.member}`)) continue;
        // Another Portal's router entry is that Portal's code: what it calls is that Portal's narrative.
        const routerPortal = routerOf(target);
        if (routerPortal !== undefined && !realization.componentsAt(origin).some(c => c.id === routerPortal)) continue;
        const owner = workflowOwner(target);
        if (owner && !realization.componentsAt(origin).some(c => c.id === owner.id)) {
          reached.into ??= { component: owner.id, container: target.container!, member: target.member };
          continue;
        }
        const undeclared = reached.undeclared ?? undeclaredMemberAt(ctx, target, origin);
        const id = `${target.path}|${target.container ?? ''}|${target.member}`;
        if (readClean.has(id) || (undeclared && readPast.has(id))) continue;
        (undeclared ? readPast : readClean).add(id);
        const body = callsAt(target.path).filter(c => c.enclosing === target.member
          && (target.container === undefined ? c.enclosingContainer === undefined : c.enclosingContainer === target.container));
        const hop = `${target.container ? `${target.container}.` : ''}${target.member} (${target.path})`;
        for (const call of body) queue.push({ call, through: [...reached.through, hop], ...(undeclared ? { undeclared } : {}) });
      }
    }
    return out;
  };
}

/** One entry a Portal names as its `router`: the files it may sit in, its name and the class it belongs to. */
export interface PortalRouterEntry {
  portal: string;
  files: Set<string>;
  name: string;
  owner?: string;
}

/**
 * The entries Portals name as their `router` (implementation_spec.router):
 * whatever serves a Portal hands it its requests there, so the entry is that
 * Portal's code and a walk reading another component's code stops at it. An
 * entry sits in the module the router names, else in the Portal's own files.
 */
export function portalRouterEntries(ctx: RuleContext): PortalRouterEntry[] {
  const realization = ctx.realizationIndex();
  const out: PortalRouterEntry[] = [];
  for (const implementation of ctx.implementations) {
    if (!implementation.router) continue;
    const portal = ctx.interfaceMap.get(implementation.contract)?.component;
    if (!portal || ctx.componentMap.get(portal)?.componentType !== 'Portal') continue;
    const linkage = routerLinkage(implementation.router);
    if (linkage.name === undefined) continue;
    const files = linkage.file !== undefined ? [pathKey(linkage.file)] : realization.filesOf(portal).map(pathKey);
    out.push({ portal, files: new Set(files), name: linkage.name, ...(linkage.owner !== undefined ? { owner: linkage.owner } : {}) });
  }
  return out;
}

/** A write- or lifecycle-effect contract method of a component, as a fail-closed finding names it. */
export interface WriteCandidate {
  component: string;
  method: string;
}

/**
 * The writes an UNRESOLVED call may be: where the call recorded its
 * receiver's original (pre-cast) type, the write- or lifecycle-effect methods
 * of the components realized by the classes it lands on — the one its name
 * names, or every one when a computed key names none; otherwise, by name, the
 * writes of components in the caller's own subsystem or a subsystem it
 * depends into. `keep` narrows by the callee component (a Portal's data
 * writes are PORTAL_CALL_UNRESOLVED's, everything else the converse
 * direction's).
 */
export function writeCandidates(ctx: RuleContext): (call: ResolvedCallFact, caller: ComponentSpec, keep: (callee: ComponentSpec) => boolean) => WriteCandidate[] {
  const realization = ctx.realizationIndex();
  const writesOf = new Map<string, Array<{ method: string; names: Set<string> }>>();
  const writes = (componentId: string): Array<{ method: string; names: Set<string> }> => {
    let list = writesOf.get(componentId);
    if (list) return list;
    list = [];
    for (const m of ctx.interfaceMethodsOf(componentId)) {
      if (m.effect !== 'write' && m.effect !== 'lifecycle') continue;
      // Its code names (naming_rule_config.methodCodeNames), the contract's own spelling included.
      const names = new Set<string>();
      for (const [name, method] of contractMethodsByCodeName(ctx, componentId)) if (method === m.name) names.add(name);
      list.push({ method: m.name, names });
    }
    writesOf.set(componentId, list);
    return list;
  };
  return (call, caller, keep) => {
    const out: WriteCandidate[] = [];
    const seen = new Set<string>();
    const take = (callee: ComponentSpec): void => {
      if (callee.id === caller.id || !keep(callee)) return;
      for (const w of writes(callee.id)) {
        if (call.name !== '' && !w.names.has(call.name)) continue;
        const ref = `${callee.id}.${w.method}`;
        if (!seen.has(ref)) { seen.add(ref); out.push({ component: callee.id, method: w.method }); }
      }
    };
    // Receivers that are components settle it; receivers that are none (a
    // wrapper class no spec names) leave it to the name, as a receiver with
    // no recorded type does — and so does a receiver that lands only on the
    // caller's own file: a port the caller declares for itself, which nothing
    // written realizes while the data component behind it is still planned,
    // says nothing about which component it will be. The design's write set
    // does, and a planned component has one.
    const receiving = (call.receivers ?? []).flatMap(r => realization.componentsAt(r.path)).filter(c => c.id !== caller.id);
    if (receiving.length > 0) {
      for (const callee of receiving) take(callee);
      return out;
    }
    if (call.name === '') return out;
    const near = new Set([caller.subsystem, ...caller.dependsOn.map(d => ctx.componentMap.get(d)?.subsystem)]);
    for (const callee of ctx.components) if (near.has(callee.subsystem)) take(callee);
    return out;
  };
}

/** How a finding names the unowned hops a call was reached through. */
export const throughText = (through: readonly string[]): string =>
  (through.length ? `, reached through ${through.join(' → ')}` : '');

/**
 * Whether a claim is a link over a transport rather than an in-process call:
 * the caller is an Adapter and the target a Portal declaring any transport but
 * InProcess — the boundary the call crosses is the network (or a process).
 */
export function isRemoteLink(caller: Pick<ComponentSpec, 'componentType'>, target: Pick<ComponentSpec, 'componentType' | 'transport'>): boolean {
  return caller.componentType === 'Adapter' && target.componentType === 'Portal'
    && target.transport !== undefined && target.transport !== 'InProcess';
}

/**
 * Whether a Portal verb's claim restates a guard its pipeline already runs for
 * that verb: guard-bindings says it once (GUARD_RESTATED), and the router, not
 * the verb, is where the code calls it (guard-realization).
 */
export function restatesGuard(caller: Pick<ComponentSpec, 'componentType' | 'guards'>, verb: string, claim: { component: string; method: string }): boolean {
  return caller.componentType === 'Portal'
    && (caller.guards ?? []).some((g) => g.component === claim.component && g.method === claim.method && guardRunsFor(g, verb));
}

/** A modelled method's identity in its file: `<exportedVia>.<symbol>` when it is reached through a handle, else its symbol. */
const anchorKey = (symbol: string, exportedVia: string | undefined): string =>
  (exportedVia !== undefined ? `${exportedVia}.${symbol}` : symbol);

/** A modelled method, as the converse direction names the component it belongs to. */
interface Owner {
  component: string;
  method: string;
}

/**
 * The modelled method a call lands on, chosen from every method one body realizes
 * (N:1 identity: a facade and its target, or several components' methods written as
 * one function). The calling component's own method first, since a call into a body
 * it realizes itself crosses no boundary; else one the method claims; else the first
 * by component and method id. The choice never depends on the order specs were
 * loaded in, so moving a spec file (into a group's folder, say) never changes it.
 */
function pickOwner(owners: readonly Owner[] | undefined, component: string, declared?: ReadonlySet<string>): Owner | undefined {
  if (!owners || owners.length === 0) return undefined;
  const own = owners.find((o) => o.component === component);
  if (own) return own;
  const claimed = declared ? owners.find((o) => declared.has(`${o.component}.${o.method}`)) : undefined;
  if (claimed) return claimed;
  return [...owners].sort((a, b) => a.component.localeCompare(b.component) || a.method.localeCompare(b.method))[0];
}

/** Every modelled method of one file, by anchor key and by bare name; one body may realize several. */
interface ModelledIndex {
  byKey: Map<string, Owner[]>;
  byName: Map<string, Owner[]>;
}

function addOwner(map: Map<string, Owner[]>, key: string, owner: Owner): void {
  const list = map.get(key);
  if (!list) map.set(key, [owner]);
  else if (!list.some((o) => o.component === owner.component && o.method === owner.method)) list.push(owner);
}

/** What a claim's target is in code: the names that realize it, and the files they are written in. */
export interface CallTarget {
  /**
   * The contract name, plus every name the method may carry in each
   * target-side implementation's file (naming_rule_config.methodCodeNames: a
   * per-method `symbol` as written and rendered, else the contract name
   * rendered in that file's language).
   */
  accepted: Set<string>;
  /** The files realizing the target method: each implementation's method sourcePath, else the implementation's own. */
  files: Set<string>;
  /**
   * The ONE body realizing the target in each of those files, as
   * `<file>|<anchor>` — the anchor being the method's symbol, qualified by its
   * exportedVia handle. What N:1 identity is judged on: a caller is the target
   * only when it IS this body, never because it shares its name.
   */
  bodies: Set<string>;
  /** The same bodies as (file, symbol, exportedVia), for following what each one forwards to. */
  anchors: { file: string; symbol: string; exportedVia?: string }[];
}

/** A body's identity across files: the file and the anchor its method names there. */
export const bodyKey = (file: string, symbol: string, exportedVia: string | undefined): string =>
  `${file}|${anchorKey(symbol, exportedVia)}`;

export function resolveCallTarget(ctx: RuleContext, componentId: string, methodName: string): CallTarget {
  const accepted = new Set<string>([methodName]);
  const files = new Set<string>();
  const bodies = new Set<string>();
  const anchors: CallTarget['anchors'] = [];
  for (const intf of ctx.interfacesByComponent.get(componentId) ?? []) {
    for (const impl of ctx.implementationsByContract.get(intf.id) ?? []) {
      const method = impl.methods.find(m => m.name === methodName);
      if (!method && !intf.methods.some(m => m.name === methodName)) continue;
      const file = methodSourceFile(method ?? {}, impl.sourcePath);
      const key = file ? pathKey(file) : undefined;
      const names = codeNamesAt(ctx.codeIndex(), key, methodName, method?.symbol, ctx.targetLanguageFor(ctx.componentMap.get(componentId)?.subsystem), siblingsIn(ctx, { contract: intf.id }, methodName, impl));
      for (const name of names) accepted.add(name);
      if (!key) continue;
      files.add(key);
      const anchor = bodyNameAt(ctx.codeIndex(), key, names);
      bodies.add(bodyKey(key, anchor, method?.exportedVia));
      anchors.push({ file: key, symbol: anchor, exportedVia: method?.exportedVia });
    }
  }
  return { accepted, files, bodies, anchors };
}

/**
 * Every (file, name) a target's realizing anchor IS, followed through what its
 * file forwards it as: its own republications and export aliases, and — where
 * the file merely BINDS the name from another module, as an orchestrator that
 * hands a store's function straight through does — that module's function
 * and what it in turn forwards to. A name binding a module of the code writes
 * down is proven, never guessed.
 */
export function targetForwards(code: CodeIndex, target: CallTarget): Set<string> {
  const out = new Set<string>();
  for (const anchor of target.anchors) {
    for (const p of code.forwardsOf(anchor.file, anchor.symbol, anchor.exportedVia)) out.add(`${p.file}#${p.name}`);
    if (anchor.exportedVia !== undefined) continue;
    const facts = code.factsAt(anchor.file);
    if (!facts || facts.status !== 'analyzed' || facts.analysisGrade !== 'exact') continue;
    const binding = importBindingOf(facts, anchor.symbol);
    if (!binding || binding.namespace) continue;
    const module = resolveImport(anchor.file, binding.from, code.paths, code.packages);
    if (!module) continue;
    for (const p of code.forwardsOf(module, binding.imported ?? anchor.symbol)) out.add(`${p.file}#${p.name}`);
  }
  return out;
}

/**
 * Whether one of these (file, name) pairs IS the target: a file realizing it,
 * under a name it is realized by.
 */
export function isTarget(pairs: readonly ForwardedName[], target: CallTarget): boolean {
  return pairs.some(p => target.files.has(p.file) && target.accepted.has(p.name));
}

/**
 * What a call site PROVABLY invokes, as (file, name) pairs followed through
 * every re-export: a bare call on an import binding is the binding's module's
 * export under the name it was imported by, and a member call through a
 * NAMESPACE binding that module's export under the invoked name — each then
 * followed through the module's republications, aliased or not. This is how a
 * call to `b` through a module republishing m's `a` as `b` lands on m.a: the
 * call's spelling is the republished name, and the identity is the module
 * that wrote it. Every other shape, and a file below exact grade, answers
 * nothing — the same proven tier originOf reads.
 */
export function invokedAs(code: CodeIndex, site: CallSiteFact, file: string): ForwardedName[] {
  const scope = pathKey(site.from ?? file);
  const facts = code.factsAt(scope);
  if (!facts || facts.status !== 'analyzed' || facts.analysisGrade !== 'exact') return [];
  if (!site.member) {
    const binding = importBindingOf(facts, site.name);
    if (!binding || binding.namespace) return [];
    const module = resolveImport(scope, binding.from, code.paths, code.packages);
    return module ? code.forwardsOf(module, binding.imported ?? site.name) : [];
  }
  if (!site.via) return [];
  const receiver = importBindingOf(facts, site.via);
  if (!receiver?.namespace) return [];
  const module = resolveImport(scope, receiver.from, code.paths, code.packages);
  return module ? code.forwardsOf(module, site.name) : [];
}

/**
 * One call a method CLAIMS it makes: a narrative `call` step, or an entry of
 * its declared `calls`. They assert the same thing — this method calls that
 * component's method — and differ only in that a step also says where in the
 * flow it happens. This check never reads order, so that difference is not
 * part of the claim: it is how a finding POINTS at one, and nothing more.
 */
/** Everything a method claims it calls (method_implementation.callClaims). */
const claimsOf = callClaims;

/** Why a claim was not accepted. The three answers are deliberately distinct, and only two of them accuse. */
type Miss =
  | { kind: 'absent' }
  | { kind: 'elsewhere'; landed: string[] }
  /** `shapes`: how the matching sites were WRITTEN — an answer that cannot say where a call went owes the form it could not follow. */
  | { kind: 'unresolved'; shapes: string[] };

interface MissedClaim {
  /** The narrative step's number, absent on a declared call — the whole of what tells the two apart in a finding. */
  step?: number;
  target: string;
  accepted: string[];
  miss: Miss;
  /** The target's component, where a finding names its planned files. */
  component?: string;
  /**
   * The undeclared member the function calls in the target's place. `written`
   * is set, as the call is written, where it is a member of the target
   * component's own class — the shape a rename made in the code alone leaves
   * behind.
   */
  instead?: UndeclaredMember & { written?: string };
}

/**
 * How a finding names the claim it missed, and how the debt register and a
 * lint allow name that same unit: a step by its number and target, a
 * declaration by its target alone — which is the `calls` entry verbatim.
 */
const unitOf = (m: MissedClaim): string => (m.step === undefined ? m.target : `${m.step}:${m.target}`);

/** What a method's claims ARE, for a finding that counts them. A schema-valid method declares calls or narrates them, never both. */
const claimNoun = (implMethod: MethodImplementation): string =>
  (implMethod.narrative.length ? 'narrative call step(s)' : 'declared call(s)');

/**
 * The files a call site in a file read without a type checker (Python)
 * lands in, through what the code DECLARES: a bare call on an import
 * binding is that module's; a call through a namespace binding is that
 * module's; a call through `self.<field>` is the module the field's
 * annotated class came from (an annotation, or the annotated parameter
 * the constructor assigns it from); a call through an annotated name the
 * same; `self.<method>()` is this file. A receiver nothing declares lands
 * nowhere — the silence of a pure model, never a guess.
 */
export function declaredLandings(
  code: ReturnType<RuleContext['codeIndex']>,
  site: CallSiteFact,
  file: string,
  facts: SourceFileFacts,
): string[] {
  const resolve = (specifier: string | undefined): string[] => {
    if (specifier === undefined) return [];
    const target = resolveImport(file, specifier, code.paths, code.packages);
    return target ? [target] : [];
  };
  const throughType = (typeName: string): string[] => {
    const binding = importBindingOf(facts, typeName);
    if (binding) return resolve(binding.from);
    return code.declarationsAt(file).has(typeName) ? [file] : [];
  };
  // Rust: a site the module resolver settled — a module path, a receiver's full type path, a function-local `use` — lands where it says.
  if (site.lands !== undefined) return site.lands;
  if (!site.member) return resolve(importBindingOf(facts, site.name)?.from);
  if (site.enclosingClass) return [file];
  if (site.field) return fieldTypesOf(facts, site.field).flatMap(throughType);
  if (site.via) {
    const binding = importBindingOf(facts, site.via);
    if (binding?.namespace) return resolve(binding.from);
    // Rust `Type::f()`: the file the binding of the type, or the file declaring it, lands in.
    if (/^[A-Z]/.test(site.via) && languageOfSourcePath(file) === 'rust') {
      if (binding) return resolve(binding.from);
      return code.declarationsAt(file).has(site.via) ? [file] : [];
    }
    return localTypesOf(facts, site.via).flatMap(throughType);
  }
  return [];
}

/**
 * How a call site was WRITTEN, read off its shape alone — the subject of the
 * unresolved answer. The shape is all this reports: naming the form it could
 * not follow is the honest content of "I cannot say", where advice to write
 * the call differently would be asking working code to suit the analysis.
 * Spelled in the language of the file the call is written in (`self.` and no
 * `new` in Python).
 */
export function describeSite(site: CallSiteFact, file?: string): string {
  const language = file !== undefined ? languageOfSourcePath(file) : undefined;
  const python = language === 'python';
  const self = python || language === 'rust' ? 'self' : 'this';
  if (!site.member) return `${site.name}(…)`;
  if (site.via && language === 'rust' && /^[A-Z]/.test(site.via)) return `${site.via}::${site.name}(…)`;
  if (site.via) return `${site.via}.${site.name}(…)`;
  if (site.field) return `${self}.${site.field}.${site.name}(…)`;
  if (site.constructed) return `${python ? '' : 'new '}${site.constructed}(…).${site.name}(…)`;
  if (site.returnedBy) return `${site.returnedBy}(…).${site.name}(…)`;
  if (site.receiverPath) return `${site.receiverPath.join('.')}.${site.name}(…)`;
  if (site.enclosingClass) return `${self}.${site.name}(…)`;
  return `<receiver>.${site.name}(…)`;
}

function describeMiss(m: MissedClaim): string {
  const where = m.step === undefined ? 'declared call' : `step ${m.step}`;
  const head = `${where} → ${m.target} (looked for ${m.accepted.map(a => `"${a}"`).join(' / ')}`;
  if (m.miss.kind === 'unresolved') return `${head}, written as ${m.miss.shapes.map(s => `\`${s}\``).join(' / ')})`;
  if (m.instead) {
    const { component, container, member, written } = m.instead;
    return written !== undefined
      ? `${head}; the function calls "${member}" on ${component}'s code instead (\`${written}(…)\`), a method its contract does not declare — a rename made in the code only? Follow it in the design (sdd_rename_method) or rename the code back)`
      : `${head}; the function calls instead \`${container}.${member}\` of ${component}, whose contract does not declare it — what that member goes on to call is ${component}'s call, not this claim's)`;
  }
  if (m.miss.kind === 'elsewhere') return `${head}, called but resolved to ${m.miss.landed.map(p => `"${p}"`).join(', ')})`;
  return `${head})`;
}

export const callConformanceRule: SddRule = {
  name: 'call-conformance',
  judges: 'code',
  description:
    "Code↔spec Level 3: the CLAIMED call ↔ realized call relation, judged both ways against the method's own source file (its sourcePath, else the implementation's), at exact analysis grade only. A method claims a call two ways and they face one check: a narrative `call` step, and an entry of the declared `calls` a narrative-less method reaches its collaborators through. They assert the same thing, and the step number is no part of the claim — this check never reads order, so it is only how a finding points at one. Forward: every claim must be realized by a call whose callee RESOLVES TO one of the target method's own source files — one of the target method's code names (naming_rule_config.methodCodeNames in that file's language), closed transitively over the named helpers the realized function calls, and resolved against every file the call CAN have reached: a `this.<field>.<method>()` receiver followed through the field's DECLARED TYPE, a `new Class(...).<method>()` receiver through the module its CLASS NAME came from, a plain `<name>.<method>()` receiver through the type the file ANNOTATES that name with — a parameter's, or an annotated variable's, which is how a module that wires its collaborators as closures writes every one of its calls — a `fn(...).<method>()` receiver through the type fn RETURNS where the code settles it, and a `this.<method>()` receiver through the class whose own method it sits in, and a receiver CHAIN (`this.<field>.<property>.<method>()`, `<name>.<property>.<method>()`) link by link through each link's declared type — a declared type read through a member-preserving utility (Pick, Omit, Partial, Required, Readonly) and one alias hop; a package specifier naming a package of this repository resolves like a relative one, and an export alias (`export { a as b }`, an adapter object property `{ b: a }`) forwards by identity like a re-export. A matching call whose origin a pure model cannot resolve is reported apart as CALL_ORIGIN_UNRESOLVED, which NAMES the shape it could not follow and asks for nothing — a coverage hole in the reader, reported for the reason CONFORMANCE_DEGRADED is: a silently degraded gate is worse than a degraded one. Where that claim's target has no code yet — no file any of its implementations names exists, the normal state after the first component of a service is implemented from its brief through a port to a collaborator still planned — the call is planned rather than unresolved (CALL_TARGET_PLANNED, a notice, as SOURCE_FILE_PLANNED is), and it is judged like any other claim once the target's realization begins. A claim whose target is another project's component (`alias::name`) is neither: this project's gate does not read that project's code, so it is judged by presence alone — a call the function makes under one of the target's names (an import alias included) is said as the notice CALL_TARGET_UNJUDGED, naming the project, since where it lands is not judged here; a claimed call made under none of those names is CALL_STEP_UNREALIZED. A finding names a landing only from the PROVEN tier so that widening what a call reached can accept a claim but never accuse one, and a target that names no file of its own falls back to name membership. Where a type checker read the file, a claim is also realized by any call or reference in the bodies the function reaches — and in the unowned code they call — that the checker lands on the target: its file under a name it is realized by, a class realizing the port the call was typed by or a module function an object literal typed as that port wires into it (a composition root's `threshold: { isBreach }`, read in a file that imports the run's files though no spec names it), or what the target forwards to by identity — whatever the receiver's spelling (a type-only or `export *` barrel, a port declared in a shared module, a dependency bag typed inline). A landing reached only through a member of another component's class, of any stereotype, whose contract does not declare that member, does not realize a claim: the function calls that component instead. So, when no other call realizes the claim, it is CALL_STEP_UNREALIZED, naming the member the code calls and saying that its component's contract does not declare it — a claim on `catalog_store.addDownloads` is not met by calling a `CatalogRegistry.addDownloads` that catalog_registry's contract no longer declares, though that member calls the store. Two answers name no member: a member called through a port (an interface its class implements) under the claimed name is CALL_ORIGIN_UNRESOLVED, since the checker's landings then hold the interface's own declaration too; and a member of an Orchestrator's, Supervisor's or Actor's class called under another name than the claimed one, where the walk stops at that member and nothing past it is read, is named only when the class is the claimed component's own. Among the calls it reads it accuses only what is certain, so these are accepted, as limits: a member written in the calling method's OWN file, read as a helper of that file by its name alone, so the same-named helpers of two classes there are read as one and a call either makes counts, and so are the method's own body and a namesake of it where the code does not settle which of them the method is (no exportedVia, and several bodies of the name), or where that body reaches the namesake, directly or through same-file helpers (a method that calls itself reaches its own name, so it is read with its namesake too); any member of the other stereotypes' classes in a file two components share, where a landing is matched by file and name alone (a claimed name both contracts declare included), while the walk stops at an Orchestrator's, Supervisor's or Actor's undeclared member in such a file too, so a claim met only through one is reported there; and an undeclared member the class inherits from a base class holding none of its component's modelled methods, wherever that base class is written, read through as unowned code. One older limit goes the other way: a claimed call is not read when it is made only inside a same-file helper the function hands over as a value (`ids.forEach(count)`, `ids.forEach(this.count)`), or only in a function of an unowned module that a same-file helper class or object calls, so that claim is reported although the call is made. A module function that belongs to no class is an unowned helper, still read through. A claim the checker does not land keeps the shape tier's answer, since the checker's landing on a declaration says what a receiver is TYPED as, never where the call went instead. N:1 identity — a caller that IS the target — is judged on the body, the same anchor in the same file, never on a shared name: a Portal method forwarding to a same-named Orchestrator method elsewhere must make that call. Converse: a call that resolves to a modelled method of ANOTHER component in the SAME file crosses a component boundary while looking local, so the method must claim it — in a step or in `calls` (UNDECLARED_COLOCATED_CALL) — judged on the proven tier alone, and a same-file private helper is no modelled method and is never reported; a function forwarding by identity to a modelled method written in another file IS that method, so what it calls is that method's subject. And a call — or a reference the code takes as a value — that the TypeScript type checker resolves into ANOTHER file, onto a write- or lifecycle-effect contract method of another component, or, from a Portal method whose body is its own, onto a verb of an Orchestrator, Supervisor or Actor whose effect is a write — declared (write, lifecycle or io), or, where its contract declares none, read off the verb's own narrative transitively: a call step or declared call reaching a method that changes state makes it a write, only reads or none a read, and a verb that settles nothing (no narrative and no declared calls, a dispatch step, a target outside this tree, a non-workflow method declaring no effect) is reported as an unnarrated call whose effect is undeclared, never as a write (a Portal changes state only by dispatching to such a verb, so its narrative is the list of those it may reach), that the method claims nowhere is a mutation the design says the method never makes (UNDECLARED_WRITE_CALL): narrate it, declare it in `calls`, or remove it — judged in the bodies the method's function reaches and in the UNOWNED code they call (a function in a file no component realizes, or one that is none of its file's components' modelled methods, read as if inlined at the call site, transitively to a bounded depth, the finding naming the hops — but a member of the CLASS a workflow component (Orchestrator, Supervisor, Actor) is realized by, one of the classes holding its modelled methods, is that component's code even where its contract does not declare it, so the walk stops there, where on a component of any other stereotype it reads on, since a write made past such a member is the caller's to narrate (it stops, too, at the entry another Portal names as its `router`, which is that Portal's code and answers to that Portal's narrative, never to the caller's; that stop reports nothing): a claim the function answers by calling such a member in place of the claimed method is CALL_STEP_UNREALIZED naming the method the code calls instead, the shape a rename made in the code alone leaves, and a Portal's call to one no missed claim names is an unnarrated call to a method whose effect no narrative settles, never read through its body as the Portal's own write), never for a Portal's call into a data component (PORTAL_WRITE_SHORTCUT_IN_CODE's subject), and only where a type checker was loaded. A call there the checker cannot follow, or a member read by name off such a receiver and taken as a value (`const f = (store as any).save; f(x)`) — its receiver typed any or unknown however it came to be (a cast, an untyped or any-typed parameter of a closure, a function result typed any), cast to either or to an index signature, typed by an index signature naming no member of that name, or its member picked by a computed key — under the name of such a write the method claims nowhere (where the checker recorded the receiver's original type — every cast, non-null mark and parenthesis taken off, an `await (x)` written outside an async function read as the x it means, nullability set aside so an optional field is the class it holds, a name bound once by a const read through its initializer, and an interface or shape no class realizes landing on the file declaring it — a write of the component that type lands on, any of its writes when a computed key names none; else a write of that name in the method's own subsystem or one its component depends into — the design's write set, which a data component whose code is still planned has too; a receiver landing only on the caller's own file, a port it declares for itself, leaves it to that name as well) fails closed as CALL_ORIGIN_UNRESOLVED: neither proven an unnarrated write nor cleared. A member picked by a key that names no single member, on a receiver that was one of this project's classes before any cast, is such a call however the receiver or the key is cast and whether it is invoked on the spot or taken as a value and invoked later (`const f = store[k]; f.call(store, …)`); a key the checker types as one literal names its member by that literal's value, never by the variable holding it. A method that claims nothing at all has no claim to find in the code (what it leaves unsaid is UNUSED_*'s subject); the calls its code makes are its open routes, said as OPEN_ROUTE_CALL. Order, arguments and conditions stay unverified — how a matched call runs (waited for, caught) is call-manner-conformance's to judge — dispatch steps (runtime-table routed) are no claim about a call site, but each names the binding its capability routes to (the ONE binding of the target Portal's table whose capability equals the step's, or every binding of the table for the capability \"*\"), so a call to that bound method is named by the step and never UNNARRATED_CALL, while a binding the step's capability does not name is not, a malformed declared reference is MALFORMED_DECLARED_CALL's finding and names no target here, the conformance dial set off skips the forward direction — whether the claims are found in the code — but never the converse, so off is no way past an unnarrated write or a call the analysis cannot follow; a claim whose target's code is in ANOTHER language than the caller's file (every file the target's implementations name is in a language a TypeScript call graph does not read, or, naming none, the member or project it belongs to declares such a target language) is not judged by this call graph at all, and the language boundary is said once per project and language (CALL_ACROSS_LANGUAGE, a notice) — never as an unrealized call no code could ever clear, since what crosses that boundary is the binding; and weaker analysis grades never guess. Converse, any call, judged by what the method STATES: written narrative steps, or declared calls, are the whole list of what the method calls, so a call its function makes in its OWN body to a contract method of another component that no step and no declared call names is UNNARRATED_CALL. How far a method's design goes is read from what is written, never from a recorded depth: a written narrative is the method's design, whatever its component's stereotype. A method with neither steps nor declared calls is open, never assumed: a call it makes to a collaborator its component depends on (or to a member a pattern it depends on owns) is a route the design allows without saying the method takes it — OPEN_ROUTE_CALL, a notice naming each one, so every route is seen and none fails the gate. One call landing on several components (a function they share by identity) is said once, under a component the design routes to. A port the method calls a claimed target through (an interface this project\'s own code declares and no class realizes, as a collaborator whose code is planned or in another project is typed) is that target's component, so another verb called on it is a call into the same component, said even where its contract does not declare the verb. Neither finding judges a call made inside a helper the function calls (one statement, one local step), a call to a component the design does not list as a dependency at all (whether that edge is owed is dependency-conformance's to judge), or a reference taken as a value; a write said as one is UNDECLARED_WRITE_CALL's. Where no type checker read the file but a reader read its calls (Python), a claim is judged forward by name, by absence only: it is realized by any call of the function (closed over everything it reaches) under a name the target is realized by, whatever the receiver, and reported as CALL_STEP_UNREALIZED only when no call carries that name (a target in another language, or with no file, is not judged; one whose code has not begun is judged all the same, since the caller's code exists and a call it makes under none of those names is missing whatever the target's state); and the call sites of the method's body, closed over its own file's helpers and stopping at another modelled method, land through what the code DECLARES: a bare call on an import binding in that module, a call through a namespace binding in that module, `self.<field>` through the class the field is annotated with (or the annotated parameter the constructor assigns it from), an annotated name the same way. A Python call that lands that way in the method's OWN file on a modelled method of ANOTHER component — a bare call to a module function that component's implementation is realized by, or a call through a field or an annotated name whose declared class that component realizes — crosses a component boundary as in TypeScript, and is UNDECLARED_COLOCATED_CALL when the method claims it nowhere; a landing only a shared name suggests (a method of an undeclared field, a local or parameter shadowing the module's function) is never one. A claim on a component whose own code drifted from its contract's signature (RETURN_TYPE_MISMATCH, or a parameter's: PARAM_TYPE_MISMATCH, UNDECLARED_PARAM, UNREALIZED_PARAM) is not reported as CALL_ORIGIN_UNRESOLVED: a port typed after the contract no longer matches the class, so the call no longer resolves for that reason — the drift's consequence, held under that one finding and judged again once it is fixed.",
  codes: [
    { code: 'CALL_STEP_UNREALIZED', defaultSeverity: 'warning', summary: 'Narrative call step or declared call realized by no call that resolves to the target method\'s own source file — the call is absent, it lands in another module, or the function calls a member of another component\'s class instead, which that component\'s contract does not declare', carryable: true },
    { code: 'CALL_ORIGIN_UNRESOLVED', defaultSeverity: 'warning', summary: 'Narrative call step or declared call whose target name IS called, but only from call sites written in a shape this analysis cannot resolve to a file — the claim was not checked, and is neither proven realized nor accused; or, the fail-closed half of UNDECLARED_WRITE_CALL, a call through a receiver the analysis cannot follow (typed any or unknown, cast to either or to an index signature, a computed key) under the name of a write the method claims nowhere. Where a type checker read the file, whatever the checker resolves; without one, what resolves is a name bound to a module of THIS project: a bare or namespaced call through such an import binding, a this.<field> receiver whose declared type names one, a receiver chain (this.<field>.<property>, <name>.<property>) each of whose links the code declares a type for, a new Class(…) receiver whose class does, a receiver name the file annotates with such a type, a fn(…) receiver whose return the code settles, and this inside a class\'s own method — a declared type read through Pick/Omit/Partial/Required/Readonly and one alias hop. What does not: a third-party package import, a value the module assembled, and a receiver the file declares nothing for', carryable: true },
    { code: 'UNDECLARED_COLOCATED_CALL', defaultSeverity: 'warning', summary: 'The realized function calls a modelled method of another component living in the same source file, and neither a narrative step nor a declared call names it', carryable: true },
    { code: 'UNDECLARED_WRITE_CALL', defaultSeverity: 'warning', summary: 'The realized function, or unowned code it calls, calls or takes as a value a write- or lifecycle-effect method of another component in another file — or, from a Portal, a workflow verb whose effect, declared or read off its own narrative, is a write, or that nothing settles (said as an unnarrated call whose effect is undeclared), or a method of a workflow component\'s class its contract does not declare — as the type checker resolves it, and neither a narrative step nor a declared call names it — an unnarrated mutation', carryable: true },
    { code: 'UNNARRATED_CALL', defaultSeverity: 'warning', summary: 'A method that states its calls — written narrative steps, or declared calls — calls a contract method of another component that neither a narrative step nor a declared call names: the narrative a brief and a review read as the list of what the method calls is not. Of a call that lands in another project\'s code, no component of that project is accused (CALL_TARGET_UNJUDGED says it), while a landing on a component of this project is judged as on any other call; one through this project\'s own port, where a claim goes through that port and the port itself declares the member called, is judged as that claim\'s target (a member the port takes over from the other project\'s type is only said, as CALL_TARGET_UNJUDGED). A call into code no contract declares (a function in a file no spec names, a helper no contract lists) is not seen, so a count of this finding is a lower bound', carryable: true },
    { code: 'OPEN_ROUTE_CALL', defaultSeverity: 'notice', summary: 'An open method (no narrative steps, no declared calls) calls a contract method of a collaborator its component depends on — a route the design allows but does not say the method takes it — said so every route is seen. Only routes to modelled collaborators: a call into code no contract declares (a function in a file no spec names, a helper no contract lists) is not seen, so a count of this finding is a lower bound' },
    { code: 'CALL_ACROSS_LANGUAGE', defaultSeverity: 'notice', summary: 'Claimed calls from TypeScript or JavaScript code reach a component whose code is in another language (a member or project written in Rust, say): the call graph cannot resolve into it, so the claims are not judged by it, and the boundary is said once per project and language' },
    { code: 'CALL_TARGET_PLANNED', defaultSeverity: 'notice', summary: 'A narrative call step or declared call written by name through a receiver nothing realizes yet, whose target component in this project has no code yet (no file its implementations name exists) — planned, not unresolved; judged like any other claim once the target\'s realization begins' },
    { code: 'CALL_TARGET_UNJUDGED', defaultSeverity: 'notice', summary: 'A narrative call step or declared call naming another project\'s component (alias::name): the function makes the call by name, but this project\'s gate does not judge that project\'s code, so where the call lands is not judged here (a function taken from a member inside this root by a relative import is still followed as a helper of this project\'s own, its body read with the caller\'s; import the member by its package name). A claimed call made under none of the target\'s names is CALL_STEP_UNREALIZED. Said the other way round too: a call the function makes into another project\'s code, under the name of a verb that project exports, where no narrative step or declared call names a method of that name, or of the name the call is written with, on any component; a call inside a helper, a function taken as a value, a file no type checker reads (Python, Rust), a library that is not on disk or whose types do not resolve, and one copied into node_modules are not seen' },
  ],
  check(ctx: RuleContext) {
    const code = ctx.codeIndex();

    // ctx.implementationMethods() is the descent — implementation, contract,
    // component, chained-subproject skip, method, source file — resolved once
    // for the whole run. What is done with the file it hands over stays here:
    // the conformance dial and the exact-grade gate are this rule's own
    // honesty stance, and belong where its accusation is read.
    const methods = ctx.implementationMethods();
    const realization = ctx.realizationIndex();
    const reach = unownedReach(ctx);
    const callsAt = resolvedCallsByFile(ctx);
    const routerEntries = portalRouterEntries(ctx);
    const candidatesOf = writeCandidates(ctx);
    /** Every file a component's implementations name. */
    const filesOf = (componentId: string): string[] =>
      realization.implementationsOf(componentId).flatMap(impl => implementationSourceFiles(impl));
    /** Whether a component's realization has BEGUN: some file one of its implementations names exists (code_index.holdsAny). */
    const targetBegun = (componentId: string): boolean => code.holdsAny(filesOf(componentId));
    /** The project a component of another project (`alias::name`) belongs to, or undefined for this project's own. */
    const foreignProjectOf = (componentId: string): string | undefined => {
      const sep = componentId.indexOf('::');
      return sep > 0 ? componentId.slice(0, sep) : undefined;
    };
    const plannedFilesOf = (componentId: string): string => {
      const files = [...new Set(filesOf(componentId))];
      return files.length ? files.map(f => `"${f}"`).join(', ') : 'no file yet';
    };
    const DATA_COMPONENTS = new Set(['Repository', 'Index', 'Store', 'Registry']);
    const WORKFLOW_COMPONENTS = new Set(['Orchestrator', 'Supervisor', 'Actor']);
    /** The contract method a code name is, per component: one of its code names (naming_rule_config.methodCodeNames). */
    const contractMethodOf = (componentId: string, name: string): { name: string; effect?: string } | undefined => {
      const method = contractMethodsByCodeName(ctx, componentId).get(name);
      return method === undefined ? undefined : ctx.interfaceMethodsOf(componentId).find(m => m.name === method);
    };
    /** The fail-closed converse: the writes an unresolved call may be, a Portal's data writes left to PORTAL_CALL_UNRESOLVED. */
    const unresolvedCandidates = (call: ResolvedCallFact, caller: ComponentSpec): string[] =>
      candidatesOf(call, caller, callee => !(caller.componentType === 'Portal' && DATA_COMPONENTS.has(callee.componentType))
        && !isRemoteLink(caller, callee))
        .map(w => `${w.component}.${w.method}`);
    /** The write- or lifecycle-effect contract method a code name is, per component: one of its code names. */
    const writeMethodOf = (componentId: string, name: string): string | undefined => {
      const signature = contractMethodOf(componentId, name);
      return signature && (signature.effect === 'write' || signature.effect === 'lifecycle') ? signature.name : undefined;
    };

    /**
     * What a workflow verb does to state where its contract does not say,
     * read off its own narrative, transitively. A declared effect is the
     * answer (write, lifecycle and io change state; read and none do not).
     * An undeclared one is what the verb's claims reach — its narrative call
     * steps or its declared calls: any one reaching a method that changes
     * state makes it a write, and only reads, or nothing at all, a read. What
     * the design leaves unsaid stays unknown, never guessed: a verb with no
     * narrative and no declared calls, a dispatch step (a runtime table names
     * no method), a target outside this tree, or a non-workflow method whose
     * effect is undeclared. A verb already being read on the path (a cycle)
     * adds nothing.
     */
    const verbEffects = new Map<string, 'write' | 'read' | 'unknown'>();
    const verbEffect = (componentId: string, method: string, visiting = new Set<string>()): 'write' | 'read' | 'unknown' => {
      const key = `${componentId}.${method}`;
      const known = verbEffects.get(key);
      if (known) return known;
      if (visiting.has(key)) return 'read';
      const declared = ctx.interfaceMethodsOf(componentId).find(m => m.name === method)?.effect;
      let answer: 'write' | 'read' | 'unknown';
      if (declared !== undefined) {
        answer = declared === 'read' || declared === 'none' ? 'read' : 'write';
      } else if (!WORKFLOW_COMPONENTS.has(ctx.componentMap.get(componentId)?.componentType ?? '')) {
        answer = 'unknown';
      } else {
        const bodies = realization.implementationsOf(componentId)
          .map(impl => impl.methods.find(m => m.name === method))
          .filter((m): m is MethodImplementation => m !== undefined && (m.narrative.length > 0 || (m.calls?.length ?? 0) > 0));
        if (bodies.length === 0) {
          answer = 'unknown';
        } else {
          visiting.add(key);
          let sawWrite = false;
          let sawUnknown = false;
          for (const body of bodies) {
            if (body.narrative.some(step => step.type === 'dispatch')) sawUnknown = true;
            for (const claim of claimsOf(body)) {
              const reached = ctx.componentMap.has(claim.component) ? verbEffect(claim.component, claim.method, visiting) : 'unknown';
              if (reached === 'write') sawWrite = true;
              else if (reached === 'unknown') sawUnknown = true;
            }
          }
          visiting.delete(key);
          answer = sawWrite ? 'write' : sawUnknown ? 'unknown' : 'read';
        }
      }
      // An answer read inside a cycle leaned on the cycle's own head; only
      // an outermost answer is final.
      if (visiting.size === 0) verbEffects.set(key, answer);
      return answer;
    };

    // Which modelled method each realizing symbol IS, per file — the converse
    // direction's whole subject, read off the same descent so a component and
    // its colocated neighbour come from one walk.
    // Keyed two ways: by the body identity an anchor names (its symbol,
    // qualified by its exportedVia handle), which is what a site resolved to
    // one body is matched against; and by bare name, which is what a site
    // whose body the code does not settle falls back to, as it always did.
    // A method answers to every name it may carry in its file's language
    // (naming_rule_config.methodCodeNames); its body is the one of them the
    // file holds a body under, else the rendered one.
    const namesOfEntry = (entry: ResolvedMethod): string[] =>
      codeNamesAt(ctx.codeIndex(), pathKey(entry.sourceFile!), entry.method.name, entry.method.symbol, ctx.targetLanguageFor(entry.component.subsystem),
        siblingsIn(ctx, { contract: entry.implementation.contract }, entry.method.name, entry.implementation));
    const anchorOfEntry = (entry: ResolvedMethod): string => bodyNameAt(ctx.codeIndex(), pathKey(entry.sourceFile!), namesOfEntry(entry));
    const modelledAt = new Map<string, ModelledIndex>();
    for (const entry of methods) {
      if (!entry.sourceFile) continue;
      const file = pathKey(entry.sourceFile);
      const at = modelledAt.get(file) ?? { byKey: new Map<string, Owner[]>(), byName: new Map<string, Owner[]>() };
      const owner: Owner = { component: entry.component.id, method: entry.method.name };
      for (const symbol of namesOfEntry(entry)) {
        addOwner(at.byKey, anchorKey(symbol, entry.method.exportedVia), owner);
        addOwner(at.byName, symbol, owner);
      }
      modelledAt.set(file, at);
    }
    // Everything the modelled methods sharing ONE body claim, by that body's
    // identity (file and anchor). N:1 identity makes a facade and its target
    // one function, so a call the target claims is claimed for the facade too.
    const claimsByBody = new Map<string, Set<string>>();
    /** The bodies a modelled method of a component other than a Portal is anchored to. */
    const sharedBodies = new Set<string>();
    for (const entry of methods) {
      if (!entry.sourceFile) continue;
      if (entry.component.componentType !== 'Portal') {
        sharedBodies.add(bodyKey(pathKey(entry.sourceFile), anchorOfEntry(entry), entry.method.exportedVia));
      }
      const key = bodyKey(pathKey(entry.sourceFile), anchorOfEntry(entry), entry.method.exportedVia);
      const refs = claimsByBody.get(key) ?? new Set<string>();
      for (const claim of claimsOf(entry.method)) refs.add(`${claim.component}.${claim.method}`);
      claimsByBody.set(key, refs);
    }

    /** A scripting language this call graph reads: a TypeScript or JavaScript file. */
    const script = (language: string | undefined): boolean => language === 'typescript' || language === 'javascript';
    /**
     * Where a claim's target lives in ANOTHER language than the caller's file:
     * every file its implementations name is in a language this call graph
     * does not read, or — where it names none — the project it belongs to (a
     * member, `ns::component`) declares such a target language. Answers the
     * project and the language, or undefined when the claim is this graph's.
     */
    const foreignLanguageOf = (callerFile: string, target: CallTarget, componentId: string): { project: string; language: string } | undefined => {
      if (!script(languageOfSourcePath(callerFile))) return undefined;
      const sep = componentId.indexOf('::');
      const project = sep > 0 ? componentId.slice(0, sep) : 'this project';
      if (target.files.size > 0) {
        const languages = new Set([...target.files].map(f => languageOfSourcePath(f)));
        if ([...languages].some(l => l === undefined || script(l))) return undefined;
        return { project, language: [...languages].sort().join(' and ') };
      }
      if (sep <= 0) return undefined;
      const node = (ctx.projectFamily?.nodes ?? []).find(n => n.namespace === project || n.mountAlias === project || n.id === project);
      const declared = node?.targetLanguage?.toLowerCase();
      if (!node || !declared || /typescript|javascript/.test(declared)) return undefined;
      return { project, language: node.targetLanguage as string };
    };
    /**
     * The collaborator verb a call IS, when the call lands on a function a
     * verb of a component this one depends on forwards to by identity (a
     * published Portal re-exporting another subsystem's function, a facade):
     * the call is that verb, judged as it, never as the internal it reaches.
     */
    const routedVerbs = new Map<string, Set<string>>();
    const routedVerb = (owner: ComponentSpec, landing: string, member: string): string | undefined => {
      for (const dep of owner.dependsOn) {
        const verb = ctx.componentMap.has(dep) ? contractMethodOf(dep, member) : undefined;
        if (!verb) continue;
        const ref = `${dep}.${verb.name}`;
        let lands = routedVerbs.get(ref);
        if (!lands) {
          const target = resolveCallTarget(ctx, dep, verb.name);
          lands = new Set([...[...target.files].flatMap(file => [...target.accepted].map(name => `${file}#${name}`)), ...targetForwards(code, target)]);
          routedVerbs.set(ref, lands);
        }
        if (lands.has(`${landing}#${member}`)) return ref;
      }
      return undefined;
    };
    /** Whether the design leaves the route from the component to the callee open: a dependsOn edge to it, or to the pattern that owns it. */
    const routeOpen = (owner: ComponentSpec, calleeId: string): boolean =>
      owner.dependsOn.some(dep => dep === calleeId || (ctx.componentMap.get(dep)?.owns ?? []).includes(calleeId));
    /** Whether a collaborator the component routes to, other than `calleeId`, declares a contract method under the code name too. */
    const sharesVerb = (owner: ComponentSpec, calleeId: string, name: string): boolean => {
      const routes = new Set([...owner.owns, ...owner.dependsOn.flatMap(dep => [dep, ...(ctx.componentMap.get(dep)?.owns ?? [])])]);
      return [...routes].some(id => id !== calleeId && id !== owner.id && ctx.componentMap.has(id) && contractMethodOf(id, name) !== undefined);
    };
    /**
     * The calls of a method's own body into other components' contract methods
     * that no claim names, judged by what the method states. Written steps or
     * declared calls are binding: they are the whole list, and every call they
     * leave out is UNNARRATED_CALL. A method with neither is open, never
     * assumed: a call to a collaborator its component depends on is a route the
     * design leaves open, said as OPEN_ROUTE_CALL so a reader sees every route
     * the method takes. A call to a component the design does not list as
     * a dependency at all is UNDECLARED_DEPENDENCY's, whatever the detail.
     */
    const reportUnnarrated = (entry: (typeof methods)[number], fnSymbol: string, all: Map<string, string>): void => {
      const { implementation: impl, method: implMethod, sourceFile, component } = entry;
      // One call landing on several components (a function they share by
      // identity) is one call: kept once, under a component the design routes to.
      const found = new Map<string, string>();
      const byCall = new Map<string, string[]>();
      for (const [ref, written] of all) byCall.set(written, [...(byCall.get(written) ?? []), ref]);
      for (const [written, refs] of byCall) {
        const routed = refs.find(ref => routeOpen(component, parseDeclaredCall(ref)?.compId ?? ''));
        found.set(routed ?? refs[0], written);
      }
      // A call to a component the design does not route to at all (no dependsOn
      // edge, not owned, not a member of a pattern it depends on) is
      // UNDECLARED_DEPENDENCY's: no step could name it without that edge, so
      // neither finding judges it.
      const stated = statesCalls(implMethod);
      const routed = new Map([...found].filter(([ref]) => {
        const callee = parseDeclaredCall(ref)?.compId ?? '';
        return component.owns.includes(callee) || routeOpen(component, callee);
      }));
      const unnarrated = new Map([...routed].filter(() => stated));
      const open = new Map([...routed].filter(() => !stated));
      if (open.size > 0) {
        ctx.addIssue(
          'notice',
          'OPEN_ROUTE_CALL',
          `Method "${implMethod.name}" in implementation "${impl.id}": the function "${fnSymbol}" in "${sourceFile}" calls `
          + `${open.size} method(s) of collaborators its component depends on that the design leaves open — `
          + `${[...open].map(([ref, written]) => `${ref} (${written})`).join('; ')}: it has no narrative steps and declares no calls, so the design allows these routes without saying the method takes them. `
          + 'Narrate the call (or declare it in `calls`) to say it and make the method\'s steps the whole list.',
          impl.id,
          entry.draftContext,
          undefined,
          { at: implMethod.name, covers: [...open.keys()] },
        );
      }
      if (unnarrated.size === 0) return;
      // Every unnamed call a binding of the method's OWN component's dispatch table: one step declares the table.
      const table = new Set((component.dispatch ?? []).map(b => `${b.component}.${b.method}`));
      const wholeTableHint = table.size > 0 && [...unnarrated.keys()].every(ref => table.has(ref))
        ? ` These calls are all bindings of the dispatch table of "${component.id}" itself: the table can be declared in one step, \`{ type: dispatch, targetComponent: ${component.id}, capability: "*" }\`, rather than a step per route.`
        : '';
      const detail = implMethod.narrative.length > 0 ? 'its narrative names' : 'its declared calls name';
      ctx.addIssue(
        'warning',
        'UNNARRATED_CALL',
        `Method "${implMethod.name}" in implementation "${impl.id}": ${detail} what it calls, but the function "${fnSymbol}" in "${sourceFile}" `
        + `calls ${unnarrated.size} method(s) of other components that no narrative step or declared call names — `
        + `${[...unnarrated].map(([ref, written]) => `${ref} (${written})`).join('; ')}. A written narrative is read as the `
        + 'whole list of what the method calls — by every brief, every review and the reach checks — so a call missing from it is '
        + 'collaboration nobody designed. Narrate the call, declare it in `calls`, or remove it.' + wholeTableHint,
        impl.id,
        entry.draftContext,
        undefined,
        { at: implMethod.name, covers: [...unnarrated.keys()] },
      );
    };
    /**
     * Whether a call from a file in callerLanguage into the target leaves that
     * language: a file the target names in another one, or, naming none, the
     * target language its project declares.
     */
    const crossesLanguage = (callerLanguage: string | undefined, target: CallTarget, componentId: string): boolean => {
      if (!callerLanguage) return false;
      if (target.files.size > 0) return [...target.files].some(f => languageOfSourcePath(f) !== callerLanguage);
      const project = foreignProjectOf(componentId);
      const node = (ctx.projectFamily?.nodes ?? []).find(n => n.namespace === project || n.mountAlias === project || n.id === project);
      const declared = node?.targetLanguage?.toLowerCase();
      return declared !== undefined && !declared.includes(callerLanguage);
    };
    /** A claim on another project's component, said as not judged. */
    const foreignClaim = (claim: { step?: number; component: string; method: string }): MissedClaim =>
      ({ step: claim.step, target: `${claim.component}.${claim.method}`, accepted: [], miss: { kind: 'absent' }, component: claim.component });
    /**
     * Whether the function makes a call under one of the names: a site written
     * with one, or a bare call whose import binding imports one under another
     * local name.
     */
    const callsByName = (sites: readonly CallSiteFact[], names: ReadonlySet<string>, file: string): boolean =>
      sites.some((site) => {
        if (names.has(site.name)) return true;
        if (site.member) return false;
        const facts = code.factsAt(pathKey(site.from ?? file));
        const binding = facts ? importBindingOf(facts, site.name) : undefined;
        return binding?.imported !== undefined && !binding.namespace && names.has(binding.imported);
      });
    /** The claims aimed at another project's component, said once per method: made by name, where they land not judged here. */
    const reportForeign = (entry: (typeof methods)[number], fnSymbol: string, file: string, foreignClaims: MissedClaim[]): void => {
      if (!foreignClaims.length) return;
      const { implementation: impl, method: implMethod } = entry;
      const projects = [...new Set(foreignClaims.map(m => foreignProjectOf(m.component!)!))].sort();
      ctx.addIssue(
        'notice',
        'CALL_TARGET_UNJUDGED',
        `Method "${implMethod.name}" in implementation "${impl.id}": ${foreignClaims.length} ${claimNoun(implMethod)} reach a component of another project — ${foreignClaims.map(m => `${m.step === undefined ? 'declared call' : `step ${m.step}`} → ${m.target}; project "${foreignProjectOf(m.component!)}"`).join('; ')}. The function "${fnSymbol}" in "${file}" makes the call by name, but where it lands is not judged against ${projects.length === 1 ? 'that project\'s' : 'those projects\''} code here: this gate reads only this project's own code.`,
        impl.id,
        entry.draftContext,
        undefined,
        { at: implMethod.name, covers: foreignClaims.map(unitOf) },
      );
    };
    /** The colocated crossings a method never claimed, said once per method. */
    const reportColocated = (entry: (typeof methods)[number], fnSymbol: string, file: string, crossings: Map<string, string>): void => {
      const { implementation: impl, method: implMethod } = entry;
      const detail = [...crossings].map(([ref, name]) => `"${name}" (${ref})`).join('; ');
      ctx.addIssue(
        'warning',
        'UNDECLARED_COLOCATED_CALL',
        `Method "${implMethod.name}" in implementation "${impl.id}": the function "${fnSymbol}" in "${file}" calls ${crossings.size} modelled method(s) of OTHER components living in that same file, and neither a narrative step nor a declared call names it — ${detail}. Sharing a file does not make the hop internal: it crosses a component boundary nothing imports, so no file-level check can see it. Narrate the call, declare it in \`calls\`, or move the code so the boundary is real.`,
        impl.id,
        entry.draftContext,
        undefined,
        // The crossings themselves. Keyed by method alone, a 24th crossing
        // would ride into a register entry written for 23 - so each one is
        // named, and one nobody carried fires on the day it appears.
        { at: implMethod.name, covers: [...crossings.keys()] },
      );
    };
    /**
     * The judgement of a file a reader read without a type checker (Python,
     * Rust): the forward direction by absence, and in Python alone the
     * converse direction:
     * every call site of the method's body — closed over the helpers of its
     * own file, stopping at another modelled method — that lands, through a
     * receiver the code declares, on a contract method of ANOTHER component
     * no claim of the method names.
     */
    const judgeReadCalls = (entry: (typeof methods)[number], facts: SourceFileFacts, off: boolean, open: boolean): void => {
      const { implementation: impl, method: implMethod, component, sourceFile } = entry;
      if (!sourceFile) return;
      const here = pathKey(sourceFile);
      const fnSymbol = anchorOfEntry(entry);
      const callerLanguage = languageOfSourcePath(sourceFile);
      // Forward, by ABSENCE only. This grade cannot prove where a call lands,
      // so a claim is realized by ANY call of the function (closed over
      // everything it reaches) under a name the target is realized by, and
      // only a claim no such name answers is reported.
      if (!off) {
        const forwardSites = closedCallSites(code, here, fnSymbol, undefined, implMethod.exportedVia);
        const absent: MissedClaim[] = [];
        const foreignClaims: MissedClaim[] = [];
        for (const claim of forwardSites ? claimsOf(implMethod) : []) {
          const callee = ctx.componentMap.get(claim.component);
          if (!callee) continue;
          if (isRemoteLink(component, callee)) {
            if (foreignProjectOf(claim.component) !== undefined) foreignClaims.push(foreignClaim(claim));
            continue;
          }
          if (restatesGuard(component, implMethod.name, claim)) continue;
          const target = resolveCallTarget(ctx, claim.component, claim.method);
          // Another project's component: where the call lands is not judged here,
          // whether it is made is - unless it crosses into another language,
          // where the binding, not this call graph, carries the name.
          if (foreignProjectOf(claim.component) !== undefined) {
            if (crossesLanguage(callerLanguage, target, claim.component) || callsByName(forwardSites!, target.accepted, sourceFile)) foreignClaims.push(foreignClaim(claim));
            else absent.push({ step: claim.step, target: `${claim.component}.${claim.method}`, accepted: [...target.accepted], miss: { kind: 'absent' } });
            continue;
          }
          if (target.files.size === 0) continue;
          if (![...target.files].every(f => languageOfSourcePath(f) === callerLanguage)) continue;
          // A target whose code has not begun is judged all the same: the
          // caller's code exists, and a call it makes under none of the
          // target's names is missing whatever the target's state.
          if (target.bodies.has(bodyKey(here, fnSymbol, implMethod.exportedVia))) continue;
          if (forwardSites!.some(site => target.accepted.has(site.name))) continue;
          absent.push({ step: claim.step, target: `${claim.component}.${claim.method}`, accepted: [...target.accepted], miss: { kind: 'absent' } });
        }
        reportForeign(entry, fnSymbol, sourceFile, foreignClaims);
        if (absent.length) {
          ctx.addIssue(
            'warning',
            'CALL_STEP_UNREALIZED',
            `Method "${implMethod.name}" in implementation "${impl.id}": ${absent.length} ${claimNoun(implMethod)} are realized by no call of the function "${fnSymbol}" in "${sourceFile}" — the function makes no call by the target method's name — ${absent.map(describeMiss).join('; ')}. At this grade a call is matched by name (callees closed over the helpers the function reaches), so only a name nothing calls is reported. Realize the calls, fix what the method claims, or map code names via per-method symbols on the targets.`,
            impl.id,
            entry.draftContext,
            undefined,
            { at: implMethod.name, covers: absent.map(unitOf) },
          );
        }
      }
      // The converse needs where a call lands, which the declared receivers settle (Python's, and Rust's
      // through its resolved `use` bindings); a call whose receiver resolves to no file is never read as unnarrated.
      if (callerLanguage !== 'python' && callerLanguage !== 'rust') return;
      const declared = new Set<string>();
      for (const step of implMethod.narrative) {
        if (step.targetComponent && step.targetMethod) declared.add(`${step.targetComponent}.${step.targetMethod}`);
        if (step.type === 'dispatch' && step.targetComponent) {
          for (const binding of dispatchBindingsOf(ctx.componentMap.get(step.targetComponent)?.dispatch, step.capability)) declared.add(`${binding.component}.${binding.method}`);
        }
      }
      for (const ref of implMethod.calls ?? []) {
        const parsed = parseDeclaredCall(ref);
        if (parsed) declared.add(`${parsed.compId}.${parsed.methodName}`);
      }
      for (const ref of claimsByBody.get(bodyKey(here, fnSymbol, implMethod.exportedVia)) ?? []) declared.add(ref);
      const colocated = modelledAt.get(here);
      const sites = closedCallSites(code, here, fnSymbol, (site) => {
        if (pathKey(site.from ?? here) !== here) return true;
        const owner = pickOwner(colocated?.byName.get(site.name), component.id, declared);
        return owner !== undefined && !(owner.component === component.id && owner.method === implMethod.name);
      }, implMethod.exportedVia);
      if (!sites) return;
      const unnarrated = new Map<string, string>();
      // A call landing in the method's OWN file on a modelled method of another component crosses a boundary
      // that looks local. Judged on what the code declares alone: a bare call to the module function the other
      // component is realized by, or a call through a field or annotated name whose declared class holds that
      // method. A landing only a shared name suggests, a name a parameter shadows, and self.m() are never one.
      const crossings = new Map<string, string>();
      const parameterNames = new Set(Object.values(facts.functionParams ?? {}).flat(2).map(p => p.name));
      const colocatedOwner = (site: CallSiteFact): Owner | undefined => {
        const own = pickOwner(colocated?.byName.get(site.name), component.id, declared);
        if (!own || own.component === component.id || site.enclosingClass) return undefined;
        const bodies = Object.prototype.hasOwnProperty.call(facts.functionBodies ?? {}, site.name) ? facts.functionBodies![site.name] : [];
        if (bodies.length !== 1) return undefined;
        if (!site.member) {
          if (importBindingOf(facts, site.name) || parameterNames.has(site.name) || localTypesOf(facts, site.name).length > 0) return undefined;
          return bodies[0].container === undefined && !bodies[0].nested ? own : undefined;
        }
        const typed = site.receiverType ? [site.receiverType[site.receiverType.length - 1]]
          : site.field ? fieldTypesOf(facts, site.field)
            : site.via && !importBindingOf(facts, site.via)?.namespace ? localTypesOf(facts, site.via) : [];
        return typed.some(name => !importBindingOf(facts, name) && code.declarationsAt(here).has(name) && bodies[0].container === name) ? own : undefined;
      };
      for (const site of sites) {
        const scope = pathKey(site.from ?? here);
        const scopeFacts = code.factsAt(scope) ?? facts;
        const crossed = scope === here ? colocatedOwner(site) : undefined;
        if (crossed) {
          const ref = `${crossed.component}.${crossed.method}`;
          if (!declared.has(ref) && !crossings.has(ref)) crossings.set(ref, site.name);
        }
        for (const landing of declaredLandings(code, site, scope, scopeFacts)) {
          if (landing === here) continue;
          const routed = routedVerb(component, landing, site.name);
          if (routed !== undefined) {
            if (!declared.has(routed) && !unnarrated.has(routed)) unnarrated.set(routed, `\`${describeSite(site, scope)}\``);
            continue;
          }
          for (const callee of realization.componentsAt(landing)) {
            if (callee.id === component.id || isRemoteLink(component, callee)) continue;
            const verb = contractMethodOf(callee.id, site.name);
            if (!verb) continue;
            const ref = `${callee.id}.${verb.name}`;
            if (declared.has(ref) || unnarrated.has(ref)) continue;
            unnarrated.set(ref, `\`${describeSite(site, scope)}\``);
          }
        }
      }
      if (crossings.size && !open) reportColocated(entry, fnSymbol, sourceFile, crossings);
      if (unnarrated.size) reportUnnarrated(entry, fnSymbol, unnarrated);
    };
    /** The claims each language boundary holds: said once per project and language, never claim by claim. */
    const boundaries = new Map<string, { project: string; language: string; from: string; anchor: string; draft: boolean; units: string[] }>();

    for (const entry of methods) {
      const { implementation: impl, method: implMethod, component, sourceFile: file } = entry;
      // The conformance dial says how strictly the CLAIMS must be found in the
      // code: off skips the forward direction. Never the converse — what the
      // code does that the design does not say (an unnarrated write, a call
      // the analysis cannot follow, a colocated crossing) is judged whatever
      // the dial says, so off is never a way past the doctrine.
      const off = (implMethod.conformance ?? impl.conformance ?? defaultConformanceTier(component)) === 'off';
      // A method that claims no call is OPEN: nothing to prove forward, and
      // nothing it could have failed to declare, so the accusations (a colocated
      // crossing, an unnarrated write) are not made of it — that would be this
      // rule judging how deep the design goes. The routes its code takes to the
      // collaborators its component depends on are still said, as OPEN_ROUTE_CALL
      // notices, so every route is seen.
      const open = !statesCalls(implMethod);

      // The realized function lives in the method's own source file: its
      // sourcePath, else the implementation's. Exact grade only.
      if (!file) continue;
      const facts = code.factsAt(file);
      // A reader that read this language's calls without a type checker (the
      // Python and Rust readers): the forward direction by absence, and in
      // Python the converse, through the receivers the code declares (judgeReadCalls). The rest of this rule reads exact
      // grade only.
      if (facts && facts.status === 'analyzed' && facts.analysisGrade !== 'exact' && facts.reads?.includes('calls')) {
        judgeReadCalls(entry, facts, off, open);
        continue;
      }
      if (!facts || facts.status !== 'analyzed' || facts.analysisGrade !== 'exact') continue;

      const here = pathKey(file);
      const fnSymbol = anchorOfEntry(entry);
      const colocated: ModelledIndex = modelledAt.get(here) ?? { byKey: new Map<string, Owner[]>(), byName: new Map<string, Owner[]>() };
      // Which modelled method a site reaches: the one anchored to the body it
      // resolved to in THIS file, else, where the code does not settle the
      // body (or the site was read in another file), whichever is anchored
      // under the bare name, as before.
      const ownerOf = (site: CallSiteFact, bodyKey: string | undefined): Owner | undefined => {
        const inHere = pathKey(site.from ?? here) === here;
        if (inHere && bodyKey !== undefined && !bodyKey.startsWith('*')) return pickOwner(colocated.byKey.get(bodyKey), component.id, declared);
        return pickOwner(colocated.byName.get(site.name), component.id, declared);
      };
      // The two directions close over different walks, and the difference is
      // doctrine rather than reuse. Forward closes over EVERYTHING the
      // function reaches: a wider callee set can only accept more, and a step
      // realized through a neighbour's method is still realized. The converse
      // stops AT a colocated modelled method, because what that method goes on
      // to call belongs to its own narrative, not to this caller's.
      const sites = closedCallSites(code, file, fnSymbol, undefined, implMethod.exportedVia);
      // The realized function has no body here: UNREALIZED_METHOD's find when
      // the name is absent altogether, METHOD_BODY_NOT_FOUND's when it is a
      // bodyless declaration. Either way, not ours.
      if (!sites) continue;

      // What the type checker says the function's bodies reach: its own
      // symbol and the same-file helpers the shape walk follows, every call
      // and reference written in them, and what unowned code they call goes
      // on to call. Where the checker read the file, a claim it lands on is
      // realized whatever the receiver's spelling — a barrel, a port declared
      // in a shared module, a dependency bag typed inline — and the shape
      // tier is left only to accept what it can on its own.
      const resolvedCalls = facts.resolvedCalls;
      const forwardBodies = new Set<string>([fnSymbol]);
      for (const site of sites) {
        if (pathKey(site.from ?? here) === here && (!site.member || site.enclosingClass)) forwardBodies.add(site.name);
      }
      // The function's own body is the ONE its anchor means, told apart from
      // a same-named neighbour (a class member beside the module function)
      // exactly as bodySitesOf tells them apart; a helper is read by name.
      const ownKey = bodySitesOf(facts, fnSymbol, implMethod.exportedVia)?.key;
      const inOwnBody = (c: ResolvedCallFact): boolean => {
        if (ownKey === undefined || ownKey.startsWith('*')) return true;
        if (ownKey === fnSymbol) return c.enclosingContainer === undefined;
        return c.enclosingContainer === ownKey.slice(0, ownKey.length - fnSymbol.length - 1);
      };
      const forwardReach = resolvedCalls
        ? reach(resolvedCalls.filter(c => c.enclosing !== undefined
          && (c.enclosing === fnSymbol ? inOwnBody(c) : forwardBodies.has(c.enclosing))), here)
        : [];

      // ---- forward: every claimed call realized by a resolving call -------
      const missed: MissedClaim[] = [];
      /**
       * Whether a call is written in the function's own body, for the sites of
       * step 12. Undefined where a site there goes by the function's name as a
       * helper's does: the code does not settle which body the anchor means,
       * or the walk reaches a function of that very name, a namesake or this
       * one again.
       */
      const ownBodyAlone = ownKey === undefined || ownKey.startsWith('*')
        || sites.some(s => s.name === fnSymbol && pathKey(s.from ?? here) === here)
        ? undefined
        : (c: ResolvedCallFact): boolean => c.enclosing === fnSymbol && inOwnBody(c);
      /**
       * The undeclared member the type checker followed a site to: every call
       * the site stands for lands on nothing but undeclared members of another
       * component's class. Undefined where it recorded none, or one lands
       * elsewhere or nowhere: in doubt a call counts.
       */
      const followedAway = (site: CallSiteFact): UndeclaredMember | undefined => {
        const from = pathKey(site.from ?? here);
        const landings = callsOfSite(site, callsAt(from), from === here ? ownBodyAlone : undefined)
          .flatMap(call => (call.targets.length ? call.targets.map(t => undeclaredMemberAt(ctx, t, here)) : [undefined]));
        return landings.every(m => m !== undefined) ? landings[0] : undefined;
      };
      const plannedClaims: MissedClaim[] = [];
      /** Misses whose target is another project's component: said as not judged, never as missing or planned. */
      const foreignClaims: MissedClaim[] = [];
      /** The undeclared members of a component's class a missed claim already names. */
      const hinted = new Set<string>();
      for (const claim of off ? [] : claimsOf(implMethod)) {
        // A target this tree does not contain is cross-tree-references'
        // finding (and surface-reference-backing's once it resolves).
        if (!ctx.componentMap.has(claim.component)) continue;
        // An Adapter's call on a verb of a Portal reached over an out-of-process
        // transport (HTTP, gRPC, a database, a bus, a CLI…) is the LINK the
        // design models: what realizes it is the transport client the Adapter
        // drives, never a call into the remote Portal's source file — so it is
        // never resolved to that file, and never reported. The caller's own
        // call to the Adapter stays checked like any other.
        // A link to another project's Portal is said as not judged here.
        if (isRemoteLink(component, ctx.componentMap.get(claim.component)!)) {
          if (foreignProjectOf(claim.component) !== undefined) foreignClaims.push(foreignClaim(claim));
          continue;
        }
        // A verb's claim on a guard its pipeline runs for it is GUARD_RESTATED's, never a missing call.
        if (restatesGuard(component, implMethod.name, claim)) continue;

        const target = resolveCallTarget(ctx, claim.component, claim.method);

        // A target whose code is in ANOTHER language — a TypeScript caller
        // reaching a Rust member through its binding — is no call this
        // language's call graph can ever resolve into: the claim is not judged
        // by it, and the boundary is said once, as a notice, below.
        const foreign = foreignLanguageOf(file, target, claim.component);
        if (foreign) {
          const key = `${foreign.project}|${foreign.language}`;
          const boundary = boundaries.get(key) ?? { ...foreign, from: languageOfSourcePath(file) ?? 'unknown', anchor: impl.id, draft: entry.draftContext, units: [] as string[] };
          boundary.units.push(`${impl.id}.${implMethod.name} → ${claim.component}.${claim.method}`);
          boundaries.set(key, boundary);
          if (foreignProjectOf(claim.component) !== undefined) foreignClaims.push(foreignClaim(claim));
          continue;
        }
        // Another project's component: this gate does not read that project's
        // code, so where a call lands there is never judged. Whether this
        // function makes the call at all is read here, by PRESENCE: a call
        // under one of the target's names, an import alias included.
        if (foreignProjectOf(claim.component) !== undefined) {
          if (callsByName(sites, target.accepted, file)) foreignClaims.push(foreignClaim(claim));
          else missed.push({ step: claim.step, target: `${claim.component}.${claim.method}`, accepted: [...target.accepted], miss: { kind: 'absent' } });
          continue;
        }

        // N:1 identity forwarding: when the caller's realized function IS the
        // target's — the same body in the same file — facade and target
        // collapse onto one function and the claim is realized by identity,
        // exactly as Level 1's N:1 sharing blesses. A shared NAME is not
        // identity: a Portal's `checkIn` forwarding to an Orchestrator's
        // `checkIn` in another file is two functions, and accepting the
        // caller's own name as the target's realization is how deleting that
        // forwarding call once passed without a word. So the call is judged
        // like any other, and a target naming no file of its own can prove
        // no identity at all. A declaration earns this exemption on the same
        // terms a step does: the reason is the shape of the CODE, which does
        // not know which way the claim was written.
        if (target.bodies.has(bodyKey(here, fnSymbol, implMethod.exportedVia))) continue;
        // The same identity reached from both ends: the caller and the target
        // each FORWARD to one function written elsewhere — a Portal barrel and
        // the Orchestrator both handing a store's function straight through.
        // One body under several names, each forward a binding the code writes
        // down; a shared NAME with no shared forward is never this.
        const sharedBody = targetForwards(code, target);
        if (code.forwardsOf(file, fnSymbol, implMethod.exportedVia)
          .some(p => p.file !== here && sharedBody.has(`${p.file}#${p.name}`))) continue;
        // The same identity, written as a republication under another name:
        // `export { a as b } from 'm'` makes this file's `b` m's `a`, exactly
        // as the unaliased `export { a } from 'm'` makes its `a` m's `a`. When
        // the realized symbol forwards that way to the target's own file under
        // a name the target is realized by, facade and target are one
        // function and the claim is realized by identity.
        if (isTarget(code.forwardsOf(file, fnSymbol, implMethod.exportedVia), target)) continue;

        const named = sites.filter(s => target.accepted.has(s.name));
        const ref = `${claim.component}.${claim.method}`;

        // The target names no file of its own (MISSING_SOURCE_PATH reports
        // exactly that), so there is nothing to resolve AGAINST: the claim
        // falls back to the name membership this check has always had.
        if (target.files.size === 0) {
          if (named.length === 0) {
            missed.push({ step: claim.step, target: ref, accepted: [...target.accepted], miss: { kind: 'absent' } });
          }
          continue;
        }

        // Two tiers, and the difference is the whole of the honesty here.
        // ACCEPTANCE reads everything a call can have reached: `this.store`
        // followed through the type the class declares the field with, and
        // `new Registry(...)` through the module its class name came from. A
        // LANDING a finding may name comes from the proven tier alone — a
        // declared type says what a collaborator is, not which class ships the
        // body, and a constructed class says where the class was written, not
        // where a method it inherits was — so widening what a call reached can
        // only ever accept a claim: it must never turn "I cannot say" into an
        // accusation.
        // A call spelled with a republished name — `b()` imported from a module
        // that republishes m's `a` as `b` — lands where m.a lives. It is
        // realized on the proven tier: an import binding and a chain of
        // re-exports the code writes down.
        if (sites.some(s => !target.accepted.has(s.name) && isTarget(invokedAs(code, s, file), target))) continue;

        // The type checker's landing: the target's own (file, name), an
        // implementor of the port the call was typed by, or what the target
        // forwards to by identity — the checker resolves past a re-export to
        // the module that wrote the function. A landing every path to which
        // passes an undeclared member of another component's class does not
        // count: the function called that component, and what the member goes
        // on to call is that component's call, not this claim's.
        const forwards = targetForwards(code, target);
        const lands = (t: CallTargetFact): boolean =>
          (target.files.has(t.path) && target.accepted.has(t.member)) || forwards.has(`${t.path}#${t.member}`);
        const landings = forwardReach.filter(r => r.call.targets.some(lands));
        if (landings.some(r => !r.undeclared)) continue;

        // A call under the target's name that the checker followed to another
        // component's undeclared member is that component's, never this
        // claim's, whatever file its receiver may be written in.
        const elsewhereBy = new Map<CallSiteFact, UndeclaredMember>();
        for (const site of named) {
          const member = followedAway(site);
          if (member) elsewhereBy.set(site, member);
        }
        const matching = named.filter(s => !elsewhereBy.has(s));

        const landed = new Set<string>();
        let realized = false;
        for (const site of matching) {
          for (const origin of code.originOf(site, file)) landed.add(origin);
          for (const origin of code.possibleOriginsOf(site, file)) {
            if (target.files.has(origin)) realized = true;
          }
        }
        if (realized) continue;
        // A claim the checker did not land on its target keeps the shape
        // tier's answer: the checker's landing on a declaration says what a
        // receiver is TYPED as (a type literal, an interface no class
        // realizes), never where the call went instead, so it accuses nothing.
        const miss: Miss = matching.length === 0
          ? { kind: 'absent' }
          : landed.size === 0
            ? { kind: 'unresolved', shapes: [...new Set(matching.map((site) => describeSite(site)))].sort() }
            : { kind: 'elsewhere', landed: [...landed].sort() };
        // The call is there by name, through a receiver nothing in the code
        // can land yet, because the target's code is not written: no file
        // any of its implementations names exists. That is the normal state
        // after the first component of a service is implemented from its
        // brief, typed by a port to the collaborator still planned — planned
        // code, said as SOURCE_FILE_PLANNED says it, and judged like any
        // other claim the day the target's realization begins.
        if (miss.kind === 'unresolved' && !targetBegun(claim.component)) {
          plannedClaims.push({ step: claim.step, target: ref, accepted: [...target.accepted], miss, component: claim.component });
          continue;
        }
        // A miss the function answers with a call into a member some
        // component's contract lacks is said as what it is, naming the member:
        // one of the claimed component's own class (a rename made in the code
        // alone), else the one a call under the target's name was followed
        // to, else the one a landing on the target passed.
        const renamed = forwardReach.find(r => r.into?.component === claim.component);
        const instead: MissedClaim['instead'] = miss.kind === 'unresolved' ? undefined
          : renamed?.into ? { ...renamed.into, written: renamed.call.written }
            : [...elsewhereBy.values()][0] ?? landings[0]?.undeclared;
        if (instead) hinted.add(`${instead.component}.${instead.member}`);
        missed.push({ step: claim.step, target: ref, accepted: [...target.accepted], miss, ...(instead ? { instead } : {}) });
      }

      reportForeign(entry, fnSymbol, file, foreignClaims);
      if (plannedClaims.length) {
        ctx.addIssue(
          'notice',
          'CALL_TARGET_PLANNED',
          `Method "${implMethod.name}" in implementation "${impl.id}": ${plannedClaims.length} ${claimNoun(implMethod)} reach a component whose code is not written yet — ${plannedClaims.map(m => `${describeMiss(m)}; ${m.component} plans ${plannedFilesOf(m.component!)}`).join('; ')}. The call is in "${fnSymbol}" in "${file}" by name, through a receiver nothing written yet realizes (a port to the planned collaborator): planned, not missing. It is judged like any other claim once the target's realization begins.`,
          impl.id,
          entry.draftContext,
          undefined,
          { at: implMethod.name, covers: plannedClaims.map(unitOf) },
        );
      }
      const unrealized = missed.filter(m => m.miss.kind !== 'unresolved');
      // A claim on a component whose own code drifted from its contract's
      // signature (RETURN_TYPE_MISMATCH, or a parameter's: PARAM_TYPE_MISMATCH,
      // UNDECLARED_PARAM, UNREALIZED_PARAM) no longer resolves for THAT reason: a
      // port typed after the contract no longer matches the class. It is the
      // drift's consequence, held under that one finding rather than said
      // again here as a call no analysis could follow — and judged again
      // once the drift is fixed.
      const drifted = signatureDrifts(ctx);
      const unresolved = missed.filter(m => m.miss.kind === 'unresolved'
        && !drifted.has(m.component ?? m.target.slice(0, m.target.lastIndexOf('.'))));
      if (unrealized.length) {
        ctx.addIssue(
          'warning',
          'CALL_STEP_UNREALIZED',
          `Method "${implMethod.name}" in implementation "${impl.id}": ${unrealized.length} ${claimNoun(implMethod)} are realized by no call of the function "${fnSymbol}" in "${file}" that resolves to the target's own source file — ${unrealized.map(describeMiss).join('; ')}. Callees are closed over the named helpers the function calls, and each call site is resolved through this file's import bindings (order, arguments and conditions are not checked). Realize the calls, fix what the method claims, or map code names via per-method symbols on the targets.`,
          impl.id,
          entry.draftContext,
          undefined,
          // One claim, named the way the register names a unit: a step by its
          // number and target, a declaration by its target alone. What the
          // register carries is ONE unrealized claim, never "this method's
          // calls".
          { at: implMethod.name, covers: unrealized.map(unitOf) },
        );
      }
      if (unresolved.length) {
        ctx.addIssue(
          'warning',
          'CALL_ORIGIN_UNRESOLVED',
          // The sites, and what the answer means — once. Which receiver
          // forms resolve is the code's summary and the rule's description
          // (`wairon rules list`), not prose every finding repeats.
          `Method "${implMethod.name}" in implementation "${impl.id}": ${unresolved.length} ${claimNoun(implMethod)} not checked — called by name inside "${fnSymbol}" in "${file}", but only through receivers this analysis cannot resolve to a file: ${unresolved.map(describeMiss).join('; ')}. Neither proven realized nor accused; the receiver forms that do resolve are listed under CALL_ORIGIN_UNRESOLVED in \`wairon rules list\`.`,
          impl.id,
          entry.draftContext,
          undefined,
          { at: implMethod.name, covers: unresolved.map(unitOf) },
        );
      }

      // ---- converse: colocated calls the method never claimed -------------
      // Every way the method names a target counts as claiming it: a call,
      // dispatch or register step, and an entry of its declared `calls`. A
      // dispatch or register step is no claim about a CALL SITE — nothing
      // forward asks of it — but it does name the target out loud, and the
      // converse direction's whole question is whether the boundary hop is
      // written down somewhere a reader will find it.
      const declared = new Set<string>();
      for (const step of implMethod.narrative) {
        if (step.targetComponent && step.targetMethod) declared.add(`${step.targetComponent}.${step.targetMethod}`);
        // A dispatch step routes through the target Portal's table: the binding its capability names (every binding for "*") is a call the method may make.
        if (step.type === 'dispatch' && step.targetComponent) {
          for (const binding of dispatchBindingsOf(ctx.componentMap.get(step.targetComponent)?.dispatch, step.capability)) declared.add(`${binding.component}.${binding.method}`);
        }
      }
      for (const ref of implMethod.calls ?? []) {
        const parsed = parseDeclaredCall(ref);
        if (parsed) declared.add(`${parsed.compId}.${parsed.methodName}`);
      }
      const crossings = new Map<string, string>();
      const reached = new Map<CallSiteFact, Owner | undefined>();
      // Another Portal's router entry in this file is that Portal's code: the walk stops at it.
      const routerStops = new Set<CallSiteFact>();
      const stopAtModelled = (site: CallSiteFact, bodyKey: string | undefined): boolean => {
        // A function router is a bare call; a class's method router a `this.<method>()` call in that class.
        if (routerEntries.some((e) => e.portal !== component.id && e.name === site.name && e.files.has(pathKey(site.from ?? here))
          && (e.owner === undefined ? !site.member : site.member && site.enclosingClass === e.owner))) {
          routerStops.add(site);
          return true;
        }
        const owner = ownerOf(site, bodyKey);
        reached.set(site, owner);
        return owner !== undefined;
      };
      // A function that forwards by identity to a modelled method written in
      // ANOTHER file is that method: the body read here was carried across
      // the forwarding, and what it calls is that method's narrative's
      // subject, exactly as the walk stops AT a colocated modelled method.
      const forwardsToModelled = code.forwardsOf(file, fnSymbol, implMethod.exportedVia)
        .some(p => p.file !== here && modelledAt.get(p.file)?.byName.has(p.name));
      const conversed = forwardsToModelled ? [] : closedCallSites(code, file, fnSymbol, stopAtModelled, implMethod.exportedVia) ?? [];
      for (const site of conversed) {
        const owner = reached.get(site);
        if (!owner || owner.component === component.id) continue;
        const ref = `${owner.component}.${owner.method}`;
        if (declared.has(ref) || crossings.has(ref)) continue;
        // Only a call this analysis RESOLVES to this very file is a colocated
        // crossing. A same-named function reached through a value or through
        // an import is somebody else's, and a private helper is no modelled
        // method at all — so a rule's internal factoring is never a finding.
        if (!code.originOf(site, file).has(here)) continue;
        crossings.set(ref, site.name);
      }
      if (crossings.size && !open) reportColocated(entry, fnSymbol, file, crossings);

      // ---- converse, across files: writes the method never claimed --------
      // A mutation reached in another file is visible to Level 2 only as a
      // declared edge, which says nothing about WHICH methods change state.
      // Only the type checker's answer is read here: an accusation needs the
      // call's landing proven, not a receiver followed by its spelling.
      if (resolvedCalls && !forwardsToModelled) {
        // The bodies this method's function reaches in its own file, stopping
        // AT a colocated modelled method exactly as the colocated direction
        // does: what that method goes on to call is its own narrative's.
        const bodies = new Set<string>([fnSymbol]);
        for (const site of conversed) {
          if (reached.get(site) !== undefined || routerStops.has(site)) continue;
          if (pathKey(site.from ?? here) === here && (!site.member || site.enclosingClass)) bodies.add(site.name);
        }
        // What the method's claims land on in code: each claimed target's own
        // (file, name), and what it forwards to by identity — an Adapter that
        // re-exports its provider's function is called under the Adapter's
        // claim, while the checker resolves the call past it to the provider.
        const claimed = new Set<string>();
        const sameBody = claimsByBody.get(bodyKey(here, fnSymbol, implMethod.exportedVia)) ?? new Set<string>();
        for (const ref of new Set([...declared, ...sameBody])) {
          const parsed = parseDeclaredCall(ref);
          if (!parsed || !ctx.componentMap.has(parsed.compId)) continue;
          const target = resolveCallTarget(ctx, parsed.compId, parsed.methodName);
          for (const file of target.files) for (const name of target.accepted) claimed.add(`${file}#${name}`);
          for (const forwarded of targetForwards(code, target)) claimed.add(forwarded);
        }
        const unclaimed = (ref: string): boolean => !declared.has(ref) && !sameBody.has(ref);
        // A Portal method realized by the SAME body as another component's
        // modelled method (N:1 identity) is that component's code: what it
        // dispatches to answers to that component's narrative.
        const portalOwnBody = component.componentType === 'Portal'
          && !sharedBodies.has(bodyKey(here, fnSymbol, implMethod.exportedVia));
        /**
         * What a call into a component settles state through: a write- or
         * lifecycle-effect contract method of any component; and, from a
         * Portal, a verb of a workflow component (Orchestrator, Supervisor,
         * Actor) whose effect is not declared read or none — a Portal changes
         * state only by dispatching to such a verb, so its narrative is the
         * list of the ones it may reach.
         */
        const mutatorOf = (callee: ComponentSpec, member: string): { method: string; effect: 'write' | 'unknown' } | undefined => {
          const written = writeMethodOf(callee.id, member);
          if (written) return { method: written, effect: 'write' };
          if (!portalOwnBody || !WORKFLOW_COMPONENTS.has(callee.componentType)) return undefined;
          const verb = contractMethodOf(callee.id, member);
          if (!verb) return undefined;
          const effect = verbEffect(callee.id, verb.name);
          return effect === 'read' ? undefined : { method: verb.name, effect };
        };
        const writes = new Map<string, string>();
        /** Portal calls to workflow verbs whose effect neither the contract nor the verb's narrative settles. */
        const undecided = new Map<string, string>();
        const unresolvedWrites = new Map<string, string>();
        /** Portal calls to members of a workflow component's class that its contract does not declare. */
        const undeclaredMembers = new Map<string, string>();
        const own = resolvedCalls.filter(call => call.enclosing !== undefined && bodies.has(call.enclosing));
        const reachedCalls = reach(own, here, claimed);
        // Every call into another component's contract that no claim names is
        // collected at any detail; how much the method states decides what it
        // is (reportUnnarrated): binding, or a route the design leaves open.
        /** Calls into other components' contract methods no claim names — UNNARRATED_CALL or OPEN_ROUTE_CALL. */
        const unnarrated = new Map<string, string>();
        /** Calls into another project's code under an exported verb's name that the method does not name: CALL_TARGET_UNJUDGED. */
        const foreignCalls = new Map<string, { written: string; target: ForeignCallTargetFact; verbs: string[] }>();
        const verbOf = (ref: string): string => nameKey(ref.slice(ref.lastIndexOf('.') + 1));
        const namedVerbs = new Set([...declared, ...sameBody].map(verbOf));
        // A PORT the method calls a claimed target through — an interface or
        // shape no class realizes, as a collaborator whose code is planned or
        // lives in another project is typed — is that target's component for
        // this method: another verb called on it is a call into the same
        // component.
        // A port is told apart by where it is declared, never by the verb's
        // name alone: a port written in a file another component realizes is
        // that component's, so a claim on a collaborator sharing the verb name
        // never takes it; a port no component's file holds is the claim's only
        // when no other collaborator the method's component routes to declares
        // that verb. A port two claims would take is no one's — the code does
        // not say which collaborator it is, so none is picked.
        const portClaims = new Map<string, Set<string>>();
        for (const ref of new Set([...declared, ...sameBody])) {
          const parsed = parseDeclaredCall(ref);
          if (!parsed) continue;
          const accepted = ctx.componentMap.has(parsed.compId) ? resolveCallTarget(ctx, parsed.compId, parsed.methodName).accepted : new Set([parsed.methodName]);
          for (const { call } of reachedCalls) {
            if (!call.port || !accepted.has(call.name)) continue;
            for (const t of call.targets) {
              // A shape a member's own code declares is no port of this project, though its folder lies inside the root;
              // a port declared here is one, wherever its members take their types from.
              if (t.container === undefined || inAnotherProject(ctx, t.path)) continue;
              const owners = realization.componentsAt(t.path).map(c => c.id).filter(id => id !== component.id);
              if (owners.length > 0 && !owners.includes(parsed.compId)) continue;
              if (owners.length === 0 && sharesVerb(component, parsed.compId, call.name)) continue;
              const key = `${t.path}#${t.container}`;
              portClaims.set(key, (portClaims.get(key) ?? new Set<string>()).add(parsed.compId));
            }
          }
        }
        const portOf = new Map<string, string>();
        for (const [key, owners] of portClaims) if (owners.size === 1) portOf.set(key, [...owners][0]);
        for (const { call, through, into } of reachedCalls) {
          // A narrative maps the function's OWN statements 1:1: a call written in
          // its own body is a step, while a helper it calls is one statement —
          // a local step summarizing whatever the helper goes on to call.
          const ownStatement = through.length === 0 && call.enclosing === fnSymbol && inOwnBody(call);
          let judgedAsPort = false;
          if (ownStatement && !call.reference && call.port) {
            for (const t of call.targets) {
              const portComponent = t.container !== undefined ? portOf.get(`${t.path}#${t.container}`) : undefined;
              if (portComponent === undefined || portComponent === component.id) continue;
              judgedAsPort = true;
              const ref = `${portComponent}.${t.member}`;
              if (!unclaimed(ref) || unnarrated.has(ref)) continue;
              const declaresIt = ctx.componentMap.has(portComponent) ? contractMethodOf(portComponent, t.member) !== undefined : true;
              unnarrated.set(ref, `\`${call.written}(…)\`${throughText(through)}${declaresIt ? '' : ', a method its contract does not declare'}`);
            }
          }
          // A call into another project's code under the name of a verb it exports: said, and no component of that
          // project accused on it (a port of this project was judged above, a landing on its own code is below).
          // That project's components are not matched to its code, so whether it is that verb is not known. A verb
          // the method names, on whatever component (its own Adapter forwarding the library's function too), is said already.
          if (ownStatement && !call.reference && !judgedAsPort) {
            for (const target of call.foreign ?? []) {
              const verbs = foreignVerbsNamed(ctx, target);
              // Named as it lands or as it is written: an Adapter may forward the function under a name of its own.
              const said = namedVerbs.has(verbOf(call.written)) || verbs.some(verb => namedVerbs.has(verbOf(verb)));
              if (verbs.length > 0 && !said) foreignCalls.set(`${target.project}#${target.module}#${target.member}#${call.written}`, { written: call.written, target, verbs });
            }
          }
          if (call.targets.some(t => claimed.has(`${t.path}#${t.member}`))) continue;
          if (ownStatement && !call.reference) {
            for (const target of call.targets) {
              if (target.path === here) continue;
              const routed = routedVerb(component, target.path, target.member);
              if (routed !== undefined) {
                if (unclaimed(routed) && !unnarrated.has(routed)) unnarrated.set(routed, `\`${call.written}(…)\`${throughText(through)}`);
                continue;
              }
              for (const callee of realization.componentsAt(target.path)) {
                if (callee.id === component.id || isRemoteLink(component, callee)) continue;
                const verb = contractMethodOf(callee.id, target.member);
                if (!verb) continue;
                const ref = `${callee.id}.${verb.name}`;
                if (!unclaimed(ref) || unnarrated.has(ref)) continue;
                unnarrated.set(ref, `\`${call.written}(…)\`${throughText(through)}`);
              }
            }
          }
          // A Portal calling a member of a workflow component's class that
          // its contract does not declare: the component's code, under a name
          // the design never gave it — said as that, never read through its
          // body as the Portal's own write. A rename a missed claim already
          // names is that finding's.
          if (into && portalOwnBody) {
            const ref = `${into.component}.${into.member}`;
            if (!hinted.has(ref) && unclaimed(ref) && !undeclaredMembers.has(ref)) {
              undeclaredMembers.set(ref, `${call.reference ? `\`${call.written}\` (taken as a value)` : `\`${call.written}(…)\``}${throughText(through)}`);
            }
          }
          for (const target of call.targets) {
            // A same-file target is the colocated direction's subject.
            if (target.path === here) continue;
            for (const callee of realization.componentsAt(target.path)) {
              if (callee.id === component.id) continue;
              if (component.componentType === 'Portal' && DATA_COMPONENTS.has(callee.componentType)) continue;
              if (isRemoteLink(component, callee)) continue;
              const mutator = mutatorOf(callee, target.member);
              if (!mutator) continue;
              const written = mutator.method;
              // A MODULE function (no container) is never a method the callee
              // reaches through an exportedVia handle: in a shared file the
              // same-named object member is another body.
              if (target.container === undefined && realization.implementationsOf(callee.id)
                .some(impl => impl.methods.find(m => m.name === written)?.exportedVia !== undefined)) continue;
              const ref = `${callee.id}.${written}`;
              if (!unclaimed(ref) || writes.has(ref) || undecided.has(ref)) continue;
              const as = `${call.reference ? `\`${call.written}\` (taken as a value)` : `\`${call.written}(…)\``}${throughText(through)}`;
              (mutator.effect === 'unknown' ? undecided : writes).set(ref, as);
            }
          }
          // The fail-closed half: a call the checker could not follow, under
          // the name of a write another component's contract carries, that
          // this method claims nowhere. Neither proven nor cleared.
          if (call.unresolved) {
            for (const ref of unresolvedCandidates(call, component)) {
              if (!unclaimed(ref) || unresolvedWrites.has(ref)) continue;
              unresolvedWrites.set(ref, `${call.reference ? `\`${call.written}\` (taken as a value)` : `\`${call.written}(…)\``}${throughText(through)}`);
            }
          }
        }
        // A write said as one is that finding's; every other unnarrated call is this one's.
        if (!open) for (const ref of [...writes.keys(), ...undecided.keys(), ...undeclaredMembers.keys()]) unnarrated.delete(ref);
        if (unnarrated.size) reportUnnarrated(entry, fnSymbol, unnarrated);
        if (foreignCalls.size) {
          ctx.addIssue(
            'notice',
            'CALL_TARGET_UNJUDGED',
            `Method "${implMethod.name}" in implementation "${impl.id}": the function "${fnSymbol}" in "${file}" makes ${foreignCalls.size} call(s) into another project's code that no narrative step or declared call names — `
            + [...foreignCalls.values()].map(({ written, target, verbs }) => `\`${written}(…)\` lands in "${target.module}" of project "${target.project}", under the name of ${verbs.join(' or ')}`).join('; ')
            + `. That project's code is not read here, so whether it is that verb is not judged: where it is, narrate the call and list the component in dependsOn.`,
            impl.id,
            entry.draftContext,
            undefined,
            { at: implMethod.name, covers: [...new Set([...foreignCalls.values()].flatMap(({ verbs }) => verbs))] },
          );
        }
        if (!open && (writes.size || undecided.size || undeclaredMembers.size)) {
          // A change of state the design settles (a declared effect, or one
          // the verb's own narrative reaches) is said as one; a workflow verb
          // whose effect nothing settles is said as exactly that — an
          // unnarrated call — never presumed a write.
          const parts: string[] = [];
          if (writes.size) {
            parts.push(`calls ${writes.size} method(s) of other components that change state — a write- or lifecycle-effect method, or from a Portal a workflow verb whose effect, declared or read off its own narrative, is a write — and neither a narrative step nor a declared call names it — ${[...writes].map(([ref, written]) => `${ref} (${written})`).join('; ')}. The code changes state the design says this method never touches`);
          }
          if (undecided.size) {
            parts.push(`${writes.size ? 'and it makes' : 'makes'} ${undecided.size} unnarrated call(s) to a workflow verb whose effect is undeclared and that no narrative of its own settles — ${[...undecided].map(([ref, written]) => `unnarrated call to ${ref} (effect undeclared) (${written})`).join('; ')}. Declare the verb's effect (read or none when it changes nothing), or narrate it`);
          }
          if (undeclaredMembers.size) {
            parts.push(`${writes.size || undecided.size ? 'and it calls' : 'calls'} ${undeclaredMembers.size} method(s) of a workflow component's code that its contract does not declare — ${[...undeclaredMembers].map(([ref, written]) => `${ref} (${written})`).join('; ')}. What such a method does is no narrative's subject, so its effect is unknown: declare it on the component's contract and narrate the call, or call a method the contract declares`);
          }
          ctx.addIssue(
            'warning',
            'UNDECLARED_WRITE_CALL',
            `Method "${implMethod.name}" in implementation "${impl.id}": the function "${fnSymbol}" in "${file}" ${parts.join('; ')}. Narrate the call, declare it in \`calls\`, or remove it.`,
            impl.id,
            entry.draftContext,
            undefined,
            { at: implMethod.name, covers: [...writes.keys(), ...undecided.keys(), ...undeclaredMembers.keys()] },
          );
        }
        if (!open && unresolvedWrites.size) {
          const detail = [...unresolvedWrites].map(([ref, written]) => `${ref} (${written})`).join('; ');
          ctx.addIssue(
            'warning',
            'CALL_ORIGIN_UNRESOLVED',
            `Method "${implMethod.name}" in implementation "${impl.id}": the function "${fnSymbol}" in "${file}" makes ${unresolvedWrites.size} call(s) through a receiver this analysis cannot follow (typed any or unknown, cast to either or to an index signature, or a computed key), under the name of a write no narrative step or declared call of the method names — ${detail}. Neither proven an unnarrated write nor cleared, so it fails closed: give the receiver its declared type so the call can be judged.`,
            impl.id,
            entry.draftContext,
            undefined,
            { at: implMethod.name, covers: [...unresolvedWrites.keys()] },
          );
        }
      }
    }

    // ---- the language boundaries the claims cross, once each ----
    for (const boundary of boundaries.values()) {
      const where = boundary.project === 'this project' ? 'components of this project' : `the project "${boundary.project}"`;
      ctx.addIssue(
        'notice',
        'CALL_ACROSS_LANGUAGE',
        `${boundary.units.length} claimed call(s) from ${boundary.from} code reach ${where}, whose code is ${boundary.language} — ${boundary.units.join('; ')}. A ${boundary.from} call graph never resolves into a ${boundary.language} file, so these claims are not judged by it, and calling them unrealized would be a finding no code could ever clear. What crosses the boundary is the binding: declare the module that carries it in the implementation's \`bindings\`, which is compared with what the other side exports.`,
        boundary.anchor,
        boundary.draft,
        undefined,
        { at: boundary.project, covers: boundary.units },
      );
    }
  },
};
