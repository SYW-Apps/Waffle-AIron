import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { buildCodeModel } from '../../src/core/source-analysis.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { buildCanvasModel } from '../../src/core/canvas.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// COLOCATION_OUTGROWN and what surrounds it: the statement-count fact, the
// brief's '## Shared source files' section and the canvas's `sharedWith`. The
// rule's fire/control pair lives in the rule matrix (conformance-colocation);
// these tests pin the shapes a pair cannot.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const tmp = (): string => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-colocation-')));
  roots.push(dir);
  return dir;
};

describe('functionStatements — the fact', () => {
  const impl = (sourcePath: string) => ({
    id: 'impl-x', name: 'x', description: 'd', contract: 'ix',
    sourcePath, methods: [], status: 'complete' as const,
    createdAt: '2026-07-18T10:00:00Z', updatedAt: '2026-07-18T10:00:00Z',
  });
  const factsOf = (source: string) => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.ts'), source);
    const file = buildCodeModel([impl('a.ts')], [], dir).files[0];
    expect(file.analysisGrade).toBe('exact');
    return file.functionStatements!;
  };

  it('counts every statement, nested blocks included, and an expression-bodied arrow as one', () => {
    const fs_ = factsOf([
      'export function nested(xs: number[]): number {',
      '  let total = 0;',
      '  for (const x of xs) {',
      '    if (x > 1) {',
      '      total += x;',
      '    } else {',
      '      total -= x;',
      '    }',
      '  }',
      '  return total;',
      '}',
      'export const arrow = (x: number): number => x + 1;',
      'export const empty = (): void => {};',
    ].join('\n'));
    // let, for, if, +=, -=, return
    expect(fs_.nested).toBe(6);
    expect(fs_.arrow).toBe(1);
    expect(fs_.empty).toBe(0);
  });

  it('records the maximum of same-named functions', () => {
    const fs_ = factsOf([
      'export class A { run(): number { return 1; } }',
      'export class B { run(): number { const a = 1; const b = 2; return a + b; } }',
    ].join('\n'));
    expect(fs_.run).toBe(3);
  });
});

// A shared file: each module is a component whose methods are written into one source file.
interface Mod { id: string; type?: string; owns?: string[]; methods: { name: string; body: string[] }[]; reexport?: boolean; unwritten?: boolean; extra?: string }
const FILE = 'src/scheduling/visit-planner.ts';

function tree(mods: Mod[]): FixtureTree {
  return {
    system: { name: 'MediBook', vision: 'Clinic appointment booking platform covering scheduling and patient records.' },
    subsystems: [{ id: 'scheduling', description: 'Appointment booking and slot management.' }],
    components: mods.map((m) => ({ id: m.id, componentType: m.type ?? 'Orchestrator', subsystem: 'scheduling', description: `The ${m.id}.`, ...(m.owns ? { owns: m.owns } : {}) })),
    interfaces: mods.map((m) => ({ id: `i${m.id.replace(/-/g, '_')}`, component: m.id, methods: m.methods.map((x) => ({ name: x.name, description: `Does ${x.name}.` })) })),
    implementations: mods.map((m) => ({
      id: `${m.id.replace(/-/g, '_')}_impl`,
      contract: `i${m.id.replace(/-/g, '_')}`,
      sourcePath: m.reexport ? 'src/scheduling/index.ts' : FILE,
      methods: m.methods.map((x) => ({ name: x.name, narrative: [{ stepNumber: 1, type: 'local', description: `Run ${x.name}.` }] })),
    })),
    files: {
      [FILE]: [
        ...mods.filter((m) => !m.reexport && !m.unwritten).flatMap((m) => m.methods.map((x) => [`export function ${x.name}(a: number, b: number): number {`, ...x.body.map((l) => `  ${l}`), '}'].join('\n'))),
        ...mods.flatMap((m) => (m.extra ? [m.extra] : [])),
      ].join('\n\n') + '\n',
      'src/scheduling/index.ts': mods.filter((m) => m.reexport).map((m) => `export { ${m.methods.map((x) => x.name).join(', ')} } from './visit-planner.js';`).join('\n') + '\n',
    },
  };
}

function colocation(mods: Mod[]) {
  const dir = tmp();
  materializeFixtureProject(dir, tree(mods));
  setProjectRoot(dir);
  invalidateSpecCache();
  return validateProject().issues.filter((i) => i.code === 'COLOCATION_OUTGROWN');
}

const lines = (n: number): string[] => [...Array.from({ length: n - 1 }, (_, i) => `const v${i} = a + ${i};`), 'return a + b;'];
/** A body of complexity 7 in a single statement. */
const BRANCHY = ['return (a < 1 && b < 1) || (a < 2 && b < 2) || (a < 3 && b < 3) ? 1 : 0;'];

const HOST: Mod = { id: 'visit-planner', methods: [{ name: 'planVisit', body: lines(8) }] };

describe('COLOCATION_OUTGROWN', () => {
  it('stays silent for a tiny guest', () => {
    expect(colocation([HOST, { id: 'slot-scorer', methods: [{ name: 'scoreSlot', body: ['return a - b;'] }] }])).toHaveLength(0);
  });

  it('fires, once and as a notice, for a guest with one method of complexity 6 or more', () => {
    const found = colocation([HOST, { id: 'slot-scorer', methods: [{ name: 'scoreSlot', body: BRANCHY }] }]);
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('notice');
    expect(found[0].specId).toBe('slot_scorer_impl');
    expect(found[0].message).toContain('scoreSlot (complexity 7 against 5, 1 statements against 15)');
    expect(found[0].message).toContain('"visit-planner" holds most of it');
  });

  it('fires for a guest method over 15 statements', () => {
    const found = colocation([{ ...HOST, methods: [{ name: 'planVisit', body: lines(30) }] }, { id: 'slot-scorer', methods: [{ name: 'scoreSlot', body: lines(16) }] }]);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('16 statements against 15');
  });

  it('stays silent for a guest of ten one-statement methods: the number of methods never counts', () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `scoreSlot${i}`, body: ['return a - b;'] }));
    expect(colocation([{ ...HOST, methods: [{ name: 'planVisit', body: lines(14) }] }, { id: 'slot-scorer', methods: many }])).toHaveLength(0);
  });

  it('judges a pattern and the members it owns as one module', () => {
    const found = colocation([
      { id: 'visit-repository', type: 'Repository', owns: ['visit-store'], methods: [{ name: 'listVisits', body: lines(8) }] },
      { id: 'visit-store', type: 'Store', methods: [{ name: 'loadVisits', body: BRANCHY }] },
    ]);
    expect(found).toHaveLength(0);
  });

  it('knows no guest in a Portal that only re-exports', () => {
    const found = colocation([
      { id: 'visit-planner', methods: [{ name: 'planVisit', body: BRANCHY }] },
      { id: 'visit-portal', type: 'Portal', reexport: true, methods: [{ name: 'planVisit', body: [] }] },
    ]);
    expect(found).toHaveLength(0);
  });

  it('judges no guest by a function two modules realize alike (a collapse by identity)', () => {
    const found = colocation([
      { id: 'visit-planner', methods: [{ name: 'planVisit', body: [...lines(6).slice(0, -1), ...BRANCHY] }] },
      { id: 'visit-portal', type: 'Portal', unwritten: true, methods: [{ name: 'planVisit', body: [] }] },
    ]);
    expect(found).toHaveLength(0);
  });

  it('judges no guest by a name the file declares two bodies under', () => {
    // The guest's scoreSlot is a one-line forwarder; the class member it forwards to shares its
    // name and carries the logic, and the statement count keeps the larger of the two.
    const found = colocation([
      HOST,
      {
        id: 'slot-scorer', unwritten: true, methods: [{ name: 'scoreSlot', body: [] }],
        extra: [
          'class Scorer { scoreSlot(a: number, b: number): number {',
          `  ${lines(20).join('\n  ')}`,
          '} }',
          'export function scoreSlot(a: number, b: number): number { return new Scorer().scoreSlot(a, b); }',
        ].join('\n'),
      },
    ]);
    expect(found).toHaveLength(0);
  });

  it('takes the module with the most statements as the host, so only the other can be the guest', () => {
    const found = colocation([
      { id: 'big-planner', methods: [{ name: 'planBig', body: [...lines(20).slice(0, -1), ...BRANCHY] }] },
      { id: 'small-planner', methods: [{ name: 'planSmall', body: BRANCHY }] },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0].specId).toBe('small_planner_impl');
    expect(found[0].message).toContain('"big-planner" holds most of it');
  });
});

describe('the brief and the canvas name a shared file', () => {
  const shared = [HOST, { id: 'slot-scorer', methods: [{ name: 'scoreSlot', body: ['return a - b;'] }] }];
  const bind = (mods: Mod[]) => {
    const dir = tmp();
    materializeFixtureProject(dir, tree(mods));
    setProjectRoot(dir);
    invalidateSpecCache();
  };

  it('adds a Shared source files section naming the file and the other component, ahead of the project guidance', () => {
    bind(shared);
    const text = composeAgentBrief('slot-scorer-implementer').instructions;
    expect(text).toContain('## Shared source files');
    expect(text).toContain(`\`${FILE}\`, shared with \`visit-planner\``);
    expect(text).toContain('COLOCATION_OUTGROWN');
    expect(text.indexOf('## Shared source files')).toBeLessThan(text.indexOf('## Types in') >= 0 ? text.indexOf('## Types in') : Infinity);
  });

  it('adds no section when no other module names the component\'s files', () => {
    bind([HOST]);
    expect(composeAgentBrief('visit-planner-implementer').instructions).not.toContain('## Shared source files');
  });

  it('adds no section for a pattern and its own members', () => {
    bind([
      { id: 'visit-repository', type: 'Repository', owns: ['visit-store'], methods: [{ name: 'listVisits', body: lines(3) }] },
      { id: 'visit-store', type: 'Store', methods: [{ name: 'loadVisits', body: lines(3) }] },
    ]);
    expect(composeAgentBrief('visit-repository-implementer').instructions).not.toContain('## Shared source files');
  });

  it('lists sharedWith on each component\'s source file, and none where nothing is shared', () => {
    bind(shared);
    const model = buildCanvasModel([]);
    const sourceOf = (id: string) => model.components.find((c) => c.id === id)!.sources!;
    expect(sourceOf('slot-scorer')).toEqual([expect.objectContaining({ file: FILE, sharedWith: ['visit-planner'] })]);
    expect(sourceOf('visit-planner')).toEqual([expect.objectContaining({ file: FILE, sharedWith: ['slot-scorer'] })]);
  });

  it('leaves sharedWith off a file only one module names', () => {
    bind([HOST]);
    const sources = buildCanvasModel([]).components.find((c) => c.id === 'visit-planner')!.sources!;
    expect(sources[0]).not.toHaveProperty('sharedWith');
  });
});
