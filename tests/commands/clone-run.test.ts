import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CloneReport, CloneRequest } from '../../src/core/clone-plan.js';

// ---------------------------------------------------------------------------
// cli_runner.runClone step 4: the codes of every rule that judges code, read
// through cli_validator_adapter.listRules, become the request's
// codeFindingCodes, so a clone without linkage drops its allows of code
// findings. The core clone is stubbed: only the request it receives matters.
// ---------------------------------------------------------------------------

const requests: CloneRequest[] = [];

vi.mock('../../src/commands/adapters/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/adapters/core.js')>();
  return {
    ...actual,
    cloneProject: (destination: string, request: CloneRequest): CloneReport => {
      requests.push(request);
      return {
        destination,
        dryRun: true,
        roots: ['.'],
        approvalsDropped: [],
        backupPath: null,
        plan: {
          config: { id: request.id, clonedFrom: { project: 'src', stateId: 'sha256:abc', at: '2026-12-12T00:00:00.000Z' }, designDepth: null, dropCarriedDebt: true, members: [], externals: [], catalogue: null, packPaths: [] },
          depth: 'implementations',
          droppedImplementations: [],
          dropLinkage: true,
          leftOutRoots: [],
          copiedParts: [],
          createsDestination: true,
          subsystemDepths: {},
          droppedAllowCodes: new Set(request.codeFindingCodes ?? []),
          implementationsToReview: { store_impl: ['efcore', 'npgsql'] },
          language: null,
          subsystemLanguagesCleared: {},
        },
      } as unknown as CloneReport;
    },
  };
});

const { runClone } = await import('../../src/commands/clone-run.js');
const { listRules } = await import('../../src/core/validation.js');

beforeEach(() => { requests.length = 0; });

describe('runClone — the codes of code findings', () => {
  it('passes the codes of every rule that judges code, and no design code', async () => {
    await runClone('somewhere', { id: 'cloned', report: true });
    expect(requests).toHaveLength(1);
    const rules = listRules();
    const codeCodes = new Set(rules.filter((r) => r.judges === 'code').flatMap((r) => r.codes.map((c) => c.code)));
    const designOnly = rules.filter((r) => r.judges !== 'code').flatMap((r) => r.codes.map((c) => c.code)).filter((c) => !codeCodes.has(c));
    const passed = requests[0].codeFindingCodes!;
    expect(codeCodes.size).toBeGreaterThan(0);
    expect([...passed].sort()).toEqual([...codeCodes].sort());
    expect(passed.has('UNREALIZED_METHOD')).toBe(true);
    for (const code of designOnly) expect(passed.has(code)).toBe(false);
    expect(requests[0].dryRun).toBe(true);
  });
});

describe('runClone — the implementations to review', () => {
  it('prints each implementation to review with its libraries', async () => {
    const { logger } = await import('../../src/utils/logger.js');
    const lines: string[] = [];
    const spy = vi.spyOn(logger, 'info').mockImplementation((msg: unknown) => { lines.push(String(msg)); });
    try {
      await runClone('somewhere', { id: 'cloned', report: true });
    } finally {
      spy.mockRestore();
    }
    expect(lines.some((l) => l.startsWith('implementations to review when the clone moves to another stack (1;'))).toBe(true);
    expect(lines).toContain('  store_impl: efcore, npgsql');
  });
});
