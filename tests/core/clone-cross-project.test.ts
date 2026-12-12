import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { copyInto } from '../../src/core/clone.js';
import { validateProject } from '../../src/core/validation.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { BASE_FIXTURE_RULES, materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// project_clone_orchestrator.rewriteStaged runs with the project root bound
// to `<dest>/.wai-staging-*`, one folder below where the clone lands, so the
// relocated locations its configuration now holds (a left-out project member,
// a sibling external) resolve one folder off while it runs. The design says
// nothing reads or writes through them and every spec keyed under a member's
// or external's alias is skipped. This holds it to that: a source whose kept
// specs reference a contained project member and a sibling external
// (`alias::name` in dependsOn, call steps, parameter, return and field types),
// each spec rewritten by the clone (its lint evidence dropped), cloned at both
// depths and at a destination both beside and deeper than the source. Every
// cross-project reference in the clone reads byte for byte as the source's,
// and the clone validates, its family run included.
// ---------------------------------------------------------------------------

const TS = '2026-01-01T00:00:00.000Z';
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of roots.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows locks */ }
  }
});

function configYaml(id: string, extra: Record<string, unknown> = {}): string {
  return yaml.dump({
    schemaVersion: '1.0.0', id, name: id, targets: [], rules: BASE_FIXTURE_RULES,
    extensions: { packs: [], useGlobalPacks: false }, ...extra, createdAt: TS, updatedAt: TS,
  }, { noRefs: true, lineWidth: 200 });
}

const evidence = (code: string): Record<string, unknown> => ({ lint: { allow: [{ code, reason: 'a fixture', evidence: ['measured against the source'] }] } });

/** A library project exporting one InProcess Portal verb and one type. */
function library(name: string, sub: string, portal: string, verb: string, typeId: string): FixtureTree {
  return {
    system: {
      name, vision: `${name}, a library.`, targetLanguage: 'TypeScript',
      publicInterfaces: [{ from: sub, component: portal, audience: 'project' }, { from: sub, typeDef: typeId, audience: 'project' }],
    },
    subsystems: [{ id: sub, description: `${name} itself.`, publicInterfaces: [{ component: portal, details: 'The API.' }, { typeDef: typeId, details: 'The key.' }] }],
    components: [{ id: portal, componentType: 'Portal', transport: 'InProcess', description: 'The API.', invokedBy: { kind: 'entry', caller: 'Applications linking the library.' } }],
    interfaces: [{ id: `i${portal.replace(/-/g, '_')}`, component: portal, methods: [{ name: verb, description: 'Answers.', params: [{ name: 'zoom', type: 'int' }], returns: 'string', effect: 'none' }] }],
    types: [{ id: typeId, kind: 'value-object', subsystem: sub, description: 'A key.', holds: 'string' }],
  };
}

/** The source's own design: every cross-project position names `geo::` (the external) and `inner::` (the member). */
function studio(): FixtureTree {
  return {
    system: { name: 'Studio', vision: 'A map editor.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'editor', description: 'The map canvas.', ...evidence('UNUSED_SUBSYSTEM') }],
    components: [{
      id: 'map-renderer', componentType: 'Orchestrator', description: 'Works out the tiles.',
      dependsOn: ['geo::tile-library', 'inner::inner-lib'],
      invokedBy: { kind: 'runtime', caller: 'The editor shell\'s composition root.' },
      ...evidence('UNUSED_COMPONENT'),
    }],
    interfaces: [{
      id: 'imap_renderer', component: 'map-renderer', ...evidence('UNUSED_INTERFACE'),
      methods: [{ name: 'visibleTile', description: 'The centre tile.', params: [{ name: 'key', type: 'geo::tile_key' }, { name: 'zoom', type: 'int' }], returns: 'inner::inner_ref' }],
    }],
    implementations: [{
      id: 'map_renderer_impl', contract: 'imap_renderer', sourcePath: 'src/map-renderer.ts', ...evidence('UNREALIZED_METHOD'),
      methods: [{ name: 'visibleTile', symbol: 'visibleTile', sourcePath: 'src/map-renderer.ts', narrative: [
        { stepNumber: 1, type: 'call', description: 'Ask GeoKit for the tile.', targetComponent: 'geo::tile-library', targetMethod: 'tileFor' },
        { stepNumber: 2, type: 'call', description: 'Ask the inner library for its reference.', targetComponent: 'inner::inner-lib', targetMethod: 'refFor' },
        { stepNumber: 3, type: 'return', description: 'Answer it.', outcome: 'the reference' },
      ] }],
    }],
    types: [{
      id: 'view_state', kind: 'value-object', subsystem: 'editor', description: 'What the canvas shows.', ...evidence('UNUSED_TYPE'),
      fields: [{ name: 'centre', type: 'geo::tile_key', description: 'The centre' }, { name: 'refs', type: 'list<inner::inner_ref>', description: 'The references' }],
    }],
  };
}

/** `<root>/geo` (a sibling external) and `<root>/src` declaring it at ../geo, with a contained project member at members/inner. */
function source(): { root: string; src: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-clone-xref-')));
  roots.push(root);
  const geo = path.join(root, 'geo');
  materializeFixtureProject(geo, library('GeoKit', 'tiling', 'tile-library', 'tileFor', 'tile_key'));
  fs.writeFileSync(path.join(geo, '.wai', 'project.yaml'), configYaml('geo'));
  const src = path.join(root, 'src');
  const inner = path.join(src, 'members', 'inner');
  materializeFixtureProject(inner, library('Inner', 'core', 'inner-lib', 'refFor', 'inner_ref'));
  fs.writeFileSync(path.join(inner, '.wai', 'project.yaml'), configYaml('inner'));
  materializeFixtureProject(src, studio());
  fs.writeFileSync(path.join(src, '.wai', 'project.yaml'), configYaml('src', {
    externals: { geo: { source: { path: '../geo' } } },
    members: { inner: 'members/inner' },
  }));
  return { root, src };
}

/** Every file under a specs folder, relative, in forward slashes. */
function specFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (/\.ya?ml$/.test(e.name)) out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

/** Each string holding a cross-project reference in a parsed document, with the key path it sits at. */
function crossReferences(value: unknown, at = ''): string[] {
  if (typeof value === 'string') return value.includes('::') ? [`${at} = ${value}`] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => crossReferences(v, `${at}[${i}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => crossReferences(v, `${at}.${k}`));
  return [];
}

function errorsAt(dir: string, memberDepth?: number): string[] {
  setProjectRoot(dir);
  invalidateSpecCache();
  const config = projectConfigRepositoryAt(dir).load();
  const result = runWithProjectRoot(dir, () => validateProject({
    rules: config?.rules, projectType: config?.projectType, ...(memberDepth !== undefined ? { memberDepth } : {}),
  }));
  return result.issues.filter((i) => i.severity === 'error').map((i) => `${i.code}: ${i.message}`);
}

describe('a clone keeps every cross-project reference of its kept specs as the source wrote it', () => {
  it.each([
    ['beside the source, every depth', 'clone', undefined],
    ['beside the source, depth interfaces', 'clone', 'interfaces' as const],
    ['deeper than the source, every depth', 'out/deep/clone', undefined],
    ['deeper than the source, depth interfaces', 'out/deep/clone', 'interfaces' as const],
  ])('%s', (_label, at, depth) => {
    const { root, src } = source();
    // The source itself is clean, its family run included: anything the clone shows is the clone's.
    expect(errorsAt(src)).toEqual([]);
    expect(errorsAt(src, 0)).toEqual([]);
    setProjectRoot(src);
    invalidateSpecCache();
    const dest = path.join(root, ...at.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const report = copyInto(dest, { id: 'cloned', ...(depth !== undefined ? { depth } : {}) });
    expect(report.plan.leftOutRoots).toEqual(['members/inner']);
    const config = yaml.load(fs.readFileSync(path.join(dest, '.wai', 'project.yaml'), 'utf8')) as Record<string, any>;
    const up = path.relative(dest, root).split(path.sep).join('/');
    expect(config.members).toEqual({ inner: `${up}/src/members/inner` });
    expect(config.externals.geo.source.path).toBe(`${up}/geo`);

    const srcSpecs = path.join(src, '.wai', 'specs');
    const destSpecs = path.join(dest, '.wai', 'specs');
    const cloned = specFiles(destSpecs);
    let compared = 0;
    let rewritten = 0;
    for (const rel of cloned) {
      const before = fs.readFileSync(path.join(srcSpecs, rel), 'utf8');
      const after = fs.readFileSync(path.join(destSpecs, rel), 'utf8');
      if (after !== before) rewritten++;
      // A method's signature is derived from its params on every write (the
      // fixture wrote none); it is compared on its own below.
      const theirs = crossReferences(yaml.load(before)).filter((r) => !r.includes('.signature = '));
      expect(crossReferences(yaml.load(after)).filter((r) => !r.includes('.signature = ')), rel).toEqual(theirs);
      compared += theirs.length;
    }
    // Every cross-project position was there to compare, and the clone did rewrite those files.
    // dependsOn 2, a parameter, a return, 2 fields; and 2 call steps where the implementation is kept.
    expect(compared).toBe(depth === 'interfaces' ? 6 : 8);
    expect(rewritten).toBeGreaterThanOrEqual(depth === 'interfaces' ? 3 : 4);
    expect(cloned.some((rel) => rel.includes('implementation'))).toBe(depth !== 'interfaces');
    const contract = yaml.load(fs.readFileSync(path.join(destSpecs, 'interfaces', 'imap_renderer.yaml'), 'utf8')) as { methods: { signature?: string }[] };
    expect(contract.methods[0].signature).toBe('visibleTile(key: geo::tile_key, zoom: int): inner::inner_ref');

    expect(errorsAt(dest)).toEqual([]);
    expect(errorsAt(dest, 0)).toEqual([]);
  });
});
