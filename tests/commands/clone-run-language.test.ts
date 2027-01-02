import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CloneReport, CloneRequest } from '../../src/core/clone-plan.js';

// ---------------------------------------------------------------------------
// cli_runner.runClone with --language: the flag reaches the request, the plan
// prints the language and the L1 overrides it clears, and after a language
// change the escaped reserved names join the clone's to-do list. The core
// clone and the clone's validation are stubbed.
// ---------------------------------------------------------------------------

const state = vi.hoisted(() => ({ requests: [] as CloneRequest[], language: null as string | null }));

vi.mock('../../src/commands/adapters/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/adapters/core.js')>();
  return {
    ...actual,
    loadProjectConfig: () => null,
    cloneProject: (destination: string, request: CloneRequest): CloneReport => {
      state.requests.push(request);
      return {
        destination,
        dryRun: request.dryRun === true,
        roots: ['.'],
        approvalsDropped: [],
        backupPath: null,
        plan: {
          config: { id: request.id, clonedFrom: { project: 'src', stateId: 'sha256:abc', at: '2026-12-13T00:00:00.000Z' }, designDepth: null, dropCarriedDebt: true, members: [], externals: [], catalogue: null, packPaths: [] },
          depth: 'implementations',
          droppedImplementations: [],
          dropLinkage: true,
          leftOutRoots: [],
          copiedParts: [],
          createsDestination: true,
          subsystemDepths: {},
          droppedAllowCodes: new Set<string>(),
          implementationsToReview: {},
          language: state.language,
          subsystemLanguagesCleared: state.language ? { web: 'typescript' } : {},
        },
      } as unknown as CloneReport;
    },
  };
});

vi.mock('../../src/commands/validate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/validate.js')>();
  return {
    ...actual,
    validateProject: () => ({
      valid: true,
      issues: [
        { code: 'RESERVED_IDENTIFIER_ESCAPED', severity: 'notice', message: 'method "match" is reserved in rust; its code spells it r#match' },
        { code: 'OPEN_ROUTE_CALL', severity: 'notice', message: 'an unrelated notice' },
      ],
    }),
  };
});

const { runClone } = await import('../../src/commands/clone-run.js');
const { logger } = await import('../../src/utils/logger.js');

function captured(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spies = (['info', 'warn', 'success', 'header'] as const).map((level) =>
    vi.spyOn(logger, level).mockImplementation((msg: unknown) => { lines.push(String(msg)); }));
  return { lines, restore: () => spies.forEach((s) => s.mockRestore()) };
}

afterEach(() => { state.requests.length = 0; state.language = null; });

describe('runClone --language', () => {
  it('passes the language and prints it with the overrides it clears', async () => {
    state.language = 'rust';
    const out = captured();
    try {
      await runClone('somewhere', { id: 'cloned', language: 'rust', report: true });
    } finally {
      out.restore();
    }
    expect(state.requests[0].language).toBe('rust');
    expect(out.lines.some((l) => l.startsWith('language: rust'))).toBe(true);
    expect(out.lines.some((l) => l.includes('subsystem web: its targetLanguage override typescript cleared'))).toBe(true);
  });

  it('lists the escaped reserved names with the to-do list after a language change, and only then', async () => {
    state.language = 'rust';
    let out = captured();
    try {
      await runClone('somewhere', { id: 'cloned', language: 'rust' });
    } finally {
      out.restore();
    }
    expect(out.lines.some((l) => l.startsWith('[RESERVED_IDENTIFIER_ESCAPED]'))).toBe(true);
    expect(out.lines.some((l) => l.startsWith('[OPEN_ROUTE_CALL]'))).toBe(false);

    state.language = null;
    out = captured();
    try {
      await runClone('somewhere', { id: 'cloned' });
    } finally {
      out.restore();
    }
    expect(out.lines.some((l) => l.startsWith('[RESERVED_IDENTIFIER_ESCAPED]'))).toBe(false);
    expect(state.requests[1].language).toBeUndefined();
  });
});
