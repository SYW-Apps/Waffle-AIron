import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { loadProjectExtensions } from '../../src/core/extensions.js';
import {
  exportSddSkills,
  checkSkillFreshness,
  listSkillResources,
  readSkillResource,
  skillsDirForTarget,
} from '../../src/core/skills.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// ---------------------------------------------------------------------------
// A pack adjusts a builtin skill by filling its slots, through a practice. The
// builtin marks named slots; the practice's `fills` put text into them, and the
// project's practices selection decides which practices are in force. The text an
// agent reads is the same wherever it reaches it: the installed file, the freshness
// check and the MCP resource. A pack skill that still names `extends` no longer loads.
// ---------------------------------------------------------------------------

const created: string[] = [];

/** A project whose pack extends sdd-implement and also ships a standalone skill. */
function projectWithPack(skillsYaml: string, files: Record<string, string> = {}, practices?: Record<string, unknown>) {
  invalidateSpecCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-skillcomp-'));
  created.push(dir);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'p',
    projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
    extensions: { useGlobalPacks: false, packs: ['.wai/packs/appenser'] },
    ...(practices ? { practices } : {}),
    createdAt: '2026-07-03T10:00:00Z',
    updatedAt: '2026-07-03T10:00:00Z',
  }));

  const packDir = path.join(dir, '.wai', 'packs', 'appenser');
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, 'pack.yaml'), `name: appenser\nversion: 1.2.0\n${skillsYaml}`);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(packDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }

  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  return dir;
}

afterEach(() => {
  invalidateSpecCache();
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* win file locks */ }
  }
});

describe('a practice fills a builtin skill\'s slots', () => {
  const FILLS_YAML = `practices:
  - id: lean-code
    description: Build only the design.
    fills:
      - skill: sdd-implement
        slot: code-economy
        mode: replace
        text: Build exactly what the design says, and nothing else.
      - skill: sdd-review
        slot: depth
        mode: append
        text: Also read the tests a change touches.
`;
  const selected = { use: ['lean-code'] };

  it('puts the practice text into the slot, attributed, keeping the markers and the rest of the skill', () => {
    projectWithPack(FILLS_YAML, {}, selected);

    const composed = readSkillResource('sdd-implement');
    expect(composed).toContain('Skill: sdd-implement');
    expect(composed).toContain('<!-- slot: code-economy replaceable -->');
    expect(composed).toContain('*From practice "lean-code" (pack "appenser"):*');
    expect(composed).toContain('Build exactly what the design says, and nothing else.');
    expect(composed).not.toContain('Write clear code that does what the design says.');
    const review = readSkillResource('sdd-review');
    expect(review).toContain('Also read the tests a change touches.');
    expect(review).toContain('Use `sdd_find_references`');
  });

  it('keeps the BUILTIN frontmatter, so the skill stays wairon\'s', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    expect(readSkillResource('sdd-implement')).toMatch(/^---\r?\nname: sdd-implement/);
  });

  it('leaves the skill byte-identical to its template when the practice is not selected', () => {
    projectWithPack(FILLS_YAML);
    const templates = path.resolve(__dirname, '..', '..', 'plugins', 'wairon', 'skills');
    for (const untouched of ['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-narrative', 'sdd-implement', 'sdd-review']) {
      expect(readSkillResource(untouched)).toBe(fs.readFileSync(path.join(templates, untouched, 'SKILL.md'), 'utf-8'));
    }
  });

  it('publishes no separate resource for a practice', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    const ids = listSkillResources().map((d) => d.id);
    expect(ids).toEqual(['sdd-architect', 'sdd-auditor', 'sdd-delegate', 'sdd-implement', 'sdd-narrative', 'sdd-review']);
  });

  it('installs the composed builtin to disk', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    exportSddSkills(['claude']);

    const skillsDir = skillsDirForTarget('claude')!;
    const installed = fs.readFileSync(path.join(skillsDir, 'sdd-implement', 'SKILL.md'), 'utf-8');
    expect(installed.replace(/\r\n/g, '\n')).toBe(readSkillResource('sdd-implement').replace(/\r\n/g, '\n'));
    expect(installed).toContain('Build exactly what the design says, and nothing else.');
  });

  it('does NOT report a filled skill as permanently stale', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    exportSddSkills(['claude']);

    // The trap: comparing a filled skill against the raw TEMPLATE would mark it
    // stale forever, telling the user to run `generate` on a loop.
    const freshness = checkSkillFreshness('claude');
    expect(freshness.stale).toEqual([]);
    expect(freshness.missing).toEqual([]);
    expect(freshness.ok).toContain('sdd-implement');
  });

  it('reports a skill whose slot text moved as stale', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    exportSddSkills(['claude']);
    const cfg = path.join(process.cwd(), '.wai', 'project.yaml');
    const parsed = JSON.parse(fs.readFileSync(cfg, 'utf-8'));
    parsed.practices = {};
    fs.writeFileSync(cfg, JSON.stringify(parsed));
    expect(checkSkillFreshness('claude').stale).toContain('sdd-implement');
  });

  it('fills nothing when the pack is not loaded for the project', () => {
    projectWithPack(FILLS_YAML, {}, selected);
    const cfg = path.join(process.cwd(), '.wai', 'project.yaml');
    const parsed = JSON.parse(fs.readFileSync(cfg, 'utf-8'));
    parsed.extensions.packs = [];
    fs.writeFileSync(cfg, JSON.stringify(parsed));
    expect(readSkillResource('sdd-implement')).not.toContain('lean-code');
  });
});

describe('a NEW pack skill still stands on its own', () => {
  it('installs namespaced and publishes its own resource', () => {
    projectWithPack(`skills:
  - id: make-control-plane
    source: skills/cp/SKILL.md
    targets: [claude]
`, { 'skills/cp/SKILL.md': '---\nname: cp\ndescription: Control plane.\n---\n\nBody.\n' });

    expect(listSkillResources().map((d) => d.id)).toContain('appenser-make-control-plane');
    exportSddSkills(['claude']);
    const skillsDir = skillsDirForTarget('claude')!;
    expect(fs.existsSync(path.join(skillsDir, 'appenser-make-control-plane', 'SKILL.md'))).toBe(true);
  });
});

describe('a pack skill naming extends no longer loads', () => {
  it('reports a load error naming practice fills as the replacement', () => {
    projectWithPack(`skills:
  - extends: sdd-implement
    source: skills/x/SKILL.md
    targets: [claude]
`, { 'skills/x/SKILL.md': '---\nname: x\ndescription: d\n---\n\nBody.\n' });

    const errors = loadProjectExtensions().errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('appenser');
    expect(errors[0]).toMatch(/extends/);
    expect(errors[0]).toMatch(/practice whose `fills`/);
  });

  it('requires an id on every pack skill', () => {
    projectWithPack(`skills:
  - source: skills/x/SKILL.md
`, { 'skills/x/SKILL.md': 'body' });
    expect(loadProjectExtensions().errors[0]).toMatch(/id/);
  });
});
