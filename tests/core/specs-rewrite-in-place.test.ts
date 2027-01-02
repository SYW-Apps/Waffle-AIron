import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { runWithProjectBinding, setProjectRoot } from '../../src/utils/fs.js';
import { writeSpecFile } from '../../src/core/spec-files.js';
import {
  deleteSpec,
  invalidateSpecCache,
  loadComponentSpec,
  loadComponentSpecs,
  loadGroupSpec,
  loadImplementationSpecs,
  loadInterfaceSpecs,
  loadSubsystemSpecs,
  loadTypeSpecs,
  loadSystemSpec,
  PartReadOnly,
  RewriteNotInPlace,
  rewriteInPlace,
  saveSpec,
  SubsystemWriteDenied,
} from '../../src/core/specs.js';
import {
  ComponentSpecSchema,
  GroupSpecSchema,
  ImplementationSpecSchema,
  InterfaceSpecSchema,
  SubsystemSpecSchema,
  SystemSpecSchema,
  TypeSpecSchema,
  type ComponentSpec,
  type ImplementationSpec,
  type InterfaceSpec,
  type SpecRef,
  type SpecWrite,
  type SubsystemSpec,
  type TypeSpec,
} from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// spec_registry.rewriteInPlace (through spec_loader.rewriteInPlace): many
// writes and deletes under one scan of the tree. A batch gives exactly the tree
// the same saves and deletes made one at a time give; every refusal leaves
// every file as it was; the index is dropped once at the end, so a reader
// afterwards sees the new tree; a part's spec is written in its part folder.
// Real temp directories throughout; a git part is served by a local bare
// repository with WAIRON_CACHE_DIR pointed at a temp directory.
// ---------------------------------------------------------------------------

const STAMP = '2026-10-02T00:00:00.000Z';
const cleanups: (() => void)[] = [];
const REDIRECTED = ['WAIRON_CACHE_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(REDIRECTED.map((k) => [k, process.env[k]]));
  const home = tempDir('wairon-home-');
  for (const k of REDIRECTED) process.env[k] = k === 'WAIRON_CACHE_DIR' ? tempDir('wairon-cache-') : home;
});

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const k of REDIRECTED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const c of cleanups.splice(0)) {
    try { c(); } catch { /* windows file locks */ }
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

const specs = (dir: string, ...parts: string[]): string => path.join(dir, '.wai', 'specs', ...parts);

function projectYaml(dir: string, extra: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id: 'clinic', name: 'Clinic', targets: [], createdAt: STAMP, updatedAt: STAMP, ...extra,
  }));
}

function partYaml(dir: string, partOf: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({ schemaVersion: '1.0.0', partOf }));
}

/** The clinic's own front desk: its L0, the frontdesk subsystem, a registry with its contract, implementation and a type. */
function writeFrontDesk(root: string): void {
  writeSpecFile(specs(root, '.index.yaml'), SystemSpecSchema.parse({
    schemaVersion: '1.0.0', name: 'Clinic', vision: 'A clinic that books and checks in patients',
    boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(root, 'frontdesk', '.index.yaml'), SubsystemSpecSchema.parse({
    id: 'frontdesk', name: 'frontdesk', description: 'Checks patients in', parentSystem: 'Clinic',
    publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(root, 'frontdesk', 'patient-registry', '.index.yaml'), ComponentSpecSchema.parse({
    id: 'patient-registry', name: 'patient-registry', description: 'Keeps the registered patients', subsystem: 'frontdesk',
    componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(root, 'frontdesk', 'patient-registry', '.interface.yaml'), InterfaceSpecSchema.parse({
    id: 'ipatient-registry', name: 'IPatientRegistry', description: 'The registry contract', component: 'patient-registry',
    methods: [{ name: 'register', description: 'Registers a patient', signature: 'register(): void', returns: 'void', params: [] }],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(root, 'frontdesk', 'patient-registry', '.impl.yaml'), ImplementationSpecSchema.parse({
    id: 'patient-registry-impl', name: 'patient registry impl', description: 'The registry', contract: 'ipatient-registry',
    sourcePath: 'src/registry.ts', methods: [{ name: 'register', intent: 'registers', narrative: [] }],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(root, 'frontdesk', 'types', 'patient.yaml'), TypeSpecSchema.parse({
    kind: 'value-object', id: 'patient', name: 'Patient', description: 'A patient', subsystem: 'frontdesk',
    fields: [{ name: 'name', type: 'string', description: 'The name', optional: false }], methods: [],
    createdAt: STAMP, updatedAt: STAMP,
  }));
}

function writeScheduling(partRoot: string): void {
  writeSpecFile(specs(partRoot, 'scheduling', '.index.yaml'), SubsystemSpecSchema.parse({
    id: 'scheduling', name: 'scheduling', description: 'Books appointments', parentSystem: 'Clinic',
    publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(specs(partRoot, 'scheduling', 'appointment-planner', '.index.yaml'), ComponentSpecSchema.parse({
    id: 'appointment-planner', name: 'appointment-planner', description: 'Plans appointments', subsystem: 'scheduling',
    componentType: 'Orchestrator', owns: [], dependsOn: ['patient-registry'], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Rewrite', '-c', 'user.email=rewrite@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** The clinic with the scheduling part contained in services/scheduling, or fetched from a local git repository. */
function clinic(storage: 'contained' | 'git'): string {
  const base = tempDir('wairon-rewrite-');
  const root = path.join(base, 'clinic');
  writeFrontDesk(root);
  if (storage === 'contained') {
    projectYaml(root, { members: { scheduling: 'services/scheduling' } });
    writeScheduling(path.join(root, 'services', 'scheduling'));
    return root;
  }
  const work = tempDir('wairon-part-work-');
  writeScheduling(work);
  partYaml(work, { project: 'clinic' });
  git(work, 'init', '-q');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'the scheduling part');
  const commit = git(work, 'rev-parse', 'HEAD');
  const bare = path.join(tempDir('wairon-part-bare-'), 'scheduling.git');
  git(path.dirname(bare), 'clone', '-q', '--bare', work, bare);
  projectYaml(root, { members: { scheduling: `file:///${bare.replace(/\\/g, '/').replace(/^\//, '')}#${commit}` } });
  return root;
}

/** Every spec and configuration file under a folder with its text, each `updatedAt` stamp masked: the tree as a comparable record. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const file = path.join(dir, rel);
    // The cross-process write lock's bookkeeping names its process and time, not the tree.
    if (fs.statSync(file).isDirectory() || rel.split(path.sep).includes('.spec-write.lock')) continue;
    out[rel.split(path.sep).join('/')] = fs.readFileSync(file, 'utf8').replace(/^updatedAt: .*$/gm, 'updatedAt: <stamp>');
  }
  return out;
}

/** Every file under a folder byte for byte, stamps included: what a refusal must leave as it was. */
function exact(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of fs.readdirSync(dir, { recursive: true }) as string[]) {
    const file = path.join(dir, rel);
    if (!fs.statSync(file).isDirectory()) out[rel] = fs.readFileSync(file, 'utf8');
  }
  return out;
}

/** A fresh full scan of the bound tree, stamps left out. */
function scan(dir: string): unknown {
  bind(dir);
  const strip = <T extends { updatedAt?: string }>(list: T[]): unknown[] => list.map(({ updatedAt: _stamp, ...rest }) => rest);
  return {
    system: loadSystemSpec()?.name,
    subsystems: strip(loadSubsystemSpecs()),
    components: strip(loadComponentSpecs()),
    interfaces: strip(loadInterfaceSpecs()),
    implementations: strip(loadImplementationSpecs()),
    types: strip(loadTypeSpecs()),
  };
}

/** The batch: one delete and a write of every kind the clone rewrites, the part's subsystem and component among them. */
function batch(): { writes: SpecWrite[]; deletes: SpecRef[] } {
  const subsystem = loadSubsystemSpecs().find((s) => s.id === 'frontdesk')!;
  const scheduling = loadSubsystemSpecs().find((s) => s.id === 'scheduling')!;
  const registry = loadComponentSpec('patient-registry')!;
  const planner = loadComponentSpec('appointment-planner')!;
  const contract = loadInterfaceSpecs().find((i) => i.id === 'ipatient-registry')!;
  const patient = loadTypeSpecs().find((t) => t.id === 'patient')!;
  return {
    deletes: [{ kind: 'implementation', id: 'patient-registry-impl' }],
    writes: [
      { kind: 'subsystem', spec: { ...subsystem, designDepth: 'interfaces' } as SubsystemSpec },
      { kind: 'subsystem', spec: { ...scheduling, description: 'Books and reschedules appointments' } as SubsystemSpec },
      { kind: 'component', spec: { ...registry, description: 'Keeps every registered patient' } as ComponentSpec },
      { kind: 'component', spec: { ...planner, description: 'Plans and reschedules appointments' } as ComponentSpec },
      { kind: 'interface', spec: { ...contract, description: 'The registry contract, rewritten' } as InterfaceSpec },
      { kind: 'type', spec: { ...patient, description: 'A registered patient' } as TypeSpec },
      { kind: 'system', spec: { ...loadSystemSpec()!, vision: 'A clinic, rewritten in place' } },
    ],
  };
}

describe('rewriteInPlace — many writes and deletes under one scan', () => {
  it('gives exactly the tree the same saves and deletes made one at a time give, a part\'s spec in its part folder', () => {
    const bulk = clinic('contained');
    const single = path.join(tempDir('wairon-rewrite-single-'), 'clinic');
    fs.cpSync(path.dirname(bulk), path.dirname(single), { recursive: true });

    bind(bulk);
    const { writes, deletes } = batch();
    rewriteInPlace(writes, deletes);

    bind(single);
    const control = batch();
    for (const ref of control.deletes) deleteSpec(ref.kind, ref.id);
    for (const w of control.writes) saveSpec(w.kind, w.spec);

    expect(files(path.dirname(bulk))).toEqual(files(path.dirname(single)));
    expect(scan(bulk)).toEqual(scan(single));
    // The implementation is gone, and the part's component was written in the part's folder, nowhere else.
    expect(fs.existsSync(specs(bulk, 'frontdesk', 'patient-registry', '.impl.yaml'))).toBe(false);
    const planner = yaml.load(fs.readFileSync(specs(path.join(bulk, 'services', 'scheduling'), 'scheduling', 'appointment-planner', '.index.yaml'), 'utf8')) as { description: string };
    expect(planner.description).toBe('Plans and reschedules appointments');
    expect(fs.existsSync(specs(bulk, 'scheduling'))).toBe(false);
  });

  it('drops the index once at the end: a reader afterwards sees the new tree without invalidating it', () => {
    const root = clinic('contained');
    bind(root);
    expect(loadImplementationSpecs().map((i) => i.id)).toEqual(['patient-registry-impl']);
    const { writes, deletes } = batch();
    rewriteInPlace(writes, deletes);
    expect(loadComponentSpec('patient-registry')!.description).toBe('Keeps every registered patient');
    expect(loadImplementationSpecs()).toEqual([]);
    expect(loadSubsystemSpecs().find((s) => s.id === 'frontdesk')!.designDepth).toBe('interfaces');
    expect(loadSystemSpec()!.vision).toBe('A clinic, rewritten in place');
  });

  it('keeps a stored status on a draft or status-less write, as save does', () => {
    const root = clinic('contained');
    bind(root);
    const registry = loadComponentSpec('patient-registry')!;
    rewriteInPlace([{ kind: 'component', spec: { ...registry, status: 'draft', description: 'Kept complete' } }], []);
    expect(loadComponentSpec('patient-registry')!.status).toBe('complete');
  });
});

describe('rewriteInPlace — refused before anything changes', () => {
  /** Assert the call is refused as matched and that no file under the clinic's folder changed. */
  function refuses(root: string, call: () => unknown, error: new (message: string) => Error, message: RegExp): void {
    const before = exact(path.dirname(root));
    let thrown: unknown;
    try { call(); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(error);
    expect(String((thrown as Error).message)).toMatch(message);
    expect(exact(path.dirname(root))).toEqual(before);
  }

  /** A write the batch takes, put first in every refused call: nothing of it may land either. */
  function goodWrite(): SpecWrite {
    return { kind: 'component', spec: { ...loadComponentSpec('patient-registry')!, description: 'Must not land' } };
  }

  it('a write that is not in place: a new spec, another subsystem, another group, another owns, a type in another group', () => {
    const root = clinic('contained');
    bind(root);
    const registry = loadComponentSpec('patient-registry')!;
    const patient = loadTypeSpecs().find((t) => t.id === 'patient')!;
    refuses(root, () => rewriteInPlace([goodWrite(), { kind: 'component', spec: { ...registry, id: 'patient-index', name: 'patient-index' } }], []),
      RewriteNotInPlace, /component "patient-index" is not a spec the tree holds/);
    refuses(root, () => rewriteInPlace([goodWrite(), { kind: 'component', spec: { ...loadComponentSpec('appointment-planner')!, subsystem: 'frontdesk' } }], []),
      RewriteNotInPlace, /changes its subsystem/);
    refuses(root, () => rewriteInPlace([{ kind: 'component', spec: { ...registry, group: 'desk' } }], []), RewriteNotInPlace, /changes its group/);
    refuses(root, () => rewriteInPlace([{ kind: 'component', spec: { ...registry, owns: ['appointment-planner'] } }], []), RewriteNotInPlace, /changes what it owns/);
    refuses(root, () => rewriteInPlace([goodWrite(), { kind: 'type', spec: { ...patient, group: 'people' } }], []), RewriteNotInPlace, /type "patient" changes its group/);
  });

  it('a delete of the L0 or of a spec the tree does not hold, and a spec named twice', () => {
    const root = clinic('contained');
    bind(root);
    refuses(root, () => rewriteInPlace([goodWrite()], [{ kind: 'system', id: 'system' }]), RewriteNotInPlace, /L0 system spec cannot be deleted/);
    refuses(root, () => rewriteInPlace([goodWrite()], [{ kind: 'implementation', id: 'no-such-impl' }]), RewriteNotInPlace, /"no-such-impl" is not a spec the tree holds/);
    refuses(root, () => rewriteInPlace([goodWrite(), goodWrite()], []), RewriteNotInPlace, /named twice/);
    refuses(root, () => rewriteInPlace([goodWrite()], [{ kind: 'component', id: 'patient-registry' }]), RewriteNotInPlace, /named twice/);
  });

  it('a delete whose removal moves other specs (a component, a subsystem, a group) and any group write', () => {
    const root = clinic('contained');
    bind(root);
    // A Repository owning a Store: the Store's folder sits inside the Repository's.
    const repo = ComponentSpecSchema.parse({
      id: 'patient-repo', name: 'patient-repo', description: 'Holds the patient records', subsystem: 'frontdesk',
      componentType: 'Repository', owns: ['patient-store'], dependsOn: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
    });
    const store = ComponentSpecSchema.parse({
      id: 'patient-store', name: 'patient-store', description: 'Stores the patient records', subsystem: 'frontdesk',
      componentType: 'Store', owns: [], dependsOn: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
    });
    saveSpec('component', store);
    saveSpec('component', repo);
    saveSpec('group', GroupSpecSchema.parse({
      kind: 'group', id: 'people', name: 'people', holds: 'types', subsystem: 'frontdesk',
      intent: 'Keeps the types that describe people together in one place',
      responsibility: 'Holds every type that names a person the clinic deals with',
      createdAt: STAMP, updatedAt: STAMP,
    }));
    bind(root);
    const owned = loadComponentSpec('patient-store')!;
    refuses(root, () => rewriteInPlace([{ kind: 'component', spec: { ...owned, description: 'Written beside its owner\'s removal' } }], [{ kind: 'component', id: 'patient-repo' }]),
      RewriteNotInPlace, /component "patient-repo" cannot be deleted in place/);
    refuses(root, () => rewriteInPlace([goodWrite()], [{ kind: 'group', id: 'people' }]), RewriteNotInPlace, /group "people" cannot be deleted in place/);
    refuses(root, () => rewriteInPlace([], [{ kind: 'subsystem', id: 'frontdesk' }]), RewriteNotInPlace, /subsystem "frontdesk" cannot be deleted in place/);
    const people = loadGroupSpec('people')!;
    refuses(root, () => rewriteInPlace([goodWrite(), { kind: 'group', spec: { ...people, description: 'Rewritten' } }], []), RewriteNotInPlace, /group "people" is a group/);
  });

  it('a home in a git part (PartReadOnly), naming it', () => {
    const root = clinic('git');
    bind(root);
    const planner = loadComponentSpec('appointment-planner')!;
    refuses(root, () => rewriteInPlace([goodWrite(), { kind: 'component', spec: { ...planner, description: 'Edited where it cannot be' } }], []),
      PartReadOnly, /component "appointment-planner" belongs to the part "scheduling"/);
  });

  it('a spec outside a hosted request\'s write reach (SubsystemWriteDenied), naming it; inside it the rewrite goes through', () => {
    const root = clinic('contained');
    bind(root);
    const reach = { unwritableRoots: [], subsystems: [{ root, subsystemId: 'scheduling', writable: false, decidedBy: 'a test rule' }] };
    const planner = loadComponentSpec('appointment-planner')!;
    refuses(root, () => runWithProjectBinding(root, { topRoot: root, parentReach: false, writeReach: reach },
      () => rewriteInPlace([goodWrite(), { kind: 'component', spec: { ...planner, description: 'Not in reach' } }], [])),
    SubsystemWriteDenied, /SubsystemWriteDenied[\s\S]*scheduling/);
    runWithProjectBinding(root, { topRoot: root, parentReach: false, writeReach: reach }, () => rewriteInPlace([goodWrite()], []));
    bind(root);
    expect(loadComponentSpec('patient-registry')!.description).toBe('Must not land');
  });
});
