import * as path from 'path';
import { files } from '../io/index.js';
import { aiDirAt, getProjectRoot } from '../utils/fs.js';
import { OriginRecordUnreadableError } from '../utils/errors.js';
import type { OriginRecord, OriginSpec } from '../models/clone-origin.js';

// ---------------------------------------------------------------------------
// Origin Store (origin_store_impl) — src/core/origin-store.ts
//
// A clone's origin record, .wai/origin.json: read it, or write it once when the
// clone is made. A read-through Store like lock_store — the file is the
// persistence medium and every read hits it. Written with sorted keys and a
// format number, so a reader can refuse a newer form. Never approved: no
// approval digest covers it.
// ---------------------------------------------------------------------------

/** The origin record format this release writes and reads. */
const ORIGIN_FORMAT = 1;

/** The spec kinds an origin record names (writable_spec_kind). */
const SPEC_KINDS: ReadonlySet<string> = new Set(['system', 'subsystem', 'component', 'interface', 'implementation', 'type', 'group']);

/** The origin record's file under a project root. */
function originFile(root: string): string {
  return aiDirAt(root, 'origin.json');
}

/**
 * origin_store.read — the origin record under the root (the bound project's
 * when omitted), or null only when the file is absent. A file that cannot be
 * read as an origin record fails closed (OriginRecordUnreadableError).
 */
export function read(root?: string): OriginRecord | null {
  const file = originFile(root ?? getProjectRoot());
  // Step 1: is there no .wai/origin.json under the root?
  const present = files.exists(file);
  // Step 2: absent?
  if (!present) {
    // Step 3: no record.
    return null;
  }
  // Step 4: read the file.
  const text = files.readText(file);
  // Step 5: parse it as an origin record.
  const parsed = parseRecord(text);
  // Step 6: does it fail to parse as one?
  if (typeof parsed === 'string') {
    // Step 7: fail closed, naming the file and what is wrong.
    throw new OriginRecordUnreadableError(file, parsed);
  }
  // Step 8: the record.
  return parsed;
}

/**
 * origin_store.write — write the record under the root as .wai/origin.json,
 * replacing any record already there, through a temporary sibling renamed
 * into place.
 */
export function write(record: OriginRecord, root: string): void {
  const file = originFile(root);
  // Step 1: make the root's .wai folder.
  files.ensureDir(path.dirname(file));
  // Step 2: serialize with its format number and sorted keys, to a temporary sibling.
  const tmp = `${file}.tmp`;
  files.writeText(tmp, `${JSON.stringify(sortedKeys({ format: ORIGIN_FORMAT, ...record }), null, 2)}\n`);
  // Step 3: rename the temporary file over .wai/origin.json.
  files.rename(tmp, file);
  // Step 4: written.
}

/** A value with every object's keys sorted, at every depth (arrays keep their order). */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = sortedKeys((value as Record<string, unknown>)[key]);
  return out;
}

/** Step 5: the text as an origin record, or what keeps it from being one. */
function parseRecord(text: string): OriginRecord | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    return `it is not JSON (${(e as Error).message})`;
  }
  if (!isObject(raw)) return 'it is not a JSON object';
  const formatProblem = problemWithFormat(raw.format);
  if (formatProblem) return formatProblem;
  if (typeof raw.source !== 'string') return 'its "source" is not a string';
  const specs = parseSpecs(raw.specs);
  if (typeof specs === 'string') return specs;
  const toReview = parseToReview(raw.toReview);
  if (typeof toReview === 'string') return toReview;
  return { source: raw.source, specs, toReview };
}

/** What is wrong with the record's format number, or null when this release reads it. */
function problemWithFormat(format: unknown): string | null {
  if (typeof format !== 'number' || !Number.isInteger(format) || format < 1) return 'its "format" is not a format number';
  if (format > ORIGIN_FORMAT) return `its format ${format} is newer than this release reads (${ORIGIN_FORMAT}); upgrade wairon`;
  return null;
}

/** The record's specs map, or what is wrong with it. */
function parseSpecs(raw: unknown): Record<string, OriginSpec> | string {
  if (!isObject(raw)) return 'its "specs" is not an object';
  const specs: Record<string, OriginSpec> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (!isObject(entry)) return `its spec "${key}" is not an object`;
    if (typeof entry.kind !== 'string' || !SPEC_KINDS.has(entry.kind)) return `its spec "${key}" has no spec kind`;
    if (typeof entry.id !== 'string') return `its spec "${key}" has no id`;
    if (typeof entry.source !== 'string') return `its spec "${key}" has no source digest`;
    if (entry.start !== undefined && typeof entry.start !== 'string') return `its spec "${key}" has a start digest that is not a string`;
    specs[key] = {
      kind: entry.kind as OriginSpec['kind'], id: entry.id, source: entry.source,
      ...(entry.start !== undefined ? { start: entry.start as string } : {}),
    };
  }
  return specs;
}

/** The record's toReview map, or what is wrong with it. */
function parseToReview(raw: unknown): Record<string, string[]> | string {
  if (!isObject(raw)) return 'its "toReview" is not an object';
  const out: Record<string, string[]> = {};
  for (const [id, libraries] of Object.entries(raw)) {
    if (!Array.isArray(libraries) || !libraries.every((l) => typeof l === 'string')) return `its toReview "${id}" is not a list of strings`;
    out[id] = libraries as string[];
  }
  return out;
}

/** Whether a parsed JSON value is a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
