import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { pinExternals } from '../../src/core/surfaces.js';
import { validateProject, type ValidationIssue } from '../../src/core/validation.js';
import { BASE_FIXTURE_RULES, materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// A method that takes its signature from another project (`signatureFrom:
// geo::distance.measure`) has no params and no returns while this run cannot
// read that project: its folder is not checked out here, or it was never
// pinned. That is not a source naming nothing, and not a method that differs
// from its abstraction: EXTERNAL_CHECK_UNAVAILABLE (or EXTERNAL_UNPINNED) says
// why once, and nothing is judged from the hole.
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

type Method = Record<string, unknown>;
const STATED: Method = { name: 'measure', description: 'Measure it.', params: [{ name: 'from', type: 'string' }], returns: 'float' };
const SOURCED: Method = { name: 'measure', description: 'Measure it.', signatureFrom: 'geo::distance.measure' };

interface Shop {
  /** The abstraction's method (default: states its own signature). */
  abstraction?: Method;
  /** The implementer's method (default: takes geo's). */
  own?: Method;
  /** A second abstraction the implementer serves, with this method. */
  second?: Method;
  /** Where geo is declared (default: a sibling folder). */
  geo?: string;
}

/** The shop, whose geo_distance measures through geo and realizes distance_source. */
function shop(o: Shop): FixtureTree {
  return {
    system: { name: 'Shop', vision: 'Sells things to people, one order at a time.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'maps', description: 'Where things are.' }],
    components: [
      { id: 'distance_source', componentType: 'Adapter', abstract: true, description: 'Measures a distance.' },
      ...(o.second ? [{ id: 'route_source', componentType: 'Adapter', abstract: true, description: 'Measures a route.' }] : []),
      { id: 'geo_distance', componentType: 'Adapter', description: 'Measures through geo.', dependsOn: ['geo::distance'] },
    ],
    interfaces: [
      { id: 'idistance_source', component: 'distance_source', methods: [o.abstraction ?? STATED] },
      ...(o.second ? [{ id: 'iroute_source', component: 'route_source', methods: [o.second] }] : []),
      { id: 'igeo_distance', component: 'geo_distance', implements: ['distance_source', ...(o.second ? ['route_source'] : [])], methods: [o.own ?? SOURCED] },
    ],
  } as unknown as FixtureTree;
}

/** geo itself: a library that exports what measures a distance. */
function geo(): FixtureTree {
  return {
    system: { name: 'Geo', vision: 'Measures the world for other programs.', targetLanguage: 'TypeScript', publicInterfaces: [{ from: 'measuring', component: 'distance' }] },
    subsystems: [{ id: 'measuring', description: 'Distances.', publicInterfaces: [{ component: 'distance', details: 'What measures a distance.' }] }],
    components: [{ id: 'distance', componentType: 'Portal', transport: 'InProcess', description: 'The library\'s API.', invokedBy: { kind: 'entry', caller: 'Programs linking the library.' } }],
    interfaces: [{ id: 'idistance', component: 'distance', methods: [{ ...STATED, effect: 'none' }] }],
  } as unknown as FixtureTree;
}

function materialize(dir: string, id: string, tree: FixtureTree, extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  materializeFixtureProject(dir, tree);
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id, name: id, targets: [], rules: BASE_FIXTURE_RULES,
    extensions: { packs: [], useGlobalPacks: false }, ...extra, createdAt: TS, updatedAt: TS,
  }, { noRefs: true, lineWidth: 200 }));
}

/** The shop's findings; geo is on disk and pinned only when `readable`. */
function judge(o: Shop = {}, readable = false): ValidationIssue[] {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-unread-')));
  roots.push(root);
  const dir = path.join(root, 'shop');
  if (readable) materialize(path.join(root, 'geo'), 'geo', geo());
  materialize(dir, 'shop', shop(o), { externals: { geo: { source: o.geo ?? '../geo' } } });
  setProjectRoot(dir);
  invalidateSpecCache();
  if (readable) {
    pinExternals();
    setProjectRoot(dir);
    invalidateSpecCache();
  }
  return validateProject({}).issues;
}

const of = (issues: ValidationIssue[], ...codes: string[]): ValidationIssue[] => issues.filter((i) => codes.includes(i.code));
/** What the hole in the design was read as. */
const JUDGED = ['SIGNATURE_SOURCE_UNRESOLVED', 'IMPLEMENTS_MISMATCH', 'IMPLEMENTS_CONFLICT'];
const said = (issues: ValidationIssue[]): string => issues.map((i) => `${i.code} @${i.specId}: ${i.message}`).join('\n');

describe('a signature source in a project this run could not read is not judged', () => {
  it('a sibling that is not checked out here: the unread project is said, and nothing else', () => {
    const issues = judge();
    expect(of(issues, ...JUDGED), said(of(issues, ...JUDGED))).toEqual([]);
    expect(of(issues, 'EXTERNAL_CHECK_UNAVAILABLE').length, said(issues)).toBeGreaterThan(0);
  });

  it('a git external that was never pinned', () => {
    const issues = judge({ geo: 'git@github.com:acme/geo.git' });
    expect(of(issues, ...JUDGED), said(of(issues, ...JUDGED))).toEqual([]);
    expect(of(issues, 'EXTERNAL_UNPINNED').length, said(issues)).toBeGreaterThan(0);
  });

  it('a source naming a signature type, not a method', () => {
    const issues = judge({ own: { ...SOURCED, signatureFrom: 'geo::measuring' } });
    expect(of(issues, ...JUDGED), said(of(issues, ...JUDGED))).toEqual([]);
  });

  it('the abstraction\'s side takes it: the implementer\'s own signature is not compared with nothing', () => {
    const issues = judge({ abstraction: SOURCED, own: STATED });
    expect(of(issues, ...JUDGED), said(of(issues, ...JUDGED))).toEqual([]);
  });

  it('two abstractions asking one method: an unread one conflicts with nothing', () => {
    const issues = judge({ abstraction: SOURCED, second: STATED, own: STATED });
    expect(of(issues, ...JUDGED), said(of(issues, ...JUDGED))).toEqual([]);
  });
});

describe('what no source carries is still compared', () => {
  it('a deadline policy that differs', () => {
    const issues = of(judge({ own: { ...SOURCED, deadline: { policy: 'required' } } }), ...JUDGED);
    expect(issues.map((i) => i.code), said(issues)).toEqual(['IMPLEMENTS_MISMATCH']);
    expect(issues[0].message).toContain('deadline none on the abstraction, required here');
  });

  it('scopes that differ, the unread signature named by its source', () => {
    const issues = of(judge({ abstraction: { ...SOURCED, scopes: ['maps:read'] }, own: STATED }), ...JUDGED);
    expect(issues.map((i) => i.code), said(issues)).toEqual(['IMPLEMENTS_MISMATCH']);
    expect(issues[0].message).toContain('scopes [maps:read] on the abstraction and [] here');
    expect(issues[0].message).toContain('"geo::distance.measure"');
    expect(issues[0].message).not.toContain('unknown');
  });

  it('two abstractions whose effects differ', () => {
    const issues = of(judge({ abstraction: { ...SOURCED, effect: 'read' }, second: { ...STATED, effect: 'write' }, own: { ...STATED, effect: 'write' } }), 'IMPLEMENTS_CONFLICT');
    expect(issues.length, said(issues)).toBe(1);
    expect(issues[0].message).toContain('(effect)');
  });

  it('a method the implementer does not declare at all', () => {
    const issues = of(judge({ abstraction: SOURCED, own: { ...STATED, name: 'estimate' } }), ...JUDGED);
    expect(issues.map((i) => i.code), said(issues)).toEqual(['IMPLEMENTS_MISMATCH']);
    expect(issues[0].message).toContain('it does not declare');
  });
});

describe('a project this run did read is judged as before', () => {
  it('a source it exports resolves', () => {
    const issues = of(judge({}, true), ...JUDGED);
    expect(issues, said(issues)).toEqual([]);
  });

  it('a method it does not export is unresolved', () => {
    const issues = of(judge({ own: { ...SOURCED, signatureFrom: 'geo::distance.estimate' } }, true), 'SIGNATURE_SOURCE_UNRESOLVED');
    expect(issues.length, said(issues)).toBe(1);
    expect(issues[0].specId).toBe('igeo_distance');
  });

  it('a source inside this project that names nothing is unresolved', () => {
    const issues = of(judge({ own: { ...SOURCED, signatureFrom: 'distance_source.estimate' } }), 'SIGNATURE_SOURCE_UNRESOLVED');
    expect(issues.length, said(issues)).toBe(1);
  });
});
