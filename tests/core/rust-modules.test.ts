/**
 * Rust module resolution (src/core/rust-modules.ts): a `use` path resolved to
 * the file that declares what it names — crate::, self::, super::, mod.rs and
 * file modules, #[path], workspace and path-dependency crates, `pub use`
 * re-exports, renames, globs — and the receiver landings and conformance the
 * resolved bindings feed (the converse direction, and the manner).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readRust } from '../../src/core/rust-reader.js';
import { resolveRustBindings } from '../../src/core/rust-modules.js';
import type { SourceFileFacts } from '../../src/models/index.js';
import { defineRuleFixture, runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { dispatchTree } from '../rules-matrix/families/conformance-surface-gaps.fixtures.js';
import { localStep, recordStep, returnStep, TRY_STEPS, type MannerStep } from '../rules-matrix/families/conformance-call-manner.fixtures.js';

// ---- the resolver, over a small multi-crate workspace ---------------------------------

const WORKSPACE: Record<string, string> = {
  'Cargo.toml': '[workspace]\nmembers = [\n  "crates/*",  # globs\n  "app",\n]\n',
  'crates/core_lib/Cargo.toml': '[package]\nname = "core-lib"\nversion = "0.1.0"\n',
  'crates/core_lib/src/lib.rs': [
    'pub mod model;',
    'pub mod util;',
    'pub mod nested;',
    'pub mod prelude;',
    '#[path = "elsewhere/real.rs"]',
    'pub mod renamed;',
    'pub mod inline { pub struct Hidden; }',
    'pub use model::Widget;',
    'pub use self::util::helper as assist;',
    '',
  ].join('\n'),
  'crates/core_lib/src/model.rs': 'pub struct Widget;\npub trait Port { fn go(&self); }\n',
  'crates/core_lib/src/util/mod.rs': 'pub fn helper() {}\n',
  'crates/core_lib/src/nested.rs': 'pub mod deep;\npub fn sibling() {}\n',
  'crates/core_lib/src/nested/deep.rs': 'pub struct Thing;\n',
  'crates/core_lib/src/prelude.rs': 'pub use crate::model::*;\n',
  'crates/core_lib/src/elsewhere/real.rs': 'pub struct Placed;\n',
  'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\ncore-lib = { path = "../crates/core_lib" }\nserde = "1"\n',
  'app/src/main.rs': 'mod svc;\n',
  'app/src/svc.rs': 'pub struct Service;\n',
};

let root: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-rust-modules-')));
  for (const [file, text] of Object.entries(WORKSPACE)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The landing file of each binding a file's source writes, by local name. */
function landings(file: string, source: string): Record<string, string> {
  const facts = { path: file, status: 'analyzed', importBindings: readRust(source).importBindings } as unknown as SourceFileFacts;
  resolveRustBindings(root, [facts]);
  return Object.fromEntries(Object.entries(facts.importBindings!).map(([name, binding]) => [name, binding.from]));
}

describe('Rust use paths resolve to the file that declares what they name', () => {
  it('crate:: starts at the crate root, and a file module is <seg>.rs', () => {
    expect(landings('crates/core_lib/src/util/mod.rs', 'use crate::model::Widget;')).toEqual({ Widget: 'crates/core_lib/src/model.rs' });
  });
  it('a mod.rs module and a nested 2018-style module both resolve', () => {
    expect(landings('crates/core_lib/src/model.rs', 'use crate::util::helper;\nuse crate::nested::deep::Thing;')).toEqual({
      helper: 'crates/core_lib/src/util/mod.rs',
      Thing: 'crates/core_lib/src/nested/deep.rs',
    });
  });
  it('self:: is the file\'s own module', () => {
    expect(landings('crates/core_lib/src/nested.rs', 'use self::deep::Thing;')).toEqual({ Thing: 'crates/core_lib/src/nested/deep.rs' });
  });
  it('super:: is the parent module, repeatedly', () => {
    expect(landings('crates/core_lib/src/nested/deep.rs', 'use super::sibling;\nuse super::super::model::Port;')).toEqual({
      sibling: 'crates/core_lib/src/nested.rs',
      Port: 'crates/core_lib/src/model.rs',
    });
  });
  it('a #[path] attribute on a mod declaration is honoured', () => {
    expect(landings('crates/core_lib/src/model.rs', 'use crate::renamed::Placed;')).toEqual({ Placed: 'crates/core_lib/src/elsewhere/real.rs' });
  });
  it('a crate of the workspace is named by its package name, - read as _', () => {
    expect(landings('crates/core_lib/src/nested.rs', 'use core_lib::model::Widget;')).toEqual({ Widget: 'crates/core_lib/src/model.rs' });
  });
  it('a path dependency of the crate is named by its dependency key', () => {
    expect(landings('app/src/svc.rs', 'use core_lib::model::Port;')).toEqual({ Port: 'crates/core_lib/src/model.rs' });
  });
  it('an item is followed through a pub use re-export, renamed or not', () => {
    expect(landings('app/src/svc.rs', 'use core_lib::Widget;\nuse core_lib::assist;')).toEqual({
      Widget: 'crates/core_lib/src/model.rs',
      assist: 'crates/core_lib/src/util/mod.rs',
    });
  });
  it('a use tree and an as rename each bind their own name', () => {
    expect(landings('crates/core_lib/src/util/mod.rs', 'use crate::model::{Widget as W, Port};')).toEqual({
      W: 'crates/core_lib/src/model.rs',
      Port: 'crates/core_lib/src/model.rs',
    });
  });
  it('a module imported by name lands on its file', () => {
    expect(landings('app/src/svc.rs', 'use core_lib::util;')).toEqual({ util: 'crates/core_lib/src/util/mod.rs' });
  });
  it('an item behind a glob resolves where the glob holds it, and nowhere else', () => {
    expect(landings('app/src/svc.rs', 'use core_lib::prelude::Widget;')).toEqual({ Widget: 'crates/core_lib/src/model.rs' });
    expect(landings('app/src/svc.rs', 'use core_lib::prelude::Missing;').Missing).toBe('core_lib::prelude');
  });
  it('a crate outside the repository and an inline module resolve to nothing', () => {
    expect(landings('app/src/svc.rs', 'use std::collections::HashMap;\nuse serde::Serialize;').HashMap).toBe('std::collections');
    expect(landings('app/src/svc.rs', 'use core_lib::inline::Hidden;').Hidden).toBe('core_lib::inline');
  });
});

// ---- the landings and the conformance they feed ---------------------------------------

const ORCHESTRATOR = (head: string[], body: string[], params = '&self, parcel_id: &str'): string => [
  'use std::sync::Arc;',
  'use crate::dispatch::tracking_store::TrackingStore;',
  ...head,
  '',
  'pub struct DispatchOrchestrator { store: Arc<TrackingStore> }',
  '',
  'impl DispatchOrchestrator {',
  `    pub async fn dispatch_parcel(${params}) -> String {`,
  '        let route_id = format!("route-{}", parcel_id);',
  ...body.map(l => `        ${l}`),
  '        route_id',
  '    }',
  '}',
  '',
].join('\n');

const STORE = [
  'pub trait Port { fn record(&self, parcel_id: &str, route_id: &str); }',
  'pub struct TrackingStore;',
  '',
  'impl TrackingStore {',
  '    pub async fn record(&self, parcel_id: &str, route_id: &str) {}',
  '    pub fn lookup(&self, parcel_id: &str) -> String { String::new() }',
  '}',
  '',
  'pub fn record(parcel_id: &str, route_id: &str) {}',
  '',
].join('\n');

/** The dispatch tree written as a Rust crate: Cargo.toml, lib.rs, mod.rs, the orchestrator and the store. */
function crateTree(orchestrator: string, steps: MannerStep[], opts: { detail?: 'full' | 'intent'; crate?: boolean } = {}): FixtureTree {
  const tree = dispatchTree({ orchestrator: '', store: '' }, true);
  tree.system = { targetLanguage: 'rust' };
  const impls = tree.implementations!;
  const impl = impls.find(i => i.id === 'dispatch_orchestrator_impl')!;
  impl.sourcePath = 'src/dispatch/dispatch_orchestrator.rs';
  impls.find(i => i.id === 'tracking_store_impl')!.sourcePath = 'src/dispatch/tracking_store.rs';
  (impl.methods as { narrative: MannerStep[] }[])[0].narrative = steps;
  if (opts.detail) impl.detail = opts.detail;
  tree.files = {
    'src/dispatch/dispatch_orchestrator.rs': orchestrator,
    'src/dispatch/tracking_store.rs': STORE,
    ...(opts.crate === false ? {} : {
      'Cargo.toml': '[package]\nname = "parcels"\nversion = "0.1.0"\n',
      'src/lib.rs': 'pub mod dispatch;\n',
      'src/dispatch/mod.rs': 'pub mod dispatch_orchestrator;\npub mod tracking_store;\n',
    }),
  };
  return tree;
}

const CODES = ['UNNARRATED_CALL', 'OPEN_ROUTE_CALL', 'CALL_NOT_CAUGHT', 'DETACHED_CALL_AWAITED', 'CALL_MANNER_UNJUDGED', 'CALL_STEP_UNREALIZED'];

function found(tree: FixtureTree): { code: string; message: string }[] {
  const run = runRuleFixture(defineRuleFixture({ code: 'UNNARRATED_CALL', expectFire: false, reason: 'probe', scenario: 'A Rust crate the gate reads.', tree }));
  return run.issues.filter(i => CODES.includes(i.code)).map(i => ({ code: i.code, message: i.message }));
}
const codesOf = (tree: FixtureTree): string[] => found(tree).map(f => f.code);

const SILENT: MannerStep[] = [localStep(1, 'Pick the delivery route for the parcel.'), returnStep(2)];

describe('Rust receivers land on the file their declared type came from', () => {
  const unnarrated = (head: string[], body: string[], params?: string): string[] =>
    codesOf(crateTree(ORCHESTRATOR(head, body, params), SILENT, { detail: 'full' }));

  it('self.<field>.m() lands through the struct field\'s declared type, Arc taken through', () => {
    expect(unnarrated([], ['self.store.record(parcel_id, &route_id).await;'])).toEqual(['UNNARRATED_CALL']);
  });
  it('name.m() lands through the declared type of a parameter', () => {
    expect(unnarrated([], ['sink.record(parcel_id, &route_id).await;'], '&self, parcel_id: &str, sink: &TrackingStore')).toEqual(['UNNARRATED_CALL']);
  });
  it('name.m() lands through the declared type of a let binding, Box taken through', () => {
    expect(unnarrated([], ['let sink: Box<TrackingStore> = make();', 'sink.record(parcel_id, &route_id).await;'])).toEqual(['UNNARRATED_CALL']);
  });
  it('Type::f() lands through the binding of Type', () => {
    expect(unnarrated([], ['TrackingStore::lookup(parcel_id);'])).toEqual(['UNNARRATED_CALL']);
  });
  it('a bare f() lands through the binding of f', () => {
    expect(unnarrated(['use crate::dispatch::tracking_store::record;'], ['record(parcel_id, &route_id);'])).toEqual(['UNNARRATED_CALL']);
  });
  it('a dyn Trait lands on the file declaring the trait', () => {
    const tree = crateTree(
      ORCHESTRATOR(['use crate::dispatch::tracking_store::Port;'], ['self.port.record(parcel_id, &route_id);']).replace('store: Arc<TrackingStore>', 'port: Arc<dyn Port>'),
      SILENT, { detail: 'full' },
    );
    expect(codesOf(tree)).toEqual(['UNNARRATED_CALL']);
  });
  it('names the call and the target', () => {
    const [hit] = found(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), SILENT, { detail: 'full' }));
    expect(hit.message).toContain('tracking-store.record');
  });
  it('a narrated call is no finding', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), [recordStep(1), returnStep(2)], { detail: 'full' }))).toEqual([]);
  });
  it('at intent the call is an open route, said as a notice', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), SILENT, { detail: 'intent' }))).toEqual(['OPEN_ROUTE_CALL']);
  });
  it('with unstated detail the open-route notice counts the narrative steps, so an open-by-omission method stands out', () => {
    const notices = found(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), SILENT, {}));
    expect(notices.map(f => f.code)).toEqual(['OPEN_ROUTE_CALL']);
    expect(notices[0].message).toContain('its narrative has 2 step(s) yet names none of these collaborators');
  });
  it('a receiver that resolves to no file is never read as unnarrated', () => {
    // no crate to resolve the use path in
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), SILENT, { detail: 'full', crate: false }))).toEqual([]);
    // a type from outside the repository
    const external = ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']).replace('use crate::dispatch::tracking_store::TrackingStore;', 'use elsewhere::TrackingStore;');
    expect(codesOf(crateTree(external, SILENT, { detail: 'full' }))).toEqual([]);
    // a name nothing declares
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.cache.record(parcel_id, &route_id).await;']), SILENT, { detail: 'full' }))).toEqual([]);
  });
});

describe('Rust manner is judged where the landing settles', () => {
  const CAUGHT: MannerStep[] = [recordStep(1, { catches: [{ error: 'any', step: 3 }] }), returnStep(2), localStep(3, 'Log the failed booking and go on.')];
  const DETACH: MannerStep[] = [recordStep(1, { detach: true }), returnStep(2)];

  it('says CALL_NOT_CAUGHT for a caught claim whose call ? propagates', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await?;']), CAUGHT, { detail: 'full' }))).toEqual(['CALL_NOT_CAUGHT']);
  });
  it('says CALL_NOT_CAUGHT for a call in a catching try step', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await.unwrap();']), TRY_STEPS, { detail: 'full' }))).toEqual(['CALL_NOT_CAUGHT']);
  });
  it('says DETACHED_CALL_AWAITED for a detach claim the code awaits', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await;']), DETACH, { detail: 'full' }))).toEqual(['DETACHED_CALL_AWAITED']);
  });
  it('keeps CALL_MANNER_UNJUDGED for a receiver that does not resolve', () => {
    expect(codesOf(crateTree(ORCHESTRATOR([], ['self.store.record(parcel_id, &route_id).await?;']), CAUGHT, { detail: 'full', crate: false }))).toEqual(['CALL_MANNER_UNJUDGED']);
  });
});

// ---- site landings: module paths, inferred lets, typed paths, scoping, #[path], local uses ----

/** A throwaway crate: its files are written under the project root, and each Rust file read and resolved as the analysis does. */
function crateOf(name: string, files: Record<string, string>): Record<string, SourceFileFacts> {
  const all: Record<string, string> = { 'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.1.0"\n`, ...files };
  const facts: Record<string, SourceFileFacts> = {};
  for (const [file, text] of Object.entries(all)) {
    const abs = path.join(root, name, file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
    if (!file.endsWith('.rs')) continue;
    const names = [...text.matchAll(/\b(?:struct|fn|trait|enum)\s+(\w+)/g)].map(m => m[1]);
    facts[file] = { path: `${name}/${file}`, status: 'analyzed', declaredNames: names, exportedNames: [], ...readRust(text) } as unknown as SourceFileFacts;
  }
  resolveRustBindings(root, Object.values(facts));
  return facts;
}

/** Where each call of the fn lands, by "receiver.name" — the files with the crate folder taken off. */
function landsOf(facts: SourceFileFacts, fn: string, crate: string): Record<string, string[] | undefined> {
  const out: Record<string, string[] | undefined> = {};
  for (const site of facts.functionBodies![fn][0].sites) {
    const key = `${site.via ?? site.field ?? (site.modulePath ? site.modulePath.join('::') : '')}.${site.name}`;
    out[key] = site.lands?.map(l => l.slice(crate.length + 1));
  }
  return out;
}

describe('Rust call sites land through what the code writes', () => {
  it('lands module::f() on the module file declaring f: declared with mod, bound with use, or crate/self/super', () => {
    const c = crateOf('land_mod', {
      'src/lib.rs': 'mod util;\nmod engine;\nmod helpers { }\n',
      'src/util.rs': 'pub fn run() {}\npub fn other() {}\n',
      'src/engine.rs': 'use crate::util as u;\nfn f() { u::run(); crate::util::other(); self::g(); super::util::run(); nothere::run(); std::mem::swap(a, b); }\nfn g() {}\n',
    });
    expect(landsOf(c['src/engine.rs'], 'f', 'land_mod')).toEqual({
      'u.run': ['src/util.rs'],
      'crate::util.other': ['src/util.rs'],
      'self.g': ['src/engine.rs'],
      'super::util.run': ['src/util.rs'],
      'nothere.run': [],
      'std::mem.swap': [],
    });
  });

  it('infers a let from Type::new, Type::default, a Type literal, or Type::f declared in its impl to return it', () => {
    const c = crateOf('land_let', {
      'src/lib.rs': 'mod store;\nmod svc;\n',
      'src/store.rs': [
        'pub struct Store;',
        'impl Store {',
        '  pub fn new() -> Self { Store }',
        '  pub fn open() -> Result<Self, E> { Ok(Store) }',
        '  pub fn find() -> Option<Self> { None }',
        '  pub fn make() -> Store { Store }',
        '  pub fn count() -> u32 { 0 }',
        '}',
        'impl Default for Store { fn default() -> Self { Store } }',
      ].join('\n'),
      'src/svc.rs': [
        'use crate::store::Store;',
        'fn f() {',
        '  let a = Store::new(); a.p1();',
        '  let b = Store::default(); b.p2();',
        '  let c = Store { }; c.p3();',
        '  let d = Store::open()?; d.p4();',
        '  let e = Store::find()?; e.p5();',
        '  let g = Store::make(); g.p6();',
        '  let h = Store::count(); h.p7();',
        '  let i = Store::open(); i.p8();',
        '  let j = Store::make()?; j.p9();',
        '}',
      ].join('\n'),
    });
    const landed = landsOf(c['src/svc.rs'], 'f', 'land_let');
    const store = ['src/store.rs'];
    expect(['a.p1', 'b.p2', 'c.p3', 'd.p4', 'e.p5', 'g.p6'].map(k => landed[k])).toEqual(Array(6).fill(store));
    // count() is no constructor, a Result without `?` is no Store, and `?` on a plain Self is no unwrap: nothing is guessed
    expect(['h.p7', 'i.p8', 'j.p9'].map(k => landed[k])).toEqual([undefined, undefined, undefined]);
  });

  it('resolves a module path written inside a type: Arc<dyn crate::ports::Store>, Box<self::x::Y>, super::Z', () => {
    const c = crateOf('land_ty', {
      'src/lib.rs': 'mod ports;\nmod svc;\npub struct Z;\n',
      'src/ports.rs': 'pub trait Store { fn put(&self); }\n',
      'src/svc.rs': 'mod x;\nfn f(a: Arc<dyn crate::ports::Store>, b: Box<self::x::Y>, c: &super::Z, d: Nowhere::Thing) { a.put(); b.go(); c.use_it(); d.nope(); }\n',
      'src/svc/x.rs': 'pub struct Y;\n',
    });
    expect(landsOf(c['src/svc.rs'], 'f', 'land_ty')).toEqual({
      'a.put': ['src/ports.rs'],
      'b.go': ['src/svc/x.rs'],
      'c.use_it': ['src/lib.rs'],
      'd.nope': [],
    });
  });

  it('lands each method on its own struct field and each fn on its own parameter, with no file-wide name', () => {
    const c = crateOf('land_scope', {
      'src/lib.rs': 'mod a_store;\nmod b_store;\nmod svc;\n',
      'src/a_store.rs': 'pub struct StoreA;\n',
      'src/b_store.rs': 'pub struct StoreB;\n',
      'src/svc.rs': [
        'use crate::a_store::StoreA;',
        'use crate::b_store::StoreB;',
        'struct A { store: Arc<StoreA> }',
        'struct B { store: Arc<StoreB> }',
        'impl A { fn a(&self) { self.store.put(); } }',
        'impl B { fn b(&self) { self.store.put(); } }',
        'fn one(x: StoreA) { x.go(); }',
        'fn two(x: StoreB) { x.go(); }',
      ].join('\n'),
    });
    const svc = c['src/svc.rs'];
    expect(landsOf(svc, 'a', 'land_scope')).toEqual({ 'store.put': ['src/a_store.rs'] });
    expect(landsOf(svc, 'b', 'land_scope')).toEqual({ 'store.put': ['src/b_store.rs'] });
    expect(landsOf(svc, 'one', 'land_scope')).toEqual({ 'x.go': ['src/a_store.rs'] });
    expect(landsOf(svc, 'two', 'land_scope')).toEqual({ 'x.go': ['src/b_store.rs'] });
  });

  it('gives self:: and super:: from a #[path] file the module position the attribute places it at', () => {
    const c = crateOf('land_path', {
      'src/lib.rs': '#[path = "elsewhere/real.rs"]\nmod placed;\nmod sibling;\n',
      'src/sibling.rs': 'pub struct Thing;\npub fn assist() {}\n',
      'src/elsewhere/real.rs': 'mod kid;\nuse super::sibling::Thing;\nuse self::kid::Kid;\nfn f() { super::sibling::assist(); self::kid::own(); }\n',
      'src/elsewhere/kid.rs': 'pub struct Kid;\npub fn own() {}\n',
    });
    const real = c['src/elsewhere/real.rs'];
    expect(real.importBindings!.Thing.from).toBe('land_path/src/sibling.rs');
    expect(real.importBindings!.Kid.from).toBe('land_path/src/elsewhere/kid.rs');
    expect(landsOf(real, 'f', 'land_path')).toEqual({ 'super::sibling.assist': ['src/sibling.rs'], 'self::kid.own': ['src/elsewhere/kid.rs'] });
  });

  it('binds a use written in a fn body within that fn only', () => {
    const c = crateOf('land_use', {
      'src/lib.rs': 'mod util;\nmod svc;\n',
      'src/util.rs': 'pub fn run() {}\npub struct Tool;\n',
      'src/svc.rs': 'fn f() { use crate::util::{run, Tool}; run(); Tool::make(); }\nfn g() { run(); Tool::make(); }\n',
    });
    expect(landsOf(c['src/svc.rs'], 'f', 'land_use')).toEqual({ '.run': ['src/util.rs'], 'Tool.make': ['src/util.rs'] });
    expect(landsOf(c['src/svc.rs'], 'g', 'land_use')).toEqual({ '.run': undefined, 'Tool.make': undefined });
    expect(c['src/svc.rs'].importBindings).toEqual({});
  });
});
