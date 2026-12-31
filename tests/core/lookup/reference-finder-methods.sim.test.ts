import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setProjectRoot } from '../../../src/utils/fs.js';
import { invalidateSpecCache } from '../../../src/core/specs.js';
import { lookupProject } from '../../helpers/lookup-fixture.js';
import { collect } from '../../../src/core/lookup/reference-finder.js';
import { validateProject } from '../../../src/core/validation.js';
import type { LookupReference } from '../../../src/models/index.js';

// reference_finder joins the design with the code METHOD by method, reading a
// call's caller as call conformance does: a declared call is confirmed only by
// a call made in that method's body (or a same-file helper it reaches), never
// by another call in the same file. The release review's fixture: `issue` is
// declared to call ledger.record, `preview` is local, and the code does the
// opposite in one file.

const declared = (refs: LookupReference[], spec: string, member: string) =>
  refs.find((r) => r.kind === 'call-step' && r.fromSpec === spec && r.fromMember === member);
const codeIn = (refs: LookupReference[], file: string) => refs.filter((r) => r.kind === 'code-call' && r.file === file);

describe('sim: reference_finder.collect judges each declared call by its own method', () => {
  const fixture = lookupProject();
  const reload = (): void => { setProjectRoot(fixture.root); invalidateSpecCache(); };
  beforeAll(() => {
    reload();
    fixture.addComponent({ id: 'billing', subsystem: 'shop', dependsOn: ['ledger'], methods: [{ name: 'issue', calls: ['ledger', 'record'] }, { name: 'preview' }], sourcePath: 'src/billing.ts' });
    fixture.edit('src/billing.ts', "import { record } from './ledger.js';\n\nexport function issue(invoice: string): void {\n  void invoice;\n}\n\nexport function preview(invoice: string): void {\n  record(invoice);\n}\n");
    reload();
  });
  afterAll(() => fixture.cleanup());

  it('a call in preview does not confirm the declared issue -> record: declared-only and observed-only, as the validator says', () => {
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'billing_impl', 'issue')).toMatchObject({ agreement: 'declared-only' });
    const code = codeIn(refs, 'src/billing.ts');
    expect(code).toEqual([expect.objectContaining({ agreement: 'observed-only', fromSpec: 'billing_impl', fromMember: 'preview', line: 8 })]);
    // The validator reads the same code the same way: the declared call is unrealized in issue.
    const unrealized = validateProject({}).issues.filter((i) => i.code === 'CALL_STEP_UNREALIZED' && i.specId === 'billing_impl');
    expect(unrealized.map((i) => i.message).join(' ')).toContain('issue');
  });

  it('moving the call into issue confirms both sides', () => {
    fixture.edit('src/billing.ts', "import { record } from './ledger.js';\n\nexport function issue(invoice: string): void {\n  record(invoice);\n}\n\nexport function preview(invoice: string): void {\n  void invoice;\n}\n");
    reload();
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'billing_impl', 'issue')).toMatchObject({ agreement: 'confirmed' });
    expect(codeIn(refs, 'src/billing.ts')).toEqual([expect.objectContaining({ agreement: 'confirmed', fromMember: 'issue' })]);
  });

  it('a call made through a same-file helper the method reaches, under an import alias, confirms the method', () => {
    fixture.edit('src/billing.ts', "import { record as write } from './ledger.js';\n\nfunction persist(invoice: string): void {\n  write(invoice);\n}\n\nexport function issue(invoice: string): void {\n  persist(invoice);\n}\n\nexport function preview(invoice: string): void {\n  void invoice;\n}\n");
    reload();
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'billing_impl', 'issue')).toMatchObject({ agreement: 'confirmed' });
    expect(codeIn(refs, 'src/billing.ts')).toEqual([expect.objectContaining({ agreement: 'confirmed', fromMember: 'issue', line: 4 })]);
  });

  it('a call in a helper two methods share is a call of each: the undeclaring one is shown observed-only beside the confirmed one', () => {
    fixture.edit('src/billing.ts', "import { record } from './ledger.js';\n\nfunction persist(invoice: string): void {\n  record(invoice);\n}\n\nexport function issue(invoice: string): void {\n  persist(invoice);\n}\n\nexport function preview(invoice: string): void {\n  persist(invoice);\n}\n");
    reload();
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'billing_impl', 'issue')).toMatchObject({ agreement: 'confirmed' });
    const code = codeIn(refs, 'src/billing.ts');
    expect(code).toHaveLength(2);
    expect(code).toEqual(expect.arrayContaining([
      expect.objectContaining({ agreement: 'confirmed', fromMember: 'issue', line: 4 }),
      expect.objectContaining({ agreement: 'observed-only', fromMember: 'preview', line: 4 }),
    ]));
  });

  it('a call no modelled method makes (top-level code) is unjudged, with its file as the evidence, and confirms nothing', () => {
    fixture.edit('src/billing.ts', "import { record } from './ledger.js';\n\nrecord('boot');\n\nexport function issue(invoice: string): void {\n  void invoice;\n}\n\nexport function preview(invoice: string): void {\n  void invoice;\n}\n");
    reload();
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'billing_impl', 'issue')).toMatchObject({ agreement: 'declared-only' });
    const code = codeIn(refs, 'src/billing.ts');
    expect(code).toEqual([expect.objectContaining({ agreement: 'unjudged', evidence: 'resolved', file: 'src/billing.ts' })]);
    expect(code[0].fromMember).toBeUndefined();
  });

  it('in a file two implementations share, a call is attributed to the method that makes it', () => {
    fixture.addComponent({ id: 'payments', subsystem: 'shop', dependsOn: ['ledger'], methods: [{ name: 'charge', calls: ['ledger', 'record'] }], sourcePath: 'src/money.ts' });
    fixture.addComponent({ id: 'quotes', subsystem: 'shop', methods: [{ name: 'quote' }], sourcePath: 'src/money.ts' });
    fixture.edit('src/money.ts', "import { record } from './ledger.js';\n\nexport function charge(id: string): void {\n  void id;\n}\n\nexport function quote(id: string): void {\n  record(id);\n}\n");
    reload();
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'payments_impl', 'charge')).toMatchObject({ agreement: 'declared-only' });
    expect(codeIn(refs, 'src/money.ts')).toEqual([expect.objectContaining({ agreement: 'observed-only', fromSpec: 'quotes_impl', fromMember: 'quote' })]);
  });

  it('a test calling the method stays unjudged, and the agreeing callers elsewhere stay confirmed', () => {
    const refs = collect('ledger.record').references;
    expect(declared(refs, 'orders_impl', 'placeOrder')).toMatchObject({ agreement: 'confirmed' });
    expect(codeIn(refs, 'src/orders.ts')).toEqual([expect.objectContaining({ agreement: 'confirmed', fromMember: 'placeOrder' })]);
    expect(codeIn(refs, 'src/audit.ts')).toEqual([expect.objectContaining({ agreement: 'observed-only' })]);
    expect(refs.filter((r) => r.inTest).every((r) => r.agreement === 'unjudged')).toBe(true);
  });
});
