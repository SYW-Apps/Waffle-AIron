import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import type { CloneConfigChange } from '../../src/core/clone-plan.js';

// ---------------------------------------------------------------------------
// project_config_registry.recordClone — the one write that makes a copied
// configuration the clone's: its id (previousIds gone), clonedFrom, the
// design depth, the emptied debt register and every relocated location, each
// entry keeping its form and its other keys; refusals write nothing.
// ---------------------------------------------------------------------------

const now = '2026-12-12T00:00:00.000Z';
const cleanups: string[] = [];
afterEach(() => { for (const d of cleanups.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function project(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wai-record-clone-'));
  cleanups.push(dir);
  fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), text);
  return dir;
}

const SOURCE = `# the source's configuration
schemaVersion: 1.0.0
id: src
previousIds:
  - older
name: Src
members:
  inner: members/inner
  billing:
    source: ../sib-part
    description: the billing part
externals:
  lib:
    project: lib
    source: ../libs/lib
    use: ['*']
  objlib:
    source:
      path: ../libs/obj
catalogue: catalogue
extensions:
  packs:
    - ./packs/x.yaml
    - some-module
rules:
  designDepth: implementations
  conformance:
    carried:
      - kind: owed
        why: debt
        findings:
          - code: UNREALIZED_METHOD
            spec: a_impl
            at: run
createdAt: '${now}'
updatedAt: '${now}'
`;

function change(extra: Partial<CloneConfigChange> = {}): CloneConfigChange {
  return {
    id: 'cloned',
    clonedFrom: { project: 'src', stateId: 'sha256:abc', at: now },
    designDepth: 'interfaces',
    dropCarriedDebt: true,
    members: [{ alias: 'inner', from: 'members/inner', to: '../src/members/inner' }, { alias: 'billing', from: '../sib-part', to: 'billing' }],
    externals: [{ alias: 'lib', from: '../libs/lib', to: '../../libs/lib' }, { alias: 'objlib', from: '../libs/obj', to: '../../libs/obj' }],
    catalogue: '../src/catalogue',
    packPaths: [{ alias: './packs/x.yaml', from: './packs/x.yaml', to: '../src/packs/x.yaml' }],
    ...extra,
  };
}

describe('recordClone', () => {
  it('makes the configuration the clone\'s in one write, keeping each entry\'s form and comments', () => {
    const dir = project(SOURCE);
    expect(projectConfigRepositoryAt(dir).recordClone(change())).toBe(true);
    const text = fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8');
    expect(text).toContain("# the source's configuration");
    const doc = YAML.parse(text);
    expect(doc.id).toBe('cloned');
    expect(doc.previousIds).toBeUndefined();
    expect(doc.clonedFrom).toEqual({ project: 'src', stateId: 'sha256:abc', at: now });
    expect(doc.rules.designDepth).toBe('interfaces');
    expect(doc.rules.conformance).toBeUndefined();
    expect(doc.members).toEqual({ inner: '../src/members/inner', billing: { source: 'billing', description: 'the billing part' } });
    expect(doc.externals.lib).toEqual({ project: 'lib', source: '../../libs/lib', use: ['*'] });
    expect(doc.externals.objlib).toEqual({ source: { path: '../../libs/obj' } });
    expect(doc.catalogue).toBe('../src/catalogue');
    expect(doc.extensions.packs).toEqual(['../src/packs/x.yaml', 'some-module']);
  });

  it('drops ref and dir from a git part relocated to a contained path, and keeps them on a git location', () => {
    const git = SOURCE.replace(
      'billing:\n    source: ../sib-part\n    description: the billing part',
      'billing:\n    source: git@host:acme/billing.git#abc123\n    ref: main\n    dir: sub\n    description: the billing part',
    );
    expect(git).not.toBe(SOURCE);
    const dir = project(git);
    projectConfigRepositoryAt(dir).recordClone(change({ members: [{ alias: 'billing', from: 'git@host:acme/billing.git#abc123', to: 'billing' }] }));
    expect(YAML.parse(fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8')).members.billing).toEqual({ source: 'billing', description: 'the billing part' });
    const kept = project(git);
    projectConfigRepositoryAt(kept).recordClone(change({ members: [{ alias: 'billing', from: 'git@host:acme/billing.git#abc123', to: 'git@host:acme/billing.git#def456' }] }));
    expect(YAML.parse(fs.readFileSync(path.join(kept, '.wai', 'project.yaml'), 'utf8')).members.billing)
      .toEqual({ source: 'git@host:acme/billing.git#def456', ref: 'main', dir: 'sub', description: 'the billing part' });
  });

  it('refuses a bad id, an undeclared alias and an unheld pack entry, writing nothing', () => {
    const dir = project(SOURCE);
    const before = fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8');
    expect(() => projectConfigRepositoryAt(dir).recordClone(change({ id: 'Not An Id' }))).toThrow(/Refusing to record the clone/);
    expect(() => projectConfigRepositoryAt(dir).recordClone(change({ members: [{ alias: 'ghost', from: 'x', to: 'y' }] }))).toThrow(/member "ghost"/);
    expect(() => projectConfigRepositoryAt(dir).recordClone(change({ packPaths: [{ alias: './nope.yaml', from: './nope.yaml', to: 'z' }] }))).toThrow(/extensions\.packs entry/);
    expect(fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8')).toBe(before);
  });
});
