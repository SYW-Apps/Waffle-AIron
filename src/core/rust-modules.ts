import * as path from 'path';
import { ownGet } from '../utils/own.js';
import { files as ioFiles } from '../io/index.js';
import { pathKey, type CallSiteFact, type FunctionBodyFact, type ImportBindingFact, type SourceFileFacts } from '../models/index.js';
import { tokenizeRust, unionCallSites } from './rust-reader.js';

// ---------------------------------------------------------------------------
// Rust module resolution — part of the source analysis adapter (buildCodeModel
// step rustModules).
//
// Resolves each Rust file's `use` bindings to the files that declare what they
// name, the way rustc resolves them: `crate::` starts at the crate's root
// module, `self::` at the file's own module, `super::` at its parent; a segment
// is the module file `<seg>.rs` or `<seg>/mod.rs` beside the current module (a
// `#[path]` attribute honoured where it names a literal); a first segment
// naming another crate of the Cargo workspace (or a path dependency of this
// crate) starts at that crate's root; the last segment, where no module of that
// name exists, is an item of the module reached, followed through that module's
// `use` re-exports with a visited set. What it cannot read it leaves
// unresolved: a crate outside the repository, an inline `mod x { … }`, a glob
// that does not hold the item, a macro.
// ---------------------------------------------------------------------------

type Tok = ReturnType<typeof tokenizeRust>[number];

/** What the top level of one module file declares. */
interface ModuleScan {
  /** Items declared at the top level: fn, struct, enum, trait, type, const, static, union. */
  declared: Set<string>;
  /** `mod x;` declarations, with the literal of a `#[path = "…"]` written on one. */
  mods: Map<string, { path?: string }>;
  /** `mod x { … }`: a module with no file of its own. */
  inlineMods: Set<string>;
  /** Each `use` binding: the local name and every path it was written with. */
  uses: Map<string, string[][]>;
  /** Each `use a::b::*`: the path before the `*`. */
  globs: string[][];
}

interface CrateInfo {
  /** The crate's folder, project-relative (empty at the project root). */
  dir: string;
  name: string;
  /** The crate root module file (lib.rs, main.rs, or the target file itself), project-relative. */
  root: string;
  /** Crates this crate's path dependencies and workspace name, by the name written in code: their root files. */
  crates: Map<string, string>;
}

const ITEM_KEYWORDS = new Set(['fn', 'struct', 'enum', 'trait', 'type', 'const', 'static', 'union']);
const NOT_A_NAME = new Set(['fn', 'unsafe', 'async', 'extern', 'mut', 'impl', 'dyn']);

const SCAN_MAX_BYTES = 2_000_000;

export class RustModules {
  private readonly scans = new Map<string, ModuleScan | null>();
  private readonly existence = new Map<string, boolean>();
  private readonly tomls = new Map<string, string | null>();
  private readonly crateAtDir = new Map<string, CrateInfo | null>();
  private readonly workspaceAtDir = new Map<string, Map<string, string> | null>();
  /** Per crate root: each module file the `mod` declarations reach, with the module that declares it and whether a `#[path]` placed it. */
  private readonly trees = new Map<string, Map<string, { parent: string; viaPath: boolean }>>();

  constructor(private readonly projectRoot: string) {}

  private abs(rel: string): string {
    return path.resolve(this.projectRoot, rel);
  }

  private exists(rel: string): boolean {
    let known = this.existence.get(rel);
    if (known === undefined) {
      try { known = ioFiles.statOrNull(this.abs(rel))?.isFile() ?? false; } catch { known = false; }
      this.existence.set(rel, known);
    }
    return known;
  }

  private toml(rel: string): string | null {
    if (this.tomls.has(rel)) return this.tomls.get(rel)!;
    let text: string | null = null;
    try { if (this.exists(rel)) text = ioFiles.readText(this.abs(rel)); } catch { text = null; }
    this.tomls.set(rel, text);
    return text;
  }

  // ---- Cargo.toml ---------------------------------------------------------

  /** The value of `key = "…"` inside the named table, or undefined. */
  private static tableString(text: string, table: string, key: string): string | undefined {
    const section = RustModules.section(text, table);
    if (section === undefined) return undefined;
    const found = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(section);
    return found?.[1];
  }

  /** The text of one `[table]`, up to the next table header. */
  private static section(text: string, table: string): string | undefined {
    const escaped = table.replace(/[.[\]]/g, m => '\\' + m);
    const header = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`, 'm').exec(text);
    if (!header) return undefined;
    const rest = text.slice(header.index + header[0].length);
    const next = /^\s*\[/m.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
  }

  /** A package's crate: its name, its root file for the target a file belongs to, and its path dependencies. */
  private crateAt(dir: string): CrateInfo | null {
    if (this.crateAtDir.has(dir)) return this.crateAtDir.get(dir)!;
    this.crateAtDir.set(dir, null);
    const manifest = this.toml(path.posix.join(dir, 'Cargo.toml'));
    if (manifest === null || RustModules.section(manifest, 'package') === undefined) return null;
    const packageName = RustModules.tableString(manifest, 'package', 'name');
    if (!packageName) return null;
    const libName = RustModules.tableString(manifest, 'lib', 'name');
    const libPath = RustModules.tableString(manifest, 'lib', 'path');
    const lib = path.posix.join(dir, libPath ?? 'src/lib.rs');
    const main = path.posix.join(dir, 'src/main.rs');
    const root = this.exists(lib) ? lib : this.exists(main) ? main : lib;
    const crates = new Map<string, string>();
    const info: CrateInfo = { dir, name: (libName ?? packageName).replace(/-/g, '_'), root, crates };
    this.crateAtDir.set(dir, info);
    // Path dependencies, by the name the code writes: the dependency key.
    const sections = [...manifest.matchAll(/^\s*\[((?:target\.[^\]]+\.)?(?:dev-|build-)?dependencies)(?:\.([\w-]+))?\]\s*(?:#.*)?$/gm)];
    for (const header of sections) {
      const from = header.index! + header[0].length;
      const next = /^\s*\[/m.exec(manifest.slice(from));
      const body = next ? manifest.slice(from, from + next.index) : manifest.slice(from);
      if (header[2] !== undefined) {
        const pathValue = /^\s*path\s*=\s*"([^"]*)"/m.exec(body)?.[1];
        if (pathValue) this.addDependency(info, header[2], pathValue);
        continue;
      }
      for (const line of body.split('\n')) {
        const entry = /^\s*([\w-]+)\s*=\s*\{[^}]*\bpath\s*=\s*"([^"]*)"/.exec(line);
        if (entry) this.addDependency(info, entry[1], entry[2]);
      }
    }
    // The other members of the workspace, by package name.
    for (const [name, rootFile] of this.workspaceOf(dir) ?? []) if (!crates.has(name)) crates.set(name, rootFile);
    return info;
  }

  private addDependency(info: CrateInfo, key: string, relative: string): void {
    const target = path.posix.normalize(path.posix.join(info.dir, relative.replace(/\\/g, '/')));
    if (target.startsWith('..')) return;
    const other = this.crateAt(target === '.' ? '' : target);
    if (other) info.crates.set(key.replace(/-/g, '_'), other.root);
  }

  /** The workspace the folder belongs to: its members' crate names with their roots, read from the nearest ancestor Cargo.toml holding `[workspace]`. */
  private workspaceOf(dir: string): Map<string, string> | null {
    let at = dir;
    for (;;) {
      if (this.workspaceAtDir.has(at)) { const held = this.workspaceAtDir.get(at)!; if (held) return held; }
      else {
        const manifest = this.toml(path.posix.join(at, 'Cargo.toml'));
        const table = manifest === null ? undefined : RustModules.section(manifest, 'workspace');
        if (table !== undefined) {
          const members = new Map<string, string>();
          this.workspaceAtDir.set(at, members);
          const list = /members\s*=\s*\[([\s\S]*?)\]/.exec(table)?.[1] ?? '';
          const globs = [...list.replace(/#.*$/gm, '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
          for (const member of globs.flatMap(g => this.expand(at, g))) {
            const crate = this.crateAt(member);
            if (crate) members.set(crate.name, crate.root);
          }
          return members;
        }
        this.workspaceAtDir.set(at, null);
      }
      if (at === '' || at === '.') return null;
      const parent = path.posix.dirname(at);
      at = parent === '.' ? '' : parent;
    }
  }

  /** A workspace member entry as the folders it names: a literal, or segments with `*`. */
  private expand(base: string, pattern: string): string[] {
    let current = [base];
    for (const segment of pattern.replace(/\\/g, '/').split('/').filter(s => s && s !== '.')) {
      const next: string[] = [];
      for (const dir of current) {
        if (!segment.includes('*')) { next.push(path.posix.join(dir, segment)); continue; }
        const matcher = new RegExp('^' + segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        let names: string[] = [];
        try { names = ioFiles.list(this.abs(dir)); } catch { names = []; }
        for (const name of names) if (matcher.test(name)) next.push(path.posix.join(dir, name));
      }
      current = next;
    }
    return current.map(d => (d === '.' ? '' : d));
  }

  /** The crate a source file belongs to, with the root of the target (library, binary, test, example) it is a module of. */
  private crateOf(file: string): CrateInfo | null {
    let dir = path.posix.dirname(file);
    if (dir === '.') dir = '';
    for (;;) {
      const crate = this.crateAt(dir);
      if (crate) return this.targetOf(crate, file);
      if (dir === '') return null;
      const parent = path.posix.dirname(dir);
      dir = parent === '.' ? '' : parent;
    }
  }

  private targetOf(crate: CrateInfo, file: string): CrateInfo {
    const relative = crate.dir === '' ? file : file.slice(crate.dir.length + 1);
    const own = (root: string): CrateInfo => ({ ...crate, root });
    const target = /^(?:src\/bin|tests|examples|benches)\/([^/]+?)(?:\.rs|\/)/.exec(relative);
    if (target) {
      const folder = relative.split('/').slice(0, target[0].endsWith('/') ? 3 : 2);
      if (!target[0].endsWith('/')) return own(file);
      const main = path.posix.join(crate.dir, folder.join('/'), 'main.rs');
      return this.exists(main) ? own(main) : crate;
    }
    if (relative === 'src/main.rs') return own(file);
    const main = path.posix.join(crate.dir, 'src/main.rs');
    if (crate.root !== main && this.exists(main) && relative.startsWith('src/')) {
      // Both targets live in src/: the one whose module tree declares the file's first module owns it.
      const first = relative.slice('src/'.length).split('/')[0].replace(/\.rs$/, '');
      const inLib = this.scan(crate.root)?.mods.has(first) ?? false;
      const inMain = this.scan(main)?.mods.has(first) ?? false;
      if (inMain && !inLib) return own(main);
    }
    return crate;
  }

  // ---- module files -------------------------------------------------------

  private scan(file: string): ModuleScan | null {
    if (this.scans.has(file)) return this.scans.get(file)!;
    let scan: ModuleScan | null = null;
    try {
      if (this.exists(file)) {
        const text = ioFiles.readText(this.abs(file));
        if (text.length <= SCAN_MAX_BYTES) scan = scanModule(text);
      }
    } catch { scan = null; }
    this.scans.set(file, scan);
    return scan;
  }

  /** The module tree of a crate target as its `mod` declarations build it, so a file a `#[path]` attribute places takes the module the attribute gives it. */
  private treeOf(root: string): Map<string, { parent: string; viaPath: boolean }> {
    const held = this.trees.get(root);
    if (held) return held;
    const tree = new Map<string, { parent: string; viaPath: boolean }>();
    this.trees.set(root, tree);
    const walk = (file: string): void => {
      const scan = this.scan(file);
      if (!scan) return;
      for (const [name, declared] of scan.mods) {
        const child = this.childModule(file, root, name);
        if (!child || child === root || tree.has(child)) continue;
        tree.set(child, { parent: file, viaPath: declared.path !== undefined });
        walk(child);
      }
    };
    walk(root);
    return tree;
  }

  /** The folder a module's child modules live in. */
  private childDir(moduleFile: string, root: string): string {
    const base = path.posix.basename(moduleFile);
    const dir = path.posix.dirname(moduleFile);
    // A file a `#[path]` attribute places is read as a mod.rs: its children are beside it.
    if (this.treeOf(root).get(moduleFile)?.viaPath) return dir;
    if (moduleFile === root || base === 'mod.rs' || base === 'lib.rs' || base === 'main.rs') return dir;
    return path.posix.join(dir, base.replace(/\.rs$/, ''));
  }

  private childModule(moduleFile: string, root: string, name: string): string | undefined {
    const declared = this.scan(moduleFile)?.mods.get(name);
    if (!declared) return undefined;
    if (declared.path !== undefined) {
      const at = path.posix.normalize(path.posix.join(path.posix.dirname(moduleFile), declared.path.replace(/\\/g, '/')));
      return this.exists(at) ? at : undefined;
    }
    const dir = this.childDir(moduleFile, root);
    return [path.posix.join(dir, `${name}.rs`), path.posix.join(dir, name, 'mod.rs')].find(c => this.exists(c));
  }

  private parentModule(moduleFile: string, root: string): string | undefined {
    if (moduleFile === root) return undefined;
    const placed = this.treeOf(root).get(moduleFile);
    if (placed) return placed.parent;
    const dir = path.posix.dirname(moduleFile);
    const parentDir = path.posix.basename(moduleFile) === 'mod.rs' ? path.posix.dirname(dir) : dir;
    if (parentDir === path.posix.dirname(root)) return root;
    const parent = [`${parentDir}.rs`, path.posix.join(parentDir, 'mod.rs')].find(c => this.exists(c));
    return parent;
  }

  // ---- paths --------------------------------------------------------------

  /** The file a `use` path written in `file` lands in, or undefined. */
  resolve(file: string, segments: string[], visited: Set<string> = new Set()): string | undefined {
    const crate = this.crateOf(file);
    if (!crate || segments.length === 0) return undefined;
    const root = crate.root;
    let walkRoot = root;
    let at = 0;
    let current: string;
    const first = segments[0];
    if (first === 'crate') { current = root; at = 1; }
    else if (first === 'self') { current = file; at = 1; }
    else if (first === 'super') {
      let up: string | undefined = file;
      while (segments[at] === 'super' && up) { up = this.parentModule(up, root); at++; }
      if (!up) return undefined;
      current = up;
    } else if (crate.crates.has(first) || first === crate.name) {
      // Another crate (a path dependency, a workspace member), or this package's own library, starts at its root.
      const other = crate.crates.get(first) ?? this.crateAt(crate.dir)?.root;
      if (!other) return undefined;
      current = other;
      walkRoot = other;
      at = 1;
    } else if (this.childModule(file, root, first)) { current = file; }
    else return undefined;
    return this.walk(current, walkRoot, segments, at, visited);
  }

  /** The file a path lands in from a module file: `segments` read as modules of that module, the last an item where no module has its name. */
  resolveIn(moduleFile: string, segments: string[], visited: Set<string> = new Set()): string | undefined {
    const crate = this.crateOf(moduleFile);
    if (!crate || segments.length === 0) return undefined;
    return this.walk(moduleFile, crate.root, segments, 0, visited);
  }

  private walk(start: string, crateRoot: string, segments: string[], from: number, visited: Set<string>): string | undefined {
    let current = start;
    let at = from;
    while (at < segments.length) {
      const segment = segments[at];
      if (segment === 'self' && at === segments.length - 1) break;
      const child = this.childModule(current, crateRoot, segment);
      if (child) { current = child; at++; continue; }
      return this.item(current, segment, visited);
    }
    return current;
  }

  /** The file declaring `name` as an item of the module at `moduleFile`, through the module's `use` re-exports and globs. */
  private item(moduleFile: string, name: string, visited: Set<string>): string | undefined {
    const key = `${moduleFile}#${name}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    const scan = this.scan(moduleFile);
    if (!scan) return undefined;
    if (scan.declared.has(name)) return moduleFile;
    if (scan.inlineMods.has(name)) return undefined;
    for (const used of scan.uses.get(name) ?? []) {
      const landed = this.resolve(moduleFile, used, visited);
      if (landed) return landed;
    }
    for (const glob of scan.globs) {
      const from = this.resolve(moduleFile, glob, visited);
      if (!from) continue;
      const landed = this.item(from, name, visited);
      if (landed) return landed;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The top level of a module file.
// ---------------------------------------------------------------------------

function scanModule(text: string): ModuleScan {
  const tokens: Tok[] = tokenizeRust(text);
  const N = tokens.length;
  const scan: ModuleScan = { declared: new Set(), mods: new Map(), inlineMods: new Set(), uses: new Map(), globs: [] };
  const isP = (i: number, t: string): boolean => i >= 0 && i < N && tokens[i].k === 'p' && tokens[i].t === t;
  const isId = (i: number, t?: string): boolean => i >= 0 && i < N && tokens[i].k === 'id' && (t === undefined || tokens[i].t === t);

  const bind = (local: string | undefined, usePath: string[]): void => {
    const whole = usePath[usePath.length - 1] === 'self' ? usePath.slice(0, -1) : usePath;
    const name = local ?? whole[whole.length - 1];
    if (!name || name === '_' || whole.length === 0) return;
    const list = scan.uses.get(name) ?? [];
    list.push(whole);
    scan.uses.set(name, list);
  };
  const tree = (a: number, b: number, prefix: string[]): void => {
    const usePath = [...prefix];
    let i = a;
    while (i < b) {
      if (isId(i, 'as')) { bind(tokens[i + 1]?.t, usePath); return; }
      if (tokens[i].k === 'id') { usePath.push(tokens[i].t); i++; continue; }
      if (isP(i, '{')) {
        let depth = 0;
        let start = i + 1;
        for (let k = i; k < b; k++) {
          if (isP(k, '{')) depth++;
          else if (isP(k, '}')) { depth--; if (depth === 0) { if (k > start) tree(start, k, usePath); break; } }
          else if (isP(k, ',') && depth === 1) { if (k > start) tree(start, k, usePath); start = k + 1; }
        }
        return;
      }
      if (isP(i, '*')) { scan.globs.push(usePath); return; }
      i++;
    }
    bind(undefined, usePath);
  };

  let depth = 0;
  let pendingPath: string | undefined;
  for (let i = 0; i < N; i++) {
    const tok = tokens[i];
    if (tok.k === 'p') {
      if (tok.t === '{') depth++;
      else if (tok.t === '}') { depth = Math.max(0, depth - 1); pendingPath = undefined; }
      else if (tok.t === '#' && depth === 0 && (isP(i + 1, '[') || (isP(i + 1, '!') && isP(i + 2, '[')))) {
        const open = isP(i + 1, '[') ? i + 1 : i + 2;
        let bracket = 0;
        let close = open;
        for (; close < N; close++) {
          if (isP(close, '[')) bracket++;
          else if (isP(close, ']')) { bracket--; if (bracket === 0) break; }
        }
        if (isId(open + 1, 'path') && isP(open + 2, '=') && tokens[open + 3]?.k === 'lit' && text[tokens[open + 3].from] === '"') {
          pendingPath = text.slice(tokens[open + 3].from + 1, tokens[open + 3].to - 1);
        }
        i = close;
      }
      continue;
    }
    if (depth !== 0 || tok.k !== 'id') continue;
    if (tok.t === 'mod' && tokens[i + 1]?.k === 'id') {
      const name = tokens[i + 1].t;
      if (isP(i + 2, ';')) scan.mods.set(name, pendingPath !== undefined ? { path: pendingPath } : {});
      else if (isP(i + 2, '{')) scan.inlineMods.add(name);
      pendingPath = undefined;
      continue;
    }
    if (tok.t === 'use') {
      let end = i + 1;
      let braces = 0;
      while (end < N && !(isP(end, ';') && braces === 0)) {
        if (isP(end, '{')) braces++;
        else if (isP(end, '}')) braces--;
        end++;
      }
      tree(i + 1, end, []);
      i = end;
      continue;
    }
    if (ITEM_KEYWORDS.has(tok.t) && tokens[i + 1]?.k === 'id' && !NOT_A_NAME.has(tokens[i + 1].t)) {
      if (tok.t === 'type' || tok.t === 'const' || tok.t === 'static' || tok.t === 'fn' || tok.t === 'struct' || tok.t === 'enum' || tok.t === 'trait' || tok.t === 'union') scan.declared.add(tokens[i + 1].t);
    }
  }
  return scan;
}

// ---------------------------------------------------------------------------
// The bindings of every Rust file, resolved to the files they land in.
// ---------------------------------------------------------------------------

/**
 * Rewrite each Rust file's import bindings whose path resolves to a file of
 * the repository so their `from` IS that file (project-relative), the way the
 * Python resolver's specifiers resolve to one; a binding that resolves to
 * nothing keeps the path as written, which no file is. The `use` items a
 * function body writes are resolved the same way and bind within it only.
 *
 * Then each call site that names a path or a type is settled into the files it
 * lands in (`lands`): `module::f()` through the module path as written, a
 * receiver through the full path of its type, a call through a function-local
 * `use`. A type inferred from `Type::f(…)` is kept only where f is declared in
 * Type's own impl to return it.
 */
export function resolveRustBindings(projectRoot: string, files: SourceFileFacts[]): void {
  const modules = new RustModules(projectRoot);
  const rust = files.filter(f => f.status === 'analyzed' && /.rs$/.test(f.path));
  const byPath = new Map<string, SourceFileFacts>(rust.map(f => [pathKey(f.path), f]));

  const resolveBindings = (file: string, bindings: Record<string, ImportBindingFact> | undefined): void => {
    if (!bindings) return;
    for (const [local, binding] of Object.entries(bindings)) {
      const item = binding.imported ?? local;
      const from = binding.from.split('::').filter(Boolean);
      const segments = binding.namespace || (from.length === 1 && from[0] === item) ? from : [...from, item];
      let landed: string | undefined;
      try { landed = modules.resolve(file, segments); } catch { landed = undefined; }
      if (landed) bindings[local] = { ...binding, from: landed };
    }
  };
  for (const facts of rust) {
    const file = pathKey(facts.path);
    resolveBindings(file, facts.importBindings);
    for (const bodies of Object.values(facts.functionBodies ?? {})) for (const body of bodies) resolveBindings(file, body.importBindings);
  }

  const settle = (facts: SourceFileFacts, file: string, body: FunctionBodyFact, site: CallSiteFact): void => {
    const bound = (name: string): ImportBindingFact | undefined => ownGet(body.importBindings, name) ?? ownGet(facts.importBindings, name);
    const landed = (binding: ImportBindingFact | undefined): string | undefined => (binding && byPath.has(binding.from) ? binding.from : undefined);
    /** The file a path whose last segment is an item (or a module) lands in. */
    const landPath = (segments: string[]): string | undefined => {
      try {
        const through = segments.length > 1 ? bound(segments[0]) : undefined;
        const module = through?.namespace ? landed(through) : undefined;
        return module ? modules.resolveIn(module, segments.slice(1)) : modules.resolve(file, segments);
      } catch { return undefined; }
    };
    const declared = (name: string): boolean => facts.declaredNames.includes(name) || facts.exportedNames.includes(name);
    const landType = (type: string[]): string[] => {
      if (type.length === 1) {
        const binding = bound(type[0]);
        const through = landed(binding);
        if (through) return [through];
        return !binding && declared(type[0]) ? [file] : [];
      }
      const through = landPath(type);
      return through ? [through] : [];
    };
    if (site.modulePath) {
      const through = landPath([...site.modulePath, site.name]);
      site.lands = through ? [through] : [];
    } else if (site.receiverType) {
      const type = site.receiverType;
      const through = landType(type);
      if (site.inferredBy) {
        const { fn, unwrap } = site.inferredBy;
        const name = type[type.length - 1];
        const settled = through.some(at => (ownGet(byPath.get(at)?.functionBodies, fn) ?? []).some(b => b.container === name
          && (unwrap ? b.returnsSelf === 'result' || b.returnsSelf === 'option' : b.returnsSelf === 'plain')));
        if (!settled) { delete site.receiverType; delete site.inferredBy; return; }
      }
      site.lands = through;
    } else if (!site.member || (site.via !== undefined && /^[A-Z]/.test(site.via))) {
      const binding = ownGet(body.importBindings, site.member ? site.via! : site.name);
      if (binding) { const through = landed(binding); site.lands = through ? [through] : []; }
    }
  };

  for (const facts of rust) {
    if (!facts.functionBodies) continue;
    const file = pathKey(facts.path);
    for (const bodies of Object.values(facts.functionBodies)) for (const body of bodies) for (const site of body.sites) settle(facts, file, body, site);
    facts.functionCallSites = unionCallSites(facts.functionBodies);
  }
}
