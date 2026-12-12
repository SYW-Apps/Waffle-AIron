import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { makeMatcher, parseText, textReader } from '../../src/core/rules/heuristic/external-boundaries.js';
import { externalSystemProblems } from '../../src/models/external-systems.js';

// ---------------------------------------------------------------------------
// External-system boundaries: an L4 declaring `reaches` makes its component's
// ownership tree the system's home — EXTERNAL_LEAKAGE / EXTERNAL_NAME_IN_CONTRACT /
// EXTERNAL_ON_LOGIC_COMPONENT police the rest of the tree, and EXTERNAL_SYSTEM_UNKNOWN
// and its siblings judge each reach against the project's catalogue.
// ---------------------------------------------------------------------------

function createTempProject() {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-tech-test-'));

  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'test-project',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {
      noOverlappingOwnership: true,
      requireOwnedPaths: true,
      metaAgentTags: ['meta'],
      enforceReproducibility: true,
    },
  }));

  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces', 'implementations', 'types']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }

  const stamp = "createdAt: '2026-07-03T10:00:00Z'\nupdatedAt: '2026-07-03T10:00:00Z'";
  const writeSpec = (type: string, name: string, content: string) => {
    const filePath = type === 'system'
      ? path.join(specsDir, '.index.yaml')
      : path.join(specsDir, `${type}s`, `${name}.yaml`);
    fs.writeFileSync(filePath, `${content}\n${stamp}\n`);
  };

  writeSpec('system', 'system', 'schemaVersion: 1.0.0\nname: TestSystem\nvision: testing');
  writeSpec('subsystem', 'sub-a', 'schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem');

  return {
    writeSpec,
    /** One catalogue entry, `<id>.yaml` in the project's default catalogue folder. */
    catalogue: (id: string, extra = '') => {
      const dir = path.join(waiDir, 'catalogue');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${id}.yaml`), `id: ${id}
name: ${id}
kind: library
${extra}`);
    },
    writeCatalogueFile: (name: string, content: string) => {
      const dir = path.join(waiDir, 'catalogue');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    },
    component: (id: string, type: string, extra = '') =>
      writeSpec('component', id, `schemaVersion: 1.0.0\nid: ${id}\nname: ${id}\ndescription: d\nsubsystem: sub-a\ncomponentType: ${type}\n${extra}`),
    activate: () => { vi.spyOn(process, 'cwd').mockReturnValue(tempDir); },
    cleanup: () => {
      invalidateSpecCache();
      vi.restoreAllMocks();
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* win file locks */ }
    },
  };
}

const TECH_CODES = ['EXTERNAL_LEAKAGE', 'EXTERNAL_NAME_IN_CONTRACT', 'EXTERNAL_ON_LOGIC_COMPONENT'];
const techIssues = (res: { issues: { code: string; specId?: string }[] }) =>
  res.issues.filter(i => TECH_CODES.includes(i.code));

/** A Repository pattern owning a Store and the MySQL-binding Adapter. */
function writeRepositoryBoundary(proj: ReturnType<typeof createTempProject>) {
  proj.catalogue('mysql');
  proj.component('cust-repo', 'Repository', 'owns: [cust-store, cust-adapter]');
  proj.component('cust-store', 'Store', 'dependsOn: [cust-adapter]');
  proj.component('cust-adapter', 'Adapter');
  proj.writeSpec('interface', 'icust-adapter', `schemaVersion: 1.0.0
id: icust-adapter
name: ICustAdapter
description: Row-level persistence access for customer records.
component: cust-adapter
methods:
  - name: fetchRow
    description: Fetches one customer row by id.
    signature: "fetchRow(id: string): Promise<string>"
    returns: "Promise<string>"`);
  proj.writeSpec('implementation', 'impl-cust-adapter', `schemaVersion: 1.0.0
id: impl-cust-adapter
name: ImplCustAdapter
description: Talks to the MySQL instance via the connection pool.
contract: icust-adapter
reaches: [mysql]
methods:
  - name: fetchRow
    detail: intent
    intent: Executes a parameterized SELECT against the customers table and maps the row; returns null-equivalent empty payload when absent.`);
}

describe('external-system boundary rules', () => {
  it('emits nothing when no L4 declares reaches', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator');
    proj.activate();
    try {
      expect(techIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('flags EXTERNAL_LEAKAGE outside the boundary but exempts the owning pattern', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    // In scope: the sibling Store's implementation may talk about mysql.
    proj.writeSpec('interface', 'icust-store', `schemaVersion: 1.0.0
id: icust-store
name: ICustStore
description: Customer persistence.
component: cust-store
methods:
  - name: getCustomer
    description: Loads a customer.
    signature: "getCustomer(id: string): Promise<string>"
    returns: "Promise<string>"`);
    proj.writeSpec('implementation', 'impl-cust-store', `schemaVersion: 1.0.0
id: impl-cust-store
name: ImplCustStore
description: Delegates row access to the mysql adapter.
contract: icust-store
methods:
  - name: getCustomer
    detail: intent
    intent: Fetches the row through the adapter and hydrates the Customer aggregate, caching nothing between calls.`);
    // Out of scope: a portal whose description names the technology.
    proj.writeSpec('component', 'billing-portal', `schemaVersion: 1.0.0
id: billing-portal
name: billing-portal
description: Renders MySQL rows directly for billing
subsystem: sub-a
componentType: Portal
transport: HTTP`);
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'billing-portal')).toBe(true);
      expect(issues.some(i => i.specId === 'impl-cust-store')).toBe(false);
      expect(issues.some(i => i.specId === 'impl-cust-adapter')).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('flags EXTERNAL_NAME_IN_CONTRACT even on the owning component\'s own interface', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    // Replace the adapter contract with a vendor-named method.
    proj.writeSpec('interface', 'icust-adapter', `schemaVersion: 1.0.0
id: icust-adapter
name: ICustAdapter
description: Row-level persistence access for customer records.
component: cust-adapter
methods:
  - name: insertMySqlRow
    description: Inserts one customer row.
    signature: "insertMySqlRow(row: string): Promise<void>"
    returns: "Promise<void>"`);
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_NAME_IN_CONTRACT' && i.specId === 'icust-adapter')).toBe(true);
    } finally { proj.cleanup(); }
  });

  it('flags EXTERNAL_ON_LOGIC_COMPONENT when an Orchestrator reaches an external system', () => {
    const proj = createTempProject();
    proj.catalogue('redis');
    proj.component('orch-a', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-a', `schemaVersion: 1.0.0
id: iorch-a
name: IOrch
description: d
component: orch-a
methods:
  - name: run
    description: Runs the workflow end to end.
    signature: "run(): Promise<void>"
    returns: "Promise<void>"`);
    proj.writeSpec('implementation', 'impl-orch-a', `schemaVersion: 1.0.0
id: impl-orch-a
name: ImplOrch
description: d
contract: iorch-a
reaches: [redis]
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: coordinate the workflow, type: local }`);
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_ON_LOGIC_COMPONENT' && i.specId === 'impl-orch-a')).toBe(true);
    } finally { proj.cleanup(); }
  });

  it('flags a facade bypass: dependsOn targeting the system-named adapter from outside', () => {
    const proj = createTempProject();
    proj.catalogue('mysql');
    proj.component('mysql-adapter', 'Adapter');
    proj.writeSpec('interface', 'imysql-adapter', `schemaVersion: 1.0.0
id: imysql-adapter
name: IRowAccess
description: Row-level persistence access.
component: mysql-adapter
methods:
  - name: fetchRow
    description: Fetches one row.
    signature: "fetchRow(id: string): Promise<string>"
    returns: "Promise<string>"`);
    proj.writeSpec('implementation', 'impl-mysql-adapter', `schemaVersion: 1.0.0
id: impl-mysql-adapter
name: ImplRowAccess
description: MySQL binding.
contract: imysql-adapter
reaches: [mysql]
methods:
  - name: fetchRow
    detail: intent
    intent: Runs a parameterized SELECT and returns the serialized row, or an empty payload when the id is unknown.`);
    proj.component('rogue-orch', 'Orchestrator', 'dependsOn: [mysql-adapter]');
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'rogue-orch')).toBe(true);
      // The adapter itself (id contains the token) is in scope — never flagged.
      expect(issues.some(i => i.specId === 'mysql-adapter')).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('flags a vendor-shaped type in the shared type space', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    proj.writeSpec('type', 'mysql_row', `schemaVersion: 1.0.0
kind: value-object
id: mysql_row
name: MySqlRow
description: Raw row shape.
fields:
  - name: id
    type: string`);
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'mysql_row')).toBe(true);
    } finally { proj.cleanup(); }
  });

  it('lint.allow suppresses EXTERNAL_LEAKAGE on the flagged spec', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    proj.writeSpec('component', 'billing-portal', `schemaVersion: 1.0.0
id: billing-portal
name: billing-portal
description: Renders MySQL rows directly for billing
subsystem: sub-a
componentType: Portal
transport: HTTP
lint:
  allow:
    - code: EXTERNAL_LEAKAGE
      reason: legacy naming, cleanup tracked separately`);
    proj.activate();
    try {
      const res = validateProject();
      expect(techIssues(res).some(i => i.specId === 'billing-portal')).toBe(false);
      expect(res.issues.some(i => i.code === 'UNUSED_LINT_ALLOW' && i.specId === 'billing-portal')).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('ignores tokens shorter than 3 characters', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    proj.catalogue('c');
    proj.writeSpec('implementation', 'impl-cust-adapter', `schemaVersion: 1.0.0
id: impl-cust-adapter
name: ImplCustAdapter
description: Native binding.
contract: icust-adapter
reaches: [c]
methods:
  - name: fetchRow
    detail: intent
    intent: Executes a parameterized SELECT against the customers table and maps the row into the serialized payload.`);
    proj.writeSpec('component', 'c-portal', `schemaVersion: 1.0.0
id: c-portal
name: c-portal
description: c everywhere c c
subsystem: sub-a
componentType: Portal
transport: HTTP`);
    proj.activate();
    try {
      expect(techIssues(validateProject())).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('flags EXTERNAL_LEAKAGE in a method source path outside the owning boundary', () => {
    const proj = createTempProject();
    writeRepositoryBoundary(proj);
    proj.component('billing-orch', 'Orchestrator');
    proj.writeSpec('interface', 'ibilling-orch', `schemaVersion: 1.0.0
id: ibilling-orch
name: IBillingOrch
description: Runs the monthly billing cycle.
component: billing-orch
methods:
  - name: runBillingCycle
    description: Runs one billing cycle end to end.
    signature: "runBillingCycle(): Promise<void>"
    returns: "Promise<void>"`);
    proj.writeSpec('implementation', 'impl-billing-orch', `schemaVersion: 1.0.0
id: impl-billing-orch
name: ImplBillingOrch
description: Coordinates the monthly billing cycle.
contract: ibilling-orch
sourcePath: src/billing/billing-orchestrator.ts
methods:
  - name: runBillingCycle
    sourcePath: src/billing/mysql-billing-cycle.ts
    narrative:
      - { stepNumber: 1, description: coordinate the billing cycle, type: local }`);
    proj.activate();
    try {
      const issues = techIssues(validateProject());
      expect(issues.some(i => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'impl-billing-orch')).toBe(true);
    } finally { proj.cleanup(); }
  });

  // Round-4 trial (tinkerer): binding redis on one Store made ANOTHER Store's
  // prose ("in memory now, swap to Redis later") a EXTERNAL_LEAKAGE — three times,
  // on its component, contract and implementation. A word in a seam's prose is
  // no binding; a seam's identifiers and any logic component's prose still are.
  it('does not read a word in another data-layer seam\'s prose as leakage — its identifiers and logic prose still are', () => {
    const proj = createTempProject();
    proj.catalogue('redis');
    proj.component('hit-store', 'Store');
    proj.writeSpec('interface', 'ihit-store', `schemaVersion: 1.0.0
id: ihit-store
name: IHitStore
description: Hit counters.
component: hit-store
methods:
  - name: addHit
    description: Adds one hit.
    signature: "addHit(code: string): Promise<void>"
    returns: "Promise<void>"`);
    proj.writeSpec('implementation', 'impl-hit-store', `schemaVersion: 1.0.0
id: impl-hit-store
name: ImplHitStore
description: Counters in redis.
contract: ihit-store
reaches: [redis]
methods:
  - { name: addHit, detail: intent, intent: INCR the counter key. }`);
    // Another Store, whose prose names its own planned realization.
    proj.writeSpec('component', 'link-store', `schemaVersion: 1.0.0
id: link-store
name: link-store
description: Short links, held in memory now; swap to Redis later.
subsystem: sub-a
componentType: Store`);
    proj.writeSpec('interface', 'ilink-store', `schemaVersion: 1.0.0
id: ilink-store
name: ILinkStore
description: Link persistence (memory today, Redis once it scales).
component: link-store
methods:
  - name: putLink
    description: Stores one link; a later Redis realization keeps the same contract.
    signature: "putLink(code: string): Promise<void>"
    returns: "Promise<void>"`);
    proj.writeSpec('implementation', 'impl-link-store', `schemaVersion: 1.0.0
id: impl-link-store
name: ImplLinkStore
description: In-memory map, to be swapped for Redis.
contract: ilink-store
methods:
  - { name: putLink, detail: intent, intent: Sets the map entry; the Redis version will SET the key. }`);
    // A logic component whose prose names the vendor IS a leak.
    proj.component('report-orch', 'Orchestrator');
    proj.writeSpec('component', 'report-orch', `schemaVersion: 1.0.0
id: report-orch
name: report-orch
description: Reads the redis counters directly for the report.
subsystem: sub-a
componentType: Orchestrator`);
    // A seam whose IDENTIFIER names the vendor still leaks.
    proj.component('redis-cache', 'Store');
    proj.activate();
    try {
      const leaks = techIssues(validateProject()).filter(i => i.code === 'EXTERNAL_LEAKAGE').map(i => i.specId).sort();
      expect(leaks).toEqual(['redis-cache', 'report-orch']);
    } finally { proj.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// external-reaches: each reach resolves in the project's catalogue.
// ---------------------------------------------------------------------------

const REACH_CODES = ['EXTERNAL_SYSTEM_UNKNOWN', 'EXTERNAL_VERSION_UNKNOWN', 'EXTERNAL_VERSION_MISSING', 'EXTERNAL_CATALOGUE_INVALID', 'EXTERNAL_SYSTEM_IS_OWN_CODE'];
const reachIssues = (res: { issues: { code: string; specId?: string; severity?: string; message?: string }[] }) =>
  res.issues.filter(i => REACH_CODES.includes(i.code));

/** An Adapter whose implementation reaches the given entries. */
function writeReachingAdapter(proj: ReturnType<typeof createTempProject>, reaches: string[]) {
  proj.component('pay-adapter', 'Adapter');
  proj.writeSpec('interface', 'ipay-adapter', `schemaVersion: 1.0.0
id: ipay-adapter
name: IPayAdapter
description: Takes payments.
component: pay-adapter
methods:
  - name: charge
    description: Charges one customer.
    signature: "charge(id: string): Promise<void>"
    returns: "Promise<void>"`);
  proj.writeSpec('implementation', 'impl-pay-adapter', `schemaVersion: 1.0.0
id: impl-pay-adapter
name: ImplPayAdapter
description: Calls the provider.
contract: ipay-adapter
reaches: [${reaches.map(r => `"${r}"`).join(', ')}]
methods:
  - name: charge
    detail: intent
    intent: Posts the charge to the provider and returns when it is accepted by the other side.`);
}

describe('external-reaches', () => {
  it('stays silent when every reach resolves and the entry lists no versions', () => {
    const proj = createTempProject();
    proj.catalogue('stripe');
    writeReachingAdapter(proj, ['stripe']);
    proj.activate();
    try { expect(reachIssues(validateProject())).toHaveLength(0); } finally { proj.cleanup(); }
  });

  it('reports EXTERNAL_SYSTEM_UNKNOWN as an error naming the folder and the nearest ids, for an absent and an empty id', () => {
    const proj = createTempProject();
    proj.catalogue('stripe');
    writeReachingAdapter(proj, ['strip', '@v1']);
    proj.activate();
    try {
      const unknown = reachIssues(validateProject()).filter(i => i.code === 'EXTERNAL_SYSTEM_UNKNOWN');
      expect(unknown).toHaveLength(2);
      expect(unknown.every(i => i.specId === 'impl-pay-adapter' && i.severity === 'error')).toBe(true);
      expect(unknown[0].message).toMatch(/stripe/);
      expect(unknown[0].message).toMatch(/\.wai\/catalogue/);
      expect(unknown[0].message).toMatch(/sdd_set_external_system/);
    } finally { proj.cleanup(); }
  });

  it('reports EXTERNAL_VERSION_UNKNOWN for a version the entry does not list, and EXTERNAL_VERSION_MISSING when it lists some and none is named', () => {
    const proj = createTempProject();
    proj.catalogue('postnl', 'versions:\n  - id: v4\n  - id: v5\n');
    writeReachingAdapter(proj, ['postnl@v9', 'postnl@', 'postnl@v5', 'postnl']);
    proj.activate();
    try {
      const issues = reachIssues(validateProject());
      const unknown = issues.filter(i => i.code === 'EXTERNAL_VERSION_UNKNOWN');
      expect(unknown).toHaveLength(2);
      expect(unknown[0].severity).toBe('error');
      expect(unknown[0].message).toMatch(/v4, v5/);
      const missing = issues.filter(i => i.code === 'EXTERNAL_VERSION_MISSING');
      expect(missing).toHaveLength(1);
      expect(missing[0].severity).toBe('warning');
    } finally { proj.cleanup(); }
  });

  it('reports EXTERNAL_CATALOGUE_INVALID once per unreadable file, on the project L0', () => {
    const proj = createTempProject();
    proj.catalogue('stripe');
    proj.catalogue('bad');
    proj.writeCatalogueFile('broken.yaml', 'id: [unclosed\n');
    proj.activate();
    try {
      const invalid = reachIssues(validateProject()).filter(i => i.code === 'EXTERNAL_CATALOGUE_INVALID');
      expect(invalid).toHaveLength(1);
      expect(invalid[0].specId).toBe('TestSystem');
      expect(invalid[0].severity).toBe('error');
      expect(invalid[0].message).toMatch(/broken\.yaml/);
    } finally { proj.cleanup(); }
  });

  it('reports EXTERNAL_SYSTEM_IS_OWN_CODE when an entry is named after the project\'s own subsystem, ignoring case and separators', () => {
    const proj = createTempProject();
    proj.catalogue('sub_a');
    writeReachingAdapter(proj, ['sub_a']);
    proj.activate();
    try {
      const own = reachIssues(validateProject()).filter(i => i.code === 'EXTERNAL_SYSTEM_IS_OWN_CODE');
      expect(own).toHaveLength(1);
      expect(own[0].specId).toBe('impl-pay-adapter');
      expect(own[0].severity).toBe('warning');
    } finally { proj.cleanup(); }
  });

  it('polices the tokens of the entry, not of the reach: a `matches` entry leaks by its package, never by its id', () => {
    const proj = createTempProject();
    proj.catalogue('yaml', 'matches: [js-yaml]\n');
    writeReachingAdapter(proj, ['yaml']);
    proj.component('docs-orch', 'Orchestrator');
    proj.writeSpec('component', 'docs-orch', `schemaVersion: 1.0.0
id: docs-orch
name: docs-orch
description: Documents the YAML format the specs use and calls js-yaml directly.
subsystem: sub-a
componentType: Orchestrator`);
    proj.activate();
    try {
      const leaks = techIssues(validateProject()).filter(i => i.code === 'EXTERNAL_LEAKAGE').map(i => i.specId);
      expect(leaks).toEqual(['docs-orch']);
    } finally { proj.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// Runtime entries and whole-word matching, on the shape a Rust design takes:
// the language's working libraries (tokio, serde_json, async-trait) are
// catalogued as runtime and reached from logic, while a vendor stays policed.
// ---------------------------------------------------------------------------

/** A small Rust-shaped tree: runtime entries reached by Orchestrators, a vendor and a clock library behind Adapters. */
function writeRustTree(proj: ReturnType<typeof createTempProject>) {
  for (const id of ['tokio', 'serde_json', 'async-trait']) proj.writeCatalogueFile(`${id}.yaml`, `id: ${id}\nname: ${id}\nkind: runtime\n`);
  proj.writeCatalogueFile('postnl.yaml', 'id: postnl\nname: PostNL\nkind: api\n');
  proj.catalogue('chrono');
  // The vendor behind its Adapter.
  proj.component('courier-adapter', 'Adapter');
  proj.writeSpec('interface', 'icourier-adapter', `schemaVersion: 1.0.0
id: icourier-adapter
name: ICourierAdapter
description: Books parcels with the carrier.
component: courier-adapter
methods:
  - name: book
    description: Books one parcel.
    signature: "book(id: string): async string"
    returns: "async string"`);
  proj.writeSpec('implementation', 'impl-courier-adapter', `schemaVersion: 1.0.0
id: impl-courier-adapter
name: ImplCourierAdapter
description: Calls the PostNL API.
contract: icourier-adapter
reaches: [postnl, tokio, serde_json]
methods:
  - name: book
    detail: intent
    intent: Posts the booking to the carrier and answers its barcode, failing when the carrier refuses it.`);
  // The clock library behind its Adapter.
  proj.component('clock-adapter', 'Adapter');
  proj.writeSpec('interface', 'iclock-adapter', `schemaVersion: 1.0.0
id: iclock-adapter
name: IClockAdapter
description: Tells the time.
component: clock-adapter
methods:
  - name: now
    description: The current instant.
    signature: "now(): string"
    returns: "string"`);
  proj.writeSpec('implementation', 'impl-clock-adapter', `schemaVersion: 1.0.0
id: impl-clock-adapter
name: ImplClockAdapter
description: Reads the system clock.
contract: iclock-adapter
reaches: [chrono]
methods:
  - name: now
    detail: intent
    intent: Reads the system clock and answers the instant in UTC; it cannot fail.`);
  // Logic reaching only runtime entries, its contract async, its prose naming them.
  proj.component('claim-orch', 'Orchestrator', 'dependsOn: [courier-adapter, clock-adapter]');
  proj.writeSpec('interface', 'iclaim-orch', `schemaVersion: 1.0.0
id: iclaim-orch
name: IClaimOrch
description: Claims deliveries.
component: claim-orch
methods:
  - name: claimDelivery
    description: Claims one delivery, synchronous with the booking.
    signature: "claimDelivery(id: string): async string"
    returns: "async string"`);
  proj.writeSpec('implementation', 'impl-claim-orch', `schemaVersion: 1.0.0
id: impl-claim-orch
name: ImplClaimOrch
description: Spawns the claim on tokio and serializes it with serde_json through an async-trait object.
contract: iclaim-orch
reaches: [tokio, serde_json, async-trait]
methods:
  - name: claimDelivery
    narrative:
      - { stepNumber: 1, description: Run the synchronous checks on the claim, type: local }
      - { stepNumber: 2, description: Book the parcel, type: call, targetComponent: courier-adapter, targetMethod: book }`);
  proj.component('notify-orch', 'Orchestrator');
  proj.writeSpec('interface', 'inotify-orch', `schemaVersion: 1.0.0
id: inotify-orch
name: INotifyOrch
description: Notifies recipients.
component: notify-orch
methods:
  - name: notify
    description: Notifies one recipient.
    signature: "notify(id: string): async void"
    returns: "async void"`);
  proj.writeSpec('implementation', 'impl-notify-orch', `schemaVersion: 1.0.0
id: impl-notify-orch
name: ImplNotifyOrch
description: Sends the notice on a tokio task.
contract: inotify-orch
reaches: [tokio]
methods:
  - name: notify
    narrative:
      - { stepNumber: 1, description: Send the notice, type: local }`);
}

const EXTERNAL = (res: { issues: { code: string; specId?: string; message: string }[] }) =>
  res.issues.filter((i) => i.code.startsWith('EXTERNAL_'));

describe('runtime entries and whole-word matching (a Rust-shaped design)', () => {
  it('never polices a runtime entry, never reads chrono in synchronous, and still polices the vendor', () => {
    const proj = createTempProject();
    writeRustTree(proj);
    // The vendor leaks: logic prose naming it, and a contract identifier spelling it in camel case.
    proj.writeSpec('component', 'notify-orch', `schemaVersion: 1.0.0
id: notify-orch
name: notify-orch
description: Tells the recipient the PostNL barcode.
subsystem: sub-a
componentType: Orchestrator`);
    proj.writeSpec('interface', 'icourier-adapter', `schemaVersion: 1.0.0
id: icourier-adapter
name: ICourierAdapter
description: Books parcels with the carrier.
component: courier-adapter
methods:
  - name: printPostNLLabel
    description: Prints one label.
    signature: "printPostNLLabel(id: string): async string"
    returns: "async string"`);
    proj.activate();
    try {
      const issues = EXTERNAL(validateProject());
      for (const runtime of ['tokio', 'serde_json', 'async-trait']) {
        expect(issues.filter((i) => i.message.includes(`"${runtime}"`) || i.message.includes(`(${runtime}`))).toEqual([]);
      }
      expect(issues.filter((i) => i.code === 'EXTERNAL_ON_LOGIC_COMPONENT')).toEqual([]);
      expect(issues.filter((i) => i.message.includes('chrono'))).toEqual([]);
      expect(issues.some((i) => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'notify-orch' && i.message.includes('postnl'))).toBe(true);
      expect(issues.some((i) => i.code === 'EXTERNAL_NAME_IN_CONTRACT' && i.specId === 'icourier-adapter')).toBe(true);
    } finally { proj.cleanup(); }
  });

  it('judges the vendor on logic as before: a runtime reach beside it does not hide it, and counts toward no reachers', () => {
    const proj = createTempProject();
    writeRustTree(proj);
    proj.writeSpec('implementation', 'impl-notify-orch', `schemaVersion: 1.0.0
id: impl-notify-orch
name: ImplNotifyOrch
description: Sends the notice on a tokio task.
contract: inotify-orch
reaches: [tokio, postnl]
methods:
  - name: notify
    narrative:
      - { stepNumber: 1, description: Send the notice, type: local }`);
    proj.activate();
    try {
      const logic = EXTERNAL(validateProject()).filter((i) => i.code === 'EXTERNAL_ON_LOGIC_COMPONENT');
      expect(logic.map((i) => i.specId)).toEqual(['impl-notify-orch']);
      expect(logic[0].message).toContain('(postnl)');
      expect(logic[0].message).not.toContain('tokio');
      // postnl: the Adapter and this Orchestrator; tokio (four reachers) is not counted.
      expect(logic[0].message).toContain('reachers 2');
    } finally { proj.cleanup(); }
  });

  it('matches whole words: postgresql never hits postgres, PostgresClient hits it', () => {
    const proj = createTempProject();
    proj.catalogue('postgres');
    writeReachingAdapter(proj, ['postgres']);
    proj.writeSpec('component', 'report-orch', `schemaVersion: 1.0.0
id: report-orch
name: report-orch
description: Reads the PostgreSQL reports.
subsystem: sub-a
componentType: Orchestrator`);
    proj.writeSpec('component', 'stats-orch', `schemaVersion: 1.0.0
id: stats-orch
name: stats-orch
description: Wraps a PostgresClient for the stats.
subsystem: sub-a
componentType: Orchestrator`);
    proj.activate();
    try {
      const leaks = EXTERNAL(validateProject()).filter((i) => i.code === 'EXTERNAL_LEAKAGE').map((i) => i.specId);
      expect(leaks).toEqual(['stats-orch']);
    } finally { proj.cleanup(); }
  });
});

// ---------------------------------------------------------------------------
// The identifier-part matcher: a token hits consecutive parts of ONE
// identifier (or, for a token of several parts, as many whole identifiers),
// optionally plural; never a fusion across identifiers, never across surfaces.
// ---------------------------------------------------------------------------

describe('identifier-part matching', () => {
  /** The entries the cases are matched against, all reached by one Adapter. */
  const ENTRIES = ['postgres', 'oauth', 'oauth2', 'mysql', 'dynamodb', 'jwt', 'google-sheets', 'sentry', 'aws', 'chrono', 'read-value-lib'];
  const CASES: Array<[string, string[]]> = [
    ['Postgres14Store', ['postgres']],
    ['OAuth2Token', ['oauth', 'oauth2']],
    ['my_sql_client', ['mysql']],
    ['dynamo-db-store.ts', ['dynamodb']],
    ['put_dynamo_db_item', ['dynamodb']],
    ['validateJWTs', ['jwt']],
    ['Google Sheets', ['google-sheets']],
    ['google_sheets', ['google-sheets']],
    ['MySqlCustomerStore', ['mysql']],
    ['readValue', ['read-value-lib']],
    ["the user's entry", []],
    ['a WS link', []],
    ['synchronous', []],
    ['postgresql', []],
    ['read value', []],
  ];

  it.each(CASES)('%s hits %j', (text, expected) => {
    const proj = createTempProject();
    for (const id of ENTRIES) proj.catalogue(id, id === 'read-value-lib' ? 'matches: [readValue]\n' : '');
    writeReachingAdapter(proj, ENTRIES);
    proj.writeSpec('component', 'case-orch', `schemaVersion: 1.0.0
id: case-orch
name: case-orch
description: ${JSON.stringify(text)}
subsystem: sub-a
componentType: Orchestrator`);
    proj.activate();
    try {
      const hits = EXTERNAL(validateProject())
        .filter((i) => i.code === 'EXTERNAL_LEAKAGE' && i.specId === 'case-orch')
        .map((i) => /references "([^"]+)"/.exec(i.message)![1])
        .sort();
      expect(hits).toEqual([...expected].sort());
    } finally { proj.cleanup(); }
  });

  it('matches each surface on its own: an id and a name never fuse into one token', () => {
    const proj = createTempProject();
    proj.catalogue('google-sheets');
    writeReachingAdapter(proj, ['google-sheets']);
    // Joined, "google Sheets" would hit google-sheets; each surface alone does not.
    proj.writeSpec('component', 'google', `schemaVersion: 1.0.0
id: google
name: Sheets
description: d
subsystem: sub-a
componentType: Orchestrator`);
    proj.writeSpec('component', 'sheet-orch', `schemaVersion: 1.0.0
id: sheet-orch
name: sheet-orch
description: d
subsystem: sub-a
componentType: Orchestrator
dependsOn: [google, sheets]`);
    proj.writeSpec('component', 'sheets', `schemaVersion: 1.0.0
id: sheets
name: sheets
description: d
subsystem: sub-a
componentType: Orchestrator`);
    proj.activate();
    try {
      expect(EXTERNAL(validateProject()).filter((i) => i.code === 'EXTERNAL_LEAKAGE')).toEqual([]);
    } finally { proj.cleanup(); }
  });
});

describe('a runtime entry named outside any reach', () => {
  for (const kind of ['runtime', 'library'] as const) {
    it(`a non-seam component that reaches nothing and is named after a ${kind} entry → ${kind === 'runtime' ? 'no' : 'an'} EXTERNAL_LEAKAGE`, () => {
      const proj = createTempProject();
      proj.writeCatalogueFile('tokio.yaml', `id: tokio\nname: tokio\nkind: ${kind}\n`);
      writeReachingAdapter(proj, ['tokio']);
      proj.component('tokio-runner', 'Orchestrator');
      proj.activate();
      try {
        const leaks = EXTERNAL(validateProject()).filter((i) => i.code === 'EXTERNAL_LEAKAGE').map((i) => i.specId);
        expect(leaks).toEqual(kind === 'runtime' ? [] : ['tokio-runner']);
      } finally { proj.cleanup(); }
    });
  }
});

// ---------------------------------------------------------------------------
// An abstraction's reaches: a runtime entry the declaration itself uses
// (async-trait on a Rust trait) documents the stack and is no behaviour, and
// external-reaches judges it like any component's reach; any other reach, and
// one the catalogue lacks, is abstraction-shape's ABSTRACTION_HAS_BEHAVIOUR.
// ---------------------------------------------------------------------------

/** An abstract Adapter whose L4 carries code linkage and the given reaches. */
function writeAbstraction(proj: ReturnType<typeof createTempProject>, reaches: string[]) {
  proj.component('pay-port', 'Adapter', 'abstract: true');
  proj.writeSpec('interface', 'ipay-port', `schemaVersion: 1.0.0
id: ipay-port
name: IPayPort
description: Takes payments with some provider.
component: pay-port
methods:
  - name: charge
    description: Charges one customer.
    signature: "charge(id: string): Promise<void>"
    returns: "Promise<void>"`);
  proj.writeSpec('implementation', 'impl-pay-port', `schemaVersion: 1.0.0
id: impl-pay-port
name: ImplPayPort
description: The trait every provider implements.
contract: ipay-port
reaches: [${reaches.map(r => `"${r}"`).join(', ')}]
methods:
  - name: charge`);
}

describe("an abstraction's reaches", () => {
  const behaviour = (res: { issues: { code: string; specId?: string; message: string }[] }) =>
    res.issues.filter((i) => i.code === 'ABSTRACTION_HAS_BEHAVIOUR' && i.specId === 'impl-pay-port');

  it('a reach of a runtime entry is no behaviour', () => {
    const proj = createTempProject();
    proj.writeCatalogueFile('async-trait.yaml', 'id: async-trait\nname: async-trait\nkind: runtime\n');
    writeAbstraction(proj, ['async-trait']);
    proj.activate();
    try {
      const res = validateProject();
      expect(behaviour(res)).toEqual([]);
      expect(reachIssues(res).filter((i) => i.specId === 'impl-pay-port')).toEqual([]);
    } finally { proj.cleanup(); }
  });

  it('a reach of an api entry is behaviour', () => {
    const proj = createTempProject();
    proj.writeCatalogueFile('stripe.yaml', 'id: stripe\nname: stripe\nkind: api\n');
    writeAbstraction(proj, ['stripe']);
    proj.activate();
    try {
      const found = behaviour(validateProject());
      expect(found).toHaveLength(1);
      expect(found[0].message).toMatch(/the reach "stripe"/);
      expect(found[0].message).not.toMatch(/sdd_set_external_system/);
    } finally { proj.cleanup(); }
  });

  it('a reach the catalogue lacks is behaviour, and the message names sdd_set_external_system with kind runtime', () => {
    const proj = createTempProject();
    proj.writeCatalogueFile('async-trait.yaml', 'id: async-trait\nname: async-trait\nkind: runtime\n');
    writeAbstraction(proj, ['async-trait', 'pin-project']);
    proj.activate();
    try {
      const res = validateProject();
      const found = behaviour(res);
      expect(found).toHaveLength(1);
      expect(found[0].message).toMatch(/the reach "pin-project"/);
      expect(found[0].message).not.toMatch(/the reach "async-trait"/);
      expect(found[0].message).toMatch(/sdd_set_external_system \(kind runtime\)/);
      // The uncatalogued reach is abstraction-shape's alone: external-reaches stays silent on it.
      expect(reachIssues(res).filter((i) => i.specId === 'impl-pay-port')).toEqual([]);
    } finally { proj.cleanup(); }
  });

  it('a runtime reach naming a version the entry does not list is EXTERNAL_VERSION_UNKNOWN', () => {
    const proj = createTempProject();
    proj.writeCatalogueFile('async-trait.yaml', 'id: async-trait\nname: async-trait\nkind: runtime\nversions:\n  - id: "0.1"\n');
    writeAbstraction(proj, ['async-trait@0.9']);
    proj.activate();
    try {
      const res = validateProject();
      const unknown = reachIssues(res).filter((i) => i.code === 'EXTERNAL_VERSION_UNKNOWN' && i.specId === 'impl-pay-port');
      expect(unknown).toHaveLength(1);
      expect(unknown[0].severity).toBe('error');
      expect(behaviour(res)).toEqual([]);
    } finally { proj.cleanup(); }
  });
});

describe('matcher text handling', () => {
  it('parses each distinct text once per reader, however many tokens match it', () => {
    let parses = 0;
    const read = textReader((text) => { parses++; return parseText(text); });
    const matchers = ['postgres', 'google-sheets', 'mysql'].map((token) => makeMatcher(token, read)!);
    const texts = ['PostgresCustomerStore', 'the Google Sheets export', 'MySqlClient'];
    for (let round = 0; round < 3; round++) for (const m of matchers) for (const t of texts) m(t);
    expect(parses).toBe(texts.length);
  });

  it('matches a decomposed text against a composed token (NFC on both sides)', () => {
    const composed = 'café';
    const decomposed = 'café';
    expect(makeMatcher(composed)!(`${decomposed}Client`)).toBe(true);
    expect(makeMatcher(decomposed)!(`${composed}Client`)).toBe(true);
  });

  it('counts a matches token by its Unicode letters and digits', () => {
    expect(externalSystemProblems({ id: 'kana', matches: ['カナル'] })).toEqual([]);
    expect(externalSystemProblems({ id: 'kana', matches: ['カナ'] })).toHaveLength(1);
  });
});
