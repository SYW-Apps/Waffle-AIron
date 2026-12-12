import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { awaitReview, lockDesign } from '../../src/mcp/orchestrator.js';
import { runAgentLock, stripAnsi } from '../../src/mcp/agent-lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { writeLockRecord, type LockRecord } from '../../src/core/lockfile.js';
import * as portal from '../../src/core/index.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// sdd_review / sdd_lock / sdd_await_review: the human approves, an agent may
// review and lock. Driven through the real server factory over an in-memory
// transport; the lock's CLI run is faked where a test needs a successful lock.
// The settings file is redirected to a temp folder.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';

/** An accounted report: one claim checked with its evidence, none open. */
const REPORT = {
  findings: [] as { ref: string; text: string; origin: 'new' | 'recurrence'; ruling?: string }[],
  checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }],
  unchecked: [] as { ref: string; claim: string; reason?: string }[],
  codeExamined: ['worker'],
};

function project(brokenDependency = false): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-review-tools-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'rt-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'rt-sys', vision: 'a review tools fixture',
    boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'rt-sys',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
    componentType: 'Orchestrator', dependsOn: brokenDependency ? ['no_such_component'] : [], owns: [],
    status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  invalidateSpecCache();
  return root;
}

function identity(): string {
  const id = computeApprovalId();
  return `${id.algorithm}:${id.digest}`;
}

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'review-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]).text;
}

function dataOf<T>(result: unknown): T {
  return (result as { structuredContent: T }).structuredContent;
}

describe('approval tools', () => {
  let root: string;
  let configDir: string;
  let savedConfig: string | undefined;

  beforeEach(() => {
    savedConfig = process.env.WAIRON_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-review-tools-cfg-'));
    process.env.WAIRON_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    if (savedConfig === undefined) delete process.env.WAIRON_CONFIG_DIR; else process.env.WAIRON_CONFIG_DIR = savedConfig;
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows keeps handles a moment */ }
    try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* ditto */ }
  });

  it('advertises sdd_review, sdd_lock and sdd_await_review, and no review request', async () => {
    root = project();
    const client = await connect(createMcpServer());
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('sdd_review');
      expect(names).toContain('sdd_lock');
      expect(names).toContain('sdd_await_review');
      expect(names).not.toContain('sdd_request_review');
    } finally { await client.close(); }
  });

  describe('sdd_review', () => {
    it('is refused, naming the settings, while they ask for no agent review', async () => {
      root = project();
      const client = await connect(createMcpServer());
      try {
        const result = await client.callTool({ name: 'sdd_review', arguments: { verdict: 'approved', report: REPORT } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('AGENT_REVIEW_NOT_ENABLED');
      } finally { await client.close(); }
    });

    it('refuses a design with errors and records nothing', async () => {
      root = project(true);
      portal.configureApproval('project', { agentReview: true });
      const client = await connect(createMcpServer());
      try {
        const result = await client.callTool({ name: 'sdd_review', arguments: { verdict: 'approved', report: REPORT } });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('nothing was recorded');
        expect(portal.lockReadiness(identity(), 'someone-else').agentReview).toBeNull();
      } finally { await client.close(); }
    });

    it('records the verdict and findings under the client name, for the design as it stands', async () => {
      root = project();
      portal.configureApproval('project', { agentReview: true });
      const client = await connect(createMcpServer());
      try {
        const result = await client.callTool({
          name: 'sdd_review',
          arguments: { verdict: 'changes', report: { ...REPORT, findings: [{ ref: 'dom/worker', text: 'worker is too wide', origin: 'new' }] } },
        });
        expect(result.isError ?? false).toBe(false);
        // The answer is the review's summary: its report, never the per-spec digests the store keeps.
        const answered = dataOf<Record<string, unknown>>(result);
        expect(answered).not.toHaveProperty('specs');
        expect(answered).toMatchObject({ verdict: 'changes', by: 'agent', reviewer: { id: 'review-test' } });
        expect((answered.report as { findings: unknown[] }).findings).toHaveLength(1);
        const review = portal.lockReadiness(identity(), 'someone-else').agentReview;
        expect(review?.verdict).toBe('changes');
        expect(Object.keys(review?.specs ?? {}).length).toBeGreaterThan(0);
        expect(review?.report?.findings).toEqual([{ ref: 'dom/worker', text: 'worker is too wide', origin: 'new' }]);
        // The status summary carries the whole report for the next reviewer.
        const status = textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }));
        expect(status).toContain('[new] dom/worker: worker is too wide');
        expect(status).toContain('evidence: src/worker.ts:1');
        expect(status).toContain('Code examined: worker');
        expect(review?.reviewer.id).toBe('review-test');
        expect(review?.reviewer.source).toBe('agent');
      } finally { await client.close(); }
    });
  });

  describe('sdd_lock', () => {
    it('answers not locked with what is missing, and runs nothing, while no human approved', async () => {
      root = project();
      const client = await connect(createMcpServer());
      try {
        const result = await client.callTool({ name: 'sdd_lock', arguments: {} });
        expect(result.isError ?? false).toBe(false);
        const answer = dataOf<{ locked: boolean; missing: string[]; output: string }>(result);
        expect(answer.locked).toBe(false);
        expect(answer.missing.length).toBeGreaterThan(0);
        expect(answer.output).toBe('');
        expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
      } finally { await client.close(); }
    });

    it('runs the CLI lock with --yes --via <client> --session <id> once a human approved', () => {
      root = project();
      portal.approveDesign(identity());
      const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
      const result = lockDesign('review-test', 'sess-1', (command, args, cwd) => {
        calls.push({ command, args, cwd });
        const record: LockRecord = {
          stateId: computeApprovalId(),
          lockedAt: '2026-09-12T08:00:00Z',
          lockedBy: { id: 'robbe <r@example.com>', source: 'git' },
          validatorVersion: 'test',
          validationResult: { valid: true, errors: 0, warnings: 0 },
          status: 'ready',
          specs: captureApprovedSpecs(),
          format: 4, parts: {},
        };
        writeLockRecord(record);
        return '\u001b[32mLocked 1 spec\u001b[0m\n';
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].cwd).toBe(root);
      expect(calls[0].args.slice(-6)).toEqual(['lock', '--yes', '--via', 'review-test', '--session', 'sess-1']);
      const answer = (result as { structuredContent: { locked: boolean; ratified: boolean; output: string; missing: string[] } }).structuredContent;
      expect(answer.locked).toBe(true);
      expect(answer.ratified).toBe(true);
      expect(answer.output).toBe('Locked 1 spec');
      expect(answer.missing).toEqual([]);
    });

    it('answers not locked with the output when the CLI lock refuses', () => {
      root = project();
      portal.approveDesign(identity());
      const result = lockDesign('review-test', 'sess-1', () => {
        throw Object.assign(new Error('exit 1'), { stdout: '', stderr: '\u001b[31mthe design moved\u001b[0m\n' });
      });
      const answer = (result as { structuredContent: { locked: boolean; output: string } }).structuredContent;
      expect(answer.locked).toBe(false);
      expect(answer.output).toBe('the design moved');
    });

    it('does not run when the design moved after the approval', () => {
      root = project();
      portal.approveDesign(identity());
      updateSpec('component', 'worker', { description: 'moved after the approval' });
      invalidateSpecCache();
      let ran = false;
      const result = lockDesign('review-test', 'sess-1', () => { ran = true; return ''; });
      expect(ran).toBe(false);
      expect((result as { structuredContent: { locked: boolean } }).structuredContent.locked).toBe(false);
    });

    it('with agent review on, counts an approving review whichever session recorded it', () => {
      root = project();
      portal.configureApproval('project', { agentReview: true });
      portal.approveDesign(identity());
      portal.recordAgentReview(identity(), 'reviewer', 'sess-1', 'approved', REPORT);
      let ran = false;
      lockDesign('review-test', 'sess-1', () => { ran = true; return ''; });
      expect(ran).toBe(true);
    });
  });

  describe('runAgentLock', () => {
    it('spells the call with the invocation it is given and strips colour codes', () => {
      root = project();
      const seen: string[][] = [];
      const answer = runAgentLock('claude-code', 'sess', {
        root,
        invocation: { command: 'node', args: ['cli.js'] },
        run: (command, args) => { seen.push([command, ...args]); return '\u001b[1mdone\u001b[0m'; },
      });
      expect(seen[0]).toEqual(['node', 'cli.js', 'lock', '--yes', '--via', 'claude-code', '--session', 'sess']);
      expect(answer.output).toBe('done');
      expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
    });
  });

  describe('sdd_await_review', () => {
    it('answers what is missing at once with a zero timeout', async () => {
      root = project();
      const answer = await awaitReview(0, 'sess');
      expect(answer.isError ?? false).toBe(false);
      expect(textOf(answer)).toContain('not ready to lock');
      expect(dataOf<{ ready: boolean }>(answer).ready).toBe(false);
    });

    it('answers ready once the human approves the design as it stands', async () => {
      root = project();
      setTimeout(() => { portal.approveDesign(identity()); }, 100);
      const answer = await awaitReview(10, 'sess', {}, { pollMs: 30, progressMs: 1000 });
      expect(textOf(answer)).toContain('call sdd_lock');
      expect(dataOf<{ ready: boolean }>(answer).ready).toBe(true);
    });

    it('does not count an approval of a design edited while waiting', async () => {
      root = project();
      portal.approveDesign(identity());
      updateSpec('component', 'worker', { description: 'edited while waiting' });
      invalidateSpecCache();
      const answer = await awaitReview(0, 'sess');
      expect(dataOf<{ ready: boolean }>(answer).ready).toBe(false);
    });

    it('answers not ready when the timeout passes, sending progress on the token', async () => {
      root = project();
      const sent: unknown[] = [];
      const answer = await awaitReview(
        1,
        'sess',
        { _meta: { progressToken: 'tok' }, sendNotification: async (n) => { sent.push(n); } },
        { pollMs: 50, progressMs: 100 },
      );
      expect(textOf(answer)).toContain('not ready to lock');
      expect(sent.length).toBeGreaterThan(0);
      expect((sent[0] as { method: string }).method).toBe('notifications/progress');
      expect((sent[0] as { params: { progressToken: string } }).params.progressToken).toBe('tok');
    });
  });
});
