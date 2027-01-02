import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import * as upgrade from '../../src/upgrade/index.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { parseYaml, writeYamlFile } from '../../src/utils/yaml.js';
import { tempRoot, writeProject, writeV6Lock } from '../helpers/v6-project.js';

// ---------------------------------------------------------------------------
// v6_to_v7_tree_step plan step 20 and write step 18: wairon 6's `technologies`
// on an implementation become `reaches` naming catalogue entries (the core's
// technology retirement), after the lock files, and are a design change.
// ---------------------------------------------------------------------------

const now = '2026-11-01T00:00:00.000Z';
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A v6 project whose Adapter implementation declares `technologies`. */
function projectWithTechnologies(technologies: unknown[]): string {
  const root = tempRoot('wairon-v6v7-tech-');
  roots.push(root);
  writeProject(root, 'shop');
  const put = (rel: string, doc: Record<string, unknown>): void => writeYamlFile(path.join(root, '.wai', 'specs', ...rel.split('/')), doc);
  put('shop-core/shop-db/.index.yaml', {
    id: 'shop-db', name: 'shop-db', description: 'the database adapter', subsystem: 'shop-core', componentType: 'Adapter',
    owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
  });
  put('shop-core/shop-db/.interface.yaml', {
    id: 'ishop-db', name: 'IShopDb', description: 'the port', component: 'shop-db', status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'load', description: 'loads', params: [], returns: 'void' }],
  });
  put('shop-core/shop-db/.implementation.yaml', {
    id: 'shop-db-impl', name: 'ShopDbImpl', description: 'the impl', contract: 'ishop-db', status: 'complete', createdAt: now, updatedAt: now,
    technologies, methods: [{ name: 'load', narrative: [] }],
  });
  return root;
}

const implFile = (root: string): string => path.join(root, '.wai', 'specs', 'shop-core', 'shop-db', '.implementation.yaml');
const stored = (root: string): Record<string, unknown> => parseYaml(fs.readFileSync(implFile(root), 'utf8')) as Record<string, unknown>;

describe('the technologies retirement in the v6 to v7 upgrade', () => {
  it('plans each technology as a design change, reporting the kind an author must confirm, and writes nothing', () => {
    const root = projectWithTechnologies(['PostgreSQL', 'TypeScript']);
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    try {
      const step = plan.steps[0];
      const changes = step.changes.filter((c) => c.description.startsWith('technologies:'));
      expect(changes).toHaveLength(2);
      expect(changes.every((c) => c.design)).toBe(true);
      expect(changes.map((c) => c.description).join('\n')).toMatch(/postgresql/);
      expect(step.reported.join('\n')).toMatch(/"PostgreSQL" becomes the catalogue entry "postgresql" with kind library/);
    } finally {
      upgrade.discard(plan);
    }
    expect(stored(root).technologies).toEqual(['PostgreSQL', 'TypeScript']);
    expect(fs.existsSync(path.join(root, '.wai', 'catalogue'))).toBe(false);
  });

  it('rewrites the implementation into reaches and writes the catalogue entry, the project owing a re-lock', () => {
    const root = projectWithTechnologies(['PostgreSQL', 'TypeScript']);
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    expect(plan.refusal).toBeUndefined();
    const report = upgrade.apply(plan);
    expect(report.failure).toBeUndefined();
    expect(report.committed).toBe(true);
    expect(report.relock).toContain(root);

    const impl = stored(root);
    expect(impl.technologies).toBeUndefined();
    expect(impl.reaches).toEqual(['postgresql']);
    const entry = parseYaml(fs.readFileSync(path.join(root, '.wai', 'catalogue', 'postgresql.yaml'), 'utf8')) as Record<string, unknown>;
    expect(entry).toMatchObject({ id: 'postgresql', name: 'PostgreSQL', kind: 'library' });
  });

  it('plans nothing for a project whose implementations declare no technologies', () => {
    const root = tempRoot('wairon-v6v7-tech-none-');
    roots.push(root);
    writeProject(root, 'shop');
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    try {
      expect(plan.steps[0].changes.filter((c) => c.description.startsWith('technologies:'))).toEqual([]);
    } finally {
      upgrade.discard(plan);
    }
  });
});
