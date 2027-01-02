import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// ---------------------------------------------------------------------------
// A code several rules register (NARRATIVE_SEMANTIC_UNBACKED: the narrative
// target references, the surface reference backing and the dispatch step
// routing) is judged only from narratives when ANY of its catalogue entries
// says so — never by whichever entry registered first. The catalogue's order
// is reversed here to prove the verdict does not depend on it.
// ---------------------------------------------------------------------------

const order = vi.hoisted(() => ({ reversed: false }));

vi.mock('../../src/core/rules/repository.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/core/rules/repository.js')>();
  return {
    ...original,
    knownIssueCodes: () => (order.reversed ? [...original.knownIssueCodes()].reverse() : original.knownIssueCodes()),
  };
});

const { validateProject } = await import('../../src/core/validation.js');
const { invalidateSpecCache } = await import('../../src/core/specs.js');
const { judgedFromNarratives } = await import('../../src/core/rules/integrity/lint-allows.js');
const { knownIssueCodes, registerBuiltinRules } = await import('../../src/core/rules/repository.js');

const stamp = "createdAt: '2026-07-18T10:00:00Z'\nupdatedAt: '2026-07-18T10:00:00Z'";
const dirs: string[] = [];

afterEach(() => {
  order.reversed = false;
  invalidateSpecCache();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  }
});

/** One Orchestrator with a contract and an implementation without narrative steps; the component allows the code. */
function engineAllowing(code: string): void {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-judged-order-'));
  dirs.push(root);
  const specs = path.join(root, '.wai', 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations']) fs.mkdirSync(path.join(specs, d), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'judged-order' }));
  fs.writeFileSync(path.join(specs, '.index.yaml'), `schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\n${stamp}\n`);
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const write = (kind: string, id: string, body: string): void =>
    fs.writeFileSync(path.join(specs, `${kind}s`, `${id}.yaml`), `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\n${body}\n${stamp}\n`);
  write('subsystem', 'sub', 'description: d\nparentSystem: TestSystem');
  write('component', 'engine', `description: the engine\nsubsystem: sub\ncomponentType: Orchestrator\nlint:\n  allow:\n    - code: ${code}\n      reason: a guarantee kept on purpose until the narratives say more`);
  write('interface', 'iengine', [
    'description: contract',
    'component: engine',
    'methods:',
    '  - name: runFlow',
    '    description: runFlow does its one thing, carefully and observably',
    '    signature: "runFlow(): void"',
    '    returns: "void"',
  ].join('\n'));
  write('implementation', 'engine_impl', 'description: impl\ncontract: iengine\nmethods:\n  - name: runFlow\n    narrative: []');
}

const allowFindings = () => validateProject().issues.filter((i) => (i.code === 'UNJUDGED_LINT_ALLOW' || i.code === 'UNUSED_LINT_ALLOW') && i.specId === 'engine');

describe('a code registered by several rules is judged from narratives when any entry says so', () => {
  it('NARRATIVE_SEMANTIC_UNBACKED is registered more than once, every entry judged from narratives', () => {
    registerBuiltinRules();
    const entries = knownIssueCodes().filter((rc) => rc.code === 'NARRATIVE_SEMANTIC_UNBACKED');
    expect(entries.length).toBeGreaterThan(1);
    expect(entries.every((rc) => rc.judgedFromNarratives === true)).toBe(true);
  });

  it('judgedFromNarratives answers the same whichever entry comes first', () => {
    const flagged = { code: 'SHARED_CODE', defaultSeverity: 'warning' as const, judgedFromNarratives: true, summary: 'flagged' };
    const plain = { code: 'SHARED_CODE', defaultSeverity: 'warning' as const, summary: 'plain' };
    expect(judgedFromNarratives([plain, flagged], 'SHARED_CODE')).toBe(true);
    expect(judgedFromNarratives([flagged, plain], 'SHARED_CODE')).toBe(true);
    expect(judgedFromNarratives([plain], 'SHARED_CODE')).toBe(false);
  });

  for (const reversed of [false, true]) {
    it(`an allow of NARRATIVE_SEMANTIC_UNBACKED on a component without narratives is unjudged (catalogue ${reversed ? 'reversed' : 'as registered'})`, () => {
      order.reversed = reversed;
      engineAllowing('NARRATIVE_SEMANTIC_UNBACKED');
      const found = allowFindings();
      expect(found.map((f) => f.code)).toEqual(['UNJUDGED_LINT_ALLOW']);
      expect(found[0]!.message).toMatch(/judged only from implementation narratives/);
    });
  }
});
