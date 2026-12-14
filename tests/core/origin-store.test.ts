import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { read, write } from '../../src/core/origin-store.js';
import { OriginRecordUnreadableError } from '../../src/utils/errors.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import type { OriginRecord } from '../../src/models/clone-origin.js';

// ---------------------------------------------------------------------------
// origin_store — a clone's .wai/origin.json: written through a temporary
// sibling with sorted keys and a format number, read back as written, null
// only when absent, and a broken record fails closed.
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wai-origin-store-'));
  dirs.push(dir);
  return dir;
}

const record: OriginRecord = {
  source: '../src',
  specs: {
    'types/b.yaml': { kind: 'type', id: 'b', source: 'sb', start: 'cb' },
    'implementations/a_impl.yaml': { kind: 'implementation', id: 'a_impl', source: 'sa' },
  },
  toReview: { a_impl: ['efcore'] },
};

describe('origin_store', () => {
  it('round-trips a record, written with sorted keys and a format number, no temporary file left', () => {
    const dir = root();
    write(record, dir);
    const file = path.join(dir, '.wai', 'origin.json');
    const text = fs.readFileSync(file, 'utf8');
    const raw = JSON.parse(text);
    expect(Object.keys(raw)).toEqual(['format', 'source', 'specs', 'toReview']);
    expect(raw.format).toBe(1);
    expect(Object.keys(raw.specs)).toEqual(['implementations/a_impl.yaml', 'types/b.yaml']);
    expect(Object.keys(raw.specs['types/b.yaml'])).toEqual(['id', 'kind', 'source', 'start']);
    expect(fs.readdirSync(path.join(dir, '.wai'))).toEqual(['origin.json']);
    expect(read(dir)).toEqual(record);
  });

  it('reads the bound project when no root is given, and replaces a record already there', () => {
    const dir = root();
    write({ ...record, source: 'elsewhere' }, dir);
    write(record, dir);
    setProjectRoot(dir);
    expect(read()?.source).toBe('../src');
  });

  it('answers null only when the file is absent', () => {
    expect(read(root())).toBeNull();
  });

  it.each([
    ['not JSON', '{ nope', /not JSON/],
    ['not an object', '[1, 2]', /not a JSON object/],
    ['no format', JSON.stringify({ source: '.', specs: {}, toReview: {} }), /format/],
    ['a newer format', JSON.stringify({ format: 2, source: '.', specs: {}, toReview: {} }), /newer than this release reads/],
    ['a source of the wrong shape', JSON.stringify({ format: 1, source: 3, specs: {}, toReview: {} }), /"source" is not a string/],
    ['a spec without a source digest', JSON.stringify({ format: 1, source: '.', specs: { 'x.yaml': { kind: 'type', id: 'x' } }, toReview: {} }), /no source digest/],
    ['a spec of an unknown kind', JSON.stringify({ format: 1, source: '.', specs: { 'x.yaml': { kind: 'widget', id: 'x', source: 's' } }, toReview: {} }), /no spec kind/],
    ['a toReview entry that is no string list', JSON.stringify({ format: 1, source: '.', specs: {}, toReview: { a: 'efcore' } }), /not a list of strings/],
  ])('fails closed on %s, naming the file and what is wrong', (_what, text, reason) => {
    const dir = root();
    fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', 'origin.json'), text);
    let thrown: unknown;
    try {
      read(dir);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(OriginRecordUnreadableError);
    expect((thrown as Error).message).toContain(path.join(dir, '.wai', 'origin.json'));
    expect((thrown as Error).message).toMatch(reason);
  });
});
