import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { handleMcpRequest } from '../../src/server/request.js';
import { createProjectRecord } from '../../src/server/projects.js';
import { mintUserToken, allow } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

// sdd_get_status on the hosted data plane names the hosted ways to approve and
// lock (the project's review page, an approver's own lock), never the local
// CLI's `wairon lock` / `wairon review approve` or the dev page, which a hosted
// session has no way to use.

const call = (name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

interface RpcResponse {
  result?: { content?: { text?: string }[]; isError?: boolean };
}

describe('hosted sdd_get_status — the hosted ways to approve and lock', () => {
  let dataDir: string;
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-status-'));
    createProjectRecord(dataDir, 'demo');
    const cfg: HostConfig = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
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
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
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
  const text = (r: RpcResponse): string => r.result?.content?.map((c) => c.text ?? '').join('\n') ?? '';

  it('a design never approved is approved on the review page, and the lock waits for that approval', async () => {
    allow(dataDir, 'u-author', 'project:read', 'project', 'demo');
    allow(dataDir, 'u-author', 'project:write', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'author', userId: 'u-author', projects: ['demo'] });
    for (const [tool, args] of [
      ['sdd_initialize_system', { name: 'demo', vision: 'a demo system' }],
      ['sdd_add_subsystem', { id: 'core', name: 'Core', description: 'the core' }],
    ] as const) {
      const r = await post(call(tool, args), token);
      expect(r.result?.isError, text(r)).not.toBe(true);
    }

    for (const detail of ['summary', 'full']) {
      const status = text(await post(call('sdd_get_status', { detail }), token));
      expect(status).toContain("this project is not locked yet (an approver approves it on the project's review page, or locks it themselves with sdd_host_lock_project)");
      expect(status).toContain("No human has approved this design: an approver approves it on the project's review page, or locks it themselves.");
      expect(status).not.toMatch(/`wairon (lock|review approve)`/);
      expect(status).not.toMatch(/dev page/);
    }
  }, 60_000);

  it('a hosted sdd_await_review that runs out unapproved answers the readiness with the next step beside it; a read of 0 answers the readiness alone', async () => {
    allow(dataDir, 'u-author', 'project:read', 'project', 'demo');
    allow(dataDir, 'u-author', 'project:write', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'author', userId: 'u-author', projects: ['demo'] });
    for (const [tool, args] of [
      ['sdd_initialize_system', { name: 'demo', vision: 'a demo system' }],
      ['sdd_add_subsystem', { id: 'core', name: 'Core', description: 'the core' }],
    ] as const) {
      const r = await post(call(tool, args), token);
      expect(r.result?.isError, text(r)).not.toBe(true);
    }

    const waited = JSON.parse(text(await post(call('sdd_await_review', { timeoutSeconds: 1 }), token))) as { ready: boolean; missing: string[]; message?: string };
    expect(waited.ready).toBe(false);
    expect(waited.missing.join(' ')).toContain("an approver approves it on the project's review page");
    expect(waited.message).toContain('a normal outcome');
    expect(waited.message).toContain("an approver approves it on the project's review page");
    expect(waited.message).toContain('then end your turn');
    expect(waited.message).toContain('call sdd_lock');

    const read = JSON.parse(text(await post(call('sdd_await_review', { timeoutSeconds: 0 }), token))) as { ready: boolean; message?: string };
    expect(read.ready).toBe(false);
    expect(read.message).toBeUndefined();
  }, 60_000);
});
