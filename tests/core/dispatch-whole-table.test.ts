import { afterEach, describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ownReachModel } from '../../src/core/spec-validator.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { defineRuleFixture, materializeFixtureProject, runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { stepEdges } from '../../src/core/rules/narrative-graph-projector.js';
import { dispatchBindingsOf } from '../../src/models/specs.js';
import type { RuleContext } from '../../src/core/rules/types.js';

// ---------------------------------------------------------------------------
// A dispatch step names a capability routed through a Portal's table. A NAMED
// capability declares, reaches and is judged against ONLY its own binding; the
// capability "*" routes the matched verb through the WHOLE table.
// ---------------------------------------------------------------------------

const method = (name: string, description: string) => ({
  name, description, signature: `${name}(x: string): void`, returns: 'void', params: [{ name: 'x', type: 'string' }], effect: 'none',
});

/**
 * A dispatch Portal "gate" whose table binds two capabilities to two workers.
 * Its `route` method dispatches through its OWN table, and its code calls both
 * workers.
 */
function gateTree(capability: string, extra: { table?: boolean } = {}): FixtureTree {
  const table = extra.table === false ? [] : [
    { capability: 'a', component: 'worker-a', method: 'run', description: 'Run the a work.' },
    { capability: 'b', component: 'worker-b', method: 'run', description: 'Run the b work.' },
  ];
  return {
    subsystems: [{ id: 'work', description: 'Routes work to its workers.' }],
    components: [
      {
        id: 'gate', subsystem: 'work', componentType: 'Portal', transport: 'InProcess', abi: 'typescript',
        description: 'Routes work by capability.', dependsOn: ['worker-a', 'worker-b'], dispatch: table,
        invokedBy: { kind: 'entry', caller: 'applications linking the work library' },
      },
      { id: 'worker-a', subsystem: 'work', componentType: 'Orchestrator', dependencyClass: 'pure', description: 'Does the a work.' },
      { id: 'worker-b', subsystem: 'work', componentType: 'Orchestrator', dependencyClass: 'pure', description: 'Does the b work.' },
    ],
    interfaces: [
      { id: 'igate', component: 'gate', methods: [method('route', 'Route one piece of work to its worker.')] },
      { id: 'iworker_a', component: 'worker-a', methods: [method('run', 'Do the a work.')] },
      { id: 'iworker_b', component: 'worker-b', methods: [method('run', 'Do the b work.')] },
    ],
    implementations: [
      {
        id: 'gate_impl', contract: 'igate', sourcePath: 'src/work/gate.ts',
        methods: [{
          name: 'route',
          narrative: [{ stepNumber: 1, type: 'dispatch', targetComponent: 'gate', capability, description: 'Route the work through the table.' }],
        }],
      },
      { id: 'worker_a_impl', contract: 'iworker_a', sourcePath: 'src/work/worker-a.ts', methods: [{ name: 'run', narrative: [], intent: 'Does the a work; it never fails.' }] },
      { id: 'worker_b_impl', contract: 'iworker_b', sourcePath: 'src/work/worker-b.ts', methods: [{ name: 'run', narrative: [], intent: 'Does the b work; it never fails.' }] },
    ],
    files: {
      'src/work/worker-a.ts': 'export function run(x: string): void {\n  void x;\n}\n',
      'src/work/worker-b.ts': 'export function run(x: string): void {\n  void x;\n}\n',
      'src/work/gate.ts': 'import { run as runA } from \'./worker-a.js\';\nimport { run as runB } from \'./worker-b.js\';\n\nexport function route(x: string): void {\n  runA(x);\n  runB(x);\n}\n',
    },
  };
}

const run = (code: string, tree: FixtureTree) => runRuleFixture(defineRuleFixture({
  code,
  expectFire: false,
  reason: 'Read directly by the assertions below.',
  scenario: 'A dispatch Portal routes work through its own table to two workers.',
  tree,
}));

describe('call conformance: what a dispatch step declares', () => {
  it('a named capability credits only its own binding: the other binding\'s call is UNNARRATED_CALL', () => {
    const { matching } = run('UNNARRATED_CALL', gateTree('a'));
    expect(matching).toHaveLength(1);
    expect(matching[0].message).toContain('worker-b.run');
    expect(matching[0].message).not.toContain('worker-a.run');
  });

  it('the message says the table can be declared in one step when every unnamed call is a binding of the method\'s own table', () => {
    const { matching } = run('UNNARRATED_CALL', gateTree('a'));
    expect(matching[0].message).toContain('capability: "*"');
    expect(matching[0].message).toContain('targetComponent: gate');
  });

  it('"*" credits every binding: nothing is unnarrated', () => {
    expect(run('UNNARRATED_CALL', gateTree('*')).matching).toEqual([]);
  });
});

describe('dispatch-step-routing: the capability "*"', () => {
  it('is never UNSERVED_CAPABILITY, whatever the table holds', () => {
    expect(run('UNSERVED_CAPABILITY', gateTree('*')).matching).toEqual([]);
    expect(run('UNSERVED_CAPABILITY', gateTree('*', { table: false })).matching).toEqual([]);
  });

  it('a named capability the table does not bind still is', () => {
    expect(run('UNSERVED_CAPABILITY', gateTree('c')).matching.length).toBeGreaterThan(0);
  });
});

describe('narrative graph: dispatch edges', () => {
  const portal = {
    id: 'gate', componentType: 'Portal',
    dispatch: [
      { capability: 'a', component: 'worker-a', method: 'run' },
      { capability: 'b', component: 'worker-b', method: 'run' },
    ],
  };
  const ctx = { componentMap: new Map([['gate', portal], ['worker-a', { id: 'worker-a' }], ['worker-b', { id: 'worker-b' }]]) } as unknown as RuleContext;
  const edgesOf = (capability: string) => stepEdges({ stepNumber: 1, type: 'dispatch', description: 'd', targetComponent: 'gate', capability } as never, ctx, true);

  it('a named capability reaches the Portal and only its own binding', () => {
    expect(edgesOf('a')).toEqual([{ compId: 'gate' }, { compId: 'worker-a', methodName: 'run' }]);
  });

  it('"*" reaches the Portal and every binding of the table', () => {
    expect(edgesOf('*')).toEqual([{ compId: 'gate' }, { compId: 'worker-a', methodName: 'run' }, { compId: 'worker-b', methodName: 'run' }]);
  });

  it('a capability the table does not bind gives only the Portal edge', () => {
    expect(edgesOf('c')).toEqual([{ compId: 'gate' }]);
  });

  it('dispatchBindingsOf: a missing table or capability gives none', () => {
    expect(dispatchBindingsOf(undefined, '*')).toEqual([]);
    expect(dispatchBindingsOf(portal.dispatch, undefined)).toEqual([]);
  });
});

describe('reach model: a dispatch step across subsystems', () => {
  const roots: string[] = [];
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    for (const dir of roots.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows locks */ }
    }
  });

  /** "front" dispatches through "gate" of subsystem "work" (the gate tree, its router moved there). */
  function crossTree(capability: string): FixtureTree {
    const tree = gateTree('a');
    tree.subsystems.push({ id: 'front', description: 'Takes requests and hands them to the work subsystem.' });
    tree.subsystems[0] = { ...tree.subsystems[0], publicInterfaces: [{ details: 'Work routing for siblings.', component: 'gate' }] } as never;
    tree.components.push({ id: 'front-orch', subsystem: 'front', componentType: 'Orchestrator', description: 'Hands requests to work.', dependsOn: ['gate'] });
    tree.interfaces.push({ id: 'ifront_orch', component: 'front-orch', methods: [method('handle', 'Hand one request to work.')] });
    tree.implementations.push({
      id: 'front_orch_impl', contract: 'ifront_orch', sourcePath: 'src/front/orch.ts',
      methods: [{ name: 'handle', narrative: [{ stepNumber: 1, type: 'dispatch', targetComponent: 'gate', capability, description: 'Route through the work table.' }] }],
    });
    tree.files!['src/front/orch.ts'] = ['export function handle(x: string): void {', '  void x;', '}', ''].join('\n');
    return tree;
  }

  function verbsReached(capability: string): string[] {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-dispatch-reach-')));
    roots.push(dir);
    materializeFixtureProject(dir, crossTree(capability));
    setProjectRoot(dir);
    invalidateSpecCache();
    return ownReachModel().calls.filter(c => c.fromComponent === 'front-orch').map(c => c.verb).sort();
  }

  it('a named capability reaches only its own binding', () => {
    expect(verbsReached('a')).toEqual(['capability:a']);
  });

  it('"*" reaches every binding of the table', () => {
    expect(verbsReached('*')).toEqual(['capability:a', 'capability:b']);
  });
});
