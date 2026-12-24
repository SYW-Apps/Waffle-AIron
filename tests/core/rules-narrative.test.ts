import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// ---------------------------------------------------------------------------
// Narrative control flow (branch/switch/loop/try/jump/return/throw) and the
// narrative detail dial (full | calls-only | intent with stereotype defaults).
// ---------------------------------------------------------------------------

function createTempProject() {
  invalidateSpecCache();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-narr-test-'));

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

  const stamp = "createdAt: '2026-06-10T22:00:00Z'\nupdatedAt: '2026-06-10T22:00:00Z'";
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

const codes = (res: { issues: { code: string }[] }) => res.issues.map(i => i.code);

describe('narrative control flow validation', () => {
  it('accepts a fully flow-structured narrative (branch, loop, try, jump, return, throw)', () => {
    const proj = createTempProject();
    proj.component('orch-a', 'Orchestrator', 'dependsOn: [repo-a]');
    proj.component('repo-a', 'Repository');
    proj.writeSpec('interface', 'iorch-a', `schemaVersion: 1.0.0
id: iorch-a
name: IOrch
description: d
component: orch-a
methods:
  - name: runNext
    description: Executes the next pending job with retry and cleanup semantics.
    signature: "runNext(): Promise<void>"
    returns: "Promise<void>"`);
    proj.writeSpec('interface', 'irepo-a', `schemaVersion: 1.0.0
id: irepo-a
name: IRepo
description: d
component: repo-a
methods:
  - name: nextPending
    description: Returns the oldest pending job, or null when the queue is empty.
    signature: "nextPending(): Promise<Job | null>"
    returns: "Promise<string>"`);
    proj.writeSpec('implementation', 'impl-orch-a', `schemaVersion: 1.0.0
id: impl-orch-a
name: ImplOrch
description: d
contract: iorch-a
methods:
  - name: runNext
    narrative:
      - { stepNumber: 1, description: fetch next pending job, type: call, targetComponent: repo-a, targetMethod: nextPending }
      - { stepNumber: 2, description: a job was found, type: branch, condition: job != null, onFalseStep: 10 }
      - { stepNumber: 3, description: guard the execution, type: try, endStep: 6, catches: [{ error: TimeoutError, step: 7 }] }
      - { stepNumber: 4, description: retry loop over attempts, type: loop, loopKind: for, over: attempt in 1..3, endStep: 5 }
      - { stepNumber: 5, description: execute the attempt, type: local }
      - { stepNumber: 6, description: skip the handlers, type: jump, toStep: 9 }
      - { stepNumber: 7, description: log the timeout, type: local }
      - { stepNumber: 8, description: retries exhausted, type: throw, error: DispatchFailedError }
      - { stepNumber: 9, description: record the result, type: local }
      - { stepNumber: 10, description: nothing to do, type: return, outcome: idle }`);
    // repo-a is intent-level by stereotype default... Repository is 'full'; give it a narrative
    proj.writeSpec('implementation', 'impl-repo-a', `schemaVersion: 1.0.0
id: impl-repo-a
name: ImplRepo
description: d
contract: irepo-a
methods:
  - name: nextPending
    detail: intent
    intent: Pops the oldest pending job from the backing store; returns null on an empty queue. No locking — single consumer by design.`);
    proj.activate();
    try {
      const res = validateProject();
      const flowIssues = res.issues.filter(i => ['MALFORMED_FLOW_STEP', 'INVALID_STEP_JUMP', 'UNREACHABLE_STEP', 'MISSING_NARRATIVE', 'INTENT_FLOOR'].includes(i.code));
      expect(flowIssues).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('flags malformed flow steps, dangling jumps, and unreachable steps', () => {
    const proj = createTempProject();
    proj.component('orch-b', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-b', `schemaVersion: 1.0.0
id: iorch-b
name: IOrchB
description: d
component: orch-b
methods:
  - name: run
    description: Runs the thing end to end with all its edge cases handled.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-b', `schemaVersion: 1.0.0
id: impl-orch-b
name: ImplOrchB
description: d
contract: iorch-b
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: branch missing config, type: branch }
      - { stepNumber: 2, description: loop missing endStep, type: loop, condition: has more }
      - { stepNumber: 3, description: local step smuggling flow config, type: local, toStep: 1 }
      - { stepNumber: 4, description: dangling jump, type: jump, toStep: 99 }`);
    proj.activate();
    try {
      const res = validateProject();
      const cs = codes(res);
      expect(cs).toContain('MALFORMED_FLOW_STEP');
      expect(cs).toContain('INVALID_STEP_JUMP');
      // branch without condition AND without onFalseStep = 2 malformed; loop = 1; local+toStep = 1
      expect(res.issues.filter(i => i.code === 'MALFORMED_FLOW_STEP').length).toBe(4);
      expect(res.valid).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('flags interleaved regions, jumps into region bodies, handler fall-through, and unstructured backward jumps', () => {
    const proj = createTempProject();
    proj.component('orch-s', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-s', `schemaVersion: 1.0.0
id: iorch-s
name: IOrchS
description: d
component: orch-s
methods:
  - name: run
    description: Runs everything with structure problems for the linter to find.
    signature: "run(): void"
    returns: "void"
  - name: retryish
    description: Emulates a loop with a backward branch instead of a loop step.
    signature: "retryish(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-s', `schemaVersion: 1.0.0
id: impl-orch-s
name: ImplOrchS
description: d
contract: iorch-s
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: outer loop, type: loop, loopKind: while, condition: pending, endStep: 3 }
      - { stepNumber: 2, description: interleaving try, type: try, endStep: 4, catches: [{ error: any, step: 5 }] }
      - { stepNumber: 3, description: work, type: local }
      - { stepNumber: 4, description: more work, type: local }
      - { stepNumber: 5, description: handler entered by fall-through too, type: local }
      - { stepNumber: 6, description: jump into the loop body from outside, type: jump, toStep: 3 }
  - name: retryish
    narrative:
      - { stepNumber: 1, description: attempt the call, type: local }
      - { stepNumber: 2, description: retry on failure, type: branch, condition: failed, onFalseStep: 4, onTrueStep: 1 }
      - { stepNumber: 3, description: give up, type: throw, error: RetriesExhausted }
      - { stepNumber: 4, description: done, type: return, outcome: success }`);
    proj.activate();
    try {
      const res = validateProject();
      const cs = codes(res);
      expect(cs).toContain('REGION_OVERLAP');       // loop 1..3 vs try 2..4 interleave
      expect(cs).toContain('JUMP_INTO_REGION');     // step 6 jumps to 3, inside the loop body
      expect(cs).toContain('FALLTHROUGH_INTO_HANDLER'); // try body ends at 4 (local), next is catch step 5
      expect(cs).toContain('BACKWARD_JUMP');        // branch onTrueStep 1 with no enclosing loop
    } finally { proj.cleanup(); }
  });

  it('flags a catch handler placed inside the try body', () => {
    const proj = createTempProject();
    proj.component('orch-h', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-h', `schemaVersion: 1.0.0
id: iorch-h
name: IOrchH
description: d
component: orch-h
methods:
  - name: run
    description: Prices the quote with a guarded call.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-h', `schemaVersion: 1.0.0
id: impl-orch-h
name: ImplOrchH
description: d
contract: iorch-h
methods:
  - name: run
    narrative:
      - { stepNumber: 5, description: guard the pricing call, type: try, endStep: 7, catches: [{ error: PricingFailure, step: 7 }] }
      - { stepNumber: 6, description: price the quote, type: local }
      - { stepNumber: 7, description: fail the pricing, type: throw, error: PricingFailure }`);
    proj.activate();
    try {
      const res = validateProject();
      const hits = res.issues.filter(i => i.code === 'FALLTHROUGH_INTO_HANDLER');
      expect(hits).toHaveLength(1);
      expect(hits[0].message).toContain('step 7 inside its own body');
    } finally { proj.cleanup(); }
  });

  it('stays silent when the handler follows the body and the body ends with a return', () => {
    const proj = createTempProject();
    proj.component('orch-h', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-h', `schemaVersion: 1.0.0
id: iorch-h
name: IOrchH
description: d
component: orch-h
methods:
  - name: run
    description: Prices the quote with a guarded call.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-h', `schemaVersion: 1.0.0
id: impl-orch-h
name: ImplOrchH
description: d
contract: iorch-h
methods:
  - name: run
    narrative:
      - { stepNumber: 5, description: guard the pricing call, type: try, endStep: 6, catches: [{ error: PricingFailure, step: 7 }] }
      - { stepNumber: 6, description: price the quote, type: return, outcome: success }
      - { stepNumber: 7, description: fail the pricing, type: throw, error: PricingFailure }`);
    proj.activate();
    try {
      const res = validateProject();
      const hits = res.issues.filter(i => i.code === 'FALLTHROUGH_INTO_HANDLER');
      expect(hits).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('allows continue-to-loop-header backward jumps and properly nested regions', () => {
    const proj = createTempProject();
    proj.component('orch-t', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-t', `schemaVersion: 1.0.0
id: iorch-t
name: IOrchT
description: d
component: orch-t
methods:
  - name: run
    description: A well-structured loop with a continue jump back to its header.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-t', `schemaVersion: 1.0.0
id: impl-orch-t
name: ImplOrchT
description: d
contract: iorch-t
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: each pending job, type: loop, loopKind: forEach, over: pending jobs, endStep: 4 }
      - { stepNumber: 2, description: already handled, type: branch, condition: job.done, onFalseStep: 4 }
      - { stepNumber: 3, description: skip it (continue), type: jump, toStep: 1 }
      - { stepNumber: 4, description: process the job, type: local }
      - { stepNumber: 5, description: all done, type: return, outcome: success }`);
    proj.activate();
    try {
      const res = validateProject();
      const structural = res.issues.filter(i => ['REGION_OVERLAP', 'JUMP_INTO_REGION', 'FALLTHROUGH_INTO_HANDLER', 'BACKWARD_JUMP'].includes(i.code));
      expect(structural).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('warns about steps no path reaches', () => {
    const proj = createTempProject();
    proj.component('orch-c', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-c', `schemaVersion: 1.0.0
id: iorch-c
name: IOrchC
description: d
component: orch-c
methods:
  - name: run
    description: Runs the thing end to end with all its edge cases handled.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-c', `schemaVersion: 1.0.0
id: impl-orch-c
name: ImplOrchC
description: d
contract: iorch-c
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: do the work, type: local }
      - { stepNumber: 2, description: done early, type: return, outcome: success }
      - { stepNumber: 3, description: dead code after the terminator, type: local }`);
    proj.activate();
    try {
      const res = validateProject();
      const unreachable = res.issues.filter(i => i.code === 'UNREACHABLE_STEP');
      expect(unreachable).toHaveLength(1);
      expect(unreachable[0].message).toContain('step(s) 3');
    } finally { proj.cleanup(); }
  });
});

describe('type shape rules', () => {
  it('flags a type with no fields and no methods as HOLLOW_TYPE', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'ghost-shape', 'kind: value-object\nid: ghost-shape\nname: GhostShape\ndescription: a placeholder\nfields: []\nmethods: []');
    proj.activate();
    try {
      const res = validateProject();
      const hollow = res.issues.filter(i => i.code === 'HOLLOW_TYPE');
      expect(hollow).toHaveLength(1);
      expect(hollow[0].specId).toBe('ghost-shape');
      expect(hollow[0].severity).toBe('warning');
    } finally { proj.cleanup(); }
  });

  it('an enum models its values and a signature type its params and returns: neither is HOLLOW_TYPE', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'track', 'kind: enum\nid: track\nname: Track\ndescription: a release track\nvalues:\n  - name: stable\n  - name: beta');
    proj.writeSpec('type', 'mark', 'kind: signature\nid: mark\nname: Mark\ndescription: a text markup\nparams:\n  - name: text\n    type: string\nreturns: string');
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'HOLLOW_TYPE')).toEqual([]);
    } finally { proj.cleanup(); }
  });

  it('a named scalar models the primitive it holds: it is not HOLLOW_TYPE', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'order-id', 'kind: value-object\nid: order-id\nname: OrderId\ndescription: the number of one order\nholds: string');
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'HOLLOW_TYPE')).toEqual([]);
      expect(res.issues.filter(i => i.code === 'NAMED_SCALAR_MEMBERS')).toEqual([]);
    } finally { proj.cleanup(); }
  });
});

describe('per-spec lint allows (#[allow] for the conformance gate)', () => {
  it('a reasoned allow silences a warning on that spec only, and counts as used', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'marker', `kind: value-object
id: marker
name: Marker
description: intentionally opaque
fields: []
methods: []
lint:
  allow:
    - code: HOLLOW_TYPE
      reason: opaque marker type — shape is deliberately unspecified`);
    proj.writeSpec('type', 'other-hollow', 'kind: value-object\nid: other-hollow\nname: OtherHollow\ndescription: d\nfields: []\nmethods: []');
    proj.activate();
    try {
      const res = validateProject();
      const hollow = res.issues.filter(i => i.code === 'HOLLOW_TYPE');
      expect(hollow).toHaveLength(1); // only the spec WITHOUT the allow
      expect(hollow[0].specId).toBe('other-hollow');
      expect(res.issues.filter(i => i.code === 'UNUSED_LINT_ALLOW')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('never suppresses error-severity findings, and says the allow cannot cover an error', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'broken', `kind: value-object
id: broken
name: Broken
description: d
fields:
  - name: ref
    type: NoSuchType
methods: []
lint:
  allow:
    - code: UNDEFINED_TYPE_REFERENCE
      reason: trying to silence an architecture error`);
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'UNDEFINED_TYPE_REFERENCE')).toHaveLength(1); // error survives
      const audit = res.issues.filter(i => i.code === 'UNUSED_LINT_ALLOW');
      expect(audit).toHaveLength(1); // the allow covers nothing, and says why
      expect(audit[0].message).toContain('an error cannot be allowed');
      expect(audit[0].message).not.toContain('no such finding fired');
      expect(res.valid).toBe(false);
    } finally { proj.cleanup(); }
  });

  it('flags unknown codes and stale allows', () => {
    const proj = createTempProject();
    proj.writeSpec('type', 'tidy', `kind: value-object
id: tidy
name: Tidy
description: d
fields:
  - name: label
    type: string
methods: []
lint:
  allow:
    - code: TOTALLY_MADE_UP
      reason: typo
    - code: HOLLOW_TYPE
      reason: it used to be hollow but is filled now`);
    proj.activate();
    try {
      const res = validateProject();
      const unknown = res.issues.filter(i => i.code === 'UNKNOWN_LINT_ALLOW_CODE');
      const stale = res.issues.filter(i => i.code === 'UNUSED_LINT_ALLOW');
      expect(unknown).toHaveLength(1);
      expect(unknown[0].specId).toBe('tidy');
      expect(stale).toHaveLength(1);
      expect(stale[0].message).toContain('HOLLOW_TYPE');
    } finally { proj.cleanup(); }
  });
});

describe('language-aware flow constraints', () => {
  it('flags try/throw/do-while in a Rust subsystem, and stays silent without a targetLanguage', () => {
    const proj = createTempProject();
    proj.writeSpec('subsystem', 'sub-r', 'schemaVersion: 1.0.0\nid: sub-r\nname: SubR\ndescription: d\nparentSystem: TestSystem\ntargetLanguage: rust');
    proj.writeSpec('component', 'orch-r', 'schemaVersion: 1.0.0\nid: orch-r\nname: orch-r\ndescription: d\nsubsystem: sub-r\ncomponentType: Orchestrator');
    proj.component('orch-u', 'Orchestrator'); // sub-a: no targetLanguage anywhere
    const iface = (id: string, comp: string) => `schemaVersion: 1.0.0
id: ${id}
name: I
description: d
component: ${comp}
methods:
  - name: run
    description: Runs the pipeline with retries and error propagation handled.
    signature: "run()"
    returns: "unit"`;
    proj.writeSpec('interface', 'iorch-r', iface('iorch-r', 'orch-r'));
    proj.writeSpec('interface', 'iorch-u', iface('iorch-u', 'orch-u'));
    const implBody = (id: string, contract: string) => `schemaVersion: 1.0.0
id: ${id}
name: Impl
description: d
contract: ${contract}
methods:
  - name: run
    narrative:
      - { stepNumber: 1, description: guard the work, type: try, endStep: 3, catches: [{ error: any, step: 4 }] }
      - { stepNumber: 2, description: poll until drained, type: loop, loopKind: doWhile, condition: more work, endStep: 3 }
      - { stepNumber: 3, description: drain one, type: local }
      - { stepNumber: 4, description: propagate, type: throw, error: DrainFailed }`;
    proj.writeSpec('implementation', 'impl-orch-r', implBody('impl-orch-r', 'iorch-r'));
    proj.writeSpec('implementation', 'impl-orch-u', implBody('impl-orch-u', 'iorch-u'));
    proj.activate();
    try {
      const res = validateProject();
      const flow = res.issues.filter(i => i.code === 'LANGUAGE_FOREIGN_FLOW');
      expect(flow).toHaveLength(3); // try + doWhile + throw, only in the rust subsystem
      expect(flow.every(i => i.specId === 'impl-orch-r')).toBe(true);
      expect(flow.map(i => i.message).join(' ')).toContain('do-while');
    } finally { proj.cleanup(); }
  });
});

describe('open methods and the intent floor', () => {
  it('an open Store method with a thin description trips the INTENT_FLOOR as a warning', () => {
    const proj = createTempProject();
    proj.component('portal-d', 'Portal', 'transport: HTTP\ninvokedBy: {kind: entry, caller: Clients outside the design call it over its transport}\ndependsOn: [store-d]');
    proj.component('store-d', 'Store');
    proj.writeSpec('interface', 'iportal-d', `schemaVersion: 1.0.0
id: iportal-d
name: IPortalD
description: d
component: portal-d
methods:
  - name: get
    description: Fetches the record by delegating straight to the backing store.
    signature: "get(): void"
    returns: "void"`);
    proj.writeSpec('interface', 'istore-d', `schemaVersion: 1.0.0
id: istore-d
name: IStoreD
description: d
component: store-d
methods:
  - name: read
    description: read
    signature: "read(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-portal-d', `schemaVersion: 1.0.0
id: impl-portal-d
name: ImplPortalD
description: d
contract: iportal-d
methods:
  - name: get
    narrative:
      - { stepNumber: 1, description: forward to the store, type: call, targetComponent: store-d, targetMethod: read }`);
    proj.writeSpec('implementation', 'impl-store-d', `schemaVersion: 1.0.0
id: impl-store-d
name: ImplStoreD
description: d
contract: istore-d
methods:
  - name: read`);
    proj.activate();
    try {
      const res = validateProject();
      const floor = res.issues.filter(i => i.code === 'INTENT_FLOOR');
      expect(floor).toHaveLength(1);
      expect(floor[0].severity).toBe('warning'); // one severity
      expect(res.issues.filter(i => i.code === 'MISSING_NARRATIVE')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('a substantive L3 description satisfies the intent floor without any L4 prose', () => {
    const proj = createTempProject();
    proj.component('portal-e', 'Portal', 'transport: HTTP\ninvokedBy: {kind: entry, caller: Clients outside the design call it over its transport}\ndependsOn: [store-e]');
    proj.component('store-e', 'Store');
    proj.writeSpec('interface', 'iportal-e', `schemaVersion: 1.0.0
id: iportal-e
name: IPortalE
description: d
component: portal-e
methods:
  - name: get
    description: Fetches the record by delegating straight to the backing store.
    signature: "get(): void"
    returns: "void"`);
    proj.writeSpec('interface', 'istore-e', `schemaVersion: 1.0.0
id: istore-e
name: IStoreE
description: d
component: store-e
methods:
  - name: read
    description: Reads the record by key from the persisted index; returns null when absent, never throws.
    signature: "read(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-portal-e', `schemaVersion: 1.0.0
id: impl-portal-e
name: ImplPortalE
description: d
contract: iportal-e
methods:
  - name: get
    narrative:
      - { stepNumber: 1, description: forward to the store, type: call, targetComponent: store-e, targetMethod: read }`);
    proj.writeSpec('implementation', 'impl-store-e', `schemaVersion: 1.0.0
id: impl-store-e
name: ImplStoreE
description: d
contract: istore-e
methods:
  - name: read`);
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'INTENT_FLOOR')).toHaveLength(0);
      expect(res.issues.filter(i => i.code === 'MISSING_NARRATIVE')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('INTENT_FLOOR is one severity: a thin open method on an Orchestrator warns, and written steps are not judged by it', () => {
    const proj = createTempProject();
    proj.component('orch-f', 'Orchestrator');
    proj.writeSpec('interface', 'iorch-f', `schemaVersion: 1.0.0
id: iorch-f
name: IOrchF
description: d
component: orch-f
methods:
  - name: run
    description: Runs the whole pipeline end to end, including compensation on failure.
    signature: "run(): void"
    returns: "void"
  - name: ping
    description: ping
    signature: "ping(): void"
    returns: "void"
  - name: pong
    description: pong
    signature: "pong(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-f', `schemaVersion: 1.0.0
id: impl-orch-f
name: ImplOrchF
description: d
contract: iorch-f
methods:
  - name: run
  - name: ping
  - name: pong
    narrative:
      - { stepNumber: 1, description: answer the probe, type: local }`);
    proj.activate();
    try {
      const res = validateProject();
      const floor = res.issues.filter(i => i.code === 'INTENT_FLOOR');
      // run states a substantive L3 description; ping is thin and open; pong has steps and is binding.
      expect(floor).toHaveLength(1);
      expect(floor[0].severity).toBe('warning');
      expect(floor[0].message).toContain('"ping"');
      expect(floor[0].message).toContain('open');
      expect(res.issues.filter(i => i.code === 'MISSING_NARRATIVE')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  // -------------------------------------------------------------------------
  // Declared calls: what a method whose narrative does not show its calls says
  // it calls. There is NO fallback behind them - the walk takes the declared
  // edges and nothing else - so the pair below is the whole behaviour: the same
  // tree fires UNUSED_* without a declaration and is quiet with one.
  // -------------------------------------------------------------------------
  const declaredCallTree = (calls?: string) => {
    const proj = createTempProject();
    proj.component('portal-g', 'Portal', 'transport: HTTP\ninvokedBy: {kind: entry, caller: Clients outside the design call it over its transport}\ndependsOn: [adapter-g]');
    proj.component('adapter-g', 'Adapter', 'dependsOn: [orch-g]');
    proj.component('orch-g', 'Orchestrator');
    proj.writeSpec('interface', 'iportal-g', `schemaVersion: 1.0.0
id: iportal-g
name: IPortalG
description: d
component: portal-g
methods:
  - name: handle
    description: Accepts the request and forwards it through the boundary adapter.
    signature: "handle(): void"
    returns: "void"`);
    proj.writeSpec('interface', 'iadapter-g', `schemaVersion: 1.0.0
id: iadapter-g
name: IAdapterG
description: d
component: adapter-g
methods:
  - name: forward
    description: Translates the transport payload and forwards it to the orchestrator unchanged.
    signature: "forward(): void"
    returns: "void"`);
    proj.writeSpec('interface', 'iorch-g', `schemaVersion: 1.0.0
id: iorch-g
name: IOrchG
description: d
component: orch-g
methods:
  - name: process
    description: Processes the request with full business logic and persistence.
    signature: "process(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-portal-g', `schemaVersion: 1.0.0
id: impl-portal-g
name: ImplPortalG
description: d
contract: iportal-g
methods:
  - name: handle
    narrative:
      - { stepNumber: 1, description: forward through the adapter, type: call, targetComponent: adapter-g, targetMethod: forward }`);
    // Adapter: EMPTY narrative. Its declared
    // calls - when it declares any - are the only edges it contributes.
    proj.writeSpec('implementation', 'impl-adapter-g', `schemaVersion: 1.0.0
id: impl-adapter-g
name: ImplAdapterG
description: d
contract: iadapter-g
methods:
  - name: forward${calls ?? ''}`);
    proj.writeSpec('implementation', 'impl-orch-g', `schemaVersion: 1.0.0
id: impl-orch-g
name: ImplOrchG
description: d
contract: iorch-g
methods:
  - name: process
    narrative:
      - { stepNumber: 1, description: run the business logic, type: local }`);
    return proj;
  };

  it('an empty-narrative method that declares its calls reaches exactly what it named', () => {
    const proj = declaredCallTree('\n    calls: [orch-g.process]');
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'UNUSED_COMPONENT')).toHaveLength(0);
      expect(res.issues.filter(i => i.code === 'UNUSED_METHOD')).toHaveLength(0);
      expect(res.issues.filter(i => i.code === 'INTENT_FLOOR')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('an empty-narrative method that declares NO calls reaches nothing - an open method does not vouch for its collaborators', () => {
    const proj = declaredCallTree();
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'UNUSED_COMPONENT').map(i => i.specId)).toEqual(['orch-g']);
      expect(res.issues.filter(i => i.code === 'INTENT_FLOOR')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });

  it('a declared call is held to the call step\'s questions: parse, declared collaborator, method on the contract', () => {
    const proj = declaredCallTree('\n    calls: [orch-g, orch-g.absent, stranger.process]');
    proj.activate();
    try {
      const res = validateProject();
      expect(res.issues.filter(i => i.code === 'MALFORMED_DECLARED_CALL')).toHaveLength(1);
      expect(res.issues.filter(i => i.code === 'INVALID_TARGET_METHOD_REFERENCE')).toHaveLength(1);
      // "stranger" is no component of this tree: that is cross-tree-references'
      // subject, exactly as it is for a call step.
      expect(res.issues.filter(i => i.code === 'UNDECLARED_DEPENDENCY_CALL')).toHaveLength(0);
    } finally { proj.cleanup(); }
  });
});

describe('a call step that catches', () => {
  /** An orchestrator whose `run` narrative is the given steps, calling a store it depends on. */
  function withNarrative(steps: string[]) {
    const proj = createTempProject();
    proj.component('store-c', 'Store');
    proj.component('orch-c', 'Orchestrator', 'dependsOn: [store-c]');
    proj.writeSpec('interface', 'istore-c', `schemaVersion: 1.0.0
id: istore-c
name: IStoreC
description: d
component: store-c
methods:
  - name: save
    description: Saves the record.
    signature: "save(): void"
    returns: "void"`);
    proj.writeSpec('interface', 'iorch-c', `schemaVersion: 1.0.0
id: iorch-c
name: IOrchC
description: d
component: orch-c
methods:
  - name: run
    description: Saves, guarding the save with the call's own catch.
    signature: "run(): void"
    returns: "void"`);
    proj.writeSpec('implementation', 'impl-orch-c', `schemaVersion: 1.0.0
id: impl-orch-c
name: ImplOrchC
description: d
contract: iorch-c
methods:
  - name: run
    narrative:
${steps.map(s => `      - ${s}`).join('\n')}`);
    proj.activate();
    return proj;
  }
  const save = (extra: string) => `{ stepNumber: 1, description: save the record, type: call, targetComponent: store-c, targetMethod: save${extra} }`;

  it('is legal: catches on a call raise no MALFORMED_FLOW_STEP, FOREIGN_STEP_FIELD or fall-through', () => {
    const proj = withNarrative([
      save(', catches: [{ error: SaveFailure, step: 3 }]'),
      '{ stepNumber: 2, description: done, type: return, outcome: saved }',
      '{ stepNumber: 3, description: report the failure, type: throw, error: SaveFailure }',
    ]);
    try {
      const cs = codes(validateProject());
      for (const c of ['MALFORMED_FLOW_STEP', 'FOREIGN_STEP_FIELD', 'INVALID_STEP_JUMP', 'FALLTHROUGH_INTO_HANDLER', 'BACKWARD_JUMP']) expect(cs).not.toContain(c);
    } finally { proj.cleanup(); }
  });

  it('is still refused on a local step', () => {
    const proj = withNarrative([
      '{ stepNumber: 1, description: just work, type: local, catches: [{ error: Boom, step: 2 }] }',
      '{ stepNumber: 2, description: done, type: return, outcome: ok }',
    ]);
    try {
      expect(codes(validateProject())).toContain('MALFORMED_FLOW_STEP');
    } finally { proj.cleanup(); }
  });

  it('warns FALLTHROUGH_INTO_HANDLER when its own handler is the step right after it', () => {
    const proj = withNarrative([
      save(', catches: [{ error: SaveFailure, step: 2 }]'),
      '{ stepNumber: 2, description: report the failure, type: throw, error: SaveFailure }',
    ]);
    try {
      const hits = validateProject().issues.filter(i => i.code === 'FALLTHROUGH_INTO_HANDLER');
      expect(hits).toHaveLength(1);
      expect(hits[0].message).toContain('step 1');
    } finally { proj.cleanup(); }
  });

  it('warns BACKWARD_JUMP when its catch edge lands on an earlier step', () => {
    const proj = withNarrative([
      '{ stepNumber: 1, description: prepare, type: local }',
      '{ stepNumber: 2, description: save the record, type: call, targetComponent: store-c, targetMethod: save, catches: [{ error: SaveFailure, step: 1 }] }',
      '{ stepNumber: 3, description: done, type: return, outcome: saved }',
    ]);
    try {
      const hits = validateProject().issues.filter(i => i.code === 'BACKWARD_JUMP');
      expect(hits).toHaveLength(1);
      expect(hits[0].message).toContain('catches[0].step');
    } finally { proj.cleanup(); }
  });
});
