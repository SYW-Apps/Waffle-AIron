import { describe, it, expect } from 'vitest';
import { lintAllowsRule } from '../../src/core/rules/integrity/lint-allows.js';
import { recodedCodes } from '../../src/commands/rules.js';

// The allow audit's recode and unjudged branches, over a minimal context.

type Found = { severity: string; code: string; message: string };

function run(opts: {
  allows: { code: string; at?: string; reason?: string }[];
  fired: Record<string, string[]>;
  ruleCodes: unknown[];
}): Found[] {
  const out: Found[] = [];
  const known = new Set<string>(['TYPE_EXPRESSION_INVALID', 'TYPE_FORM_UNSUPPORTED', 'TYPE_NOT_NEUTRAL', 'TYPE_POSITION_INVALID']);
  const ctx: any = {
    lintAllows: opts.allows.map((a) => ({ specId: 's', code: a.code, at: a.at, reason: a.reason ?? 'a long standing reason', used: false })),
    knownIssueCodes: known,
    retiredIssueCodes: new Set<string>(),
    ruleCodes: opts.ruleCodes,
    componentMap: new Map(),
    interfaceMap: new Map(),
    implementations: [],
    interfacesByComponent: new Map(),
    implementationsByContract: new Map(),
    depthUnjudged: () => null,
    severityOf: () => 'warning',
    sitesReported: (specId: string, code: string) => {
      const sites = specId === 's' ? opts.fired[code] ?? [] : [];
      return { sites, unsited: false, errored: false };
    },
    addIssue: (severity: string, code: string, message: string) => { out.push({ severity, code, message }); },
  };
  lintAllowsRule.check(ctx);
  return out;
}

const catalogue = [
  { code: 'TYPE_EXPRESSION_INVALID', defaultSeverity: 'warning', summary: '' },
  { code: 'TYPE_FORM_UNSUPPORTED', defaultSeverity: 'warning', summary: '', recodedFrom: [{ code: 'TYPE_EXPRESSION_INVALID', since: '7.0.0' }] },
  { code: 'TYPE_NOT_NEUTRAL', defaultSeverity: 'warning', summary: '', unjudgedBy: ['TYPE_EXPRESSION_INVALID', 'TYPE_POSITION_INVALID', 'TYPE_FORM_UNSUPPORTED'] },
  { code: 'TYPE_POSITION_INVALID', defaultSeverity: 'warning', summary: '' },
];

describe('lint-allows: unjudged allows', () => {
  it('reports UNJUDGED_LINT_ALLOW, a notice, instruction first, and no UNUSED_LINT_ALLOW', () => {
    const found = run({ allows: [{ code: 'TYPE_NOT_NEUTRAL', at: 'p.x' }], fired: { TYPE_EXPRESSION_INVALID: ['p.x'] }, ruleCodes: catalogue });
    expect(found).toHaveLength(1);
    expect(found[0]!.code).toBe('UNJUDGED_LINT_ALLOW');
    expect(found[0]!.severity).toBe('notice');
    expect(found[0]!.message).toMatch(/^Keep the allow of "TYPE_NOT_NEUTRAL" at "p\.x"/);
    expect(found[0]!.message).toContain('never remove it');
    expect(found[0]!.message.indexOf('Keep the allow')).toBeLessThan(found[0]!.message.indexOf('Its reason'));
  });

  it('is unused when the blocking code fires at another site', () => {
    const found = run({ allows: [{ code: 'TYPE_NOT_NEUTRAL', at: 'p.x' }], fired: { TYPE_EXPRESSION_INVALID: ['p.y'] }, ruleCodes: catalogue });
    expect(found.map((f) => f.code)).toEqual(['UNUSED_LINT_ALLOW']);
  });
});

describe('lint-allows: recoded allows', () => {
  it('advises the retarget to the declared new code, instruction first', () => {
    const found = run({ allows: [{ code: 'TYPE_EXPRESSION_INVALID', at: 'p.x' }], fired: { TYPE_FORM_UNSUPPORTED: ['p.x'] }, ruleCodes: catalogue });
    expect(found.map((f) => f.code)).toEqual(['UNUSED_LINT_ALLOW']);
    expect(found[0]!.message).toContain('retarget the allow to TYPE_FORM_UNSUPPORTED at the same site, keeping its reason');
    expect(found[0]!.message).toContain('`wairon doctor --fix` retargets it (TYPE_EXPRESSION_INVALID was recoded to TYPE_FORM_UNSUPPORTED in wairon 7.0.0)');
  });

  it('never pairs two codes that merely fire at one site', () => {
    const found = run({ allows: [{ code: 'TYPE_POSITION_INVALID', at: 'p.x' }], fired: { TYPE_FORM_UNSUPPORTED: ['p.x'] }, ruleCodes: catalogue });
    expect(found[0]!.message).toContain('no such finding fired this run');
    expect(found[0]!.message).not.toContain('recoded');
  });
});

describe('lint-allows: the instruction leads', () => {
  it('leads with the retarget instruction, then the sites, for an allow naming another site', () => {
    const [f] = run({ allows: [{ code: 'TYPE_POSITION_INVALID', at: 'p.x' }], fired: { TYPE_POSITION_INVALID: ['p.y', 'p.z'] }, ruleCodes: catalogue });
    expect(f!.message).toContain('but that code fired elsewhere — retarget the allow');
    expect(f!.message.indexOf('retarget')).toBeLessThan(f!.message.indexOf('"p.y"'));
  });

  it('leads with giving an `at`, then the sites, for an allow naming none', () => {
    const [f] = run({ allows: [{ code: 'TYPE_POSITION_INVALID' }], fired: { TYPE_POSITION_INVALID: ['p.y'] }, ruleCodes: catalogue });
    expect(f!.message.indexOf('give this allow an `at`')).toBeLessThan(f!.message.indexOf('"p.y"'));
  });
});

describe('the rule catalogue', () => {
  it('exposes the declared recodes to the doctor', () => {
    const codes = recodedCodes();
    expect(codes.every((c) => (c.recodedFrom?.length ?? 0) > 0)).toBe(true);
    expect(codes.find((c) => c.code === 'TYPE_FORM_UNSUPPORTED')?.recodedFrom).toEqual([{ code: 'TYPE_EXPRESSION_INVALID', since: '7.0.0' }]);
  });
});

describe('lint-allows: a recoded code no rule emits any more', () => {
  it('pairs an allow naming no site with the new code reported with none, never calling it unknown', () => {
    const out: Found[] = [];
    const ctx: any = {
      lintAllows: [{ specId: 's', code: 'TECH_LEAKAGE', reason: 'a long standing reason', used: false }],
      knownIssueCodes: new Set(['EXTERNAL_LEAKAGE']),
      retiredIssueCodes: new Set<string>(),
      ruleCodes: [{ code: 'EXTERNAL_LEAKAGE', defaultSeverity: 'warning', summary: '', recodedFrom: [{ code: 'TECH_LEAKAGE', since: '7.0.0' }] }],
      componentMap: new Map(),
      interfaceMap: new Map(),
      implementations: [],
      interfacesByComponent: new Map(),
      implementationsByContract: new Map(),
      depthUnjudged: () => null,
      severityOf: () => 'warning',
      sitesReported: (specId: string, code: string) => ({ sites: [], unsited: specId === 's' && code === 'EXTERNAL_LEAKAGE', errored: false }),
      addIssue: (severity: string, code: string, message: string) => { out.push({ severity, code, message }); },
    };
    lintAllowsRule.check(ctx);
    expect(out.map((f) => f.code)).toEqual(['UNUSED_LINT_ALLOW']);
    expect(out[0]!.message).toContain('retarget the allow to EXTERNAL_LEAKAGE, keeping its reason');
    expect(out[0]!.message).not.toContain('at the same site');
  });
});
