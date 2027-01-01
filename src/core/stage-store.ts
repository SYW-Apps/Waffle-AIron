import * as path from 'path';
import { threadId } from 'worker_threads';
import { files } from '../io/index.js';
import { getProjectRoot, placedStageFolder, stagesPlaced } from '../utils/fs.js';
import { parseYaml, serializeYaml } from '../utils/yaml.js';
import { WaironError } from '../utils/errors.js';
import { StageRecordSchema, StageVersionSchema, type StageRecord, type StageVersion } from '../models/stages.js';

// ---------------------------------------------------------------------------
// Stage Store (stage_store_impl) — src/core/stage-store.ts
//
// A project's released versions where no git branch holds them, held in the
// bound project's stage folder: <root>/.wai/stages/ locally and on the local
// development server, or, on a hosting server, the folder its stage placement
// answers for the bound root (its record's, outside the project's tree). Per stage a record (<stage>.yaml) and a folder
// of versions (<stage>/<number>.yaml beside its design archive
// <number>.waitree), and numbers.yaml, the highest number ever given.
// Read-through: every read is a read of the files. Every write goes to a
// temporary sibling renamed into place. Under a stage placement a root it
// answers no folder for refuses, never falling back to <root>/.wai/stages/.
// ---------------------------------------------------------------------------

/** istage_store — the facade the stage recorder calls. */
export interface StageStore {
  record(stage: string): StageRecord | null;
  writeRecord(record: StageRecord): void;
  versions(stage: string): StageVersion[];
  archive(stage: string, number: number): Uint8Array | null;
  writeVersion(version: StageVersion, archive: Uint8Array): void;
  removeVersion(stage: string, number: number): void;
  lastNumber(): number;
  removeRecord(stage: string): void;
}

/** The bound project's stage folder: the one the stage placement answers for its root, else <root>/.wai/stages/ (never under a placement). */
function stagesDir(): string {
  const root = getProjectRoot();
  if (!stagesPlaced()) return path.join(root, '.wai', 'stages');
  const placed = placedStageFolder(root);
  if (placed === null) {
    throw new WaironError(`no stage folder is placed for this project's root: on a hosting server a project's stages live in its record's stage folder, and no hosted record holds this root (never <root>/.wai/stages/)`);
  }
  return placed;
}

/** A stage name is a plain file name: it names a file and a folder under .wai/stages/. */
function checkedStage(stage: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(stage) || stage === 'numbers') {
    throw new WaironError(`"${stage}" is not a stage name the stage store can hold`);
  }
  return stage;
}

function checkedNumber(number: number): number {
  if (!Number.isInteger(number) || number < 0) throw new WaironError(`"${number}" is not a version number`);
  return number;
}

function recordFile(stage: string): string {
  return path.join(stagesDir(), `${checkedStage(stage)}.yaml`);
}

function folder(stage: string): string {
  return path.join(stagesDir(), checkedStage(stage));
}

function versionFile(stage: string, number: number): string {
  return path.join(folder(stage), `${checkedNumber(number)}.yaml`);
}

function archiveFile(stage: string, number: number): string {
  return path.join(folder(stage), `${checkedNumber(number)}.waitree`);
}

function numbersFile(): string {
  return path.join(stagesDir(), 'numbers.yaml');
}

function isAbsent(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Parse a stored file; one that does not parse fails closed, naming the file and what is wrong. */
function parseFile<T>(file: string, text: string, parse: (raw: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } }): T {
  let raw: unknown;
  try {
    raw = parseYaml(text, file);
  } catch (err) {
    throw new WaironError(`${file} cannot be read: ${(err as Error).message}`);
  }
  const parsed = parse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.map(String).join('.')}` : '';
    throw new WaironError(`${file} is not a valid stage file${where}: ${issue?.message ?? 'unreadable'}`);
  }
  return parsed.data;
}

/** A value without undefined members, as YAML dumps it. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** Write to a temporary sibling of this process and thread's own, then rename over the target. */
function placeText(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${threadId}.tmp`;
  files.writeText(tmp, text);
  files.rename(tmp, file);
}

function placeBytes(file: string, bytes: Uint8Array): void {
  const tmp = `${file}.${process.pid}.${threadId}.tmp`;
  files.writeBytes(tmp, bytes);
  files.rename(tmp, file);
}

/** The version numbers of the `<number>.yaml` names in a folder listing. */
function numbersIn(names: string[]): number[] {
  return names.flatMap((name) => {
    const m = /^(\d+)\.yaml$/.exec(name);
    return m ? [Number(m[1])] : [];
  });
}

export const stageStore: StageStore = {
  record(stage) {
    const file = recordFile(stage);
    if (!files.exists(file)) return null;
    return parseFile(file, files.readText(file), (raw) => StageRecordSchema.safeParse(raw));
  },

  writeRecord(record) {
    files.ensureDir(stagesDir());
    placeText(recordFile(record.stage), serializeYaml(plain(StageRecordSchema.parse(record))));
  },

  versions(stage) {
    let names: string[];
    try {
      names = files.list(folder(stage));
    } catch (err) {
      if (isAbsent(err)) return [];
      throw err;
    }
    const found: StageVersion[] = [];
    for (const number of numbersIn(names).sort((a, b) => a - b)) {
      const file = versionFile(stage, number);
      found.push(parseFile(file, files.readText(file), (raw) => StageVersionSchema.safeParse(raw)));
    }
    return found;
  },

  archive(stage, number) {
    const file = archiveFile(stage, number);
    if (!files.exists(file)) return null;
    return files.readBytes(file);
  },

  writeVersion(version, archive) {
    files.ensureDir(folder(version.stage));
    // The archive first: a version whose record is readable always has its archive.
    placeBytes(archiveFile(version.stage, version.number), archive);
    placeText(versionFile(version.stage, version.number), serializeYaml(plain(StageVersionSchema.parse(version))));
    // The version is already in its folder, so a project with no numbers.yaml yet reads its own number here: write on equal too.
    if (version.number >= stageStore.lastNumber()) {
      placeText(numbersFile(), serializeYaml({ lastNumber: version.number }));
    }
  },

  removeVersion(stage, number) {
    // The record first, so a half-removed version is never listed.
    files.removeFileIfPresent(versionFile(stage, number));
    files.removeFileIfPresent(archiveFile(stage, number));
  },

  lastNumber() {
    const file = numbersFile();
    if (files.exists(file)) {
      const raw = parseYaml(files.readText(file), file);
      const value = typeof raw === 'number' ? raw : (raw as { lastNumber?: unknown } | null)?.lastNumber;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new WaironError(`${file} is not a valid stage file: lastNumber must be a whole number`);
      }
      return value;
    }
    let highest = 0;
    let entries;
    try {
      entries = files.listEntries(stagesDir());
    } catch (err) {
      if (isAbsent(err)) return 0;
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      for (const inner of files.listEntries(path.join(stagesDir(), entry.name))) {
        if (inner.isFile()) for (const n of numbersIn([inner.name])) highest = Math.max(highest, n);
      }
    }
    return highest;
  },

  removeRecord(stage) {
    // Step 1: remove <stage>.yaml when it is there; the versions in the stage's folder stay.
    files.removeFileIfPresent(recordFile(stage));
  },
};
