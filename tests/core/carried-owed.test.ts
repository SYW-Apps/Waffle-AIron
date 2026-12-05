import { describe, it, expect } from 'vitest';
import { runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { CarriedDebtKindSchema } from '../../src/models/project.js';

// The `owed` debt kind: a design deliberately ahead of its code carries
// UNREALIZED_METHOD and METHOD_SOURCE_PATH_MISSING under it. Carrying is the
// register's one mechanism; these tests pin that owed rides on it unchanged,
// including the entry that stops applying once the code is written.

const AHEAD_MODULE = ['export function applySurcharges(planTotal: number): number {', '  return planTotal * 1.21;', '}', ''].join('\n');
const REALIZED_MODULE = `${AHEAD_MODULE}\nexport function compileRatePlan(usage: number): number {\n  return usage;\n}\n`;

const owed = (findings: unknown[]) => [{ kind: 'owed', why: 'The rating engine is designed ahead of its code and is built next.', findings }];

function engine(opts: { file: string; carried?: unknown; methodSourcePath?: boolean }): FixtureTree {
  return {
    subsystems: [{ id: 'billing', description: 'Rating and invoicing for metered usage.' }],
    components: [{ id: 'rating-engine', componentType: 'Orchestrator', subsystem: 'billing', description: 'Compiles usage records into rated line items.' }],
    interfaces: [{ id: 'irating_engine', component: 'rating-engine', methods: [{ name: 'compileRatePlan', description: 'Compile the customer usage into a rated plan.' }] }],
    implementations: [{
      id: 'rating_engine_impl',
      contract: 'irating_engine',
      ...(opts.methodSourcePath === false ? {} : { sourcePath: 'src/billing/rating-engine.ts' }),
      methods: [{ name: 'compileRatePlan', narrative: [{ stepNumber: 1, type: 'local', description: 'Fold the usage records into rated line items.' }] }],
    }],
    ...(opts.carried ? { rules: { conformance: { carried: opts.carried } } } : {}),
    files: { 'src/billing/rating-engine.ts': opts.file },
  };
}

const codes = (tree: FixtureTree): string[] =>
  runRuleFixture({ code: 'NONE', expectFire: false, scenario: 'A probe tree whose findings the test reads directly.', tree }).issues.map((i) => i.code);

describe('the owed debt kind', () => {
  it('is a kind of the register', () => {
    expect(CarriedDebtKindSchema.options).toContain('owed');
  });

  it('fires UNREALIZED_METHOD when nothing carries it', () => {
    expect(codes(engine({ file: AHEAD_MODULE }))).toContain('UNREALIZED_METHOD');
  });

  it('carries UNREALIZED_METHOD under owed', () => {
    const found = codes(engine({ file: AHEAD_MODULE, carried: owed([{ code: 'UNREALIZED_METHOD', spec: 'rating_engine_impl', at: 'compileRatePlan' }]) }));
    expect(found).not.toContain('UNREALIZED_METHOD');
    expect(found).not.toContain('STALE_CARRIED_FINDING');
    expect(found).not.toContain('UNCARRYABLE_FINDING');
  });

  it('reports an owed entry as stopped applying once the code realizes the design', () => {
    const found = codes(engine({ file: REALIZED_MODULE, carried: owed([{ code: 'UNREALIZED_METHOD', spec: 'rating_engine_impl', at: 'compileRatePlan' }]) }));
    expect(found).not.toContain('UNREALIZED_METHOD');
    expect(found).toContain('STALE_CARRIED_FINDING');
  });

  it('carries METHOD_SOURCE_PATH_MISSING under owed, listing the unlinked methods', () => {
    const tree = engine({ file: AHEAD_MODULE, methodSourcePath: false });
    // Realization has begun through a method that names a file; the second method names none.
    tree.interfaces![0].methods = [
      { name: 'compileRatePlan', description: 'Compile the customer usage into a rated plan.' },
      { name: 'voidRatePlan', description: 'Void a compiled plan before it is invoiced.' },
    ];
    tree.implementations![0].methods = [
      { name: 'compileRatePlan', sourcePath: 'src/billing/rating-engine.ts', narrative: [{ stepNumber: 1, type: 'local', description: 'Fold the usage records into rated line items.' }] },
      { name: 'voidRatePlan', narrative: [{ stepNumber: 1, type: 'local', description: 'Mark the plan void before invoicing.' }] },
    ];
    expect(codes(tree)).toContain('METHOD_SOURCE_PATH_MISSING');
    tree.rules = { conformance: { carried: owed([{ code: 'METHOD_SOURCE_PATH_MISSING', spec: 'rating_engine_impl', at: 'irating_engine', covers: ['voidRatePlan'] }]) } };
    const found = codes(tree);
    expect(found).not.toContain('METHOD_SOURCE_PATH_MISSING');
    expect(found).not.toContain('STALE_CARRIED_FINDING');
  });
});
