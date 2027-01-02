import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache, loadSystemSpec, loadSubsystemSpecs, loadInterfaceSpecs } from '../../src/core/specs.js';
import { copyInto } from '../../src/core/clone.js';
import { validateProject } from '../../src/core/validation.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// Clone phase 3: `--language`. A design-only TypeScript project cloned to
// Rust and to C# validates as the source does, keeps its method names, and its
// briefs spell each method in the new language; L1 overrides naming another
// language are cleared; a name the new language reserves is reported.
// ---------------------------------------------------------------------------

const now = new Date().toISOString();
const cleanups: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

/**
 * A TypeScript source: subsystem `core` (no override) holding the parcel desk,
 * subsystem `web` overriding targetLanguage to typescript, subsystem `tools`
 * overriding it to python. The desk's contract holds addParcel, findParcel and
 * the extra method names given.
 */
function source(extraMethods: string[] = [], systemLanguage: string | null = 'typescript'): { src: string; parent: string } {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wai-clone-lang-')));
  cleanups.push(parent);
  const src = path.join(parent, 'src');
  fs.mkdirSync(path.join(src, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(src, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nid: src\nname: Src\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
  bind(src);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'Src', vision: 'parcels', boundaries: [], globalRequirements: [],
    ...(systemLanguage ? { targetLanguage: systemLanguage } : {}), createdAt: now, updatedAt: now,
  });
  const subsystem = (id: string, targetLanguage?: string): SubsystemSpec => ({
    id, name: id, description: `the ${id} subsystem`, parentSystem: 'Src', publicInterfaces: [], trustedLinks: [],
    status: 'complete', ...(targetLanguage ? { targetLanguage } : {}), createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', subsystem('core'));
  saveSpec('subsystem', subsystem('web', 'TypeScript'));
  saveSpec('subsystem', subsystem('tools', 'python'));
  const component = {
    id: 'parcel_desk', name: 'Parcel Desk', description: 'books and finds parcels', subsystem: 'core', componentType: 'Orchestrator',
    owns: [], dependsOn: [], status: 'complete', invokedBy: { kind: 'entry', caller: 'a test' }, createdAt: now, updatedAt: now,
  } as unknown as ComponentSpec;
  saveSpec('component', component);
  const names = ['addParcel', 'findParcel', ...extraMethods];
  const contract = {
    id: 'iparcel_desk', name: 'IParcelDesk', description: 'the parcel desk', component: 'parcel_desk', status: 'complete', createdAt: now, updatedAt: now,
    methods: names.map((name) => ({ name, description: `${name} a parcel`, signature: `${name}(parcel: string): void`, returns: 'void', params: [{ name: 'parcel', type: 'string', description: 'the parcel' }] })),
  } as unknown as InterfaceSpec;
  saveSpec('interface', contract);
  const impl = {
    id: 'parcel_desk_impl', name: 'Parcel Desk Implementation', description: 'the desk', contract: 'iparcel_desk', status: 'complete', createdAt: now, updatedAt: now,
    methods: names.map((name) => ({ name, narrative: [{ stepNumber: 1, description: 'Done', type: 'return', outcome: 'done' }] })),
  } as unknown as ImplementationSpec;
  saveSpec('implementation', impl);
  return { src, parent };
}

/** The errors' and warnings' codes, sorted: what `validate --ci` judges. */
function failingCodes(root: string): string[] {
  const config = projectConfigRepositoryAt(root).load();
  const result = runWithProjectRoot(root, () => {
    invalidateSpecCache();
    return validateProject({ rules: config?.rules, projectType: config?.projectType, memberDepth: 0 });
  });
  return result.issues.filter((i) => i.severity !== 'notice').map((i) => i.code).sort();
}

function codesOf(root: string, code: string): string[] {
  const config = projectConfigRepositoryAt(root).load();
  const result = runWithProjectRoot(root, () => {
    invalidateSpecCache();
    return validateProject({ rules: config?.rules, projectType: config?.projectType, memberDepth: 0 });
  });
  return result.issues.filter((i) => i.code === code).map((i) => i.message);
}

describe('clone --language: TypeScript to Rust and to C#', () => {
  for (const [language, addParcel, section] of [
    ['rust', 'add_parcel', '## Types in rust'],
    ['csharp', 'AddParcel', '## Method names in csharp'],
  ] as const) {
    it(`a clone to ${language} validates as the source does, keeps its method names and briefs them in ${language}`, () => {
      const { src, parent } = source();
      const sourceCodes = failingCodes(src);
      const dest = path.join(parent, `clone-${language}`);
      bind(src);
      const report = copyInto(dest, { id: `clone-${language}`, language });
      expect(report.plan.language).toBe(language);
      // The L0 names the new language; both overrides name another language, so both are cleared and listed.
      expect(report.plan.subsystemLanguagesCleared).toEqual({ web: 'TypeScript', tools: 'python' });
      bind(dest);
      expect(loadSystemSpec()?.targetLanguage).toBe(language);
      const overrides = Object.fromEntries(loadSubsystemSpecs().filter((s) => !s.id.includes('::')).map((s) => [s.id, s.targetLanguage ?? null]));
      expect(overrides).toEqual({ core: null, web: null, tools: null });
      // Method names are neutral: unchanged.
      expect(loadInterfaceSpecs().find((c) => c.id === 'iparcel_desk')!.methods.map((m) => m.name)).toEqual(['addParcel', 'findParcel']);
      // The clone validates as the source does.
      expect(failingCodes(dest)).toEqual(sourceCodes);
      // Its brief spells each method in the new language.
      vi.spyOn(process, 'cwd').mockReturnValue(dest);
      const brief = composeAgentBrief('parcel_desk').instructions;
      expect(brief).toContain(section);
      expect(brief).toContain(`contract method \`addParcel\` is \`${addParcel}\` in this ${language} code`);
    });
  }

  it('leaves an override already naming the new language in place and unlisted', () => {
    const { src, parent } = source();
    bind(src);
    const report = copyInto(path.join(parent, 'clone-py'), { id: 'clone-py', language: 'Python' });
    expect(report.plan.language).toBe('Python');
    expect(report.plan.subsystemLanguagesCleared).toEqual({ web: 'TypeScript' });
    bind(path.join(parent, 'clone-py'));
    expect(loadSubsystemSpecs().find((s) => s.id === 'tools')!.targetLanguage).toBe('python');
  });

  it('reports a name the new language reserves: escaped in Rust, never renamed', () => {
    const { src, parent } = source(['match']);
    expect(codesOf(src, 'RESERVED_IDENTIFIER_ESCAPED')).toEqual([]);
    bind(src);
    const dest = path.join(parent, 'clone-rs');
    copyInto(dest, { id: 'clone-rs', language: 'rust' });
    expect(codesOf(dest, 'RESERVED_IDENTIFIER_ESCAPED').length).toBeGreaterThan(0);
    bind(dest);
    expect(loadInterfaceSpecs().find((c) => c.id === 'iparcel_desk')!.methods.map((m) => m.name)).toContain('match');
  });
});

describe('clone --language: the language does not change', () => {
  it('the source\'s own language, in any case, changes nothing and may keep linkage', () => {
    const { src, parent } = source();
    bind(src);
    const report = copyInto(path.join(parent, 'same'), { id: 'same', language: ' TypeScript ', keepLinkage: true, dryRun: true });
    expect(report.plan.language).toBeNull();
    expect(report.plan.subsystemLanguagesCleared).toEqual({});
  });

  it('a source naming no language is read as typescript', () => {
    const { src, parent } = source([], null);
    bind(src);
    const same = copyInto(path.join(parent, 'same'), { id: 'same', language: 'typescript', keepLinkage: true, dryRun: true });
    expect(same.plan.language).toBeNull();
    const other = copyInto(path.join(parent, 'other'), { id: 'other', language: 'rust', dryRun: true });
    expect(other.plan.language).toBe('rust');
  });
});

describe('clone --language: refusals', () => {
  it('refuses a blank language and a language change with keepLinkage, writing nothing', () => {
    const { src, parent } = source();
    bind(src);
    const dest = path.join(parent, 'refused');
    expect(() => copyInto(dest, { id: 'refused', language: '  ' })).toThrow(/invalid-language/);
    expect(() => copyInto(dest, { id: 'refused', language: 'rust', keepLinkage: true })).toThrow(/language-with-linkage/);
    expect(fs.existsSync(dest)).toBe(false);
  });
});
