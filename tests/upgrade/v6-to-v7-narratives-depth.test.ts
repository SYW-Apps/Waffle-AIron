import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import * as upgrade from '../../src/upgrade/index.js';
import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, listProjectRoots } from '../../src/core/specs.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { readLockJson, tempRoot, writeProject, writeV6Lock } from '../helpers/v6-project.js';

// ---------------------------------------------------------------------------
// A wairon 6 family whose settings say `designDepth: narratives`, a value
// wairon 6 accepted and wairon 7's schema refuses. The upgrade reads the family
// through its own reading of the older configuration, so no root's members are
// missed, moves the value, and leaves every other character of the file.
// ---------------------------------------------------------------------------

const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const configFile = (root: string): string => path.join(root, '.wai', 'project.yaml');
const configText = (root: string): string => fs.readFileSync(configFile(root), 'utf8');
const locked = (root: string): boolean => fs.existsSync(path.join(root, '.wai', 'lock.json'));

/** Give a project's file the depth wairon 6 took, written by hand: a comment beside it, CRLF endings. */
function sayNarratives(root: string): void {
  const text = configText(root).replace(/^rules:.*(?:\r?\n .*)*$/m, 'rules:\n  # as deep as it goes\n  designDepth: narratives # agreed in May');
  fs.writeFileSync(configFile(root), text.replace(/\r?\n/g, '\r\n'));
}

interface Family { root: string; kid: string; part: string }

/** A top with a member project and a part in its own folder, each project locked by wairon 6; the named ones say `narratives`. */
function family(...narratives: ('root' | 'kid')[]): Family {
  const root = tempRoot('wairon-upg-depth-');
  roots.push(root);
  const kid = path.join(root, 'packages', 'kid');
  const part = path.join(root, 'services', 'jobs');
  const depth = { rules: { designDepth: 'implementations' } };
  writeProject(root, 'parent', { ...depth, members: { kid: 'packages/kid', jobs: 'services/jobs' } });
  writeProject(kid, 'kid', depth);
  // A part: specs in its own folder, no L0, no id, no lock.
  writeProject(part, 'jobs');
  fs.rmSync(configFile(part));
  fs.rmSync(path.join(part, '.wai', 'specs', '.index.yaml'));
  writeV6Lock(kid);
  writeV6Lock(root);
  const at = { root, kid };
  for (const name of narratives) sayNarratives(at[name]);
  return { root, kid, part };
}

/** What a process that opened the project before the upgrade did (`wairon dev`, a hosted start): scan its tree, its settings refused. */
function openedBefore(root: string): void {
  runWithProjectRoot(root, () => { listProjectRoots(); });
}

describe('wairon upgrade — a designDepth of `narratives`', () => {
  it.each<[string, ('root' | 'kid')[]]>([['the top', ['root']], ['a member', ['kid']], ['both', ['root', 'kid']]])(
    'in %s: the whole family upgrades in one go, also in a process that read it before', (_name, where) => {
      const { root, kid, part } = family(...where);
      openedBefore(root);
      const before = new Map([root, kid].map((r) => [r, configText(r)]));
      const plan = upgrade.plan(root);
      expect(plan.refusal).toBeUndefined();
      // No root's members are missed for its unreadable settings.
      expect(plan.steps.map((s) => s.project).sort()).toEqual([root, kid, part].sort());
      for (const [name, dir] of [['root', root], ['kid', kid]] as const) {
        const moved = plan.steps.find((s) => s.project === dir)!.changes.filter((c) => /rules\.designDepth/.test(c.description));
        expect(moved).toEqual(where.includes(name)
          ? [{ description: 'project.yaml: rules.designDepth: narratives becomes implementations, which now means the same', design: true }]
          : []);
      }
      // Planning wrote nothing live, and no finding of the plan is about settings that do not read.
      for (const [dir, text] of before) expect(configText(dir)).toBe(text);
      expect(JSON.stringify(plan.findings)).not.toMatch(/designDepth|retired/);

      const report = upgrade.apply(plan);
      expect(report.failure).toBeUndefined();
      expect(report.committed).toBe(true);
      expect(report.stamped.sort()).toEqual([root, kid].sort());
      expect(report.relock.sort()).toEqual([root, kid].filter((_r, i) => where.includes((['root', 'kid'] as const)[i])).sort());
      for (const dir of [root, kid]) {
        expect(projectConfigRepositoryAt(dir).load()?.rules.designDepth).toBe('implementations');
        expect(readLockJson(dir).format).toBe(4);
        expect(locked(dir)).toBe(true);
      }
      for (const name of where) {
        const text = configText({ root, kid }[name]);
        expect(text).toContain('\r\n  # as deep as it goes\r\n  designDepth: implementations # agreed in May\r\n');
        expect(text).not.toMatch(/[^\r]\n/);
      }
      // The same process finds the family current: what it read before is not served.
      expect(upgrade.plan(root).steps).toEqual([]);
    });

  it('a flow-style file is moved too, its member not missed', () => {
    const { root, kid } = family();
    fs.writeFileSync(configFile(root), `{ schemaVersion: "1.0.0", id: parent, name: parent, rules: { designDepth: "narratives" }, members: { kid: packages/kid, jobs: services/jobs }, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }\n`);
    const report = upgrade.apply(upgrade.plan(root));
    expect(report.committed).toBe(true);
    expect(report.stamped).toContain(kid);
    expect(projectConfigRepositoryAt(root).load()).toMatchObject({ waironMajor: 7, rules: { designDepth: 'implementations' } });
  });
});

describe('wairon upgrade — settings wairon 7 cannot read', () => {
  const refusalOf = (root: string): string => {
    const before = configText(root);
    const plan = upgrade.plan(root);
    expect(plan.rehearsal).toBeUndefined();
    expect(upgrade.apply(plan).committed).toBe(false);
    expect(configText(root)).toBe(before);
    return plan.refusal ?? '';
  };

  it('are refused, naming each field and what it takes, with or without `narratives` beside them', () => {
    for (const where of [[], ['kid']] as const) {
      const { root, kid } = family(...where);
      // wairon 6 ignored both keys.
      fs.appendFileSync(configFile(kid), 'stages: x\r\nhistory: 3\r\n');
      const refusal = refusalOf(root);
      expect(refusal.startsWith(`${kid}: `)).toBe(true);
      expect(refusal).toContain('stages: Expected array, received string; history: Expected object, received number.');
      expect(refusal).toMatch(/run `wairon upgrade` again/);
      expect(refusal).not.toMatch(/designDepth|"code"|wairon 5/);
    }
  });

  it('a depth the upgrade cannot move alone is refused, naming the live root and the value to write', () => {
    const { root } = family();
    fs.writeFileSync(configFile(root), configText(root).replace(/^rules:.*(?:\r?\n .*)*$/m, 'x-depth: &d narratives\nrules:\n  designDepth: *d'));
    const refusal = refusalOf(root);
    expect(refusal).toContain(`at ${root}: `);
    expect(refusal).toContain('`rules.designDepth: implementations`');
  });
});
