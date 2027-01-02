/**
 * A type states an authoring status under the restatement rules every spec
 * follows (type_spec.status): born draft unless stated, kept when a
 * restatement states none, never lowered, and left out of the approval.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, loadTypeSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { writeSpec } from '../../src/core/authoring.js';
import { validateProject } from '../../src/core/validation.js';
import { typeDesignView } from '../../src/models/specs.js';

const now = '2026-01-01T00:00:00.000Z';
const FIELDS = ['kind', 'id', 'name', 'description', 'fields', 'methods', 'status'];
const slug = () => ({ kind: 'value-object', id: 'slug', name: 'Slug', description: 'A url-safe name.', holds: 'string', fields: [], methods: [] });
const write = (status?: 'draft' | 'design' | 'complete') => writeSpec({ kind: 'type', spec: slug() as never, fields: [...FIELDS, 'holds'], ...(status ? { status } : {}) });

describe('a type states an authoring status', () => {
  let proj = '';
  beforeEach(() => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-type-status-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now } as any);
    invalidateSpecCache();
  });
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('is born draft, keeps its status when none is stated, and is never lowered', () => {
    write();
    invalidateSpecCache();
    expect(loadTypeSpec('slug')?.status).toBe('draft');

    write('complete');
    invalidateSpecCache();
    expect(loadTypeSpec('slug')?.status).toBe('complete');

    write();
    invalidateSpecCache();
    expect(loadTypeSpec('slug')?.status).toBe('complete');

    expect(() => write('draft')).toThrow(/draft|status/i);
  });

  it('a type written before types carried a status keeps none when re-authored without one', () => {
    write();
    // An older type: the same file with no status stored.
    const file = fs.readdirSync(path.join(proj, '.wai', 'specs'), { recursive: true }).map(String).find((f) => f.endsWith('slug.yaml'))!;
    const full = path.join(proj, '.wai', 'specs', file);
    fs.writeFileSync(full, fs.readFileSync(full, 'utf8').replace(/^status: .*\r?\n/m, ''));
    invalidateSpecCache();
    expect(loadTypeSpec('slug')?.status).toBeUndefined();
    write();
    invalidateSpecCache();
    expect(loadTypeSpec('slug')?.status).toBeUndefined();
  });

  it('is a known key, and the approval leaves it out', () => {
    write('design');
    invalidateSpecCache();
    expect(validateProject({}).issues.filter((i) => i.code === 'UNKNOWN_SPEC_KEY')).toEqual([]);
    const stored = loadTypeSpec('slug')!;
    expect('status' in typeDesignView(stored)).toBe(false);
  });
});
