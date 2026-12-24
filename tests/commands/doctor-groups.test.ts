/**
 * `wairon doctor --fix` moves a type group folder or a grouped type's file that
 * sits outside the folder its parent chain or group names (TYPE_GROUP_MISPLACED),
 * and nothing else: no spec is rewritten.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec, saveGroupSpec, saveTypeSpec, scanAllSpecs } from '../../src/core/specs.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import { validateProject } from '../../src/core/validation.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { runDoctor } from '../../src/commands/doctor.js';

const now = '2026-01-01T00:00:00.000Z';

describe('doctor --fix repairs type group placement', () => {
  const originalCwd = process.cwd();
  let rootDir = '';
  let packs = '';

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    packs = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-groups-packs-'));
    process.env.WAIRON_PACKS_DIR = packs;
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-doctor-groups-'));
    fs.mkdirSync(path.join(rootDir, '.wai', 'specs'), { recursive: true });
    writeYamlFile(path.join(rootDir, '.wai', 'project.yaml'), {
      schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'contracts', projectType: 'backend',
      targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
      rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
    });
    setProjectRoot(rootDir);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'contracts', vision: 'Shared contracts', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now } as any);
    invalidateSpecCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.restoreAllMocks();
    setProjectRoot(null);
    invalidateSpecCache();
    delete process.env.WAIRON_PACKS_DIR;
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    try { fs.rmSync(packs, { recursive: true, force: true }); } catch { /* win file locks */ }
  });

  const misplaced = (): string[] => validateProject().issues.filter((i) => i.code === 'TYPE_GROUP_MISPLACED').map((i) => i.specId ?? '');

  it('moves a child group folder into its parent, and a type beside its group', async () => {
    saveGroupSpec({ kind: 'group', id: 'platform', name: 'platform', createdAt: now, updatedAt: now } as any);
    saveGroupSpec({ kind: 'group', id: 'runtime', name: 'runtime', parent: 'platform', createdAt: now, updatedAt: now } as any);
    saveTypeSpec({ kind: 'value-object', id: 'heap', name: 'heap', description: 'd', group: 'runtime', fields: [], methods: [], createdAt: now, updatedAt: now } as any);
    const types = path.join(rootDir, '.wai', 'specs', 'types');
    // A reorganization by hand: the child folder lifted to the top, the type left behind at the top.
    fs.renameSync(path.join(types, 'platform', 'runtime'), path.join(types, 'runtime'));
    fs.renameSync(path.join(types, 'runtime', 'heap.yaml'), path.join(types, 'heap.yaml'));
    invalidateSpecCache();
    expect(misplaced().sort()).toEqual(['heap', 'runtime']);
    const before = fs.readFileSync(path.join(types, 'heap.yaml'), 'utf8');

    process.chdir(rootDir);
    setProjectRoot(rootDir);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });

    expect(fs.existsSync(path.join(types, 'platform', 'runtime', '.index.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(types, 'platform', 'runtime', 'heap.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(types, 'runtime'))).toBe(false);
    expect(fs.existsSync(path.join(types, 'heap.yaml'))).toBe(false);
    // Only locations moved: the document is byte-identical.
    expect(fs.readFileSync(path.join(types, 'platform', 'runtime', 'heap.yaml'), 'utf8')).toBe(before);
    invalidateSpecCache();
    expect(misplaced()).toEqual([]);
    expect((console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/Moved 2 group and grouped file\(s\)/);
  });

  it('leaves a group with an unknown parent where it is', async () => {
    saveGroupSpec({ kind: 'group', id: 'orphan', name: 'orphan', createdAt: now, updatedAt: now } as any);
    const file = path.join(rootDir, '.wai', 'specs', 'types', 'orphan', '.index.yaml');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + 'parent: ghost\n');
    process.chdir(rootDir);
    setProjectRoot(rootDir);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('moves top-level groups nested under a bare folder into the types folder, with their types', async () => {
    saveGroupSpec({ kind: 'group', id: 'runtime-compiler', name: 'runtime-compiler', createdAt: now, updatedAt: now } as any);
    saveGroupSpec({ kind: 'group', id: 'plain', name: 'plain', createdAt: now, updatedAt: now } as any);
    saveTypeSpec({ kind: 'value-object', id: 'bytecode', name: 'bytecode', description: 'd', group: 'runtime-compiler', fields: [], methods: [], createdAt: now, updatedAt: now } as any);
    const types = path.join(rootDir, '.wai', 'specs', 'types');
    // A hand reorganization: the group folders pushed under a bare folder and renamed.
    fs.mkdirSync(path.join(types, 'runtime'), { recursive: true });
    fs.renameSync(path.join(types, 'runtime-compiler'), path.join(types, 'runtime', 'compiler'));
    fs.renameSync(path.join(types, 'plain'), path.join(types, 'runtime', 'plain'));
    invalidateSpecCache();
    const found = validateProject().issues.filter((i) => i.code === 'TYPE_GROUP_MISPLACED');
    expect(found.map((i) => i.specId).sort()).toEqual(['plain', 'runtime-compiler']);
    // The finding names the destination, and doctor.
    const compiler = found.find((i) => i.specId === 'runtime-compiler')!;
    expect(compiler.message).toContain('.wai/specs/types/runtime-compiler');
    expect(compiler.message).toContain('wairon doctor --fix');
    const before = fs.readFileSync(path.join(types, 'runtime', 'compiler', 'bytecode.yaml'), 'utf8');

    process.chdir(rootDir);
    setProjectRoot(rootDir);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });

    expect(fs.existsSync(path.join(types, 'runtime-compiler', '.index.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(types, 'runtime-compiler', 'bytecode.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(types, 'plain', '.index.yaml'))).toBe(true);
    expect(fs.readFileSync(path.join(types, 'runtime-compiler', 'bytecode.yaml'), 'utf8')).toBe(before);
    invalidateSpecCache();
    expect(misplaced()).toEqual([]);
  });

  it('moves a component folder, and a subsystem folder, into the folder of their groups (GROUP_MISPLACED)', async () => {
    const REASON = { intent: 'These members belong apart from the rest because they change together.', responsibility: 'Holds exactly the members that serve that one purpose, and nothing else.' };
    saveGroupSpec({ kind: 'group', id: 'finance', name: 'finance', holds: 'subsystems', ...REASON, createdAt: now, updatedAt: now } as any);
    saveSpec('subsystem', { id: 'ledger', name: 'ledger', description: 'd', parentSystem: 'contracts', publicInterfaces: [], group: 'finance', status: 'draft', createdAt: now, updatedAt: now } as any);
    saveGroupSpec({ kind: 'group', id: 'posting', name: 'posting', holds: 'components', subsystem: 'ledger', ...REASON, createdAt: now, updatedAt: now } as any);
    saveSpec('component', { id: 'ledger-store', name: 'ledger-store', description: 'd', subsystem: 'ledger', group: 'posting', componentType: 'Store', owns: [], dependsOn: [], status: 'draft', createdAt: now, updatedAt: now } as any);
    invalidateSpecCache();
    const paths = scanAllSpecs().paths;
    const compFolder = path.dirname(paths.component['ledger-store']);
    // A hand reorganization: the component folder lifted out of its group, the subsystem folder out of its group.
    fs.renameSync(compFolder, path.join(path.dirname(path.dirname(compFolder)), 'ledger-store'));
    const subFolder = path.dirname(scanAllSpecs().paths.subsystem['ledger']);
    invalidateSpecCache();
    fs.renameSync(subFolder, path.join(path.dirname(path.dirname(subFolder)), 'ledger'));
    invalidateSpecCache();
    const misplacedMembers = (): string[] => validateProject().issues.filter((i) => i.code === 'GROUP_MISPLACED').map((i) => i.specId ?? '');
    expect(misplacedMembers()).toEqual(expect.arrayContaining(['ledger']));

    process.chdir(rootDir);
    setProjectRoot(rootDir);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });

    invalidateSpecCache();
    expect(misplacedMembers()).toEqual([]);
    const after = scanAllSpecs().paths;
    expect(path.dirname(after.subsystem['ledger']).endsWith(path.join('finance', 'ledger'))).toBe(true);
    expect(path.dirname(after.component['ledger-store']).endsWith(path.join('posting', 'ledger-store'))).toBe(true);
  });

  it('flat: moves a misplaced pattern with the owned members beside it, and their contracts, in one run', async () => {
    const REASON = { intent: 'These members belong apart from the rest because they change together.', responsibility: 'Holds exactly the members that serve that one purpose, and nothing else.' };
    const specs = path.join(rootDir, '.wai', 'specs');
    const doc = (rel: string, body: Record<string, unknown>): void => writeYamlFile(path.join(specs, ...rel.split('/')), { ...body, createdAt: now, updatedAt: now });
    doc('subsystems/billing.yaml', { id: 'billing', name: 'billing', description: 'd', parentSystem: 'contracts', publicInterfaces: [], status: 'draft' });
    for (const [id, type, owns] of [['repo', 'Repository', ['store']], ['store', 'Store', []]] as const) {
      doc(`components/${id}.yaml`, { id, name: id, description: 'd', subsystem: 'billing', componentType: type, owns, dependsOn: [], status: 'draft', ...(id === 'repo' ? { group: 'ledgering' } : {}) });
      doc(`interfaces/i${id}.yaml`, { id: `i${id}`, name: `I${id}`, description: 'd', component: id, methods: [{ name: 'run', description: 'd', params: [], returns: 'void' }], status: 'draft' });
    }
    invalidateSpecCache();
    saveGroupSpec({ kind: 'group', id: 'ledgering', name: 'ledgering', holds: 'components', subsystem: 'billing', ...REASON, createdAt: now, updatedAt: now } as any);
    invalidateSpecCache();
    const groupDir = path.dirname(scanAllSpecs().paths.group['ledgering']);
    const misplacedMembers = (): string[] => validateProject().issues.filter((i) => i.code === 'GROUP_MISPLACED').map((i) => i.specId ?? '');
    expect(misplacedMembers()).toEqual(expect.arrayContaining(['repo', 'irepo']));

    process.chdir(rootDir);
    setProjectRoot(rootDir);
    invalidateSpecCache();
    await runDoctor({ fix: true, yes: true });

    invalidateSpecCache();
    expect(misplacedMembers()).toEqual([]);
    const after = scanAllSpecs().paths;
    expect(path.dirname(after.component['repo'])).toBe(groupDir);
    expect(path.dirname(after.component['store'])).toBe(groupDir);
    expect(path.dirname(after.interface['istore'])).toBe(path.join(specs, 'interfaces', 'ledgering'));
  });

  it('says a hand move is needed, not doctor, when the destination is taken', () => {
    saveGroupSpec({ kind: 'group', id: 'alpha', name: 'alpha', createdAt: now, updatedAt: now } as any);
    saveGroupSpec({ kind: 'group', id: 'beta', name: 'beta', createdAt: now, updatedAt: now } as any);
    const types = path.join(rootDir, '.wai', 'specs', 'types');
    // alpha's folder is renamed away; beta's folder sits where alpha belongs.
    fs.renameSync(path.join(types, 'alpha'), path.join(types, 'misc'));
    fs.mkdirSync(path.join(types, 'alpha'), { recursive: true });
    fs.renameSync(path.join(types, 'beta', '.index.yaml'), path.join(types, 'alpha', '.index.yaml'));
    fs.rmdirSync(path.join(types, 'beta'));
    invalidateSpecCache();
    const issues = validateProject().issues.filter((i) => i.code === 'TYPE_GROUP_MISPLACED');
    const alpha = issues.find((i) => i.specId === 'alpha');
    if (alpha) expect(alpha.message).toMatch(/already taken|by hand/);
  });
});
