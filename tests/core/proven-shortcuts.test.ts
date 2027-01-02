import { describe, it, expect } from 'vitest';
import { runRuleFixture, defineRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { lintAllowConditionProblems, lintAllowLapsedMeasures } from '../../src/core/rules/types.js';

// Proven shortcuts: a lint.allow's `while` names the measures its code declares
// (EXTERNAL_ON_LOGIC_COMPONENT: reachers, callSites), covers the finding while
// each value is within its limit, and lapses the day one is not.

const WHY = 'The replenishment planner is the only caller of the stock sqlite file and uses it in a few calls.';

/** Two orchestrators and a sqlite catalogue entry; `second` makes a second component reach sqlite. */
function tree(opts: { allow: unknown; code?: string | null; second?: boolean }): FixtureTree {
  const code = opts.code === undefined
    ? [
      "import Database from 'better-sqlite3';",
      '',
      'export function planReorders(path: string): number {',
      "  new Database(path).exec('begin');",
      "  const rows = new Database(path).prepare('select 1').all();",
      "  new Database(path).exec('commit');",
      '  return rows.length;',
      '}',
      '',
    ].join('\n')
    : opts.code;
  const components = [
    { id: 'replenishment-planner', componentType: 'Orchestrator', subsystem: 'inventory', description: 'Plans nightly stock reorders from the stock file.' },
    ...(opts.second ? [{ id: 'audit-exporter', componentType: 'Orchestrator', subsystem: 'inventory', description: 'Exports the stock file for the auditors.' }] : []),
  ];
  const interfaces = [
    { id: 'ireplenishment_planner', component: 'replenishment-planner', methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }] },
    ...(opts.second ? [{ id: 'iaudit_exporter', component: 'audit-exporter', methods: [{ name: 'exportStock', description: 'Export the stock file.' }] }] : []),
  ];
  const implementations = [
    {
      id: 'replenishment_planner_impl',
      contract: 'ireplenishment_planner',
      reaches: ['sqlite'],
      sourcePath: 'src/inventory/replenishment.ts',
      lint: { allow: [opts.allow] },
      methods: [{ name: 'planReorders', narrative: [{ stepNumber: 1, type: 'local', description: 'Compute the reorder quantities from the stock file.' }] }],
    },
    ...(opts.second
      ? [{
        id: 'audit_exporter_impl',
        contract: 'iaudit_exporter',
        reaches: ['sqlite'],
        methods: [{ name: 'exportStock', narrative: [{ stepNumber: 1, type: 'local', description: 'Write the stock file rows to the audit export.' }] }],
      }]
      : []),
  ];
  return {
    system: { name: 'MediBook', vision: 'Clinic appointment booking platform covering scheduling, inventory, and partner integrations.' },
    subsystems: [{ id: 'inventory', description: 'Medical supply stock tracking for the clinic.' }],
    components,
    interfaces,
    implementations,
    files: {
      '.wai/catalogue/sqlite.yaml': 'id: sqlite\nname: sqlite\nkind: library\n',
      ...(code === null ? {} : { 'src/inventory/replenishment.ts': code }),
    },
  } as FixtureTree;
}

function issuesOf(t: FixtureTree, code = 'EXTERNAL_ON_LOGIC_COMPONENT') {
  const run = runRuleFixture(defineRuleFixture({ code, expectFire: true, scenario: 'Proven-shortcut allow judged against measured values on the replenishment planner.', tree: t }));
  return run.issues;
}
const codes = (issues: { code: string }[], code: string) => issues.filter((i) => i.code === code);

describe('proven shortcuts: the allow condition holds', () => {
  it('is silent while the component is the only reacher and its calls are within the limit', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 4 } } }));
    expect(codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT')).toEqual([]);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')).toEqual([]);
  });

  it('holds when callSites cannot be measured (no code written yet)', () => {
    const issues = issuesOf(tree({ code: null, allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 0 } } }));
    expect(codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT')).toEqual([]);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('a plain allow with no condition covers it as it always did', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY } }));
    expect(codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT')).toEqual([]);
  });

  it('names the proven shortcut and what it measured when nothing covers the finding', () => {
    const issues = issuesOf(tree({ allow: { code: 'UNUSED_COMPONENT', reason: WHY } }));
    const fired = codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT');
    expect(fired).toHaveLength(1);
    expect(fired[0]!.message).toContain('proven shortcut');
    expect(fired[0]!.message).toContain('measured now: reachers 1, callSites 2');
  });
});

describe('proven shortcuts: the allow lapses', () => {
  it('lapses when a second component reaches the system, naming reachers 2 above the limit 1', () => {
    const issues = issuesOf(tree({ second: true, allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 4 } } }));
    const fired = codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT').filter((i) => i.specId === 'replenishment_planner_impl');
    expect(fired).toHaveLength(1);
    expect(fired[0]!.message).toContain(WHY);
    expect(fired[0]!.message).toMatch(/reachers is 2, above the allow's limit of 1/);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('lapses when the calls overrun the limit, naming the value found', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 1 } } }));
    const fired = codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT');
    expect(fired).toHaveLength(1);
    expect(fired[0]!.message).toMatch(/callSites is \d+, above the allow's limit of 1/);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('counts a chained call once', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { callSites: 0 } } }));
    const fired = codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT');
    expect(fired).toHaveLength(1);
    // exec, prepare: the trailing .all() sits on a call result and is part of the chain.
    expect(fired[0]!.message).toMatch(/callSites is 2,/);
  });
});

describe('proven shortcuts: LINT_ALLOW_CONDITION_INVALID', () => {
  it('names a code that declares no measures, and covers nothing', () => {
    const issues = issuesOf(tree({ allow: { code: 'UNUSED_COMPONENT', reason: WHY, while: { reachers: 1 } } }));
    const invalid = codes(issues, 'LINT_ALLOW_CONDITION_INVALID');
    expect(invalid).toHaveLength(1);
    expect(invalid[0]!.severity).toBe('warning');
    expect(invalid[0]!.message).toContain('declares no measures');
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('names a measure the code does not declare, and covers nothing', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { fanOut: 2 } } }));
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')).toHaveLength(1);
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')[0]!.message).toContain('"fanOut" is not a measure');
    expect(codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT').length).toBeGreaterThan(0);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('names a limit past the cap, and the finding still fires', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { callSites: 50 } } }));
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')).toHaveLength(1);
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')[0]!.message).toContain('outside 0 to 8');
    expect(codes(issues, 'EXTERNAL_ON_LOGIC_COMPONENT').length).toBeGreaterThan(0);
    expect(codes(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('names a negative limit', () => {
    const issues = issuesOf(tree({ allow: { code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { callSites: -1 } } }));
    expect(codes(issues, 'LINT_ALLOW_CONDITION_INVALID')).toHaveLength(1);
  });
});

describe('proven shortcuts: the pure judgments', () => {
  const measures = [{ name: 'reachers', summary: 's', cap: 1 }, { name: 'callSites', summary: 's', cap: 8 }];
  it('accepts limits from zero to the cap', () => {
    expect(lintAllowConditionProblems({ while: { reachers: 0, callSites: 8 } }, measures)).toEqual([]);
  });
  it('refuses a code that declares none', () => {
    expect(lintAllowConditionProblems({ while: { reachers: 1 } }, undefined)).toHaveLength(1);
  });
  it('a measure the finding does not carry holds', () => {
    expect(lintAllowLapsedMeasures({ while: { reachers: 1, callSites: 4 } }, { reachers: 1 })).toEqual([]);
    expect(lintAllowLapsedMeasures({ while: { reachers: 1 } }, { reachers: 2 })).toEqual([{ name: 'reachers', limit: 1, value: 2 }]);
  });
});
