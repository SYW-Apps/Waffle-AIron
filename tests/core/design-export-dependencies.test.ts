/**
 * design_exporter.dependencies — the dependency section, its digests read from
 * the pinned inputs as the one reference resolver decides them (narrative step
 * 5), never from the inputs lock alone: an alias whose lock entry names no
 * readable snapshot, or which is read live, carries no digest. The core
 * adapter is mocked by its contract.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExternalBinding, PinnedExternal, ProjectFamily } from '../../src/models/index.js';

const core = vi.hoisted(() => ({
  resolveExternals: vi.fn(),
  projectFamily: vi.fn(),
  resolveProjectExports: vi.fn(),
  pinnedInputs: vi.fn(),
}));
vi.mock('../../src/core/adapters/surfaces-core.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...core,
}));

const { dependencies } = await import('../../src/core/design-export.js');

function binding(alias: string, sourceKind: string, used: string[] = []): ExternalBinding {
  return {
    external: { alias, project: `${alias}-id`, sourceKind, audience: 'instance', role: 'external' },
    usage: { used: used.map((publicName) => ({ publicName })) },
  } as unknown as ExternalBinding;
}

function entry(alias: string, digest: string) {
  return { project: `${alias}-id`, snapshot: `.wai/externals/${alias}.yaml`, digest, used: {} };
}

beforeEach(() => {
  vi.clearAllMocks();
  core.projectFamily.mockReturnValue({ nodes: [], references: [] } as unknown as ProjectFamily);
  core.resolveProjectExports.mockReturnValue({ owner: 'x', level: 'project', entries: [], problems: [] });
});

describe('design_exporter.dependencies', () => {
  it('carries the digest of a held pin, and none for a never-pinned, a missing-snapshot or a live alias', () => {
    core.resolveExternals.mockReturnValue([
      binding('pay', 'git', ['billing']),
      binding('ref', 'hosted'),
      binding('gone', 'git'),
      binding('loc', 'path'),
    ]);
    core.pinnedInputs.mockReturnValue([
      { alias: 'pay', project: 'pay-id', entry: entry('pay', 'sha256:pay'), snapshot: { projectName: 'pay' } },
      { alias: 'ref', project: 'ref-id', problem: 'the external "ref" was never pinned (run `wairon externals pin`)' },
      { alias: 'gone', project: 'gone-id', entry: entry('gone', 'sha256:gone'), problem: 'the pinned snapshot .wai/externals/gone.yaml is missing or unreadable' },
    ] as unknown as PinnedExternal[]);

    const deps = dependencies();

    // Steps 1 and 5: the externals and the pinned inputs are each read once.
    expect(core.resolveExternals).toHaveBeenCalledTimes(1);
    expect(core.pinnedInputs).toHaveBeenCalledTimes(1);
    // Steps 6-7: sorted by alias, the held pin's digest only.
    expect(deps).toEqual([
      { alias: 'gone', projectId: 'gone-id', role: 'external', uses: [] },
      { alias: 'loc', projectId: 'loc-id', role: 'external', uses: [] },
      { alias: 'pay', projectId: 'pay-id', role: 'external', digest: 'sha256:pay', uses: ['billing'] },
      { alias: 'ref', projectId: 'ref-id', role: 'external', uses: [] },
    ]);
  });

  it('lists a direct member with the digest its pin holds (a git member)', () => {
    core.resolveExternals.mockReturnValue([]);
    core.projectFamily.mockReturnValue({
      nodes: [{ namespace: 'inv', parent: '', id: 'inv-id' }],
      references: [{ consumer: '', producer: 'inv', publicName: 'stock' }],
    } as unknown as ProjectFamily);
    core.pinnedInputs.mockReturnValue([
      { alias: 'inv', project: 'inv-id', entry: entry('inv', 'sha256:inv'), snapshot: { projectName: 'inv' } },
    ] as unknown as PinnedExternal[]);

    expect(dependencies()).toEqual([
      { alias: 'inv', projectId: 'inv-id', role: 'member', digest: 'sha256:inv', uses: ['stock'] },
    ]);
    // Step 4: the member's table read by its namespace.
    expect(core.resolveProjectExports).toHaveBeenCalledWith('inv');
  });
});
