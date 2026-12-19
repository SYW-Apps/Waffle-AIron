import { describe, it, expect, vi, beforeEach } from 'vitest';

// hosted_promotion.unpackVersion holds the bound project's tree write lock
// around the stage recorder's unpack, releases it on success and on a refusal
// (re-raised as it was), and runs bound to the record's own root;
// packVersion is a read and takes no lock.

const trace = vi.hoisted(() => ({ calls: [] as string[], fail: null as Error | null, boundTo: [] as string[] }));

vi.mock('../../src/server/adapters/core.js', () => ({
  lockTree: () => trace.calls.push('lock'),
  unlockTree: () => trace.calls.push('unlock'),
  unpackVersion: (bundle: Uint8Array) => {
    trace.calls.push(`unpack:${bundle.byteLength}`);
    if (trace.fail) throw trace.fail;
    return { number: 3, stage: 'prod' };
  },
  packVersion: (stage: string, number: number) => {
    trace.calls.push(`pack:${stage}:${number}`);
    return new Uint8Array([1, 2]);
  },
}));
vi.mock('../../src/server/projects.js', () => ({
  projectRepositoryScope: (_d: string, id: string) => (id === 'demo' ? { id } : null),
  existingProjectRoot: (_d: string, id: string) => (id === 'demo' ? '/srv/demo' : null),
  listProjectRecords: () => [],
}));
vi.mock('../../src/utils/fs.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  runWithProjectRoot: <T>(root: string, fn: () => T): T => {
    trace.boundTo.push(root);
    return fn();
  },
}));

import { packVersion, unpackVersion } from '../../src/server/hosted-promotion.js';
import type { HostConfig } from '../../src/server/types.js';

const cfg = { dataDir: '/data' } as HostConfig;

beforeEach(() => {
  trace.calls = [];
  trace.fail = null;
  trace.boundTo = [];
});

describe('hosted_promotion pack and unpack', () => {
  it('unpacks under the tree write lock, bound to the record\'s root, and releases it', () => {
    expect(unpackVersion(cfg, 'demo', new Uint8Array([9, 9, 9]))).toEqual({ number: 3, stage: 'prod' });
    expect(trace.calls).toEqual(['lock', 'unpack:3', 'unlock']);
    expect(trace.boundTo).toEqual(['/srv/demo']);
  });

  it('releases the lock on a refusal and re-raises it as it was', () => {
    const refusal = new Error('not a version this stage released');
    trace.fail = refusal;
    expect(() => unpackVersion(cfg, 'demo', new Uint8Array([1]))).toThrow(refusal);
    expect(trace.calls).toEqual(['lock', 'unpack:1', 'unlock']);
  });

  it('packs without a lock; an unknown record refuses before anything runs', () => {
    expect(Array.from(packVersion(cfg, 'demo', 'staging', 2))).toEqual([1, 2]);
    expect(trace.calls).toEqual(['pack:staging:2']);
    expect(() => unpackVersion(cfg, 'nope', new Uint8Array([1]))).toThrow(/Unknown project "nope"/);
    expect(trace.calls).toEqual(['pack:staging:2']);
  });
});
