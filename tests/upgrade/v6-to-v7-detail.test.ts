import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import * as upgrade from '../../src/upgrade/index.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { parseYaml, writeYamlFile } from '../../src/utils/yaml.js';
import { tempRoot, writeProject, writeV6Lock } from '../helpers/v6-project.js';

// ---------------------------------------------------------------------------
// v6_to_v7_tree_step plan step 21 and write step 19: the narrative `detail`
// dial leaves the implementations, designDepth `narratives` becomes
// `implementations`, the second a design change, after the lock files.
// ---------------------------------------------------------------------------

const now = '2026-12-07T00:00:00.000Z';
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A v6 project whose implementation stores `detail` and whose subsystem is at designDepth narratives. */
function projectWithDetail(): string {
  const root = tempRoot('wairon-v6v7-detail-');
  roots.push(root);
  writeProject(root, 'shop');
  const put = (rel: string, doc: Record<string, unknown>): void => writeYamlFile(path.join(root, '.wai', 'specs', ...rel.split('/')), doc);
  put('shop-core/shop-db/.index.yaml', {
    id: 'shop-db', name: 'shop-db', description: 'the database', subsystem: 'shop-core', componentType: 'Orchestrator',
    owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
  });
  put('shop-core/shop-db/.interface.yaml', {
    id: 'ishop-db', name: 'IShopDb', description: 'the port', component: 'shop-db', status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'load', description: 'loads', params: [], returns: 'void' }],
  });
  put('shop-core/shop-db/.implementation.yaml', {
    id: 'shop-db-impl', name: 'ShopDbImpl', description: 'the impl', contract: 'ishop-db', status: 'complete', createdAt: now, updatedAt: now,
    detail: 'intent', methods: [{ name: 'load', detail: 'intent', narrative: [{ stepNumber: 1, description: 'loads', type: 'local' }] }],
  });
  const sub = path.join(root, '.wai', 'specs', 'shop-core', '.index.yaml');
  writeYamlFile(sub, { ...(parseYaml(fs.readFileSync(sub, 'utf8')) as Record<string, unknown>), designDepth: 'narratives' });
  return root;
}

const implFile = (root: string): string => path.join(root, '.wai', 'specs', 'shop-core', 'shop-db', '.implementation.yaml');
const subFile = (root: string): string => path.join(root, '.wai', 'specs', 'shop-core', '.index.yaml');
const stored = (file: string): Record<string, unknown> => parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('the narrative detail retirement in the v6 to v7 upgrade', () => {
  it('plans each rewrite, only the moved depth as a design change, reporting the methods now binding, and writes nothing', () => {
    const root = projectWithDetail();
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    try {
      const step = plan.steps[0];
      const detail = step.changes.filter((c) => c.description.startsWith('detail:') || c.description.startsWith('designDepth:'));
      expect(detail.map((c) => c.spec).sort()).toEqual(['shop-core', 'shop-db-impl']);
      // Removing `detail` moves no approved digest; a moved designDepth is design.
      expect(detail.map((c) => [c.spec, c.design]).sort()).toEqual([['shop-core', true], ['shop-db-impl', false]]);
      expect(step.reported.filter((r) => r.startsWith('narratives:'))).toEqual([expect.stringMatching(/the written steps of 1 method\(s\) are now binding.*The methods: shop-db-impl \(load\)\.$/)]);
    } finally {
      upgrade.discard(plan);
    }
    expect(stored(implFile(root)).detail).toBe('intent');
    expect(stored(subFile(root)).designDepth).toBe('narratives');
  });

  it('writes the rewrite, the project owing a re-lock', () => {
    const root = projectWithDetail();
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    expect(plan.refusal).toBeUndefined();
    const report = upgrade.apply(plan);
    expect(report.failure).toBeUndefined();
    expect(report.committed).toBe(true);
    expect(report.relock).toContain(root);
    const impl = stored(implFile(root));
    expect(impl.detail).toBeUndefined();
    expect((impl.methods as Array<Record<string, unknown>>)[0].detail).toBeUndefined();
    expect(stored(subFile(root)).designDepth).toBe('implementations');
  });

  it('lists the methods that become binding in a project that never stated detail: wairon 6 left their other calls open too', () => {
    const root = projectWithDetail();
    const impl = stored(implFile(root));
    delete impl.detail;
    impl.methods = [
      { name: 'load', narrative: [{ stepNumber: 1, description: 'loads', type: 'local' }] },
      { name: 'save', narrative: [{ stepNumber: 1, description: 'saves', type: 'local' }] },
      { name: 'open', narrative: [], intent: 'Opens it' },
    ];
    writeYamlFile(implFile(root), impl);
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    try {
      expect(plan.steps[0].changes.filter((c) => c.description.startsWith('detail:'))).toEqual([]);
      expect(plan.steps[0].reported.filter((r) => r.startsWith('narratives:'))).toEqual([expect.stringMatching(/of 2 method\(s\).*shop-db-impl \(load, save\)\.$/)]);
    } finally {
      upgrade.discard(plan);
    }
  });

  it('plans nothing for a project that declares no detail', () => {
    const root = tempRoot('wairon-v6v7-detail-none-');
    roots.push(root);
    writeProject(root, 'shop');
    writeV6Lock(root);
    const plan = upgrade.plan(root);
    try {
      expect(plan.steps[0].changes.filter((c) => c.description.startsWith('detail:') || c.description.startsWith('designDepth:'))).toEqual([]);
    } finally {
      upgrade.discard(plan);
    }
  });
});
