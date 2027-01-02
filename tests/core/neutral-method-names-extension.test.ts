import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { extensionPointMethods } from '../../src/core/reference-reader.js';
import { renameMethod } from '../../src/core/provision.js';
import { writeSpec } from '../../src/core/authoring.js';
import { pinExternals } from '../../src/core/surfaces.js';
import { BASE_FIXTURE_RULES, materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';
import { bareFrom, isolateGlobals } from '../helpers/stage8-family.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// Git-backed fixtures (a bare repository, a pin): slow under a loaded full suite.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// ---------------------------------------------------------------------------
// The method-casing exemption for an implemented extension point is per
// method: only the methods an `alias::name` entry of `implements` declares
// take their names from the producer. The contract's other methods are this
// project's own and follow its casing — on a rename as everywhere else.
// ---------------------------------------------------------------------------

const TS = '2026-01-01T00:00:00.000Z';
const roots: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const c of cleanups.splice(0).reverse()) {
    try { c(); } catch { /* windows locks */ }
  }
  for (const r of roots.splice(0)) {
    try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* windows locks */ }
  }
});

/** A project materialized at `dir`, its project.yaml given an id and extra fields. */
function project(dir: string, tree: FixtureTree, id: string, extra: Record<string, unknown> = {}): void {
  materializeFixtureProject(dir, tree);
  const file = path.join(dir, '.wai', 'project.yaml');
  const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, yaml.dump({ ...config, id, name: id, ...extra }));
}

/**
 * A route planner (camelCase contracts) holding the geo library as a member
 * project; its nominatim provider implements geo's snake_case provider port
 * (load_tile) and adds a method of its own (warmCache).
 */
function planner(o: { narrowed?: boolean } = {}): string {
  const app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-ext-casing-')));
  roots.push(app);
  project(app, {
    system: { name: 'route-planner', vision: 'Plans routes.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'routing', status: 'complete' }],
    components: [
      { id: 'stop_sequencer', subsystem: 'routing', componentType: 'Orchestrator', dependencyClass: 'pure', status: 'complete' },
      { id: 'nominatim_provider', subsystem: 'routing', componentType: 'Adapter', status: 'complete' },
    ],
    interfaces: [
      { id: 'istop_sequencer', component: 'stop_sequencer', methods: [
        { name: 'orderStops', description: 'Order stops.', params: [{ name: 'stops', type: 'string' }], returns: 'string' },
        { name: 'countStops', description: 'Count stops.', params: [{ name: 'stops', type: 'string' }], returns: 'int' },
      ] },
      { id: 'inominatim_provider', component: 'nominatim_provider', implements: 'geo::tile_source', methods: [
        { name: 'load_tile', description: 'Load a tile.', params: [{ name: 'key', type: 'string' }], returns: 'string' },
        { name: 'warmCache', description: 'Warm the cache.', params: [], returns: 'void' },
      ] },
    ],
  }, 'route-planner', { members: { geo: 'libs/geo' } });
  project(path.join(app, 'libs', 'geo'), {
    system: {
      name: 'geo-lib', vision: 'A geo library.', targetLanguage: 'Rust',
      publicInterfaces: [{ from: 'tiles', component: 'tile_port', ...(o.narrowed ? { interface: 'itile_port' } : {}), as: 'tile_source', role: 'implement', audience: 'project' }],
    },
    subsystems: [{
      id: 'tiles', status: 'complete',
      publicInterfaces: [{ component: 'tile_port', details: 'The tile source consumers implement.', role: 'implement' }],
    }],
    components: [{ id: 'tile_port', subsystem: 'tiles', componentType: 'Adapter', status: 'complete' }],
    interfaces: [
      { id: 'itile_port', component: 'tile_port', methods: [
        { name: 'load_tile', description: 'Load a tile.', params: [{ name: 'key', type: 'string' }], returns: 'string' },
      ] },
      { id: 'itile_admin', component: 'tile_port', methods: [
        { name: 'purge_tiles', description: 'Purge the tiles.', params: [], returns: 'void' },
      ] },
    ],
  }, 'geo-lib');
  setProjectRoot(app);
  invalidateSpecCache();
  return app;
}

describe('the extension-point casing exemption is per method on rename', () => {
  it('a method the extension point declares takes any identifier', () => {
    planner();
    expect(renameMethod('nominatim_provider', 'load_tile', 'fetch_tile', undefined, true).to).toBe('fetch_tile');
  });

  it('the contract\'s own other method follows the project\'s camelCase', () => {
    planner();
    expect(() => renameMethod('nominatim_provider', 'warmCache', 'warm_cache', undefined, true)).toThrow(/invalid-name: .*method casing \(camelCase\)/);
    expect(renameMethod('nominatim_provider', 'warmCache', 'primeCache', undefined, true).to).toBe('primeCache');
  });
});

describe('reference_reader.extensionPointMethods', () => {
  it('a member entry with no narrowed interface answers every contract of its component', () => {
    planner();
    expect(extensionPointMethods('geo::tile_source')?.sort()).toEqual(['load_tile', 'purge_tiles']);
    expect(extensionPointMethods('geo::nothing')).toBeNull();
    expect(extensionPointMethods('nobody::tile_source')).toBeNull();
    expect(extensionPointMethods('tile_source')).toBeNull();
  });

  it('a member entry narrowed to one interface answers that contract\'s methods only', () => {
    planner({ narrowed: true });
    expect(extensionPointMethods('geo::tile_source')).toEqual(['load_tile']);
  });

  it('a declared external answers its pinned contract entry\'s methods, role implement only', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-ext-pin-')));
    roots.push(root);
    cleanups.push(isolateGlobals(cleanups));
    const geo = path.join(root, 'geo');
    project(geo, {
      system: {
        name: 'geo-lib', vision: 'A geo library.', targetLanguage: 'Rust',
        publicInterfaces: [
          { from: 'tiles', component: 'tile_port', as: 'tile_source', role: 'implement' },
          { from: 'tiles', component: 'tile_api', as: 'tile_api' },
        ],
      },
      subsystems: [{ id: 'tiles', publicInterfaces: [
        { component: 'tile_port', details: 'The tile source consumers implement.', role: 'implement' },
        { component: 'tile_api', details: 'The tile API.' },
      ] }],
      components: [
        { id: 'tile_port', subsystem: 'tiles', componentType: 'Adapter' },
        { id: 'tile_api', subsystem: 'tiles', componentType: 'Portal', transport: 'InProcess', invokedBy: { kind: 'entry', caller: 'Applications linking the crate.' } },
      ],
      interfaces: [
        { id: 'itile_port', component: 'tile_port', methods: [{ name: 'load_tile', description: 'Load a tile.', params: [{ name: 'key', type: 'string' }], returns: 'string' }] },
        { id: 'itile_api', component: 'tile_api', methods: [{ name: 'tile_for', description: 'A tile.', params: [{ name: 'zoom', type: 'int' }], returns: 'string', effect: 'none' }] },
      ],
    }, 'geo-lib');
    const repo = bareFrom(cleanups, geo, 'geo', { approved: true });
    const studio = path.join(root, 'studio');
    materializeFixtureProject(studio, {
      system: { name: 'studio', vision: 'A map editor.', targetLanguage: 'TypeScript' },
      subsystems: [{ id: 'editor' }],
      components: [{ id: 'tile_cache', subsystem: 'editor', componentType: 'Adapter', dependsOn: ['geo::tile_api'] }],
      interfaces: [{ id: 'itile_cache', component: 'tile_cache', implements: 'geo::tile_source', methods: [{ name: 'load_tile', description: 'Load a tile.', params: [{ name: 'key', type: 'string' }], returns: 'string' }] }],
    });
    fs.writeFileSync(path.join(studio, '.wai', 'project.yaml'), yaml.dump({
      waironMajor: WAIRON_MAJOR, schemaVersion: '1.0.0', id: 'studio', name: 'studio', targets: [], rules: BASE_FIXTURE_RULES,
      extensions: { packs: [], useGlobalPacks: false }, externals: { geo: { source: { git: repo.url } } }, createdAt: TS, updatedAt: TS,
    }));
    setProjectRoot(studio);
    invalidateSpecCache();
    pinExternals();
    invalidateSpecCache();
    expect(extensionPointMethods('geo::tile_source')).toEqual(['load_tile']);
    expect(extensionPointMethods('geo::tile_api')).toBeNull();
  });
});

describe('define and update exempt exactly the methods an extension point declares', () => {
  const contract = (methods: string[]): Record<string, unknown> => ({
    id: 'itile_mirror', name: 'Mirror', description: 'd', component: 'nominatim_provider', implements: ['geo::tile_source'],
    methods: methods.map((name) => ({ name, description: 'd', params: [], returns: 'void' })),
  });
  const define = (methods: string[]) => writeSpec({ kind: 'interface', spec: contract(methods) as never, fields: ['id', 'name', 'description', 'component', 'implements', 'methods'] });

  it('the declared method keeps the producer\'s snake_case; the contract\'s own method must be camelCase', () => {
    planner({ narrowed: true });
    expect(() => define(['load_tile', 'mirror_tile'])).toThrow(/method "mirror_tile": not an identifier in this project's method casing \(camelCase\)/);
    expect(() => define(['load_tile', 'mirrorTile'])).not.toThrow();
  });
});
