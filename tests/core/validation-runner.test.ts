import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateProject, validateAsComplete, validateFamily, warm, validateProjectAsync, validateAsCompleteAsync, validateFamilyAsync, stopBackground } from '../../src/core/validation.js';
import * as threadHost from '../../src/core/validation-runner.js';
import * as gateRunner from '../../src/core/validation-gate-runner.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec, saveComponentSpec } from '../../src/core/specs.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';
import type { LoadedExtensions } from '../../src/core/extensions.js';

// The validation thread and runner against a real worker thread. Result files
// go to a throwaway cache folder, never the user's.
process.env.WAIRON_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-runner-cache-'));

const now = '2026-11-07T10:00:00Z';

function makeProject(root: string): void {
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'runner-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  runWithProjectRoot(root, () => {
    saveSystemSpec({
      schemaVersion: '1.0.0', name: 'runner-sys', vision: 'a runner fixture',
      boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    });
    saveSpec('subsystem', {
      id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'runner-sys',
      publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
    } as SubsystemSpec);
    saveComponentSpec({
      id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
      componentType: 'Orchestrator', dependsOn: ['ghostaaa'], owns: [], status: 'draft', createdAt: now, updatedAt: now,
    } as ComponentSpec);
  });
  invalidateSpecCache();
}

describe('validation runner', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-runner-'));
    makeProject(root);
  });
  afterEach(async () => {
    await stopBackground();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers the same result as the synchronous gates', async () => {
    await runWithProjectRoot(root, async () => {
      const owner = await validateProjectAsync();
      const complete = await validateAsCompleteAsync();
      expect(owner.issues).toEqual(validateProject().issues);
      expect(complete.issues).toEqual(validateAsComplete().issues);
      expect(owner.issues.some((i) => i.message.includes('ghostaaa'))).toBe(true);
    });
  }, 120000);

  it('answers the family run as the synchronous one does, without holding the calling thread', async () => {
    await runWithProjectRoot(root, async () => {
      let turns = 0;
      const beat = setInterval(() => { turns += 1; }, 5);
      try {
        const family = await validateFamilyAsync({ family: true });
        // The caller's own timers ran while the family was judged elsewhere.
        expect(turns).toBeGreaterThan(5);
        expect(family.issues).toEqual(validateFamily({ family: true }).issues);
        expect(family.issues.some((i) => i.message.includes('ghostaaa'))).toBe(true);
      } finally { clearInterval(beat); }
    });
  }, 120000);

  it('shares a run that waits among identical callers, and never one that has begun', async () => {
    await runWithProjectRoot(root, async () => {
      const begun = gateRunner.run('owner');
      const waiting = gateRunner.run('owner');
      const joined = gateRunner.run('owner');
      const other = gateRunner.run('as_complete');
      const [a, b, c, d] = await Promise.all([begun, waiting, joined, other]);
      // One job answered the two callers that came while it waited: the very same result object.
      expect(c).toBe(b);
      expect(b).not.toBe(a);
      expect(d).not.toBe(b);
      expect(await gateRunner.run('owner')).not.toBe(b);
    });
  }, 120000);

  it('answers a caller for the tree as it stands at its call, whatever run is in flight', async () => {
    await runWithProjectRoot(root, async () => {
      // The thread up and its memory warm, so the next run begins at once.
      await gateRunner.run('owner');
      const before = gateRunner.run('owner');
      saveComponentSpec({
        id: 'late', name: 'Late', description: 'written while a run is in flight', subsystem: 'dom',
        componentType: 'Orchestrator', dependsOn: ['ghostbbb'], owns: [], status: 'draft', createdAt: now, updatedAt: now,
      } as ComponentSpec);
      const after = await gateRunner.run('owner');
      expect(after.issues.some((i) => i.message.includes('ghostbbb'))).toBe(true);
      await before;
    });
  }, 120000);

  it('says when no run is left, and waits for those there are, within the bound', async () => {
    await runWithProjectRoot(root, async () => {
      expect(await gateRunner.settled(60_000)).toBe(false);
      let ended = 0;
      const runs = [gateRunner.run('owner'), gateRunner.run('as_complete')].map((run) => run.then(() => { ended += 1; }));
      expect(await gateRunner.settled(1)).toBe(true);
      expect(ended).toBe(0);
      expect(await gateRunner.settled(60_000)).toBe(true);
      await Promise.all(runs);
      expect(ended).toBe(2);
      expect(await gateRunner.settled(60_000)).toBe(false);
    });
  }, 120000);

  it('warms both gates, a page asking meanwhile served before the second one', async () => {
    await runWithProjectRoot(root, async () => {
      warm();
      await validateAsCompleteAsync();
      // The owner's gate of the warming is still to come.
      expect(await gateRunner.settled(0)).toBe(true);
      expect(await gateRunner.settled(60_000)).toBe(true);
    });
  }, 120000);

  it('refuses options carrying loaded extensions', async () => {
    await runWithProjectRoot(root, async () => {
      await expect(gateRunner.run('owner', { extensions: {} as LoadedExtensions })).rejects.toThrow(/loaded extensions/);
    });
  });

  it('replaces a thread that exited on the next run', async () => {
    await runWithProjectRoot(root, async () => {
      await gateRunner.run('owner');
      const pending = expect(gateRunner.run('as_complete')).rejects.toThrow();
      const behind = expect(gateRunner.run('owner')).rejects.toThrow(/was stopped/);
      await gateRunner.stop();
      await Promise.all([pending, behind]);
      const again = await gateRunner.run('owner');
      expect(again.issues.length).toBeGreaterThan(0);
    });
  }, 120000);

  it('runs the gate on the calling thread when the worker entry is missing (a packaged executable)', async () => {
    await gateRunner.stop();
    threadHost.simulateMissingWorkerEntry(true);
    try {
      await runWithProjectRoot(root, async () => {
        const here = await gateRunner.run('owner');
        expect(here.issues.map((i) => i.code)).toEqual(validateProject().issues.map((i) => i.code));
        const complete = await gateRunner.run('as_complete');
        expect(complete.issues.map((i) => i.code)).toEqual(validateAsComplete().issues.map((i) => i.code));
        const family = await gateRunner.run('family', { family: true });
        expect(family.issues.map((i) => i.code)).toEqual(validateFamily({ family: true }).issues.map((i) => i.code));
      });
    } finally {
      threadHost.simulateMissingWorkerEntry(false);
    }
  }, 120000);

  it('runs the gate on the calling thread once a thread exits before answering (an executable replaced on disk)', async () => {
    await gateRunner.stop();
    threadHost.simulateLostThread(true);
    try {
      await runWithProjectRoot(root, async () => {
        // The thread dies on the job without raising an error: the job still answers, here.
        const lost = await gateRunner.run('owner');
        expect(lost.issues.map((i) => i.code)).toEqual(validateProject().issues.map((i) => i.code));
        // Lost for the life of the process: the next job never starts a thread again.
        const next = await gateRunner.run('as_complete');
        expect(next.issues.map((i) => i.code)).toEqual(validateAsComplete().issues.map((i) => i.code));
      });
    } finally {
      threadHost.simulateLostThread(false);
    }
  }, 120000);

  it('stops without a running thread', async () => {
    await expect(stopBackground()).resolves.toBeUndefined();
  });
});
