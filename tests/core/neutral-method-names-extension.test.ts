import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { renameMethod } from '../../src/core/provision.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// The method-casing exemption for an implemented extension point is per
// method: only the methods an `alias::name` entry of `implements` declares
// take their names from the producer. The contract's other methods are this
// project's own and follow its casing — on a rename as everywhere else.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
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
function planner(): string {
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
      publicInterfaces: [{ from: 'tiles', component: 'tile_port', as: 'tile_source', role: 'implement', audience: 'project' }],
    },
    subsystems: [{
      id: 'tiles', status: 'complete',
      publicInterfaces: [{ component: 'tile_port', details: 'The tile source consumers implement.', role: 'implement' }],
    }],
    components: [{ id: 'tile_port', subsystem: 'tiles', componentType: 'Adapter', status: 'complete' }],
    interfaces: [{ id: 'itile_port', component: 'tile_port', methods: [
      { name: 'load_tile', description: 'Load a tile.', params: [{ name: 'key', type: 'string' }], returns: 'string' },
    ] }],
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
