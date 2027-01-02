import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { RulesConfigSchema } from '../../src/models/project.js';

// ---------------------------------------------------------------------------
// An allow whose code the run could not judge at its site is UNJUDGED_LINT_ALLOW
// (a notice to keep), not UNUSED_LINT_ALLOW: the depth gate skips the code at
// the spec's effective design depth, or the code is judged only from
// narratives (rule_code.judgedFromNarratives) and the allow's component has no
// implementation with narrative steps. The narratives condition applies only to
// an allow on a component, a contract or an implementation.
// ---------------------------------------------------------------------------

const stamp = "createdAt: '2026-07-18T10:00:00Z'\nupdatedAt: '2026-07-18T10:00:00Z'";
const dirs: string[] = [];

afterEach(() => {
  invalidateSpecCache();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  }
});

function project(): { write: (kind: string, id: string, body: string) => void } {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-unjudged-'));
  dirs.push(root);
  const specs = path.join(root, '.wai', 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) fs.mkdirSync(path.join(specs, d), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'unjudged' }));
  fs.writeFileSync(path.join(specs, '.index.yaml'), `schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\n${stamp}\n`);
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  return {
    write: (kind, id, body) => fs.writeFileSync(path.join(specs, `${kind}s`, `${id}.yaml`), `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\n${body}\n${stamp}\n`),
  };
}

const allow = (code: string, at?: string) =>
  `lint:\n  allow:\n    - code: ${code}\n${at ? `      at: ${at}\n` : ''}      reason: a decision taken when the design went deeper`;

/** A subsystem with one Orchestrator and its contract; the caller adds allows and an implementation. */
function engine(p: ReturnType<typeof project>, opts: { componentLint?: string; contractLint?: string; subsystemLint?: string } = {}): void {
  p.write('subsystem', 'sub', `description: d\nparentSystem: TestSystem\n${opts.subsystemLint ?? ''}`);
  p.write('component', 'engine', `description: the engine\nsubsystem: sub\ncomponentType: Orchestrator\n${opts.componentLint ?? ''}`);
  p.write('interface', 'iengine', [
    'description: contract',
    'component: engine',
    'methods:',
    '  - name: runFlow',
    '    description: runFlow does its one thing, carefully and observably',
    '    signature: "runFlow(): void"',
    '    returns: "void"',
    opts.contractLint ?? '',
  ].join('\n'));
}

const findings = (rules?: Record<string, unknown>) => {
  const res = validateProject(rules ? { rules: RulesConfigSchema.parse(rules) } : undefined);
  return res.issues.filter((i) => i.code === 'UNJUDGED_LINT_ALLOW' || i.code === 'UNUSED_LINT_ALLOW');
};

describe('allows the depth gate keeps from being judged', () => {
  it('at depth interfaces, an allow of UNUSED_COMPONENT and of UNUSED_METHOD is unjudged, a notice', () => {
    const p = project();
    engine(p, { componentLint: allow('UNUSED_COMPONENT'), contractLint: allow('UNUSED_METHOD', 'runFlow') });
    const found = findings({ designDepth: 'interfaces' });
    expect(found.map((f) => `${f.code}:${f.specId}`).sort()).toEqual(['UNJUDGED_LINT_ALLOW:engine', 'UNJUDGED_LINT_ALLOW:iengine']);
    expect(found.every((f) => f.severity === 'notice')).toBe(true);
    expect(found[0]!.message).toMatch(/depth implementations/);
    expect(found[0]!.message).toMatch(/never remove it/);
  });

  it('at depth implementations the same allows are judged (and cover the findings they name)', () => {
    const p = project();
    engine(p, { componentLint: allow('UNUSED_COMPONENT') });
    expect(findings()).toEqual([]);
  });
});

describe('allows of codes judged only from narratives', () => {
  it('on a component with no narratives, REMOVABLE_FORWARDER and INCOHESIVE_METHODS allows are unjudged', () => {
    const p = project();
    engine(p, { componentLint: `lint:\n  allow:\n    - code: REMOVABLE_FORWARDER\n      reason: a deliberate hop kept for the seam\n    - code: INCOHESIVE_METHODS\n      reason: two halves kept together on purpose` });
    const found = findings({ designDepth: 'interfaces' });
    expect(found.map((f) => f.code)).toEqual(['UNJUDGED_LINT_ALLOW', 'UNJUDGED_LINT_ALLOW']);
    expect(found[0]!.message).toMatch(/judged only from implementation narratives/);
  });

  it('on a contract and an implementation whose component has no narrative steps, too', () => {
    const p = project();
    engine(p, { contractLint: allow('FACADE_FORWARDING') });
    p.write('implementation', 'engine_impl', `description: impl\ncontract: iengine\nmethods:\n  - name: runFlow\n    narrative: []\n${allow('REMOVABLE_FORWARDER')}`);
    const found = findings();
    expect(found.filter((f) => f.specId === 'iengine' || f.specId === 'engine_impl').map((f) => f.code)).toEqual(['UNJUDGED_LINT_ALLOW', 'UNJUDGED_LINT_ALLOW']);
  });

  it('once the component has narratives, a stale allow of such a code is unused again', () => {
    const p = project();
    engine(p, { componentLint: allow('REMOVABLE_FORWARDER') });
    p.write('implementation', 'engine_impl', [
      'description: impl',
      'contract: iengine',
      'methods:',
      '  - name: runFlow',
      '    narrative:',
      '      - { stepNumber: 1, description: Work it out, type: local }',
      '      - { stepNumber: 2, description: Done, type: return, outcome: done }',
    ].join('\n'));
    const found = findings().filter((f) => f.specId === 'engine');
    expect(found.map((f) => f.code)).toEqual(['UNUSED_LINT_ALLOW']);
  });

  it('on a subsystem or a type spec the narratives condition never applies: the allow is unused', () => {
    const p = project();
    engine(p, { subsystemLint: allow('REMOVABLE_FORWARDER') });
    p.write('type', 'thing', `kind: value-object\nsubsystem: sub\ndescription: a thing\nfields: []\n${allow('INCOHESIVE_METHODS')}`);
    const found = findings({ designDepth: 'interfaces' }).filter((f) => f.specId === 'sub' || f.specId === 'thing');
    expect(found.map((f) => `${f.code}:${f.specId}`).sort()).toEqual(['UNUSED_LINT_ALLOW:sub', 'UNUSED_LINT_ALLOW:thing']);
  });
});
