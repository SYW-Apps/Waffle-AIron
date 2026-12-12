import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { listFilesRecursive, setProjectRoot } from '../../src/utils/fs.js';
import { writeSpecFile, readSpecFile, forgetSpecDocuments, forgetSpecDocumentsUnder, isSpecDocumentKept, setKeptParseBudget } from '../../src/core/spec-files.js';
import {
  getLoaderIssues, invalidateSpecCache, listProjectRoots, loadComponentSpec, loadTypeSpec, saveSpec, scanAllSpecs,
} from '../../src/core/specs.js';
import { moveSpec } from '../../src/core/authoring.js';
import {
  ComponentSpecSchema, GroupSpecSchema, SubsystemSpecSchema, SystemSpecSchema, TypeSpecSchema,
  type ComponentSpec, type TypeSpec,
} from '../../src/models/index.js';
import { isolateGlobals, tempDir as tempDirIn } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// A save drops the scanned index, and the rescan that follows serves every
// document it did not write from the parse the file store kept of it. What a
// reader sees after a save must be exactly what a full rescan of the tree from
// disk gives: the specs, their files, their qualified ids, the loader issues
// and the project roots with their parts — for a new spec, a changed one, one
// stored in a part and one whose file moved.
// ---------------------------------------------------------------------------

const STAMP = '2026-12-12T00:00:00.000Z';
const cleanups: (() => void)[] = [];
let restoreGlobals: () => void = () => undefined;

beforeEach(() => {
  restoreGlobals = isolateGlobals(cleanups);
});

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  restoreGlobals();
  for (const c of cleanups.splice(0)) {
    try { c(); } catch { /* windows file locks */ }
  }
});

const specs = (dir: string, ...parts: string[]): string => path.join(dir, '.wai', 'specs', ...parts);

function subsystem(base: string, id: string, extra: Record<string, unknown> = {}): void {
  writeSpecFile(specs(base, id, '.index.yaml'), SubsystemSpecSchema.parse({
    id, name: id, description: `The ${id} subsystem`, parentSystem: 'Clinic', publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: STAMP, updatedAt: STAMP, ...extra,
  }));
}

function component(base: string, sub: string, id: string, dependsOn: string[] = []): void {
  writeSpecFile(specs(base, sub, id, '.index.yaml'), ComponentSpecSchema.parse({
    id, name: id, description: `The ${id} component`, subsystem: sub, componentType: 'Orchestrator', owns: [], dependsOn,
    status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
}

function typeSpec(file: string, id: string, sub: string | undefined, extra: Record<string, unknown> = {}): void {
  writeSpecFile(file, TypeSpecSchema.parse({
    kind: 'value-object', id, name: id, description: `The ${id} type`, ...(sub !== undefined ? { subsystem: sub } : {}),
    fields: [{ name: 'value', type: 'string', description: 'The value', optional: false }],
    methods: [], createdAt: STAMP, updatedAt: STAMP, ...extra,
  }));
}

/**
 * A clinic whose scheduling subsystem is a contained part, with a type group,
 * a type id declared by two subsystems (a duplicate reached by its qualified
 * id) and a document carrying a key no schema knows (a loader issue).
 */
function clinic(): { root: string; part: string } {
  const root = path.join(tempDirIn(cleanups, 'wairon-save-rescan-'), 'clinic');
  const part = path.join(root, 'services', 'scheduling');
  fs.mkdirSync(path.join(root, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id: 'clinic', name: 'Clinic', targets: [], createdAt: STAMP, updatedAt: STAMP,
    members: { scheduling: 'services/scheduling' },
  }));
  writeSpecFile(specs(root, '.index.yaml'), SystemSpecSchema.parse({
    schemaVersion: '1.0.0', name: 'Clinic', vision: 'A clinic that books and checks in patients',
    boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP,
  }));
  subsystem(root, 'frontdesk', { publicInterfaces: [{ typeDef: 'patient_note' }] });
  component(root, 'frontdesk', 'check-in-desk');
  typeSpec(specs(root, 'frontdesk', 'types', 'patient_note.yaml'), 'patient_note', 'frontdesk');
  typeSpec(specs(root, 'frontdesk', 'types', 'slot.yaml'), 'slot', 'frontdesk');
  writeSpecFile(specs(root, 'frontdesk', 'types', 'notes', '.index.yaml'), GroupSpecSchema.parse({
    kind: 'group', id: 'notes', name: 'Notes', description: 'The notes', subsystem: 'frontdesk', createdAt: STAMP, updatedAt: STAMP,
  }));
  typeSpec(specs(root, 'frontdesk', 'types', 'notes', 'visit_note.yaml'), 'visit_note', undefined, { group: 'notes' });
  // A key no schema knows: the scan reports it as a loader issue.
  const desk = readSpecFile(specs(root, 'frontdesk', 'check-in-desk', '.index.yaml')) as Record<string, unknown>;
  writeSpecFile(specs(root, 'frontdesk', 'check-in-desk', '.index.yaml'), { ...desk, colour: 'blue' });
  subsystem(part, 'scheduling');
  component(part, 'scheduling', 'appointment-planner', ['check-in-desk']);
  typeSpec(specs(part, 'scheduling', 'types', 'slot.yaml'), 'slot', 'scheduling');
  // Written an hour ago: no document is "racy", so a kept parse is trusted by
  // its identity alone, the way a tree that was not just written is read.
  const anHourAgo = new Date(Date.now() - 3_600_000);
  for (const file of listFilesRecursive(path.join(root, '.wai'), '.yaml')) fs.utimesSync(file, anHourAgo, anHourAgo);
  return { root, part };
}

/** Everything a reader can learn from the scan, as plain data (Maps as entry lists). */
function view(): unknown {
  const index = scanAllSpecs();
  const data = {
    index,
    loaderIssues: getLoaderIssues(),
    roots: listProjectRoots(),
    duplicateType: loadTypeSpec('scheduling::slot') ?? loadTypeSpec('frontdesk::slot'),
  };
  return JSON.parse(JSON.stringify(data, (_key, value) => (value instanceof Map ? [...value.entries()] : value)));
}

/** The same view read from disk afresh: no scanned index and no kept parse. */
function fullRescan(): unknown {
  invalidateSpecCache();
  forgetSpecDocuments();
  return view();
}

describe('a reader after a save sees what a full rescan gives', () => {
  it('after a new spec, a changed spec, a spec in a part and a moved file', () => {
    const { root, part } = clinic();
    setProjectRoot(root);
    invalidateSpecCache();
    const before = view();
    expect(before).toEqual(fullRescan());
    expect(getLoaderIssues().some((i) => i.message.includes('colour'))).toBe(true);

    // A new spec.
    const fresh = ComponentSpecSchema.parse({
      id: 'waiting-room', name: 'Waiting room', description: 'Seats the patients', subsystem: 'frontdesk',
      componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'draft', createdAt: STAMP, updatedAt: STAMP,
    }) as ComponentSpec;
    saveSpec('component', fresh);
    const afterNew = view();
    expect(afterNew).toEqual(fullRescan());
    expect(loadComponentSpec('waiting-room')?.subsystem).toBe('frontdesk');

    // A changed spec.
    const desk = loadComponentSpec('check-in-desk')!;
    saveSpec('component', { ...desk, description: 'Checks the patients in, now with a queue' });
    const afterChange = view();
    expect(afterChange).toEqual(fullRescan());
    expect(loadComponentSpec('check-in-desk')?.description).toBe('Checks the patients in, now with a queue');

    // A spec stored in the part: written back to the part's file.
    const planner = loadComponentSpec('appointment-planner')!;
    saveSpec('component', { ...planner, description: 'Plans the appointments of the week' });
    const afterPart = view();
    expect(afterPart).toEqual(fullRescan());
    expect(readSpecFile(specs(part, 'scheduling', 'appointment-planner', '.index.yaml'))).toMatchObject({ description: 'Plans the appointments of the week' });
    const slot = loadTypeSpec('scheduling::slot')!;
    saveSpec('type', { ...slot, description: 'A slot in the week' } as TypeSpec);
    expect(view()).toEqual(fullRescan());
    expect(loadTypeSpec('scheduling::slot')?.description).toBe('A slot in the week');

    // A moved file: a type joining a group follows it into the group's folder ...
    const note = loadTypeSpec('patient_note')!;
    saveSpec('type', { ...note, group: 'notes' } as TypeSpec);
    expect(fs.existsSync(specs(root, 'frontdesk', 'types', 'notes', 'patient_note.yaml'))).toBe(true);
    expect(fs.existsSync(specs(root, 'frontdesk', 'types', 'patient_note.yaml'))).toBe(false);
    expect(view()).toEqual(fullRescan());
    // ... and a component moved into the part, its folder with it.
    moveSpec('component', 'waiting-room', 'scheduling');
    expect(fs.existsSync(specs(part, 'scheduling', 'waiting-room', '.index.yaml'))).toBe(true);
    const afterMove = view();
    expect(afterMove).toEqual(fullRescan());
    expect(loadComponentSpec('waiting-room')?.subsystem).toBe('scheduling');
  });
});

describe('the file store keeps a parse only while the file is unchanged', () => {
  it('reads a document rewritten in place, at the same size, a moment after it was read', () => {
    const dir = tempDirIn(cleanups, 'wairon-kept-parse-');
    const file = specs(dir, 'frontdesk', 'types', 'slot.yaml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'id: aaaa\n');
    expect(readSpecFile(file)).toEqual({ id: 'aaaa' });
    // Outside the file helper, so nothing tells the store: only the disk can.
    fs.writeFileSync(file, 'id: bbbb\n');
    expect(readSpecFile(file)).toEqual({ id: 'bbbb' });
  });

  it('hands out a copy, never the kept parse itself', () => {
    const dir = tempDirIn(cleanups, 'wairon-kept-parse-');
    const file = specs(dir, 'frontdesk', 'types', 'slot.yaml');
    writeSpecFile(file, { id: 'slot', fields: [{ name: 'value' }] });
    const first = readSpecFile(file) as { fields: { name: string }[] };
    first.fields[0].name = 'changed';
    expect(readSpecFile(file)).toEqual({ id: 'slot', fields: [{ name: 'value' }] });
  });
});

describe('a save never serves another process\'s rewrite stale', () => {
  it('an outside rewrite of one spec right before this process saves another is seen by the next read, and saving it then succeeds', () => {
    const { root } = clinic();
    setProjectRoot(root);
    invalidateSpecCache();
    view();
    const deskFile = specs(root, 'frontdesk', 'check-in-desk', '.index.yaml');
    const stamp = fs.statSync(deskFile).mtime;
    // Another process rewrites the desk: the same length, its modification time put back as it was.
    const text = fs.readFileSync(deskFile, 'utf8');
    const rewritten = text.replace('The check-in-desk component', 'THE CHECK-IN-DESK COMPONENT');
    expect(rewritten).not.toBe(text);
    expect(rewritten.length).toBe(text.length);
    fs.writeFileSync(deskFile, rewritten);
    fs.utimesSync(deskFile, stamp, stamp);
    // This process saves another spec a moment later.
    const planner = loadComponentSpec('appointment-planner')!;
    saveSpec('component', { ...planner, description: 'Plans the appointments, saved right after' });
    // The next read of the desk sees the other process's rewrite ...
    expect(loadComponentSpec('check-in-desk')?.description).toBe('THE CHECK-IN-DESK COMPONENT');
    expect(view()).toEqual(fullRescan());
    // ... and a save of it, made from what was read, is no conflict.
    const desk = loadComponentSpec('check-in-desk')!;
    expect(() => saveSpec('component', { ...desk, description: 'Checks the patients in, after the rewrite' })).not.toThrow();
    expect(readSpecFile(deskFile)).toMatchObject({ description: 'Checks the patients in, after the rewrite' });
  });

  it('an outside rewrite of a file aged past the racy window, same size and its modification time put back, is seen by the next read', () => {
    const { root } = clinic();
    const deskFile = specs(root, 'frontdesk', 'check-in-desk', '.index.yaml');
    // Aged an hour before the first read: its kept parse is trusted on identity alone, no byte compare.
    const aged = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(deskFile, aged, aged);
    setProjectRoot(root);
    invalidateSpecCache();
    view();
    const stamp = fs.statSync(deskFile).mtime;
    const text = fs.readFileSync(deskFile, 'utf8');
    const rewritten = text.replace('The check-in-desk component', 'THE CHECK-IN-DESK COMPONENT');
    expect(rewritten).not.toBe(text);
    expect(rewritten.length).toBe(text.length);
    fs.writeFileSync(deskFile, rewritten);
    fs.utimesSync(deskFile, stamp, stamp);
    expect(fs.statSync(deskFile).mtimeMs).toBe(stamp.getTime());
    const planner = loadComponentSpec('appointment-planner')!;
    saveSpec('component', { ...planner, description: 'Plans the appointments, saved right after' });
    expect(loadComponentSpec('check-in-desk')?.description).toBe('THE CHECK-IN-DESK COMPONENT');
    expect(readSpecFile(deskFile)).toMatchObject({ description: 'THE CHECK-IN-DESK COMPONENT' });
    expect(view()).toEqual(fullRescan());
  });
});

describe('the kept parses are bounded by the text they were parsed from', () => {
  afterEach(() => { setKeptParseBudget(undefined); });

  it('forgets the least recently read parse first once the budget is passed, and a forgotten one reads the same', () => {
    const dir = tempDirIn(cleanups, 'wairon-kept-budget-');
    const at = (n: string): string => specs(dir, 'frontdesk', 'types', `${n}.yaml`);
    fs.mkdirSync(path.dirname(at('a')), { recursive: true });
    // Each document is 100 characters; the budget holds two.
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(at(n), `id: ${n}\ndescription: ${'x'.repeat(100 - 'id: a\ndescription: \n'.length)}\n`);
    setKeptParseBudget(200);
    readSpecFile(at('a'));
    readSpecFile(at('b'));
    // A read of a makes b the least recently read.
    readSpecFile(at('a'));
    readSpecFile(at('c'));
    expect(isSpecDocumentKept(at('a'))).toBe(true);
    expect(isSpecDocumentKept(at('b'))).toBe(false);
    expect(isSpecDocumentKept(at('c'))).toBe(true);
    expect(readSpecFile(at('b'))).toMatchObject({ id: 'b' });
    // A tighter budget forgets at once; a document larger than the whole budget is read but never kept.
    setKeptParseBudget(100);
    expect([at('a'), at('b'), at('c')].filter(isSpecDocumentKept)).toEqual([at('b')]);
    setKeptParseBudget(50);
    expect(readSpecFile(at('a'))).toMatchObject({ id: 'a' });
    expect([at('a'), at('b'), at('c')].filter(isSpecDocumentKept)).toEqual([]);
  });

  it('forgets every parse under a removed folder', () => {
    const dir = tempDirIn(cleanups, 'wairon-kept-budget-');
    const inside = specs(dir, 'staging', 'types', 'slot.yaml');
    const outside = specs(dir, 'kept', 'types', 'slot.yaml');
    for (const f of [inside, outside]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, 'id: slot\n');
      readSpecFile(f);
    }
    forgetSpecDocumentsUnder(specs(dir, 'staging'));
    expect(isSpecDocumentKept(inside)).toBe(false);
    expect(isSpecDocumentKept(outside)).toBe(true);
  });
});
