import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject, type ValidationIssue } from '../../src/core/validation.js';
import { BASE_FIXTURE_RULES, materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// platform-calls judges a workflow only when the project has a clock port to
// point it at. That port is the project's OWN: the clock Adapter of a member is
// that member's code, reached through its public surface or not at all, so it
// neither switches the judging on here nor is named as the fix.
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

const CLOCK = (id: string) => ({
  component: { id, componentType: 'Adapter', variant: 'clock', description: 'Reads the current time.' },
  contract: { id: `i${id.replace(/-/g, '_')}`, component: id, methods: [{ name: 'now', description: 'The time now.', params: [], returns: 'datetime' }] },
});

/** Parcelworks: a route planner that stamps its routes with Date.now(). */
function parcelworks(o: { dependencyClass?: string; ownClock?: boolean }): FixtureTree {
  const clock = CLOCK('system-clock');
  return {
    system: { name: 'Parcelworks', vision: 'Ships parcels for web shops across the Benelux.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'routing', description: 'Delivery route planning.' }],
    components: [
      { id: 'route-planner', componentType: 'Orchestrator', description: 'Plans the delivery route of a parcel.', ...(o.dependencyClass ? { dependencyClass: o.dependencyClass } : {}) },
      ...(o.ownClock ? [clock.component] : []),
    ],
    interfaces: [
      { id: 'iroute_planner', component: 'route-planner', methods: [{ name: 'planRoute', description: 'Plan it.', params: [{ name: 'parcelId', type: 'string' }], returns: 'string' }] },
      ...(o.ownClock ? [clock.contract] : []),
    ],
    implementations: [{
      id: 'route_planner_impl', contract: 'iroute_planner', sourcePath: 'src/route-planner.ts',
      methods: [{ name: 'planRoute', narrative: [{ stepNumber: 1, type: 'local', description: 'Plan the route for the parcel from its depot.' }] }],
    }],
    files: { 'src/route-planner.ts': 'export function planRoute(parcelId: string): string {\n  return `${parcelId}@${Date.now()}`;\n}\n' },
  } as unknown as FixtureTree;
}

/** The depot planner Parcelworks holds as a member, with a clock port of its own. */
function depot(): FixtureTree {
  const clock = CLOCK('depot-clock');
  return {
    system: { name: 'Depot', vision: 'Plans the shifts of one parcel depot.', targetLanguage: 'TypeScript' },
    subsystems: [{ id: 'shifts', description: 'Who works when.' }],
    components: [clock.component],
    interfaces: [clock.contract],
  } as unknown as FixtureTree;
}

/** What the rule says of Parcelworks, holding the depot as a member. */
function platformCalls(o: { dependencyClass?: string; ownClock?: boolean }): ValidationIssue[] {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-own-clock-')));
  roots.push(root);
  const member = path.join(root, 'depot');
  fs.mkdirSync(member);
  const project = (dir: string, id: string, extra: Record<string, unknown> = {}): void => fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id, name: id, targets: [], rules: BASE_FIXTURE_RULES,
    extensions: { packs: [], useGlobalPacks: false }, ...extra, createdAt: TS, updatedAt: TS,
  }, { noRefs: true, lineWidth: 200 }));
  materializeFixtureProject(member, depot());
  project(member, 'depot');
  materializeFixtureProject(root, parcelworks(o));
  project(root, 'parcelworks', { members: { depot: 'depot' } });
  setProjectRoot(root);
  invalidateSpecCache();
  return validateProject({}).issues.filter((i) => i.code === 'PLATFORM_CALL_IN_LOGIC');
}

describe('platform-calls: only the project\'s own clock port counts', () => {
  it('a member\'s clock port does not get this project\'s workflows judged', () => {
    const issues = platformCalls({});
    expect(issues, JSON.stringify(issues)).toEqual([]);
  });

  it('a read Orchestrator is judged as ever, and the member\'s port is not named as its fix', () => {
    const issues = platformCalls({ dependencyClass: 'read' });
    expect(issues.map((i) => i.specId)).toEqual(['route_planner_impl']);
    expect(issues[0].message).toContain('depend on a clock port (an Adapter with variant clock)');
    expect(issues[0].message).not.toContain('depot-clock');
  });

  it('a clock port of its own switches the judging on, and is the one named', () => {
    const issues = platformCalls({ ownClock: true });
    expect(issues.map((i) => i.specId)).toEqual(['route_planner_impl']);
    expect(issues[0].message).toContain('depend on the clock port "system-clock"');
    expect(issues[0].message).not.toContain('depot-clock');
  });
});
