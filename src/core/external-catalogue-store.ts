// ---------------------------------------------------------------------------
// external_catalogue_store — a project's catalogue of external systems.
//
// One `<id>.yaml` file per entry in a folder the caller names (absolute). A
// standalone read-through Store: the files are the persistence medium and every
// read hits them. What of it enters an approval is the approval identity's
// call (the tokens of the entries a project reaches), never this Store's.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { files } from '../io/index.js';
import { parseYaml, serializeYaml } from '../utils/yaml.js';
import {
  ExternalSystemSchema,
  type CatalogueProblem,
  type CatalogueRead,
  type ExternalSystem,
} from '../models/external-systems.js';

/** The entry as written to its file: the schema's key order, nothing absent. */
function documentOf(entry: ExternalSystem): Record<string, unknown> {
  const doc: Record<string, unknown> = { id: entry.id, name: entry.name, kind: entry.kind };
  if (entry.docs !== undefined) doc.docs = entry.docs;
  if (entry.matches !== undefined) doc.matches = [...entry.matches];
  if (entry.packages !== undefined) doc.packages = [...entry.packages];
  if (entry.versions !== undefined) {
    doc.versions = entry.versions.map((v) => ({
      id: v.id,
      ...(v.status !== undefined ? { status: v.status } : {}),
      ...(v.docs !== undefined ? { docs: v.docs } : {}),
    }));
  }
  return doc;
}

/** What the entry schema refuses about a document, one clause per issue. */
function refusal(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): string {
  return error.issues.map((i) => `${i.path.length > 0 ? i.path.join('.') : '(document)'}: ${i.message}`).join('; ');
}

/** Whether an id is one path segment: no separator, no dot-dot. */
const safeId = (id: string): boolean => id !== '' && !/[\\/]/.test(id) && id !== '.' && id !== '..';

/** The file's name for an entry id. */
const fileNameOf = (id: string): string => `${id}.yaml`;

/**
 * iexternal_catalogue_store.read — every `*.yaml` file directly in the folder as
 * one entry, in file-name order. A file that does not parse, that the entry
 * schema refuses (an unknown key included), whose id differs from its file's
 * name, or whose id an earlier file holds, is a problem and its entry is left
 * out. A folder that does not exist reads as no entries and no problems, unless
 * the configuration names it (`required`). Never throws for a file's content.
 */
export function read(folder: string, required = false): CatalogueRead {
  if (!files.exists(folder)) {
    const problems: CatalogueProblem[] = required
      ? [{ file: folder, message: `the catalogue folder "${folder}" does not exist: create it, or correct \`catalogue\` in .wai/project.yaml` }]
      : [];
    return { folder, entries: [], problems };
  }
  const names = files.list(folder)
    .filter((name) => name.endsWith('.yaml') && !isFolder(path.join(folder, name)))
    .sort();
  const entries = new Map<string, ExternalSystem>();
  const problems: CatalogueProblem[] = [];
  for (const name of names) {
    const file = path.join(folder, name);
    const problem = (message: string): void => { problems.push({ file, message }); };
    let doc: unknown;
    try {
      doc = parseYaml(files.readText(file), file);
    } catch (e) {
      problem(`it is not readable YAML (${(e as Error).message}): fix the syntax`);
      continue;
    }
    const parsed = ExternalSystemSchema.safeParse(doc);
    if (!parsed.success) {
      problem(`it is not a catalogue entry (${refusal(parsed.error)}): write id, name and kind (library, api, partner, tool or runtime), and only the keys docs, matches, packages and versions besides`);
      continue;
    }
    const entry = parsed.data;
    if (name !== fileNameOf(entry.id)) {
      problem(`its id "${entry.id}" differs from the file's name: name the file "${fileNameOf(entry.id)}", or set the id to "${name.slice(0, -'.yaml'.length)}"`);
      continue;
    }
    if (entries.has(entry.id)) {
      problem(`its id "${entry.id}" is already held by "${fileNameOf(entry.id)}" read before it: ids are unique within a catalogue`);
      continue;
    }
    entries.set(entry.id, entry);
  }
  return {
    folder,
    entries: [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    problems: problems.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
  };
}

/** Whether a path is a folder (a `*.yaml` directory is no entry). */
function isFolder(file: string): boolean {
  const stat = files.statOrNull(file);
  return stat !== undefined && stat.isDirectory();
}

/**
 * iexternal_catalogue_store.write — one entry as `<id>.yaml` in the folder,
 * creating the folder, replacing a file of that id wholesale. The document
 * written reads back as the entry (what it serialized is parsed first; the store
 * refuses, writing nothing, otherwise). Answers the file written.
 */
export function write(folder: string, entry: ExternalSystem): string {
  if (!safeId(entry.id)) throw new Error(`The catalogue entry id "${entry.id}" is not a file name: nothing was written.`);
  const text = serializeYaml(documentOf(entry));
  const back = ExternalSystemSchema.safeParse(parseYaml(text));
  if (!back.success || JSON.stringify(documentOf(back.data)) !== JSON.stringify(documentOf(entry))) {
    throw new Error(`The catalogue entry "${entry.id}" does not read back as itself${back.success ? '' : ` (${refusal(back.error)})`}: nothing was written.`);
  }
  files.ensureDir(folder);
  const file = path.join(folder, fileNameOf(entry.id));
  files.writeText(file, text);
  return file;
}

/** iexternal_catalogue_store.remove — the entry's file; false when none of that id was there, writing nothing. */
export function remove(folder: string, id: string): boolean {
  if (!safeId(id)) return false;
  const file = path.join(folder, fileNameOf(id));
  if (!files.exists(file)) return false;
  files.removeFile(file);
  return true;
}
