import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { runWithOlderConfigReading, runWithProjectBinding, runWithProjectRoot } from '../../src/utils/fs.js';
import { getLoaderIssues, invalidateSpecCache, listProjectRoots, scanInputs } from '../../src/core/specs.js';
import { projectFamily } from '../../src/core/index.js';
import { projectConfigRepository } from '../../src/config/project-config.js';
import { tempRoot, writeProject } from '../helpers/v6-project.js';

// ---------------------------------------------------------------------------
// The reading of older configurations a caller binds for its run (a field of
// the root binding): the configuration store and the spec index put a stored
// document through it, and a scan made under it is never served to a read
// without it, nor the other way round.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A family whose top says `narratives`: its configuration is refused without a reading, and its member with it. */
function family(): string {
  const root = tempRoot('wairon-older-reading-');
  roots.push(root);
  writeProject(root, 'shop', { rules: { designDepth: 'narratives' }, members: { geo: 'packages/geo' } });
  writeProject(path.join(root, 'packages', 'geo'), 'geo');
  return root;
}

const reading = (document: unknown): unknown => {
  const doc = document as { rules?: Record<string, unknown> };
  return doc?.rules?.designDepth === 'narratives' ? { ...doc, rules: { ...doc.rules, designDepth: 'implementations' } } : document;
};

const namespaces = (): string[] => listProjectRoots().map((r) => r.namespace);

describe('a bound reading of older configurations', () => {
  it('is what the store and the index read a configuration through, in every binding nested in it', () => {
    const root = family();
    runWithProjectRoot(root, () => {
      expect(() => projectConfigRepository.load()).toThrow(/`narratives` is retired/);
      runWithOlderConfigReading(reading, () => {
        expect(projectConfigRepository.load()?.rules.designDepth).toBe('implementations');
        expect(runWithProjectRoot(root, () => projectConfigRepository.load()?.name)).toBe('shop');
        expect(runWithProjectBinding(root, { topRoot: root, parentReach: true }, () => projectConfigRepository.load()?.name)).toBe('shop');
      });
      expect(() => projectConfigRepository.load()).toThrow(/`narratives` is retired/);
    });
  });

  it('a scan is served only to the reading it was made under', () => {
    const root = family();
    runWithProjectRoot(root, () => {
      // Without a reading the top declares no member: the process that opened the project scanned it so.
      expect(namespaces()).toEqual(['']);
      expect(scanInputs().standing).toBe(true);
      runWithOlderConfigReading(reading, () => {
        expect(scanInputs().standing).toBe(false);
        expect(namespaces()).toEqual(['', 'geo']);
        expect(projectFamily().nodes.map((n) => n.namespace)).toEqual(['', 'geo']);
        expect(scanInputs().standing).toBe(true);
      });
      // And not the other way round, within the freshness window or not.
      expect(namespaces()).toEqual(['']);
      expect(projectFamily().nodes.map((n) => n.namespace)).toEqual(['']);
    });
  });

  it('the loader issues are those of a scan under the bound reading', () => {
    const root = family();
    fs.writeFileSync(path.join(root, 'packages', 'geo', '.wai', 'specs', 'geo-core', '.index.yaml'), 'id: geo-core\n');
    runWithProjectRoot(root, () => {
      runWithOlderConfigReading(reading, () => { listProjectRoots(); });
      expect(runWithOlderConfigReading(reading, () => getLoaderIssues()).some((i) => i.specId === 'geo::geo-core')).toBe(true);
      expect(getLoaderIssues().some((i) => i.specId === 'geo::geo-core')).toBe(false);
    });
  });

  it('a save under the reading writes what it read, and leaves what the document never stated unstated', () => {
    const root = family();
    runWithProjectRoot(root, () => runWithOlderConfigReading(reading, () => projectConfigRepository.setProjectType('backend')));
    runWithProjectRoot(root, () => runWithOlderConfigReading(reading, () => projectConfigRepository.removeMember('geo')));
    const stored = fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8');
    expect(stored).toMatch(/designDepth: implementations/);
    expect(stored).not.toMatch(/requireOwnedPaths|execution/);
  });
});
