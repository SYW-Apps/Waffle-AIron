import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

const STAMP = `createdAt: '2026-06-10T22:00:00Z'\nupdatedAt: '2026-06-10T22:00:00Z'\n`;

/** A temp project holding one subsystem, an entry Portal with one method, and the given types and method params. */
function withProject(opts: { types: string[]; exports?: string; params?: string }, run: (issues: { code: string; specId?: string; message: string }[]) => void): void {
  invalidateSpecCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-type-shadow-'));
  const wai = path.join(dir, '.wai');
  const specs = path.join(wai, 'specs');
  for (const sub of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) fs.mkdirSync(path.join(specs, sub), { recursive: true });
  fs.writeFileSync(path.join(wai, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'test-project', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: { noOverlappingOwnership: true, requireOwnedPaths: true, metaAgentTags: ['meta'], enforceReproducibility: true },
  }));
  fs.writeFileSync(path.join(specs, '.index.yaml'), `schemaVersion: 1.0.0\nname: TestSystem\nvision: A system for testing\n${STAMP}`);
  fs.writeFileSync(path.join(specs, 'subsystems', 'sub-a.yaml'),
    `schemaVersion: 1.0.0\nid: sub-a\nname: SubsystemA\ndescription: Subsystem A description\nparentSystem: TestSystem\npublicInterfaces:\n  - details: public api\n    component: comp-entry\n${opts.exports ?? ''}${STAMP}`);
  for (const id of opts.types) {
    fs.writeFileSync(path.join(specs, 'types', `${id}.yaml`),
      `schemaVersion: 1.0.0\nid: ${id}\nkind: value-object\nname: ${id}\nsubsystem: sub-a\nfields:\n  - name: id\n    type: string\n${STAMP}`);
  }
  fs.writeFileSync(path.join(specs, 'components', 'comp-entry.yaml'),
    `schemaVersion: 1.0.0\nid: comp-entry\nname: EntryPortal\ndescription: Entry portal\nsubsystem: sub-a\ncomponentType: Portal\ntransport: HTTP\ninvokedBy:\n  kind: entry\n  caller: Clients outside the design\ndependsOn: []\n${STAMP}`);
  fs.writeFileSync(path.join(specs, 'interfaces', 'icomp-entry.yaml'),
    `schemaVersion: 1.0.0\nid: icomp-entry\nname: IEntryPortal\ndescription: Entry portal contract\ncomponent: comp-entry\nmethods:\n  - name: entryMethod\n    description: entry method\n    signature: "entryMethod(): void"\n${opts.params ?? ''}    returns: "void"\n    endpoint:\n      transport: HTTP\n      method: POST\n      path: /entry\n${STAMP}`);
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  try {
    run(validateProject().issues as { code: string; specId?: string; message: string }[]);
  } finally {
    invalidateSpecCache();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('TYPE_NAME_SHADOWED_BY_VOCABULARY', () => {
  it('flags a type whose id is type vocabulary, ignoring case, and not a normal type', () => {
    withProject({ types: ['promise', 'invoice'] }, (issues) => {
      const hits = issues.filter((i) => i.code === 'TYPE_NAME_SHADOWED_BY_VOCABULARY');
      expect(hits.map((h) => h.specId)).toEqual(['promise']);
      expect(hits[0].message).toContain('Rename type "promise" (sdd_rename_type)');
      expect(hits[0].message).toContain('alias::name');
    });
  });

  it('flags an export whose public name is type vocabulary', () => {
    withProject({ types: ['invoice'], exports: '  - details: the invoice\n    typeDef: invoice\n    as: list\n' }, (issues) => {
      const hits = issues.filter((i) => i.code === 'TYPE_NAME_SHADOWED_BY_VOCABULARY');
      expect(hits).toHaveLength(1);
      expect(hits[0].specId).toBe('sub-a');
      expect(hits[0].message).toContain('"list"');
    });
  });

  it('says nothing for a type and an export with ordinary names', () => {
    withProject({ types: ['invoice'], exports: '  - details: the invoice\n    typeDef: invoice\n    as: billing-invoice\n' }, (issues) => {
      expect(issues.filter((i) => i.code === 'TYPE_NAME_SHADOWED_BY_VOCABULARY')).toEqual([]);
    });
  });
});

describe('UNUSED_TYPE over positions that do not parse', () => {
  const param = (type: string): string => `    params:\n      - name: x\n        type: "${type}"\n        description: the input\n`;

  it('a type named only before a trailing note, or inside a tuple, is not unused', () => {
    withProject({ types: ['foo', 'bar'], params: `    params:\n      - name: x\n        type: "foo (the note)"\n        description: the input\n      - name: y\n        type: "(bar, string)"\n        description: the pair\n` }, (issues) => {
      expect(issues.filter((i) => i.code === 'UNUSED_TYPE')).toEqual([]);
    });
  });

  it('a type nothing names is still unused', () => {
    withProject({ types: ['foo', 'lonely'], params: param('foo (the note)') }, (issues) => {
      expect(issues.filter((i) => i.code === 'UNUSED_TYPE').map((i) => i.specId)).toEqual(['lonely']);
    });
  });
});

describe('a bare generic head that is also a type of this project', () => {
  const param = (type: string): string => `    params:\n      - name: x\n        type: "${type}"\n        description: the input\n`;

  it('names that type and the rename, never the generic form', () => {
    withProject({ types: ['record'], params: param('Record') }, (issues) => {
      const hit = issues.find((i) => i.code === 'TYPE_EXPRESSION_INVALID');
      expect(hit?.message).toContain('Rename the type "record" of this project (sdd_rename_type)');
      expect(hit?.message).toContain('Do not write map<...>');
    });
  });

  it('keeps the generic advice when no type carries the name', () => {
    withProject({ types: ['invoice'], params: param('Record') }, (issues) => {
      const hit = issues.find((i) => i.code === 'TYPE_EXPRESSION_INVALID');
      expect(hit?.message).toContain('Write map<...> instead');
      expect(hit?.message).not.toContain('sdd_rename_type');
    });
  });
});
