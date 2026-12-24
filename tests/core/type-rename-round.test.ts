import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache, loadTypeSpec, loadSubsystemSpecs, loadSystemSpec, updateSpec } from '../../src/core/specs.js';
import { renameField, renameType } from '../../src/core/provision.js';
import { validateProject, validateFamily } from '../../src/core/validation.js';
import { buildImportFamily, type ImportFamily } from '../helpers/reference-family.js';
import type { SubsystemSpec, TypeSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The types-and-allows round:
//  (p) a rename leaves a public name that is type vocabulary behind instead
//      of keeping it with `as`, lists it, and refuses a new id that is
//      vocabulary;
//  (g) rename_field carries the lint allows (and the debt register) keyed on
//      the field;
//  (s) a kept public name still resolves bare and qualified, and `as` can be
//      removed again with the delete-and-add delta, leaving one export entry.
// ---------------------------------------------------------------------------

const now = '2026-12-01T10:00:00.000Z';
const roots: string[] = [];
let family: ImportFamily | undefined;

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  family?.cleanup();
  family = undefined;
  for (const dir of roots.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* win locks */ }
  }
});

/** A billing subsystem exporting two types (neither with `as`): `date` (type vocabulary) and `invoice`. */
function project(extra: { allow?: unknown[]; register?: string[] } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-type-rename-round-'));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), [
    'schemaVersion: 1.0.0', 'name: billing-sys', 'targets: []', 'rules:', '  conformance:', ...(extra.register ?? ['    requireCode: false']), 'extensions:', '  packs: []', '  useGlobalPacks: false',
    `createdAt: '${now}'`, `updatedAt: '${now}'`, '',
  ].join('\n'));
  setProjectRoot(dir);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'billing-sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'billing', name: 'billing', description: 'd', parentSystem: 'billing-sys', trustedLinks: [],
    publicInterfaces: [{ typeDef: 'date' }, { typeDef: 'invoice' }], createdAt: now, updatedAt: now,
  } as unknown as SubsystemSpec);
  saveSpec('type', {
    kind: 'value-object', id: 'date', name: 'Date', subsystem: 'billing',
    fields: [{ name: 'day', type: 'int', optional: false }], methods: [], createdAt: now, updatedAt: now,
  } as TypeSpec);
  saveSpec('type', {
    kind: 'entity', id: 'invoice', name: 'Invoice', subsystem: 'billing',
    fields: [{ name: 'id', type: 'string', optional: false, key: 'primary' }, { name: 'total', type: 'int', optional: false }],
    methods: [], ...(extra.allow ? { lint: { allow: extra.allow } } : {}), createdAt: now, updatedAt: now,
  } as unknown as TypeSpec);
  invalidateSpecCache();
  setProjectRoot(dir);
  return dir;
}

const billingEntries = (): Record<string, unknown>[] => loadSubsystemSpecs().find((s) => s.id === 'billing')!.publicInterfaces as unknown as Record<string, unknown>[];

describe('(p) a public name that is type vocabulary is not kept', () => {
  it('the entry publishes the new id, the old name is listed as dropped, and a name that is not vocabulary is still kept', () => {
    project();
    const dry = renameType('date', 'due-date', true);
    expect(dry.droppedPublicNames).toEqual(['date']);
    expect(dry.keptPublicNames).toEqual([]);
    // Its consumers reach the old public name; the report names it so the callers can list the breaks.
    expect(dry.publishedIn.map((u) => u.publicName)).toEqual(['date']);
    expect(billingEntries()[0]).toEqual({ typeDef: 'date' });

    const done = renameType('date', 'due-date');
    expect(done.droppedPublicNames).toEqual(['date']);
    expect(done.keptPublicNames).toEqual([]);
    expect(billingEntries()[0]).toEqual({ typeDef: 'due-date' });

    const kept = renameType('invoice', 'bill');
    expect(kept.keptPublicNames).toEqual(['invoice']);
    expect(kept.droppedPublicNames).toBeUndefined();
    expect(billingEntries()[1]).toEqual({ typeDef: 'bill', as: 'invoice' });
  });

  it('refuses a new id that is type vocabulary ignoring case, dry run included, writing nothing', () => {
    const dir = project();
    const before = fs.readFileSync(path.join(dir, '.wai', 'specs', 'billing', 'types', 'invoice.yaml'), 'utf8');
    for (const dryRun of [true, false]) {
      expect(() => renameType('invoice', 'date', dryRun)).toThrow(/shadowed-by-vocabulary/);
      expect(() => renameType('invoice', 'string', dryRun)).toThrow(/shadowed-by-vocabulary/);
    }
    expect(loadTypeSpec('invoice')).not.toBeNull();
    expect(billingEntries()[1]).toEqual({ typeDef: 'invoice' });
    const after = fs.readdirSync(path.join(dir, '.wai', 'specs'), { recursive: true }).map(String);
    expect(after.filter((f) => f.endsWith('date.yaml')).length).toBe(1);
    expect(before.length).toBeGreaterThan(0);
  });
});

describe('(g) rename_field carries the allows and the register keyed on the field', () => {
  const allow = [
    { code: 'UNUSED_FIELD', at: 'id', reason: 'read by the importer' },
    { code: 'SOME_CODE', at: 'total', covers: ['invoice.id', 'invoice.total'], reason: 'r' },
  ];

  it('rekeys an allow `at` the field and a covered unit `<type>.<field>`, dry run and real', () => {
    project({ allow });
    const dry = renameField('invoice', 'id', 'number', true);
    expect(dry.rewritten).toEqual([]);
    expect(dry.dryRun).toBe(true);
    // The dry run rewrites nothing.
    expect((loadTypeSpec('invoice') as any).lint.allow[0].at).toBe('id');

    renameField('invoice', 'id', 'number');
    const stored = (loadTypeSpec('invoice') as any).lint.allow;
    expect(stored[0].at).toBe('number');
    expect(stored[1]).toMatchObject({ at: 'total', covers: ['invoice.number', 'invoice.total'] });
  });

  it('rekeys the debt-register entries anchored on the field, in place', () => {
    const dir = project({
      register: [
        '    carried:',
        '      # one finding',
        '      - kind: undecided',
        '        why: pending',
        '        findings:',
        '          - code: UNUSED_FIELD',
        '            spec: invoice',
        "            at: 'id'",
      ],
    });
    renameField('invoice', 'id', 'number');
    const text = fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8');
    expect(text).toContain("at: 'number'");
    expect(text).toContain('# one finding');
    expect(text).not.toContain("at: 'id'");
  });
});

describe('(s) a kept public name resolves bare and qualified, and `as` can be removed again', () => {
  /** The shared type `index-value` exported by `shared`, used bare in shared and as `shared::index-value` in app. */
  function setup(): ImportFamily {
    const fam = buildImportFamily();
    family = fam;
    const appTypes = path.join(fam.app, '.wai', 'specs', 'types');
    fs.writeFileSync(path.join(appTypes, 'tally.yaml'), yaml.dump({
      schemaVersion: '1.0.0', kind: 'value-object', id: 'tally', name: 'tally', description: 'The tally type',
      fields: [{ name: 'current', type: 'shared::index-value', description: 'The value', optional: false }], methods: [], createdAt: now, updatedAt: now,
    }));
    return fam;
  }
  const errors = (dir: string): string[] => {
    setProjectRoot(dir);
    invalidateSpecCache();
    return validateFamily({ family: true }).issues.filter((i) => i.severity === 'error').map((i) => `${i.code} ${i.message}`);
  };

  it('a rename that keeps the name leaves the bare and the qualified consumer valid; removing `as` leaves one entry', () => {
    const fam = setup();
    // The family fixture has its own known errors (the retired WafflerError builtin); the rename adds none.
    const baseline = errors(fam.top);
    expect(baseline.some((e) => e.includes('index-value') || e.includes('tally'))).toBe(false);

    setProjectRoot(fam.shared);
    invalidateSpecCache();
    const done = renameType('index-value', 'slot-value');
    expect(done.keptPublicNames).toEqual(['index-value']);
    const entries = (): Record<string, unknown>[] => (loadSystemSpec()!.publicInterfaces as unknown as Record<string, unknown>[]).filter((e) => String(e.typeDef) === 'slot-value');
    expect(entries()).toEqual([expect.objectContaining({ typeDef: 'slot-value', as: 'index-value' })]);
    // The bare consumer (host-record, in shared) and the qualified one (app) both still resolve.
    expect(errors(fam.top)).toEqual(baseline);

    // Removing `as`: the entry's `as` is part of its identity, so delete the entry and add it again without it.
    setProjectRoot(fam.shared);
    invalidateSpecCache();
    updateSpec('system', 'system', { publicInterfaces: [{ typeDef: 'slot-value', as: 'index-value', action: 'delete' }, { typeDef: 'slot-value', audience: 'project' }] });
    invalidateSpecCache();
    expect(entries().length).toBe(1);
    expect(entries()[0]).not.toHaveProperty('as');
  });

  it('keeps the shared project valid on its own too', () => {
    const fam = setup();
    setProjectRoot(fam.shared);
    invalidateSpecCache();
    renameType('index-value', 'slot-value');
    invalidateSpecCache();
    const errs = validateProject({ rules: {} as never, projectType: 'backend' }).issues.filter((i) => i.severity === 'error');
    expect(errs.filter((i) => /index-value|slot-value/.test(i.message))).toEqual([]);
  });
});
