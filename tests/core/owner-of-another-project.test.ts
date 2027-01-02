import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { buildCanvasModel } from '../../src/core/canvas.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { component, contract, implementation, isolateGlobals, projectYaml, specs, subsystem, system, tempDir, type } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// A type names its owning component in its OWN project (componentClass), and
// the loader qualifies the type's id but never that link. Two projects whose
// Stores carry one id must not trade types: another project's entity never
// puts its invariants, its files or its place in the data model on ours.
// ---------------------------------------------------------------------------

const cleanups: (() => void)[] = [];
let restoreGlobals: () => void = () => undefined;
beforeEach(() => { restoreGlobals = isolateGlobals(cleanups); });
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  restoreGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const save = { name: 'save', description: 'Keep the issuer', signature: 'save(name: string): void', returns: 'void', effect: 'write', params: [{ name: 'name', type: 'string', description: 'Its name' }] };

/** A project with an issuer_store that writes, and an `issuer` entity it owns; the invariant only where asked. */
function project(dir: string, id: string, options: { invariant?: string; asserts?: boolean; file: string; declare?: Record<string, unknown> }): void {
  projectYaml(dir, { id, name: id, ...options.declare });
  system(dir, id, [{ from: `${id}-core`, typeDef: 'issuer', audience: 'instance' }]);
  subsystem(dir, id, `${id}-core`, { publicInterfaces: [{ details: 'Issuers', typeDef: 'issuer' }] });
  component(dir, `${id}-core`, 'issuer_store', 'Store');
  contract(dir, `${id}-core`, 'issuer_store', [save]);
  implementation(dir, `${id}-core`, 'issuer_store', 'iissuer_store', [{
    name: 'save',
    narrative: [{ stepNumber: 1, description: 'Keep it', type: 'local', ...(options.asserts ? { assertsInvariants: [`issuer.${options.invariant}`] } : {}) }],
  }]);
  type(specs(dir, 'types', 'issuer.yaml'), 'issuer', [{ name: 'name', type: 'string' }], {
    kind: 'entity', subsystem: `${id}-core`, componentClass: 'issuer_store', sourcePath: options.file,
    ...(options.invariant ? { invariants: [{ id: options.invariant, description: 'An issuer name is unique.' }] } : {}),
  });
}

/** `shop` beside `bank`: both keep an issuer in an issuer_store; only the bank's has an invariant. */
function pair(link: 'external' | 'member', file?: string): string {
  const top = tempDir(cleanups, 'wairon-owner-');
  const shop = path.join(top, 'shop');
  const bank = link === 'member' ? path.join(shop, 'bank') : path.join(top, 'bank');
  project(bank, 'bank', { invariant: 'one-name', asserts: true, file: file ?? 'src/bank-issuer.ts' });
  project(shop, 'shop', { file: file ?? 'src/shop-issuer.ts', declare: link === 'member' ? { members: { bank: 'bank' } } : { externals: { bank: { source: '../bank' } } } });
  setProjectRoot(shop);
  invalidateSpecCache();
  return shop;
}

describe.each(['external', 'member'] as const)('an entity of another project (%s) whose owner has the id of our own component', (link) => {
  it('holds no invariant against ours', () => {
    pair(link);
    expect(validateProject().issues.filter((i) => /INVARIANT/.test(i.code))).toEqual([]);
  });

  it('gives our implementer none of its files', () => {
    pair(link);
    const brief = composeAgentBrief('issuer_store-implementer')!;
    expect(brief.codeFence).toContain('src/shop-issuer.ts');
    expect(JSON.stringify(brief)).not.toContain('bank-issuer.ts');
  });

  it('takes no file of ours out of a fence by naming the same path in its own folder', () => {
    pair(link, 'src/types.ts');
    for (const agent of ['issuer_store-implementer', 'shop-core-owner']) {
      const brief = composeAgentBrief(agent)!;
      expect(brief.codeFence).toContain('src/types.ts');
      expect(brief.sharedPaths ?? []).not.toContain('src/types.ts');
    }
  });

  it('is drawn with the component of its own project, or with none that is not in the model', () => {
    pair(link);
    const model = buildCanvasModel([]);
    const ours = model.types.filter((t) => t.componentClass === 'issuer_store').map((t) => t.id);
    expect(ours).toEqual(['issuer']);
    for (const t of model.types) if (t.id !== 'issuer') expect([undefined, 'bank::issuer_store']).toContain(t.componentClass);
  });
});

describe('two members of one family whose Stores share an id, neither naming the other', () => {
  it('holds no invariant of the sibling against ours, judged from our own root', () => {
    const top = path.join(tempDir(cleanups, 'wairon-siblings-'), 'top');
    projectYaml(top, { id: 'top', name: 'top', members: { shop: 'shop', bank: 'tools/bank' } });
    system(top, 'top');
    project(path.join(top, 'tools', 'bank'), 'bank', { invariant: 'one-name', asserts: true, file: 'src/bank-issuer.ts' });
    project(path.join(top, 'shop'), 'shop', { file: 'src/shop-issuer.ts' });
    for (const root of [path.join(top, 'shop'), path.join(top, 'tools', 'bank'), top]) {
      setProjectRoot(root);
      invalidateSpecCache();
      expect(validateProject().issues.filter((i) => /INVARIANT/.test(i.code)), root).toEqual([]);
    }
  });

  it('still asks our own invariant of our own Store', () => {
    const top = path.join(tempDir(cleanups, 'wairon-siblings-'), 'top');
    projectYaml(top, { id: 'top', name: 'top', members: { shop: 'shop', bank: 'tools/bank' } });
    system(top, 'top');
    project(path.join(top, 'tools', 'bank'), 'bank', { invariant: 'one-name', asserts: true, file: 'src/bank-issuer.ts' });
    project(path.join(top, 'shop'), 'shop', { invariant: 'known-name', file: 'src/shop-issuer.ts' });
    setProjectRoot(path.join(top, 'shop'));
    invalidateSpecCache();
    const found = validateProject().issues.filter((i) => /INVARIANT/.test(i.code));
    expect(found.map((i) => i.code)).toEqual(['UNASSERTED_INVARIANT']);
    expect(found[0].message).toContain('issuer.known-name');
  });
});
