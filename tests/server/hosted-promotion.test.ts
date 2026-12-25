import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { namedByRecord } from '../../src/server/hosted-promotion.js';
import { handleMcpRequest, dispatchProjectLifecycleTool } from '../../src/server/request.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { createProjectRecord, recordStageFolder } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import * as hostValidator from '../../src/server/adapters/validator.js';
import { addStagePlacement, removeStagePlacement, runWithProjectRoot, type StagePlacement } from '../../src/utils/fs.js';
import { invalidateSpecCache, loadSystemSpec, saveSystemSpec } from '../../src/core/specs.js';
import { mintUserToken, allow, seedSubsystem } from './helpers.js';
import { runHostPermission } from '../../src/commands/host.js';
import type { HostConfig } from '../../src/server/types.js';
import type { PromotionOutcome, StageConsumerImpact } from '../../src/models/stages.js';
import type { StageHolding } from '../../src/validator/stages.js';
import { promoteStage } from '../../src/server/projectlifecycle.js';

// The hosted promotion passes through, unless a test hands its own outcome
// (to judge the impact redaction against broken consumers the setup has none of).
const override = vi.hoisted(() => ({ outcome: undefined as unknown }));
vi.mock('../../src/server/hosted-promotion.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/hosted-promotion.js')>();
  return {
    ...real,
    promote: (...args: Parameters<typeof real.promote>) => (override.outcome !== undefined ? override.outcome as ReturnType<typeof real.promote> : real.promote(...args)),
  };
});

// ---------------------------------------------------------------------------
// Hosted promotion over the hosting request dispatch (wave 2c.1), end to end:
// a real HTTP listener with auth on, real minted credentials and the real
// project lifecycle, hosted promotion, promotion gate and stage store. A
// hosted project's stages live in <data directory>/stages/<record id>/,
// never in its tree; the consumers are the hosting server's records, each
// named by its hosted record id, an unreadable one counted, never named.
// ---------------------------------------------------------------------------

const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

interface RpcResponse {
  result?: { content?: { text?: string }[]; isError?: boolean };
}
const toolText = (r: RpcResponse): string => r.result?.content?.[0]?.text ?? '';

/** Rewrite a record's provisioned project.yaml with `extra` merged in. */
function amendConfig(root: string, extra: Record<string, unknown>): void {
  const file = path.join(root, '.wai', 'project.yaml');
  const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, yaml.dump({ ...config, ...extra }, { noRefs: true, lineWidth: 200 }));
  invalidateSpecCache();
}

describe('hosted promotion over the request dispatch', () => {
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  let demoRoot: string;
  let placement: StagePlacement;

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-promote-'));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    // The stage placement the hosting server's start adds (host_server.start step 6).
    placement = addStagePlacement((dir) => recordStageFolder(dataDir, dir));
    // The producer, with a ladder; two consumers pinning its staging stage by their hosted source.
    demoRoot = createProjectRecord(dataDir, 'demo').rootPath;
    runWithProjectRoot(demoRoot, () => hostCore.provisionProject('demo'));
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(demoRoot, 'core');
    amendConfig(demoRoot, { stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] });
    for (const id of ['web', 'secret']) {
      const root = createProjectRecord(dataDir, id).rootPath;
      runWithProjectRoot(root, () => hostCore.provisionProject(id));
      amendConfig(root, { externals: { demo: { source: 'hosted:demo', stage: 'staging' } } });
    }
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = undefined;
        }
        void handleMcpRequest(cfg, req, res, body).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500);
            res.end();
          }
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    removeStagePlacement(placement);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    invalidateSpecCache();
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  const post = async (bodyObj: unknown, token: string): Promise<RpcResponse> => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp?project=demo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify(bodyObj),
    });
    return (await res.json()) as RpcResponse;
  };

  /** A token for `userId` reading and writing demo, with the stage and decide permissions given. */
  function token(userId: string, promote: 'yes' | 'approval' | 'no', decide: 'yes' | 'no' = 'no'): string {
    allow(dataDir, userId, 'project:read', 'project', 'demo');
    allow(dataDir, userId, 'project:write', 'project', 'demo');
    allow(dataDir, userId, 'stage:promote', 'project', 'demo', promote);
    allow(dataDir, userId, 'approval:decide', 'project', 'demo', decide);
    return mintUserToken(dataDir, { id: `tok-${userId}`, userId, projects: ['*'] });
  }

  /** Lock demo as a human approver through the hosted lock. */
  async function lockDemo(): Promise<void> {
    const locker = token('u-locker', 'no', 'yes');
    const locked = await post(call('sdd_host_lock_project'), locker);
    expect(locked.result?.isError, toolText(locked)).toBeFalsy();
  }

  const stageFolder = (): string => path.join(dataDir, 'stages', 'demo');

  it('a human approver promotes into the record\'s own stage folder, naming each readable consumer by its hosted record and counting the rest', async () => {
    await lockDemo();
    const human = token('u-human', 'yes', 'yes');
    allow(dataDir, 'u-human', 'project:read', 'project', 'web');
    allow(dataDir, 'u-human', 'project:read', 'project', 'secret', 'no');

    const answer = await post(call('sdd_host_promote_stage', { stage: 'staging', reason: 'first release' }), human);
    expect(answer.result?.isError, toolText(answer)).toBeFalsy();
    const outcome = JSON.parse(toolText(answer)) as PromotionOutcome;
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.answeredOnly).toBeUndefined();
    expect(outcome.promotion).toMatchObject({ wrote: true, version: { number: 1, from: 'dev' } });
    // Written only to <data>/stages/demo/, never the project's tree.
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(demoRoot, '.wai', 'stages'))).toBe(false);
    // The consumers: the hosting server's records, named by hosted id, the unreadable one counted.
    expect(outcome.impact!.consumers.map((c) => [c.project, c.directory])).toEqual([['hosted:web', '']]);
    expect(outcome.impact!.searched).not.toContain('secret');
    expect(outcome.impact!.note).toContain('1 readable consumer(s) pin this project at "staging" ("hosted:web", and 1 project(s) you cannot read)');
    // Counted as numbers too: one consumer left out, none of it broken.
    expect(outcome.impact!.hiddenConsumers).toBe(1);
    expect(outcome.impact).not.toHaveProperty('hiddenBroken');
    // The note counts only the records the caller can read, never the server's whole listing.
    expect(outcome.impact!.note).toContain(`read the ${outcome.impact!.searched.length} hosted record(s)`);
    expect(JSON.stringify(outcome)).not.toContain(dataDir);
    // The written promotion is audited: the promoter, the stage, the version and the reason.
    const [event] = queryAuditEvents(dataDir, { action: 'stage.promoted' });
    expect(event).toMatchObject({ level: 'security', projectId: 'demo' });
    expect(JSON.parse(event.metadata!)).toMatchObject({ stage: 'staging', version: 1, overrideReason: 'first release' });
    expect(JSON.parse(event.metadata!).via).toBeUndefined();

    // The stage listing reads the hosted stage store.
    const listed = await post(call('sdd_stage_versions'), human);
    expect(listed.result?.isError, toolText(listed)).toBeFalsy();
    const stages = (JSON.parse(toolText(listed)) as { stages: StageHolding[] }).stages;
    expect(stages.find((s) => s.stage === 'staging')).toMatchObject({ holds: '1' });
  }, 60_000);

  it('stage:promote is granted through the admin path (`wairon host permission set`) at a project, never a subsystem, and the grantee promotes', async () => {
    await lockDemo();
    const saved = process.env.WAIRON_ADMIN_TOKEN;
    process.env.WAIRON_ADMIN_TOKEN = 'hosted-promotion-master-credential-0123456789';
    try {
      allow(dataDir, 'u-granted', 'project:read', 'project', 'demo');
      allow(dataDir, 'u-granted', 'project:admin', 'project', 'demo');
      allow(dataDir, 'u-granted', 'approval:decide', 'project', 'demo');
      const granted = mintUserToken(dataDir, { id: 'tok-u-granted', userId: 'u-granted', projects: ['*'] });
      // project:admin does not imply it: refused before the grant.
      const before = await post(call('sdd_host_promote_stage', { stage: 'staging' }), granted);
      expect(before.result?.isError).toBe(true);
      expect(toolText(before)).toMatch(/needs stage:promote/);
      // A subsystem's setting never reaches a stage: the admin path refuses one there.
      await expect(runHostPermission('set', { dataDir, user: 'u-granted', capability: 'stage:promote', value: 'yes', project: 'demo', subsystem: 'core' }))
        .rejects.toThrow(/only project:write/);
      await runHostPermission('set', { dataDir, user: 'u-granted', capability: 'stage:promote', value: 'yes', project: 'demo' });
      const after = await post(call('sdd_host_promote_stage', { stage: 'staging', reason: 'granted' }), granted);
      expect(after.result?.isError, toolText(after)).toBeFalsy();
      expect((JSON.parse(toolText(after)) as PromotionOutcome).promotion).toMatchObject({ wrote: true, version: { number: 1 } });
    } finally {
      if (saved === undefined) delete process.env.WAIRON_ADMIN_TOKEN;
      else process.env.WAIRON_ADMIN_TOKEN = saved;
    }
  }, 60_000);

  it('the impact note names no empty list when the caller may read none of the consumers', async () => {
    await lockDemo();
    const blind = token('u-blind', 'yes', 'yes');
    allow(dataDir, 'u-blind', 'project:read', 'project', 'web', 'no');
    allow(dataDir, 'u-blind', 'project:read', 'project', 'secret', 'no');
    const answer = await post(call('sdd_host_promote_stage', { stage: 'staging', dryRun: true }), blind);
    expect(answer.result?.isError, toolText(answer)).toBeFalsy();
    const note = (JSON.parse(toolText(answer)) as PromotionOutcome).impact!.note;
    expect(note).toContain('0 readable consumer(s) pin this project at "staging" (2 project(s) you cannot read)');
    expect(note).not.toMatch(/\(\)|\(, /);
    expect((JSON.parse(toolText(answer)) as PromotionOutcome).impact!.hiddenConsumers).toBe(2);
  }, 60_000);

  it('counts the consumers and the broken consumers the caller may not read (hiddenConsumers, hiddenBroken), on the root\'s impact, each member\'s and the refusal alike; absent for a full reader', () => {
    const consumer = (project: string, broken: string[]): StageConsumerImpact =>
      ({ project, directory: '', alias: 'demo', audience: 'project', broken }) as StageConsumerImpact;
    const impact = () => ({
      lookedFor: true, searched: ['web', 'secret'], broken: ['hosted:web', 'hosted:secret'], overridden: false,
      consumers: [consumer('hosted:web', ['demo.ping removed']), consumer('hosted:secret', ['demo.ping removed'])],
      note: 'read the 2 hosted record(s): 2 consumer(s) pin this project at "staging" ("hosted:web", "hosted:secret"); 2 break ("hosted:web", "hosted:secret")',
    });
    override.outcome = {
      stage: 'staging',
      refusal: 'the promotion breaks consumers: hosted:web, hosted:secret. A reason promotes past them, kept with the promotion',
      impact: impact(),
      members: [{ alias: 'lib', impact: impact() }],
    } as unknown as PromotionOutcome;
    try {
      const partial = token('u-partial', 'yes', 'yes');
      allow(dataDir, 'u-partial', 'project:read', 'project', 'web');
      allow(dataDir, 'u-partial', 'project:read', 'project', 'secret', 'no');
      const seen = promoteStage(cfg, partial, 'demo', 'staging', undefined, true);
      for (const i of [seen.impact!, seen.members![0].impact!]) {
        expect(i.consumers.map((c) => c.project)).toEqual(['hosted:web']);
        expect(i.broken).toEqual(['hosted:web']);
        expect(i.hiddenConsumers).toBe(1);
        expect(i.hiddenBroken).toBe(1);
        // The consumers that break are broken plus the hidden ones, no note text needed.
        expect(i.broken.length + (i.hiddenBroken ?? 0)).toBe(2);
      }
      expect(seen.refusal).toContain('consumers: hosted:web, 1 project(s) you cannot read.');
      expect(JSON.stringify(seen)).not.toContain('secret');

      const full = token('u-full', 'yes', 'yes');
      allow(dataDir, 'u-full', 'project:read', 'project', 'web');
      allow(dataDir, 'u-full', 'project:read', 'project', 'secret');
      const all = promoteStage(cfg, full, 'demo', 'staging', undefined, true);
      for (const i of [all.impact!, all.members![0].impact!]) {
        expect(i.broken).toEqual(['hosted:web', 'hosted:secret']);
        expect(i).not.toHaveProperty('hiddenConsumers');
        expect(i).not.toHaveProperty('hiddenBroken');
      }
    } finally {
      override.outcome = undefined;
    }
  }, 60_000);

  it('refuses stage:promote resolved approval as it refuses no, writing nothing', async () => {
    await lockDemo();
    for (const [user, value] of [['u-appr', 'approval'], ['u-no', 'no']] as const) {
      const answer = await post(call('sdd_host_promote_stage', { stage: 'staging' }), token(user, value, 'yes'));
      expect(answer.result?.isError).toBe(true);
      expect(toolText(answer)).toMatch(/needs stage:promote/);
    }
    expect(fs.existsSync(stageFolder())).toBe(false);
  }, 60_000);

  it('an agent\'s promotion (sdd_promote_stage, even holding approval:decide) and a non-decider\'s answer their dry run only under a human approver', async () => {
    await lockDemo();
    const agent = await post(call('sdd_promote_stage', { stage: 'staging', agent: 'claude' }), token('u-agent', 'yes', 'yes'));
    expect(agent.result?.isError, toolText(agent)).toBeFalsy();
    expect((JSON.parse(toolText(agent)) as PromotionOutcome).answeredOnly).toMatch(/approver human/);
    const ci = await post(call('sdd_host_promote_stage', { stage: 'staging' }), token('u-ci', 'yes', 'no'));
    expect((JSON.parse(toolText(ci)) as PromotionOutcome).answeredOnly).toMatch(/approver human/);
    expect(fs.existsSync(path.join(stageFolder(), 'staging.yaml'))).toBe(false);
    expect(queryAuditEvents(dataDir, { action: 'stage.promoted' })).toEqual([]);
  }, 60_000);

  it('a promotion that puts an earlier version back is audited as stage.reverted, a forward one as stage.promoted', async () => {
    await lockDemo();
    const human = token('u-reverter', 'yes', 'yes');
    expect((await post(call('sdd_host_promote_stage', { stage: 'staging' }), human)).result?.isError).toBeFalsy();
    // A second approved design, promoted as version 2.
    runWithProjectRoot(demoRoot, () => {
      invalidateSpecCache();
      const system = loadSystemSpec()!;
      saveSystemSpec({ ...system, vision: 'the second release' });
      invalidateSpecCache();
    });
    const relocked = await post(call('sdd_host_lock_project'), token('u-locker-2', 'no', 'yes'));
    expect(relocked.result?.isError, toolText(relocked)).toBeFalsy();
    const second = await post(call('sdd_host_promote_stage', { stage: 'staging' }), human);
    expect((JSON.parse(toolText(second)) as PromotionOutcome).promotion, toolText(second)).toMatchObject({ wrote: true, version: { number: 2 } });
    expect(queryAuditEvents(dataDir, { action: 'stage.promoted' })).toHaveLength(2);
    // Version 1 put back.
    const reverted = await post(call('sdd_host_promote_stage', { stage: 'staging', version: 1 }), human);
    expect(reverted.result?.isError, toolText(reverted)).toBeFalsy();
    expect((JSON.parse(toolText(reverted)) as PromotionOutcome).promotion, toolText(reverted)).toMatchObject({ wrote: true });
    const [event] = queryAuditEvents(dataDir, { action: 'stage.reverted' });
    expect(event).toMatchObject({ level: 'security', projectId: 'demo' });
    expect(JSON.parse(event.metadata!)).toMatchObject({ stage: 'staging', version: 1 });
    expect(queryAuditEvents(dataDir, { action: 'stage.promoted' })).toHaveLength(2);
  }, 120_000);

  it('prunes only with stage:promote, refusing a held version and auditing the prune', async () => {
    await lockDemo();
    const human = token('u-pruner', 'yes', 'yes');
    expect((await post(call('sdd_host_promote_stage', { stage: 'staging' }), human)).result?.isError).toBeFalsy();
    const held = await post(call('sdd_host_stage_prune', { stage: 'staging', numbers: [1] }), human);
    expect(held.result?.isError).toBe(true);
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(true);
    const reader = await post(call('sdd_host_stage_prune', { stage: 'staging', numbers: [7] }), token('u-reader', 'no'));
    expect(reader.result?.isError).toBe(true);
    expect(toolText(reader)).toMatch(/needs stage:promote/);
    const none = await post(call('sdd_host_stage_prune', { stage: 'staging', numbers: [7] }), human);
    expect(JSON.parse(toolText(none))).toEqual({ removed: [] });
    expect(queryAuditEvents(dataDir, { action: 'stage.pruned' })).toHaveLength(1);
  }, 60_000);

  it('on the local development server the stage tools are not dispatched here: they fall through to the scoped server', async () => {
    const dev: HostConfig = { ...cfg, devMode: true };
    for (const name of ['sdd_promote_stage', 'sdd_host_promote_stage', 'sdd_stage_versions', 'sdd_host_stage_prune', 'sdd_host_stage_export', 'sdd_host_stage_import']) {
      expect(await dispatchProjectLifecycleTool(dev, null, 'demo', call(name, { stage: 'staging' })), name).toBeUndefined();
    }
  });

  it('the local development server places nothing: the scoped server reads the project\'s own .wai/stages/', async () => {
    await lockDemo();
    // The development server adds no stage placement (host_server.start step 6).
    removeStagePlacement(placement);
    // A local promotion, as the CLI makes it: into <root>/.wai/stages/.
    const local = runWithProjectRoot(demoRoot, () => hostValidator.stagePromote({
      request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: false, requireHuman: false,
    }));
    expect(local.promotion?.wrote, local.refusal).toBe(true);
    expect(fs.existsSync(path.join(demoRoot, '.wai', 'stages', 'staging.yaml'))).toBe(true);
    cfg = { ...cfg, devMode: true, authEnabled: false };
    const listed = await post(call('sdd_stage_versions'), 'unused');
    expect(listed.result?.isError, toolText(listed)).toBeFalsy();
    expect(toolText(listed)).toMatch(/staging/);
    const structured = (listed.result as { structuredContent?: { stages: StageHolding[] } }).structuredContent;
    expect(structured?.stages.find((s) => s.stage === 'staging')).toMatchObject({ holds: '1' });
    expect(fs.existsSync(stageFolder())).toBe(false);
  }, 60_000);
});

describe('hosted consumer naming', () => {
  it('names each consumer by the record its own root belongs to, even when two records share a project id', () => {
    const consumer = (directory: string, broken: string[]): StageConsumerImpact =>
      ({ project: 'twin', directory, alias: 'demo', audience: 'project', broken }) as StageConsumerImpact;
    const outcome = {
      stage: 'staging',
      refusal: 'the promotion breaks consumers: twin. A reason (--reason <text>) promotes past them, kept with the promotion',
      impact: {
        lookedFor: true, searched: ['one', 'two'], broken: ['twin'], overridden: false,
        consumers: [consumer(path.resolve('/srv/one'), []), consumer(path.resolve('/srv/two'), ['demo.ping removed'])],
        note: 'read the 2 hosted record(s): 2 consumer(s) pin this project at "staging" ("twin", "twin"); 1 break ("twin")',
      },
    } as unknown as PromotionOutcome;
    const named = namedByRecord(outcome, [{ id: 'one', root: path.resolve('/srv/one') }, { id: 'two', root: path.resolve('/srv/two') }]);
    expect(named.impact!.consumers.map((c) => c.project)).toEqual(['hosted:one', 'hosted:two']);
    expect(named.impact!.broken).toEqual(['hosted:two']);
    expect(named.impact!.note).toContain('("hosted:one", "hosted:two"); 1 break ("hosted:two")');
    expect(named.refusal).toContain('consumers: hosted:two.');
  });
});
