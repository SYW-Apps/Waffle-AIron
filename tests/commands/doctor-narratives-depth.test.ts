import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, listProjectRoots, saveSpec, saveSystemSpec } from '../../src/core/specs.js';
import { loadProjectConfig } from '../../src/core/index.js';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { runDoctor } from '../../src/commands/doctor.js';

// ---------------------------------------------------------------------------
// `wairon doctor` and `doctor --fix` on a tree stamped with the running major
// whose rules.designDepth is still `narratives` (cli_runner_impl.runDoctor
// steps 3-7, 24-44, 58-61 and 71): the value makes the configuration
// unreadable, so it is read off, and moved, before the configuration is.
// ---------------------------------------------------------------------------

const now = '2026-12-07T00:00:00.000Z';
const originalCwd = process.cwd();
const made: string[] = [];

beforeEach(() => {
  process.env.WAIRON_PACKS_DIR = tempDir('packs');
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  delete process.env.WAIRON_PACKS_DIR;
  for (const dir of made.splice(0)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* win file locks */ } }
});

function tempDir(tag: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wrn-doc-${tag}-`)));
  made.push(dir);
  return dir;
}

interface ProjectForm {
  id: string;
  members?: Record<string, unknown>;
  rules?: Record<string, unknown>;
  major?: number;
  /** The subsystem's designDepth. */
  depth?: string;
  extra?: Record<string, unknown>;
}

const configFile = (root: string): string => path.join(root, '.wai', 'project.yaml');
const specFile = (root: string, id: string): string => path.join(root, '.wai', 'specs', 'subsystems', `${id}.yaml`);
const read = (file: string): Record<string, any> => parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, any>;

/** A project with one subsystem, its configuration written in its final form last. */
function project(root: string, form: ProjectForm): void {
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  const config = {
    schemaVersion: '1.0.0', id: form.id, waironMajor: WAIRON_MAJOR, name: form.id, projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  };
  fs.writeFileSync(configFile(root), serializeYaml(config));
  runWithProjectRoot(root, () => {
    saveSystemSpec({ schemaVersion: '1.0.0', name: form.id, vision: 'a doctor fixture', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    saveSpec('subsystem', {
      id: `${form.id}_core`, name: 'core', description: 'the core', parentSystem: form.id, publicInterfaces: [], trustedLinks: [],
      status: 'draft', createdAt: now, updatedAt: now,
    } as never);
  });
  if (form.depth) {
    const file = fs.existsSync(specFile(root, `${form.id}_core`))
      ? specFile(root, `${form.id}_core`)
      : path.join(root, '.wai', 'specs', `${form.id}_core`, '.index.yaml');
    fs.writeFileSync(file, serializeYaml({ ...read(file), designDepth: form.depth }));
  }
  fs.writeFileSync(configFile(root), serializeYaml({
    ...config, waironMajor: form.major ?? WAIRON_MAJOR,
    ...(form.members ? { members: form.members } : {}), ...(form.rules ? { rules: form.rules } : {}), ...form.extra,
  }));
  invalidateSpecCache();
}

const NARRATIVES = { designDepth: 'narratives' };

/** Every file under a root, by relative path, with its content. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
  }
  return out;
}

async function doctor(root: string, options: { fix?: boolean } = {}): Promise<string> {
  process.chdir(root);
  setProjectRoot(root);
  const log = console.log as unknown as ReturnType<typeof vi.fn>;
  log.mockClear();
  await runDoctor({ ...options, yes: true });
  return log.mock.calls.map((c) => String(c[0])).join('\n');
}

/** The printed lines holding a text. */
const lines = (out: string, needle: string): string => out.split('\n').filter((l) => l.includes(needle)).join('\n');
/** What a zod issue list looks like once stringified: nothing doctor prints. */
const SCHEMA_DUMP = /"code":|invalid_value|invalid_enum_value|"path": \[/;

describe('wairon doctor on a rules.designDepth of narratives', () => {
  it('names the value, what it becomes and the command, writes nothing, and reaches its summary', async () => {
    const root = tempDir('top');
    project(root, { id: 'shop', rules: NARRATIVES });
    const before = snapshot(root);
    const out = await doctor(root);
    expect(out).toMatch(/Major: written by wairon 7, the running major/);
    expect(lines(out, 'project.yaml is invalid')).toMatch(/rules\.designDepth: `narratives` is retired: write `implementations`.*wairon doctor --fix/);
    expect(lines(out, 'project.yaml: rules.designDepth')).toMatch(/"narratives" is retired and would become "implementations"/);
    expect(out).toMatch(/Run `wairon doctor --fix` to retire them.*approval re-opens/);
    expect(out).toMatch(/Summary:/);
    expect(out).not.toMatch(SCHEMA_DUMP);
    // The Major line stands before the configuration's.
    expect(out.indexOf('Major:')).toBeLessThan(out.indexOf('project.yaml is invalid'));
    expect(snapshot(root)).toEqual(before);
  });

  it('--fix moves it before the configuration is first read, and the other fixes then run', async () => {
    const root = tempDir('fix');
    project(root, { id: 'shop', rules: NARRATIVES, depth: 'narratives' });
    // The process read the project before: its cached reading must not outlive the move.
    setProjectRoot(root);
    listProjectRoots();
    const out = await doctor(root, { fix: true });
    expect(out).toMatch(/moved rules\.designDepth in project\.yaml from narratives to implementations/i);
    expect(out).toMatch(/moved 1 subsystem\(s\) to designDepth implementations/i);
    expect(out).toMatch(/the approval re-opens and the human re-locks/);
    expect(out).toMatch(/Regenerated context files/);
    expect(out).toMatch(/project\.yaml is valid/);
    expect(out).not.toMatch(/--fix skipped/);
    expect(read(configFile(root)).rules.designDepth).toBe('implementations');
    expect(loadProjectConfig()?.rules.designDepth).toBe('implementations');
    // A second run has nothing left to move.
    const again = await doctor(root, { fix: true });
    expect(again).not.toMatch(/designDepth/);
  });

  it('a field refused for another reason is the person\'s to correct first, by path and reason', async () => {
    const root = tempDir('bad');
    project(root, { id: 'shop', rules: NARRATIVES, extra: { stages: 'x' } });
    const out = await doctor(root);
    const invalid = lines(out, 'project.yaml is invalid');
    expect(invalid).toMatch(/stages: /);
    expect(invalid).toMatch(/rules\.designDepth: `narratives` is retired/);
    expect(invalid).toMatch(/Correct stages in \.wai\/project\.yaml first: `wairon doctor --fix` repairs no spec until then/);
    expect(out).not.toMatch(SCHEMA_DUMP);
    expect(out).toMatch(/Summary:/);
    // --fix moves the depth, says what stops the rest, and touches no spec.
    const fixed = await doctor(root, { fix: true });
    expect(fixed).toMatch(/moved rules\.designDepth in project\.yaml/i);
    expect(fixed).not.toMatch(/Regenerated context files/);
    expect(fixed).not.toMatch(SCHEMA_DUMP);
    expect(read(configFile(root)).rules.designDepth).toBe('implementations');
  });

  it('leaves another major\'s value to its upgrade: no value to write by hand, no --fix promised for it', async () => {
    const root = tempDir('older');
    project(root, { id: 'shop', rules: NARRATIVES, major: WAIRON_MAJOR - 1 });
    const before = snapshot(root);
    const out = await doctor(root);
    expect(lines(out, 'Major:')).toMatch(/wairon upgrade/);
    const config = lines(out, '.wai/project.yaml');
    expect(config).toMatch(/rules\.designDepth/);
    expect(config).toMatch(/`wairon upgrade` moves/);
    expect(config).not.toMatch(/write `implementations`/);
    expect(out).not.toMatch(/Narrative detail/);
    expect(out).toMatch(/Summary:/);
    await doctor(root, { fix: true });
    expect(snapshot(root)).toEqual(before);
  });
});

describe('wairon doctor on members with a rules.designDepth of narratives', () => {
  /** shop > app (in packages/app) > deep (in packages/app/lib/deep), and tools inside; each form over the plain one. */
  function family(forms: { app?: Partial<ProjectForm>; deep?: Partial<ProjectForm>; tools?: Partial<ProjectForm> }): { top: string; app: string; deep: string; tools: string } {
    const top = tempDir('family');
    const app = path.join(top, 'packages', 'app');
    const deep = path.join(app, 'lib', 'deep');
    const tools = path.join(top, 'packages', 'tools');
    project(deep, { id: 'deep', ...forms.deep });
    project(app, { id: 'app', members: { deep: 'lib/deep' }, ...forms.app });
    project(tools, { id: 'tools', ...forms.tools });
    project(top, { id: 'shop', members: { app: 'packages/app', tools: 'packages/tools' } });
    return { top, app, deep, tools };
  }

  it('plain: names the member, what the value becomes and where --fix runs, and still plans the others', async () => {
    const f = family({ app: { rules: NARRATIVES }, tools: { depth: 'narratives' } });
    const before = snapshot(f.top);
    const out = await doctor(f.top);
    expect(lines(out, 'member app: rules.designDepth')).toMatch(/"narratives" is retired and would become "implementations".*`wairon doctor --fix` here.*once its configuration reads/);
    expect(lines(out, 'member tools: ')).toMatch(/1 spec\(s\) declaring the retired narrative detail/);
    expect(out).not.toMatch(SCHEMA_DUMP);
    expect(snapshot(f.top)).toEqual(before);
  });

  it('--fix: moves the member\'s value, and repairs the members it declares once it reads', async () => {
    const f = family({ app: { rules: NARRATIVES }, deep: { rules: NARRATIVES } });
    const out = await doctor(f.top, { fix: true });
    expect(out).toMatch(/\[app\].*moved rules\.designDepth in project\.yaml/i);
    expect(out).toMatch(/\[deep\].*moved rules\.designDepth in project\.yaml/i);
    expect(out).toMatch(/\[app\] Regenerated context files/);
    expect(out).toMatch(/\[deep\] Regenerated context files/);
    expect(read(configFile(f.app)).rules.designDepth).toBe('implementations');
    expect(read(configFile(f.deep)).rules.designDepth).toBe('implementations');
    expect(out).not.toMatch(/member app: rules\.designDepth|member deep: rules\.designDepth/);
  });

  it('a member another major wrote is named with `wairon upgrade`, never repaired, and keeps no other from being repaired', async () => {
    const f = family({ app: { rules: NARRATIVES, major: WAIRON_MAJOR - 1 }, tools: { rules: NARRATIVES } });
    const appBefore = fs.readFileSync(configFile(f.app), 'utf8');
    const plain = await doctor(f.top);
    expect(lines(plain, 'member app: written by')).toMatch(new RegExp(`wairon ${WAIRON_MAJOR - 1}.*\`wairon upgrade\` in `));
    expect(lines(plain, 'member tools: ')).toMatch(/rules\.designDepth/);
    const fixed = await doctor(f.top, { fix: true });
    expect(lines(fixed, '[app]')).toMatch(/`wairon upgrade` in /);
    expect(lines(fixed, '[tools]')).toMatch(/moved rules\.designDepth/i);
    expect(fs.readFileSync(configFile(f.app), 'utf8')).toBe(appBefore);
    expect(read(configFile(f.tools)).rules.designDepth).toBe('implementations');
  });

  it('a member whose configuration is refused for another reason is reported with it, the others still handled', async () => {
    const f = family({ app: { extra: { stages: 'x' } }, tools: { rules: NARRATIVES } });
    const plain = await doctor(f.top);
    expect(lines(plain, 'member app: its .wai/project.yaml is invalid')).toMatch(/stages: /);
    expect(lines(plain, 'member tools: ')).toMatch(/rules\.designDepth/);
    expect(plain).not.toMatch(SCHEMA_DUMP);
    const fixed = await doctor(f.top, { fix: true });
    expect(lines(fixed, '[app]')).toMatch(/stages: /);
    expect(lines(fixed, '[tools]')).toMatch(/moved rules\.designDepth/i);
    expect(fixed).not.toMatch(SCHEMA_DUMP);
  });

  it('a member outside the root is named with the command for its own directory: the fix, or the upgrade', async () => {
    const parent = tempDir('siblings');
    const top = path.join(parent, 'shop');
    const side = path.join(parent, 'side');
    const old = path.join(parent, 'old');
    project(side, { id: 'side', rules: NARRATIVES });
    project(old, { id: 'old', rules: NARRATIVES, major: WAIRON_MAJOR - 1 });
    project(top, { id: 'shop', members: { side: '../side', old: '../old' } });
    const before = [fs.readFileSync(configFile(side), 'utf8'), fs.readFileSync(configFile(old), 'utf8')];
    const plain = await doctor(top);
    expect(lines(plain, 'member side: ')).toContain(`run \`wairon doctor --fix\` in ${side}`);
    expect(lines(plain, 'member old: ')).toContain(`\`wairon upgrade\` in ${old}`);
    const fixed = await doctor(top, { fix: true });
    expect(lines(fixed, '[side]')).toContain('`wairon doctor --fix`');
    expect(lines(fixed, '[side]')).toContain(side);
    expect(lines(fixed, '[old]')).toContain(`\`wairon upgrade\` in ${old}`);
    expect([fs.readFileSync(configFile(side), 'utf8'), fs.readFileSync(configFile(old), 'utf8')]).toEqual(before);
  });
});
