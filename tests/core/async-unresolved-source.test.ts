import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { component, contract, implementation, isolateGlobals, projectYaml, renameLedgerMethod, subsystem, system, tempDir, writeLedger } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// A contract method whose signature source is gone shows returns `unknown`. The
// finding on its source says so; ASYNC_MISMATCH advising to write "async
// unknown" beside it is a cascade that leads the author astray.
// ---------------------------------------------------------------------------

const cleanups: (() => void)[] = [];
let restoreGlobals: () => void = () => undefined;
beforeEach(() => { restoreGlobals = isolateGlobals(cleanups); });
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  restoreGlobals();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe('ASYNC_MISMATCH beside a signature source that is gone', () => {
  it('judges the method while its source resolves, and leaves it to the source finding once it does not', () => {
    const top = tempDir(cleanups, 'wairon-async-source-');
    const shop = path.join(top, 'shop');
    writeLedger(path.join(top, 'ledger'));
    projectYaml(shop, { id: 'shop', name: 'Shop', externals: { ledger: { source: '../ledger' } } });
    system(shop, 'Shop');
    subsystem(shop, 'Shop', 'sales');
    component(shop, 'sales', 'checkout', 'Adapter', ['ledger::ledger-portal']);
    contract(shop, 'sales', 'checkout', [{ name: 'post', description: 'Pass the amount on', signatureFrom: 'ledger::ledger-portal.post' }]);
    implementation(shop, 'sales', 'checkout', 'icheckout', [{
      name: 'post', sourcePath: 'src/checkout.ts',
      narrative: [{ stepNumber: 1, description: 'Post it', type: 'call', targetComponent: 'ledger::ledger-portal', targetMethod: 'post' }],
    }]);
    fs.mkdirSync(path.join(shop, 'src'), { recursive: true });
    fs.writeFileSync(path.join(shop, 'src', 'checkout.ts'), 'export class Checkout {\n  async post(amount: number): Promise<void> { void amount; }\n}\n');
    const codes = (): string[] => { invalidateSpecCache(); return validateProject().issues.filter((i) => i.specId === 'checkout_impl' || i.specId === 'icheckout').map((i) => i.code); };

    setProjectRoot(shop);
    expect(codes()).toContain('ASYNC_MISMATCH');
    renameLedgerMethod(path.join(top, 'ledger'), 'record');
    const after = codes();
    expect(after).toContain('SIGNATURE_SOURCE_UNRESOLVED');
    expect(after).not.toContain('ASYNC_MISMATCH');
  });
});
