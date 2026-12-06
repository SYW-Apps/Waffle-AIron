/**
 * The Rust call reader (src/core/rust-reader.ts): its tokenizer, the fns it
 * keys, the call sites it reads by receiver shape and how each runs — and
 * what call-conformance and call-manner-conformance make of them.
 */
import { describe, expect, it } from 'vitest';
import { readRust, tokenizeRust } from '../../src/core/rust-reader.js';
import { defineRuleFixture, runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { dispatchTree } from '../rules-matrix/families/conformance-surface-gaps.fixtures.js';
import { recordStep, returnStep, localStep, TRY_STEPS, type MannerStep } from '../rules-matrix/families/conformance-call-manner.fixtures.js';

const words = (text: string): string[] => tokenizeRust(text).map(t => (t.k === 'p' || t.k === 'id' ? t.t : t.k));

describe('Rust tokenizer', () => {
  it('reads a raw string with quotes and hashes as one literal', () => {
    expect(words('let a = r#"say "hi" fn x() {"#; b()')).toEqual(['let', 'a', '=', 'lit', ';', 'b', '(', ')']);
  });
  it('reads byte strings, raw byte strings and byte chars as literals', () => {
    expect(words('f(b"x{", br#"y"}"#, b\'z\')')).toEqual(['f', '(', 'lit', ',', 'lit', ',', 'lit', ')']);
  });
  it('tells a char from a lifetime', () => {
    expect(words("let c = '{'; let d = '\\''; fn f<'a>(x: &'a str)")).toEqual(
      ['let', 'c', '=', 'lit', ';', 'let', 'd', '=', 'lit', ';', 'fn', 'f', '<', 'life', '>', '(', 'x', ':', '&', 'life', 'str', ')'],
    );
  });
  it('skips nested block comments and line comments', () => {
    expect(words('a /* x /* y */ still comment fn z() */ b // c(\nd')).toEqual(['a', 'b', 'd']);
  });
  it('keeps a string with an escaped quote whole', () => {
    expect(words('f("a\\"b(", c)')).toEqual(['f', '(', 'lit', ',', 'c', ')']);
  });
  it('reads a raw identifier as its name', () => {
    expect(words('r#type(1)')).toEqual(['type', '(', 'lit', ')']);
  });
});

describe('Rust fns and their keys', () => {
  const facts = readRust([
    'use crate::store::Store;',
    'pub fn free(a: i32) { helper(a); }',
    'fn helper(a: i32) {}',
    'pub struct Svc { store: Arc<Store>, n: u32 }',
    'impl Svc {',
    '    pub async fn run(&self, id: &str) { self.step().await; Self::make(); }',
    '    fn step(&self) {}',
    '    fn make() {}',
    '}',
    'impl<T: Clone> Other for Svc<T> where T: Send {',
    '    fn other(&self) { fn inner() { deep(); } inner(); }',
    '}',
    'trait Tr { fn dflt(&self) { self.x(); } fn decl(&self); }',
  ].join('\n'));

  it('keys a free fn with no container, an impl fn with the type it is implemented for', () => {
    expect(facts.functionBodies.free).toEqual([{ sites: [{ name: 'helper', member: false }] }]);
    expect(facts.functionBodies.run[0].container).toBe('Svc');
    expect(facts.functionBodies.other[0].container).toBe('Svc');
    expect(facts.functionBodies.dflt[0].container).toBe('Tr');
  });
  it('keys a fn written inside another fn as nested and keeps its calls out of the outer body', () => {
    expect(facts.functionBodies.inner[0]).toMatchObject({ nested: true, sites: [{ name: 'deep', member: false }] });
    expect(facts.functionBodies.other[0].sites).toEqual([{ name: 'inner', member: false }]);
  });
  it('reads a bodyless declaration as no body', () => {
    expect(facts.functionBodies.decl).toBeUndefined();
  });
  it('lists an async fn once per body', () => {
    expect(facts.asyncFunctions).toEqual(['run']);
  });
  it('reads parameters with self set aside, and struct field types through wrappers', () => {
    expect(facts.functionParams.run).toEqual([[{ name: 'id', type: '&str', optional: false }]]);
    // field types are kept per struct and read at each `self.field` call, never as a file-wide name
    expect(facts.fieldTypes).toBeUndefined();
    const via = readRust('struct Svc { store: Arc<Store>, n: u32 }\nimpl Svc { fn f(&self) { self.store.go(); self.n.go(); } }');
    expect(via.functionBodies.f[0].sites).toEqual([
      { name: 'go', member: true, field: 'store', receiverType: ['Store'] },
      { name: 'go', member: true, field: 'n', receiverType: ['u32'] },
    ]);
  });
  it('binds each use with its local name', () => {
    const uses = readRust('use a::b::{C, D as E, f::g};\nuse x::y as z;\nuse m::n::{self, O};');
    expect(uses.importBindings.C).toEqual({ from: 'a::b' });
    expect(uses.importBindings.E).toEqual({ from: 'a::b', imported: 'D' });
    expect(uses.importBindings.g).toEqual({ from: 'a::b::f::g', namespace: true });
    expect(uses.importBindings.z).toEqual({ from: 'x::y', namespace: true, imported: 'y' });
    expect(uses.importBindings.n).toEqual({ from: 'm::n', namespace: true });
    expect(uses.importBindings.O).toEqual({ from: 'm::n' });
  });
  it('leaves #[cfg(test)] modules out', () => {
    const f = readRust('fn real() { a(); }\n#[cfg(test)]\nmod tests { fn t() { b(); } }');
    expect(Object.keys(f.functionBodies)).toEqual(['real']);
  });
});

describe('Rust call sites by receiver shape', () => {
  const sitesOf = (body: string, head = 'impl Svc {\n fn f(&self) {\n'): CallSiteList => readRust(`${head}${body}\n}}`).functionBodies.f[0].sites.map(({ awaited: _a, guarded: _g, ...s }) => s);

  it('reads bare, path and type-associated calls', () => {
    expect(sitesOf('free(); a::b::path(); Store::new(); Self::own(); Vec::<u8>::with_capacity(1);')).toEqual([
      { name: 'free', member: false },
      { name: 'path', member: false, modulePath: ['a', 'b'] },
      { name: 'new', member: true, via: 'Store' },
      { name: 'own', member: true, enclosingClass: 'Svc' },
      { name: 'with_capacity', member: true, via: 'Vec' },
    ]);
  });
  it('reads self, self.field, a name and a longer chain', () => {
    expect(sitesOf('self.m(); self.store.save(); thing.go(); self.a.b.deep(); self.items[0].x(); make().y();')).toEqual([
      { name: 'm', member: true, enclosingClass: 'Svc' },
      { name: 'save', member: true, field: 'store' },
      { name: 'go', member: true, via: 'thing' },
      { name: 'deep', member: true, receiverPath: ['this', 'a', 'b'] },
      { name: 'x', member: true },
      { name: 'make', member: false },
      { name: 'y', member: true },
    ]);
  });
  it('reads a turbofish call under its name', () => {
    expect(sitesOf('let v = it.collect::<Vec<_>>(); parse::<u8>("1");')).toEqual([
      { name: 'collect', member: true, via: 'it' },
      { name: 'parse', member: false },
    ]);
  });
  it('records a call inside a macro for presence only, never the macro itself', () => {
    expect(sitesOf('println!("{}", seen()); tokio::select! { x = other() => {} }; vec![make_one()]; shown();')).toEqual([
      { name: 'seen', member: false },
      { name: 'other', member: false },
      { name: 'make_one', member: false },
      { name: 'shown', member: false },
    ]);
  });
  it('gives a macro call no manner (awaited and guarded some), whatever it is written like', () => {
    const sites = readRust('impl Svc { async fn f(&self) { tokio::join!(self.s.go().await); } }').functionBodies.f[0].sites;
    expect(sites).toEqual([{ name: 'go', member: true, field: 's', awaited: 'some', guarded: 'some' }]);
  });
  it('reads calls inside closures and async blocks as the fn own', () => {
    expect(sitesOf('let c = |x| inner(x); let a = async move { later().await };')).toEqual([
      { name: 'inner', member: false },
      { name: 'later', member: false },
    ]);
  });
  it('is not fooled by strings, comments or lifetimes', () => {
    expect(sitesOf('let s = "fake()"; /* nope() */ let r = r#"raw()"#; let c = \'{\'; real::<\'static>();')).toEqual([{ name: 'real', member: false }]);
  });
  it('reads a call of a raw identifier (r#move) even where the word is a keyword', () => {
    expect(sitesOf('self.backend.r#move(a); r#match(b); r#type();')).toEqual([
      { name: 'move', member: true, field: 'backend' },
      { name: 'match', member: false },
      { name: 'type', member: false },
    ]);
  });
  it('does not read Some/Ok/Err or a fn pointer type as calls', () => {
    expect(sitesOf('let f: fn(i32) -> i32 = g; return Some(Ok(h()));')).toEqual([{ name: 'h', member: false }]);
  });
});

describe('Rust manner', () => {
  const manner = (body: string): { awaited?: string; guarded?: string } => {
    const [site] = readRust(`impl Svc { async fn f(&self) {\n${body}\n} }`).functionBodies.f[0].sites.filter(s => s.name === 'go');
    return { awaited: site?.awaited, guarded: site?.guarded };
  };

  it('is awaited when .await follows the call directly', () => {
    expect(manner('self.s.go().await;').awaited).toBe('all');
    expect(manner('self.s.go();').awaited).toBeUndefined();
    expect(manner('let _ = self.s.go();').awaited).toBeUndefined();
  });
  it('is awaited when the call is the direct argument of a call that .await follows', () => {
    expect(manner('caught(self.s.go(x)).await;').awaited).toBe('all');
    expect(manner('timeout(d, self.s.go(x)).await;').awaited).toBe('all');
  });
  it('is not awaited when the call is nested deeper, in a closure, or the wrapper is not awaited', () => {
    expect(manner('g(h(self.s.go(x))).await;').awaited).toBeUndefined();
    expect(manner('g(|| self.s.go(x)).await;').awaited).toBeUndefined();
    expect(manner('g((1, self.s.go(x))).await;').awaited).toBeUndefined();
    expect(manner('caught(self.s.go(x));').awaited).toBeUndefined();
  });
  it('leaves a future bound to a name and awaited later neither awaited nor missed', () => {
    expect(manner('let fut = self.s.go(); other(); fut.await;').awaited).toBe('some');
  });
  it('is some when one writing awaits and another does not', () => {
    expect(manner('self.s.go().await; self.s.go();').awaited).toBe('some');
  });
  it('is guarded as the scrutinee of match, if let, while let and let-else', () => {
    expect(manner('match self.s.go().await { Ok(_) => {}, Err(_) => {} }').guarded).toBe('all');
    expect(manner('if let Err(e) = self.s.go().await { log(e); }').guarded).toBe('all');
    expect(manner('while let Some(x) = self.s.go().await { use_it(x); }').guarded).toBe('all');
    expect(manner('let Ok(v) = self.s.go().await else { return; };').guarded).toBe('all');
  });
  it('is guarded when the result is handled where it is called', () => {
    for (const handler of ['ok()', 'is_ok()', 'is_err()', 'unwrap_or(1)', 'unwrap_or_default()', 'map_err(E::from)', 'or_else(|_| x())', 'ok_or(E)']) {
      expect(manner(`let v = self.s.go().await.${handler};`).guarded, handler).toBe('all');
    }
  });
  it('is guarded inside catch_unwind', () => {
    expect(manner('let r = std::panic::catch_unwind(AssertUnwindSafe(|| self.s.go()));').guarded).toBe('all');
    expect(manner('let r = AssertUnwindSafe(self.s.go()).catch_unwind().await;').guarded).toBe('all');
  });
  it('is never guarded when ? propagates it, or .unwrap() / .expect() / let _ = discard it', () => {
    expect(manner('self.s.go().await?;').guarded).toBeUndefined();
    expect(manner('match self.s.go().await? { _ => {} }').guarded).toBeUndefined();
    expect(manner('self.s.go().await.unwrap();').guarded).toBeUndefined();
    expect(manner('self.s.go().await.expect("x");').guarded).toBeUndefined();
    expect(manner('let _ = self.s.go().await;').guarded).toBeUndefined();
    expect(manner('let r = self.s.go().await; match r { _ => {} }').guarded).toBeUndefined();
  });
  it('is some when only one of two writings is guarded', () => {
    expect(manner('self.s.go().await?; self.s.go().await.ok();').guarded).toBe('some');
  });
});

// ---- conformance --------------------------------------------------------------------

const RS_STORE = [
  'pub struct TrackingStore;',
  '',
  'impl TrackingStore {',
  '    pub async fn record(&self, parcel_id: &str, route_id: &str) {}',
  '    pub fn lookup(&self, parcel_id: &str) -> String { String::new() }',
  '}',
  '',
].join('\n');

const STORE_IN_FILE = (body: string[]): string => [
  RS_STORE,
  'pub struct DispatchOrchestrator { store: TrackingStore }',
  '',
  'impl DispatchOrchestrator {',
  '    pub async fn dispatch_parcel(&self, parcel_id: &str) -> String {',
  '        let route_id = format!("route-{}", parcel_id);',
  ...body.map(l => `        ${l}`),
  '        route_id',
  '    }',
  '}',
  '',
].join('\n');

const SPLIT_ORCHESTRATOR = (body: string[]): string => [
  'use super::tracking_store::TrackingStore;',
  '',
  'pub struct DispatchOrchestrator { store: TrackingStore }',
  '',
  'impl DispatchOrchestrator {',
  '    pub async fn dispatch_parcel(&self, parcel_id: &str) -> String {',
  '        let route_id = format!("route-{}", parcel_id);',
  ...body.map(l => `        ${l}`),
  '        route_id',
  '    }',
  '}',
  '',
].join('\n');

/** The dispatch tree written in Rust, the store in its own file or (for manner, whose landing needs the file) in the orchestrator's. */
function rustTree(body: string[], steps: MannerStep[], opts: { sameFile?: boolean; stated?: boolean } = {}): FixtureTree {
  const tree = dispatchTree({ orchestrator: '', store: '' }, true);
  tree.system = { targetLanguage: 'rust' };
  const orchestratorFile = 'src/dispatch/dispatch_orchestrator.rs';
  const storeFile = opts.sameFile ? orchestratorFile : 'src/dispatch/tracking_store.rs';
  const impls = tree.implementations!;
  impls.find(i => i.id === 'dispatch_orchestrator_impl')!.sourcePath = orchestratorFile;
  impls.find(i => i.id === 'tracking_store_impl')!.sourcePath = storeFile;
  const impl = impls.find(i => i.id === 'dispatch_orchestrator_impl')!;
  (impl.methods as { narrative: MannerStep[] }[])[0].narrative = steps;
  if (opts.stated) impl.detail = 'full';
  tree.files = opts.sameFile
    ? { [orchestratorFile]: STORE_IN_FILE(body) }
    : { [orchestratorFile]: SPLIT_ORCHESTRATOR(body), [storeFile]: RS_STORE };
  return tree;
}

const CODES = ['CALL_STEP_UNREALIZED', 'UNNARRATED_CALL', 'DETACHED_CALL_AWAITED', 'CALL_NOT_CAUGHT', 'CALL_NOT_AWAITED', 'OPEN_CALL_NOT_AWAITED', 'CALL_MANNER_UNJUDGED'];

function found(tree: FixtureTree): string[] {
  const run = runRuleFixture(defineRuleFixture({ code: 'CALL_STEP_UNREALIZED', expectFire: false, reason: 'probe', scenario: 'A Rust service whose calls the gate reads.', tree }));
  return run.issues.filter(i => CODES.includes(i.code)).map(i => i.code);
}

const PLAIN: MannerStep[] = [recordStep(1), returnStep(2)];
const DETACH: MannerStep[] = [recordStep(1, { detach: true }), returnStep(2)];
const CAUGHT: MannerStep[] = [recordStep(1, { catches: [{ error: 'any', step: 3 }] }), returnStep(2), localStep(3, 'Log the failed booking and go on.')];

describe('Rust forward calls (by absence)', () => {
  it('says CALL_STEP_UNREALIZED when the fn never makes the claimed call', () => {
    expect(found(rustTree(['let _n = parcel_id.len();'], PLAIN))).toEqual(['CALL_STEP_UNREALIZED']);
  });
  it('is quiet when the fn makes it', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await;'], PLAIN))).toEqual([]);
  });
  it('is quiet when a helper the fn calls makes it', () => {
    const tree = rustTree(['self.persist(parcel_id, &route_id).await;'], PLAIN);
    tree.files!['src/dispatch/dispatch_orchestrator.rs'] = SPLIT_ORCHESTRATOR(['self.persist(parcel_id, &route_id).await;']).replace(
      '        route_id\n    }\n}',
      '        route_id\n    }\n\n    async fn persist(&self, p: &str, r: &str) {\n        self.store.record(p, r).await;\n    }\n}',
    );
    expect(found(tree)).toEqual([]);
  });
  it('counts a call inside a macro for the forward check and never judges its manner', () => {
    const codes = found(rustTree(['tokio::join!(self.store.record(parcel_id, &route_id), self.store.lookup(parcel_id));'], DETACH, { sameFile: true, stated: true }));
    expect(codes).toEqual([]);
  });
  it('does not read a call whose receiver resolves to no file as unnarrated (no crate here, so no use path resolves; see rust-modules.test.ts)', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await;', 'self.store.lookup(parcel_id);'], PLAIN))).toEqual([]);
  });
});

describe('Rust manner', () => {
  it('says CALL_MANNER_UNJUDGED when the call is made but its receiver is not resolved to the target file', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await;'], DETACH, { stated: true }))).toEqual(['CALL_MANNER_UNJUDGED']);
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await?;'], CAUGHT, { stated: true }))).toEqual(['CALL_MANNER_UNJUDGED']);
  });
  it('fires DETACHED_CALL_AWAITED for a detach claim the code awaits', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await;'], DETACH, { sameFile: true, stated: true }))).toEqual(['DETACHED_CALL_AWAITED']);
  });
  it('is quiet when the detach claim is not awaited', () => {
    expect(found(rustTree(['let _ = self.store.record(parcel_id, &route_id);'], DETACH, { sameFile: true, stated: true }))).toEqual([]);
  });
  it('fires CALL_NOT_CAUGHT for a caught claim whose call ? propagates', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await?;'], CAUGHT, { sameFile: true, stated: true }))).toEqual(['CALL_NOT_CAUGHT']);
  });
  it('is quiet for a caught claim whose call is a match scrutinee', () => {
    expect(found(rustTree(['match self.store.record(parcel_id, &route_id).await { _ => {} }'], CAUGHT, { sameFile: true, stated: true }))).toEqual([]);
  });
  it('fires CALL_NOT_CAUGHT for a claim inside a catching try step', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id).await.unwrap();'], TRY_STEPS, { sameFile: true, stated: true }))).toEqual(['CALL_NOT_CAUGHT']);
  });
  it('fires CALL_NOT_AWAITED for an async target the code never awaits', () => {
    expect(found(rustTree(['self.store.record(parcel_id, &route_id);'], PLAIN, { sameFile: true, stated: true }))).toEqual(['CALL_NOT_AWAITED']);
  });
  it('is quiet for a future awaited by the name it was bound to', () => {
    expect(found(rustTree(['let fut = self.store.record(parcel_id, &route_id);', 'fut.await;'], PLAIN, { sameFile: true, stated: true }))).toEqual([]);
  });
  it('says CALL_MANNER_UNJUDGED, not a pass, for a call written only in a helper', () => {
    const tree = rustTree(['self.persist(parcel_id, &route_id).await;'], DETACH, { sameFile: true, stated: true });
    tree.files!['src/dispatch/dispatch_orchestrator.rs'] = STORE_IN_FILE(['self.persist(parcel_id, &route_id).await;']).replace(
      '        route_id\n    }\n}',
      '        route_id\n    }\n\n    async fn persist(&self, p: &str, r: &str) {\n        self.store.record(p, r).await;\n    }\n}',
    );
    expect(found(tree)).toEqual(['CALL_MANNER_UNJUDGED']);
  });
});

describe('Rust reader: scoped types, inferred lets, module paths, local uses', () => {
  const body = (text: string, fn = 'f'): { sites: Array<Record<string, unknown>>; body: ReturnType<typeof readRust>['functionBodies'][string][number] } => {
    const b = readRust(text).functionBodies[fn][0];
    return { sites: b.sites.map(({ awaited: _a, guarded: _g, ...s }) => s), body: b };
  };

  it('records the module path of a lowercase-first path call', () => {
    expect(body('fn f() { util::run(); crate::a::b::go(); self::helper(); std::mem::swap(a, b); }').sites).toEqual([
      { name: 'run', member: false, modulePath: ['util'] },
      { name: 'go', member: false, modulePath: ['crate', 'a', 'b'] },
      { name: 'helper', member: false, modulePath: ['self'] },
      { name: 'swap', member: false, modulePath: ['std', 'mem'] },
    ]);
  });
  it('records the full path of a type written with a module path, wrappers read through', () => {
    const read = body('fn f(a: Arc<dyn crate::ports::Store>, b: Box<self::x::Y>, c: &super::Z, d: Option<Rc<Plain>>) { a.p(); b.q(); c.r(); d.s(); }').sites;
    expect(read.map(s => s.receiverType)).toEqual([['crate', 'ports', 'Store'], ['self', 'x', 'Y'], ['super', 'Z'], ['Plain']]);
    expect(body('fn f() { crate::m::Type::build(); }').sites[0]).toEqual({ name: 'build', member: true, via: 'Type', receiverType: ['crate', 'm', 'Type'] });
  });
  it('infers a let from a constructor of a named type, and only from those', () => {
    const read = body([
      'fn f() {',
      '  let a = Type::new(1); a.m();',
      '  let b = Type::default(); b.m();',
      '  let c = Type { x: 1 }; c.m();',
      '  let d = Type::open(2)?; d.m();',
      '  let e = Type::open(2).await?; e.m();',
      '  let g = other(); g.m();',
      '  let h = Type::new(1).build(); h.m();',
      '  let i = Type::open(1); i.m();',
      '}',
    ].join('\n')).sites.filter(s => s.name === 'm');
    expect(read.map(s => [s.via, s.receiverType, s.inferredBy])).toEqual([
      ['a', ['Type'], undefined],
      ['b', ['Type'], undefined],
      ['c', ['Type'], undefined],
      ['d', ['Type'], { fn: 'open', unwrap: true }],
      ['e', ['Type'], { fn: 'open', unwrap: true }],
      ['g', undefined, undefined],
      ['h', undefined, undefined],
      ['i', ['Type'], { fn: 'open', unwrap: false }],
    ]);
  });
  it('types a let from a clone of a field of the struct the method is implemented for', () => {
    const read = readRust([
      'struct Svc { host: Arc<dyn crate::ports::Host>, other: Rc<Other> }',
      'struct Elsewhere { host: Arc<Wrong> }',
      'impl Svc { fn f(&self) {',
      '  let a = self.host.clone(); a.m();',
      '  let b = Arc::clone(&self.host); b.m();',
      '  let c = Rc::clone(&self.other); c.m();',
      '  let d = self.host.clone().build(); d.m();',
      '  let e = self.nope.clone(); e.m();',
      '} }',
    ].join('\n')).functionBodies.f[0].sites.filter(s => s.name === 'm');
    expect(read.map(s => [s.via, s.receiverType])).toEqual([
      ['a', ['crate', 'ports', 'Host']],
      ['b', ['crate', 'ports', 'Host']],
      ['c', ['Other']],
      ['d', undefined],
      ['e', undefined],
    ]);
  });
  it('reads how an impl fn returns its own type', () => {
    const f = readRust([
      'impl Type {',
      '  fn a() -> Self {} fn b() -> Type {} fn c() -> Result<Self, E> {} fn d() -> anyhow::Result<Type> {} fn e() -> Option<Self> {}',
      '  fn n() -> u32 {} fn o() -> Result<u32, Self> {} fn p() -> Vec<Self> {}',
      '}',
    ].join('\n')).functionBodies;
    const kind = (n: string): unknown => f[n][0].returnsSelf;
    expect(['a', 'b', 'c', 'd', 'e', 'n', 'o', 'p'].map(kind)).toEqual(['plain', 'plain', 'result', 'result', 'option', undefined, undefined, undefined]);
  });
  it('keeps field types per struct and parameter and let types per function', () => {
    const read = readRust([
      'struct A { store: Arc<StoreA> }',
      'struct B { store: Arc<StoreB> }',
      'impl A { fn a(&self) { self.store.put(); } }',
      'impl B { fn b(&self) { self.store.put(); } }',
      'fn one(x: One) { x.go(); }',
      'fn two(x: Two) { x.go(); let y: Three = make(); y.go(); }',
      'fn shadow(x: One) { let x = other(); x.go(); }',
    ].join('\n'));
    const types = (fn: string): unknown[] => read.functionBodies[fn][0].sites.filter(s => s.name !== 'make' && s.name !== 'other').map(s => s.receiverType);
    expect(types('a')).toEqual([['StoreA']]);
    expect(types('b')).toEqual([['StoreB']]);
    expect(types('one')).toEqual([['One']]);
    expect(types('two')).toEqual([['Two'], ['Three']]);
    expect(types('shadow')).toEqual([undefined]);
    expect(read.fieldTypes).toBeUndefined();
    expect(read.localTypes).toBeUndefined();
  });
  it('binds a use written in a fn body within that fn only', () => {
    const read = readRust('use a::top;\nfn f() { use crate::util::{run, other as o}; run(); }\nfn g() { run(); }');
    expect(read.functionBodies.f[0].importBindings).toEqual({
      run: { from: 'crate::util::run', namespace: true },
      o: { from: 'crate::util::other', namespace: true, imported: 'other' },
    });
    expect(read.functionBodies.g[0].importBindings).toBeUndefined();
    expect(Object.keys(read.importBindings)).toEqual(['top']);
  });
});
