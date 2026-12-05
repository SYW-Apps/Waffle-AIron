import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stripVTControlCharacters } from 'util';
import { carriedDebtSummary, isCiDraftWaivable, renderSpecFindings, validateAsComplete } from '../../src/commands/validate.js';
import type { CarriedDebt } from '../../src/models/project.js';
import { validateProject } from '../../src/core/validation.js';
import type { ValidationIssue } from '../../src/core/validation.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// ---------------------------------------------------------------------------
// --ci draft-tolerance policy (validate command)
//
// SDD has an explicit draft → design → complete lifecycle, so the --ci gate
// must waive warnings that merely reflect declared drafts while keeping the
// gate strict for finished work. `isCiDraftWaivable` encodes exactly which
// warnings are excluded from the --ci failure decision. The warnings are still
// emitted/printed — this only classifies the pass/fail decision.
// ---------------------------------------------------------------------------

function warn(code: string, extra: Partial<ValidationIssue> = {}): ValidationIssue {
  return { severity: 'warning', code, message: `${code} message`, ...extra };
}

// ---------------------------------------------------------------------------
// The conformance debt register's own line, and the one thing an audit can
// never check: whether a `why` is TRUE. A group that admits its classification
// is unsettled says so with `revisit`, and every run counts those findings
// beside the kind totals — a confident-sounding reason that is wrong reads as
// settled, and silence is what lets nobody look again.
// ---------------------------------------------------------------------------

const group = (kind: CarriedDebt['kind'], findings: number, revisit?: string): CarriedDebt => ({
  kind,
  why: `carried because the ${kind} is not paid yet`,
  ...(revisit ? { revisit } : {}),
  findings: Array.from({ length: findings }, (_, i) => ({
    code: 'CALL_STEP_UNREALIZED',
    spec: `billing_orchestrator_impl`,
    at: `settleInvoice${i}`,
    covers: ['1:ledger_store.append', '2:ledger_store.commit'],
  })),
});

describe('carriedDebtSummary (the register said out loud)', () => {
  it('says nothing at all when the register is empty', () => {
    expect(carriedDebtSummary(undefined)).toBeNull();
    expect(carriedDebtSummary([])).toBeNull();
  });

  it('counts findings, units and kinds, and stays silent about re-evaluation when nothing is marked', () => {
    const summary = carriedDebtSummary([group('drift', 2), group('unreadable', 1)]);
    expect(summary?.line).toContain('3 finding(s) over 6 unit(s) carried');
    expect(summary?.line).toContain('2 drift, 0 undecided, 0 owed, 1 unreadable');
    expect(summary?.line).not.toContain('re-evaluation');
    expect(summary?.revisits).toEqual([]);
  });

  it('counts owed groups as owed debt, beside drift and undecided and never as a limit', () => {
    const summary = carriedDebtSummary([group('owed', 2), group('unreadable', 1)]);
    expect(summary?.line).toContain('0 drift, 0 undecided, 2 owed, 1 unreadable');
    expect(summary?.line).toContain('Drift, undecided and owed are owed');
  });

  it('counts the findings of every group marked provisional, and prints what would settle each', () => {
    const summary = carriedDebtSummary([
      group('drift', 2, 'Prove the adapters are realized by the file that consumes them.'),
      group('unreadable', 1),
      group('undecided', 3, 'Decide whether the alias or the target is wrong.'),
    ]);
    expect(summary?.line).toContain('5 finding(s) in 2 group(s) are marked for re-evaluation');
    expect(summary?.revisits).toEqual([
      '  re-evaluate (drift, 2 finding(s)): Prove the adapters are realized by the file that consumes them.',
      '  re-evaluate (undecided, 3 finding(s)): Decide whether the alias or the target is wrong.',
    ]);
  });
});

describe('isCiDraftWaivable (--ci draft tolerance)', () => {
  it('waives DRAFT_COMPONENT_WARNING (it only exists to surface a draft)', () => {
    expect(isCiDraftWaivable(warn('DRAFT_COMPONENT_WARNING', { draftContext: true }))).toBe(true);
    // Robust even if the draftContext flag were ever absent for this code.
    expect(isCiDraftWaivable(warn('DRAFT_COMPONENT_WARNING'))).toBe(true);
  });

  it('waives DRAFT_SUBSYSTEM_WARNING exactly like the component variant', () => {
    // integrity/hierarchy-integrity.ts emits it with the same unconditional
    // draftContext as DRAFT_COMPONENT_WARNING — it is a pure status notice, so
    // a fresh draft tree must not fail --ci on it.
    expect(isCiDraftWaivable(warn('DRAFT_SUBSYSTEM_WARNING', { draftContext: true }))).toBe(true);
    // Robust even if the draftContext flag were ever absent for this code.
    expect(isCiDraftWaivable(warn('DRAFT_SUBSYSTEM_WARNING'))).toBe(true);
  });

  it('waives UNUSED_COMPONENT only when the referenced component is draft/design', () => {
    // Draft/design component → non-fatal.
    expect(isCiDraftWaivable(warn('UNUSED_COMPONENT', { specId: 'draft_store', draftContext: true }))).toBe(true);
    // Complete component (no draftContext) → stays fatal.
    expect(isCiDraftWaivable(warn('UNUSED_COMPONENT', { specId: 'complete_store' }))).toBe(false);
    expect(isCiDraftWaivable(warn('UNUSED_COMPONENT', { specId: 'complete_store', draftContext: false }))).toBe(false);
  });

  it('keeps every other warning fatal in --ci mode, even in a draft context', () => {
    expect(isCiDraftWaivable(warn('MISSING_ENDPOINT', { draftContext: true }))).toBe(false);
    expect(isCiDraftWaivable(warn('UNUSED_METHOD', { draftContext: true }))).toBe(false);
    expect(isCiDraftWaivable(warn('CIRCULAR_DEPENDENCY'))).toBe(false);
  });

  it('never waives an error, regardless of code or draft context', () => {
    expect(isCiDraftWaivable({ severity: 'error', code: 'UNUSED_COMPONENT', message: 'x', draftContext: true })).toBe(false);
    expect(isCiDraftWaivable({ severity: 'error', code: 'DRAFT_COMPONENT_WARNING', message: 'x', draftContext: true })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// cli_validator_adapter.validateAsComplete — the forwarder `wairon lock` gates
// on. A draft tree can hide completeness errors (they downgrade to warnings
// while draft); the as-complete gate must surface them as errors WITHOUT
// touching anything on disk.
// ---------------------------------------------------------------------------

const META = `createdAt: '2026-06-10T22:00:00Z'\nupdatedAt: '2026-06-10T22:00:00Z'`;

/** Draft HTTP portal whose interface method has NO endpoint — a warning while
 *  draft, a hard error once treated as complete. */
function createDraftPortalProject(): { tempDir: string; specsDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-va-complete-'));
  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'va-complete',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
  }));
  const specsDir = path.join(waiDir, 'specs');
  for (const d of ['subsystems', 'components', 'interfaces']) {
    fs.mkdirSync(path.join(specsDir, d), { recursive: true });
  }
  fs.writeFileSync(path.join(specsDir, '.index.yaml'),
    `schemaVersion: 1.0.0\nname: VaSystem\nvision: A system for the gate\n${META}\n`);
  fs.writeFileSync(path.join(specsDir, 'subsystems', 'sub-a.yaml'),
    `schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: Subsystem A\nparentSystem: VaSystem\nstatus: draft\n${META}\n`);
  fs.writeFileSync(path.join(specsDir, 'components', 'comp-a.yaml'),
    `schemaVersion: 1.0.0\nid: comp-a\nname: CompA\ndescription: HTTP portal\nsubsystem: sub-a\ncomponentType: Portal\ntransport: HTTP\ndependsOn: []\nstatus: draft\n${META}\n`);
  fs.writeFileSync(path.join(specsDir, 'interfaces', 'icomp-a.yaml'),
    `schemaVersion: 1.0.0\nid: icomp-a\nname: ICompA\ndescription: Interface A\ncomponent: comp-a\nstatus: draft\nmethods:\n  - name: callApi\n    description: Api method\n    signature: "callApi(): Promise<void>"\n    returns: "Promise<void>"\n${META}\n`);
  setProjectRoot(tempDir);
  invalidateSpecCache();
  return { tempDir, specsDir };
}

/** Minimal draft tree: system + one draft subsystem, nothing else. The only
 *  issue it can raise is the pure status notice DRAFT_SUBSYSTEM_WARNING. */
function createDraftSubsystemOnlyProject(): { tempDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-ci-draft-'));
  const waiDir = path.join(tempDir, '.wai');
  fs.mkdirSync(waiDir);
  fs.writeFileSync(path.join(waiDir, 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0',
    name: 'ci-draft',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {},
  }));
  const specsDir = path.join(waiDir, 'specs');
  fs.mkdirSync(path.join(specsDir, 'subsystems'), { recursive: true });
  fs.writeFileSync(path.join(specsDir, '.index.yaml'),
    `schemaVersion: 1.0.0\nname: CiDraftSystem\nvision: A freshly initialized system still being designed\n${META}\n`);
  fs.writeFileSync(path.join(specsDir, 'subsystems', 'sub-a.yaml'),
    `schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: The first subsystem of the draft design\nparentSystem: CiDraftSystem\nstatus: draft\n${META}\n`);
  setProjectRoot(tempDir);
  invalidateSpecCache();
  return { tempDir };
}

/** The --ci failure decision as runValidate computes it over tree issues:
 *  any error, or any warning that is not draft-waivable, fails the gate. */
function ciFails(issues: ValidationIssue[]): boolean {
  return issues.some((i) => i.severity === 'error' || (i.severity === 'warning' && !isCiDraftWaivable(i)));
}

describe('--ci failure decision over a real tree (draft-waiver end to end)', () => {
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
  });

  it('a fresh draft tree passes --ci: DRAFT_SUBSYSTEM_WARNING fires but is waived', () => {
    const proj = createDraftSubsystemOnlyProject();
    try {
      const result = validateProject();
      const draftWarn = result.issues.find((i) => i.code === 'DRAFT_SUBSYSTEM_WARNING');
      // The rule still fires and is still surfaced — the waiver only
      // classifies the failure decision, it does not silence the rule.
      expect(draftWarn?.severity).toBe('warning');
      expect(draftWarn?.draftContext).toBe(true);
      expect(ciFails(result.issues)).toBe(false);
    } finally {
      fs.rmSync(proj.tempDir, { recursive: true, force: true });
    }
  });

  it('control: a draft-downgraded completeness warning (MISSING_ENDPOINT) still fails --ci', () => {
    // DRAFT_SUBSYSTEM_WARNING cannot be emitted without draftContext
    // (integrity/hierarchy-integrity.ts hardcodes it), so the control is a
    // different draft-context warning that the waiver must NOT cover: an
    // unbound Portal method, downgraded to a warning while the tree is draft,
    // is real unfinished work — the gate stays strict.
    const proj = createDraftPortalProject();
    try {
      const result = validateProject();
      const missing = result.issues.find((i) => i.code === 'MISSING_ENDPOINT');
      expect(missing?.severity).toBe('warning');
      expect(missing?.draftContext).toBe(true);
      expect(ciFails(result.issues)).toBe(true);
    } finally {
      fs.rmSync(proj.tempDir, { recursive: true, force: true });
    }
  });
});

describe('validateAsComplete (the lock gate forwarder)', () => {
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
  });

  it('surfaces draft-hidden completeness errors that a normal validate does not', () => {
    const proj = createDraftPortalProject();
    try {
      const asDraft = validateProject();
      expect(asDraft.issues.some((i) => i.code === 'MISSING_ENDPOINT' && i.severity === 'error')).toBe(false);

      const asComplete = validateAsComplete();
      expect(asComplete.issues.some((i) => i.code === 'MISSING_ENDPOINT' && i.severity === 'error')).toBe(true);
      expect(asComplete.valid).toBe(false);
    } finally {
      fs.rmSync(proj.tempDir, { recursive: true, force: true });
    }
  });

  it('leaves every spec file byte-for-byte unchanged (the flip is in-memory only)', () => {
    const proj = createDraftPortalProject();
    try {
      const before = fs.readFileSync(path.join(proj.specsDir, 'components', 'comp-a.yaml'), 'utf8');
      validateAsComplete();
      const after = fs.readFileSync(path.join(proj.specsDir, 'components', 'comp-a.yaml'), 'utf8');
      expect(after).toBe(before);
      expect(after).toContain('status: draft');

      // Later reads still see the tree at its real statuses.
      invalidateSpecCache();
      expect(validateProject().issues.some((i) => i.code === 'MISSING_ENDPOINT' && i.severity === 'error')).toBe(false);
    } finally {
      fs.rmSync(proj.tempDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// How many findings are printed. The default prints the first 100 per
// severity, says how many were left out of how many, points at --all, and
// ends with per-code totals; --all prints every one.
// ---------------------------------------------------------------------------

describe('renderSpecFindings (truncation and --all)', () => {
  const many = (n: number, code: string): ValidationIssue[] =>
    Array.from({ length: n }, (_, i) => ({ severity: 'warning' as const, code, message: `${code} ${i}` }));

  const capture = (fn: () => void): string => {
    const lines: string[] = [];
    const push = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(push),
      vi.spyOn(console, 'warn').mockImplementation(push),
      vi.spyOn(console, 'error').mockImplementation(push),
    ];
    try { fn(); } finally { for (const s of spies) s.mockRestore(); }
    // Strip ANSI colour so assertions read the words.
    return stripVTControlCharacters(lines.join('\n'));
  };

  it('by default prints 100 warnings, says how many more of how many, names --all, and totals per code', () => {
    const issues = [...many(130, 'ALPHA_CODE'), ...many(20, 'BETA_CODE')];
    const out = capture(() => renderSpecFindings({ valid: true, issues }));

    expect(out.match(/\[(ALPHA|BETA)_CODE\] /g)?.length).toBe(100);
    expect(out).toContain('... and 50 more warning(s) not shown (100 of 150 printed). Run with --all to print every finding.');
    expect(out).toContain('Findings by code:');
    expect(out).toMatch(/130\s+warning\s+ALPHA_CODE/);
    expect(out).toMatch(/20\s+warning\s+BETA_CODE/);
  });

  it('with --all prints every finding and no truncation line', () => {
    const issues = many(150, 'ALPHA_CODE');
    const out = capture(() => renderSpecFindings({ valid: true, issues }, true));

    expect(out.match(/\[ALPHA_CODE\] /g)?.length).toBe(150);
    expect(out).not.toContain('not shown');
  });

  it('prints no totals table when nothing was cut', () => {
    const out = capture(() => renderSpecFindings({ valid: true, issues: many(3, 'ALPHA_CODE') }));
    expect(out).not.toContain('Findings by code:');
    expect(out).not.toContain('not shown');
  });
});

// ---------------------------------------------------------------------------
// A member validated on its own judges its own gate, with its network entries
// counted as declared: it says in one line that its network proofs are judged
// at the family root, so a green member run is never read as a proven one. A
// project nobody declares as a member prints no such line.
// ---------------------------------------------------------------------------

describe('runValidate at a member: the network proofs line', () => {
  const now = new Date().toISOString();
  const project = (root: string, name: string, extra: Record<string, unknown> = {}): void => {
    fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
      schemaVersion: '1.0.0', id: name, name, targets: [], rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now, ...extra,
    }));
    fs.writeFileSync(path.join(root, '.wai', 'specs', '.index.yaml'), JSON.stringify({
      schemaVersion: '1.0.0', name, vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    }));
  };
  const run = async (root: string): Promise<string> => {
    const { runValidate } = await import('../../src/commands/validate.js');
    const lines: string[] = [];
    const push = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(push),
      vi.spyOn(console, 'warn').mockImplementation(push),
      vi.spyOn(console, 'error').mockImplementation(push),
      vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never),
    ];
    setProjectRoot(root);
    invalidateSpecCache();
    try { await runValidate({}); } finally {
      for (const s of spies) s.mockRestore();
      setProjectRoot(null);
      invalidateSpecCache();
    }
    return stripVTControlCharacters(lines.join('\n'));
  };

  it('prints it at a member, naming its alias and the family root, and not at the root', async () => {
    const top = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-member-line-'));
    try {
      project(top, 'family', { members: { inner: 'inner' } });
      project(path.join(top, 'inner'), 'inner');
      const atMember = await run(path.join(top, 'inner'));
      expect(atMember).toContain('Member "inner" of');
      expect(atMember).toContain('its network proofs are judged at the family root');
      const atRoot = await run(top);
      expect(atRoot).not.toContain('network proofs are judged at the family root');
    } finally {
      try { fs.rmSync(top, { recursive: true, force: true }); } catch { /* win file locks */ }
    }
  });
});

// ---------------------------------------------------------------------------
// A project that declares externals but no members composes them on a plain
// `validate` and `sdd_validate_tree`: the family run is itself (no member
// levels), its externals judged against their live producers within the bound
// root. --no-recursive / recursive: false still asks for the owner's gate
// alone, which judges them against their pins.
// ---------------------------------------------------------------------------

describe('plain validate at a project that declares externals only', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    for (const c of cleanups.splice(0)) { try { c(); } catch { /* win file locks */ } }
  });

  /**
   * A shop whose ledger producer is an external held beside its own specs, then broken. As a GIT external
   * (served by a local repository, approved) it is pinned first, the kind of external a pin judges; as a path
   * external it is read live and never pinned.
   */
  async function brokenShop(kind: 'git' | 'path' = 'git'): Promise<string> {
    const { tempDir, writeLedger, renameLedgerMethod, writeShop, isolateGlobals, serveGit } = await import('../helpers/stage8-family.js');
    const { pinExternals } = await import('../../src/core/surfaces.js');
    const shop = path.join(tempDir(cleanups, 'wairon-ext-only-'), 'shop');
    const ledger = path.join(shop, 'vendor', 'ledger');
    writeLedger(ledger);
    if (kind === 'path') {
      writeShop(shop, { externals: { ledger: { source: { path: 'vendor/ledger' } } } });
      renameLedgerMethod(ledger, 'record');
      invalidateSpecCache();
      return shop;
    }
    cleanups.push(isolateGlobals(cleanups));
    const served = serveGit(cleanups, ledger, 'ledger');
    writeShop(shop, { externals: { ledger: { source: { git: served.url } } } });
    setProjectRoot(shop);
    invalidateSpecCache();
    pinExternals();
    renameLedgerMethod(ledger, 'record');
    served.release();
    invalidateSpecCache();
    return shop;
  }

  async function runAt(root: string, options: { recursive?: boolean } = {}): Promise<{ out: string; failed: boolean }> {
    const { runValidate } = await import('../../src/commands/validate.js');
    const lines: string[] = [];
    const push = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
    let failed = false;
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(push),
      vi.spyOn(console, 'warn').mockImplementation(push),
      vi.spyOn(console, 'error').mockImplementation(push),
      vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { failed = (code ?? 0) !== 0; }) as never),
    ];
    setProjectRoot(root);
    invalidateSpecCache();
    try { await runValidate(options); } finally {
      for (const s of spies) s.mockRestore();
    }
    return { out: stripVTControlCharacters(lines.join('\n')), failed };
  }

  it('composes its externals on a plain run: a broken use gates, as it does for a project with members', async () => {
    const shop = await brokenShop();
    const plain = await runAt(shop);
    expect(plain.out).toContain('Per project');
    expect(plain.out).toMatch(/\[EXTERNAL_INCOMPATIBLE\]/);
    expect(plain.failed).toBe(true);
    // The producer lies inside the bound root, so nothing was left out of the run's reach.
    expect(plain.out).not.toContain('outside this run\'s reach');
  });

  it('--no-recursive asks for the owner\'s gate alone: judged against the pin, the hint names the plain run', async () => {
    const shop = await brokenShop();
    const own = await runAt(shop, { recursive: false });
    expect(own.out).not.toContain('Per project');
    expect(own.out).not.toMatch(/\[EXTERNAL_INCOMPATIBLE\]/);
    expect(own.out).toMatch(/`wairon validate` without `--no-recursive` composes it against its live producer/);
    // Offline, a pinned git external is not compared: the advisory says so.
    expect(own.out).toMatch(/\[EXTERNAL_LIVE_UNCOMPARED\]/);
  });

  it('a path external is read live: --no-recursive still fails the break, in the owner\'s gate itself', async () => {
    const shop = await brokenShop('path');
    const own = await runAt(shop, { recursive: false });
    expect(own.out).not.toContain('Per project');
    expect(own.out).toMatch(/\[INVALID_TARGET_METHOD_REFERENCE\]/);
    expect(own.failed).toBe(true);
  });

  it('sdd_validate_tree reads the same flags: composed by default, the owner\'s gate with recursive: false', async () => {
    const { createMcpServer } = await import('../../src/mcp/server.js');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const shop = await brokenShop();
    const server = createMcpServer();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'ext-only', version: '0.0.1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      setProjectRoot(shop);
      invalidateSpecCache();
      const plain = (await client.callTool({ name: 'sdd_validate_tree', arguments: {} })).structuredContent as { valid: boolean; errors: { code: string }[]; projects?: unknown[] };
      expect(plain.projects).toBeDefined();
      expect(plain.errors.some((e) => e.code === 'EXTERNAL_INCOMPATIBLE')).toBe(true);
      expect(plain.valid).toBe(false);
      setProjectRoot(shop);
      invalidateSpecCache();
      const own = (await client.callTool({ name: 'sdd_validate_tree', arguments: { recursive: false } })).structuredContent as { errors: { code: string }[]; warnings: { code: string; advisory?: boolean }[]; projects?: unknown[] };
      expect(own.projects).toBeUndefined();
      expect(own.errors.some((e) => e.code === 'EXTERNAL_INCOMPATIBLE')).toBe(false);
      expect([...own.warnings, ...((own as { notices?: { code: string; advisory?: boolean }[] }).notices ?? [])].some((w) => w.code === 'EXTERNAL_LIVE_UNCOMPARED' && w.advisory === true)).toBe(true);
    } finally {
      await client.close();
    }
  });
});
