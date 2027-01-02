import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import type { OriginReport } from '../../src/core/index.js';

// ---------------------------------------------------------------------------
// cli_runner.runOriginDiff: --source resolved against the working directory,
// --fields passed on, and the report printed — clonedFrom and the source (or
// why it was not read), each non-empty list by kind and id, the unchanged
// count, the review list, and with --fields each moved spec's changes. The
// core diff is stubbed: only what the command asks and prints matters here.
// ---------------------------------------------------------------------------

const calls: { source?: string; fields?: boolean }[] = [];
let answer: OriginReport;

vi.mock('../../src/commands/adapters/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/adapters/core.js')>();
  return {
    ...actual,
    diffOrigin: (source?: string, fields?: boolean): OriginReport => {
      calls.push({ source, fields });
      return answer;
    },
  };
});

const { runOriginDiff } = await import('../../src/commands/origin-run.js');
const { logger } = await import('../../src/utils/logger.js');

const empty = (): OriginReport['diff'] => ({ divergedHere: [], movedAtSource: [], removedAtSource: [], both: [], addedHere: [], removedHere: [], addedAtSource: [], droppedByDepth: [], unchanged: 0 });

function report(over: Partial<OriginReport>): OriginReport {
  return {
    clonedFrom: { project: 'src', stateId: 'sha256:abc', at: '2026-12-13T00:00:00.000Z' },
    source: '/work/src', sourceUnreached: null, diff: empty(), toReview: {}, fields: null, sourceProject: null,
    ...over,
  };
}

/** Run the command, answering every line it printed. */
async function printed(options: { source?: string; fields?: boolean }): Promise<string[]> {
  const lines: string[] = [];
  const spies = (['header', 'info', 'warn', 'success'] as const).map((level) => vi.spyOn(logger, level).mockImplementation((msg: unknown) => { lines.push(String(msg)); }));
  try {
    await runOriginDiff(options);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return lines;
}

beforeEach(() => { calls.length = 0; });

describe('runOriginDiff', () => {
  it('resolves --source against the working directory and passes --fields', async () => {
    answer = report({});
    await printed({ source: '../elsewhere', fields: true });
    expect(calls).toEqual([{ source: path.resolve(process.cwd(), '../elsewhere'), fields: true }]);
    await printed({});
    expect(calls[1]).toEqual({ source: undefined, fields: false });
  });

  it('passes a --source hosted:<id> location as written, never resolved as a folder', async () => {
    answer = report({ source: 'hosted:src-rec', sourceUnreached: 'hosted:src-rec is a hosted record, read only through a hosted server: outside a hosted request there is no record lookup' });
    const lines = await printed({ source: 'hosted:src-rec' });
    expect(calls).toEqual([{ source: 'hosted:src-rec', fields: false }]);
    expect(lines.some((l) => l.includes('source not read: hosted:src-rec is a hosted record'))).toBe(true);
  });

  it('prints the source, each non-empty list with its specs, the unchanged count, the review list and the field changes', async () => {
    answer = report({
      sourceProject: 'renamed',
      diff: { ...empty(), divergedHere: [{ key: 'a.yaml', kind: 'component', id: 'engine' }], both: [{ key: 'b.yaml', kind: 'type', id: 'money' }], unchanged: 4 },
      toReview: { store_impl: ['efcore', 'npgsql'] },
      fields: { 'a.yaml': [{ path: 'description', change: 'set', before: 'old', after: 'new' }] },
    });
    const lines = await printed({ fields: true });
    expect(lines).toContain('source read: /work/src (its project is "renamed" now, renamed since the clone)');
    expect(lines).toContain('diverged here (1):');
    expect(lines).toContain('  component engine (a.yaml)');
    expect(lines).toContain('    description: set old -> new');
    expect(lines).toContain('moved on both sides (reconcile by hand) (1):');
    expect(lines).toContain('  type money (b.yaml)');
    expect(lines.some((l) => l.startsWith('moved at the source'))).toBe(false);
    expect(lines).toContain('unchanged: 4');
    expect(lines).toContain('  store_impl: efcore, npgsql');
  });

  it('says why the source was not read, and labels the count as the clone\'s', async () => {
    answer = report({ sourceUnreached: 'no folder at /work/src', diff: { ...empty(), unchanged: 2 } });
    const lines = await printed({});
    expect(lines).toContain('source not read: no folder at /work/src — only what moved in the clone is listed');
    expect(lines).toContain('unchanged in the clone: 2');
  });
});
