import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as path from 'path';
import { setProjectRoot } from '../../../src/utils/fs.js';
import { invalidateSpecCache } from '../../../src/core/specs.js';
import { lookupProject } from '../../helpers/lookup-fixture.js';
import { collect } from '../../../src/core/lookup/reference-finder.js';

// The code model keys a file's call sites by function name in plain objects, so
// a function named like a member of the object prototype (`constructor`,
// `toString`, `hasOwnProperty`) must be read as an own entry: reading
// `functionCallSites[name]` handed the lookup Object's own constructor
// function, and "sites.filter is not a function" ended sdd_find_references.

const declaredIn = (refs: ReturnType<typeof collect>['references'], spec: string, member: string) =>
  refs.find((r) => r.kind === 'call-step' && r.fromSpec === spec && r.fromMember === member);

describe('sim: reference_finder.collect over functions named like prototype members', () => {
  const fixture = lookupProject();
  const reload = (): void => { setProjectRoot(fixture.root); invalidateSpecCache(); };
  beforeAll(() => {
    reload();
    fixture.addComponent({ id: 'booker', subsystem: 'shop', dependsOn: ['ledger'], methods: [{ name: 'book', calls: ['ledger', 'record'] }], sourcePath: 'src/booker.ts' });
    fixture.edit('src/booker.ts', "import { record } from './ledger.js';\n\nexport class Booker {\n  constructor(id: string) {\n    record(id);\n  }\n\n  book(id: string): void {\n    record(id);\n  }\n}\n");
    fixture.addComponent({ id: 'printer', subsystem: 'shop', dependsOn: ['ledger'], methods: [{ name: 'toString', calls: ['ledger', 'record'] }, { name: 'hasOwnProperty' }], sourcePath: 'src/printer.ts' });
    fixture.edit('src/printer.ts', "import { record } from './ledger.js';\n\nexport function toString(): string {\n  record('printed');\n  return 'printer';\n}\n\nexport function hasOwnProperty(): boolean {\n  return toString() === 'printer';\n}\n");
    reload();
  });
  afterAll(() => fixture.cleanup());

  it('answers for a method called from a class constructor', () => {
    const refs = collect('ledger.record').references;
    const inBooker = refs.filter((r) => r.kind === 'code-call' && r.file === 'src/booker.ts');
    expect(inBooker).toHaveLength(2);
    expect(inBooker).toContainEqual(expect.objectContaining({ agreement: 'confirmed', fromMember: 'book', line: 9 }));
    // The constructor is no modelled method: its call is unjudged, never confirming `book`.
    expect(inBooker).toContainEqual(expect.objectContaining({ agreement: 'unjudged' }));
    expect(inBooker.filter((r) => r.agreement === 'unjudged')[0].fromMember).toBeUndefined();
  });

  it('answers for methods named toString and hasOwnProperty, as targets and as callers', () => {
    const asCaller = collect('ledger.record').references.filter((r) => r.kind === 'code-call' && r.file === 'src/printer.ts');
    expect(asCaller).toEqual([expect.objectContaining({ agreement: 'confirmed', fromMember: 'toString', line: 4 })]);
    expect(declaredIn(collect('ledger.record').references, 'printer_impl', 'toString')).toMatchObject({ agreement: 'confirmed' });
    const asTarget = collect('printer.toString');
    expect(asTarget.target).toMatchObject({ id: 'printer.toString' });
    expect(collect('printer.hasOwnProperty').target).toMatchObject({ id: 'printer.hasOwnProperty' });
  });
});

describe('sim: reference_finder.collect on this repository', () => {
  const repo = path.resolve(__dirname, '..', '..', '..');
  beforeAll(() => { setProjectRoot(repo); invalidateSpecCache(); });
  afterAll(() => { setProjectRoot(null); invalidateSpecCache(); });

  it('answers lock_record.shortIdentity, whose callers include a class constructor', () => {
    const r = collect('lock_record.shortIdentity');
    expect(r.target).toMatchObject({ id: 'lock_record.shortIdentity' });
    expect(r.references.length).toBeGreaterThan(0);
  }, 300_000);
});
