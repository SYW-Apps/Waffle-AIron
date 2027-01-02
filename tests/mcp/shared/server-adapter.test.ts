import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import {
  answerChallenge, checkProof, connect, endpoint, forgetSessionVariables, start, writeToken, clearEndpoint,
} from '../../../src/mcp/shared/server-adapter.js';
import { FramedTransport } from '../../../src/mcp/shared/transport.js';
import type { SharedEndpoint, SharedSessionHello } from '../../../src/mcp/shared/types.js';

// ---------------------------------------------------------------------------
// shared_server_adapter: the endpoint key (the same for a relay and the shared
// process it starts, and for two editor windows of one host), the mutual token
// proof in both directions with no reflection, and connect's outcomes against a
// stand-in endpoint. Nothing here starts a process.
// ---------------------------------------------------------------------------

const savedEnv = { ...process.env };
let dirs: string[] = [];
let servers: net.Server[] = [];

beforeEach(() => {
  // Every run folder of these tests lives in a temporary folder of its own.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-shared-')));
  dirs.push(base);
  process.env['LOCALAPPDATA'] = base;
  process.env['XDG_RUNTIME_DIR'] = base;
  process.env['WAIRON_CONFIG_DIR'] = base;
});

afterEach(async () => {
  for (const s of servers) await new Promise((resolve) => s.close(() => resolve(null)));
  servers = [];
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

/** The key computed under an environment changed by `change` (restored afterwards). */
function keyUnder(change: (env: NodeJS.ProcessEnv) => void): string {
  const before = { ...process.env };
  change(process.env);
  try {
    return endpoint().key;
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
  }
}

describe('the endpoint key', () => {
  it('a relay and the shared process it starts compute the same key', () => {
    const relay = keyUnder((env) => { env['NODE_OPTIONS'] = '--enable-source-maps'; });
    // The shared process: the relay's environment plus what the starter adds.
    const shared = keyUnder((env) => {
      env['NODE_OPTIONS'] = '--enable-source-maps';
      env['WAIRON_SHARED_ATTEMPT'] = crypto.randomUUID();
      env['PKG_EXECPATH'] = '';
    });
    expect(shared).toBe(relay);
    // NODE_OPTIONS is the user's own, a heap limit in it included: another one is another environment.
    expect(keyUnder((env) => { env['NODE_OPTIONS'] = '--max-old-space-size=4096'; })).not.toBe(relay);
  });

  it('two sessions started from two editor windows of one host get the same key', () => {
    const window = (n: number) => (env: NodeJS.ProcessEnv): void => {
      env['WAIRON_PROJECT_DIR'] = `/work/project-${n}`;
      env['CLAUDE_CODE_SSE_PORT'] = String(50000 + n);
      env['CLAUDE_CODE_SESSION_ID'] = crypto.randomUUID();
      env['CLAUDE_CODE_ENTRYPOINT'] = 'claude-vscode';
      env['CLAUDE_PID'] = String(1000 + n);
      env['CLAUDE_PROJECT_DIR'] = `/work/project-${n}`;
      env['WORKSPACE_FOLDER_PATHS'] = `/work/project-${n}`;
      env['VSCODE_GIT_IPC_HANDLE'] = `\\\\.\\pipe\\vscode-git-${n}`;
      env['VSCODE_IPC_HOOK_CLI'] = `/tmp/vscode-ipc-${n}.sock`;
      env['VSCODE_GIT_ASKPASS_MAIN'] = `/askpass-${n}`;
      env['VSCODE_DEBUGPY_ADAPTER_ENDPOINTS'] = `/endpoints-${n}.txt`;
      env['VSCODE_JDWP_ADAPTER_ENDPOINTS'] = `/jdwp-${n}.txt`;
      env['COPILOT_DEBUG_NONCE'] = crypto.randomUUID();
      env[`EFC_${n}_123`] = '1';
      env['CHROME_CRASHPAD_PIPE_NAME'] = `\\\\.\\pipe\\crashpad_${n}`;
      env['GEMINI_CLI_IDE_SERVER_PORT'] = String(40000 + n);
      env['PWD'] = `/work/project-${n}`;
      env['OLDPWD'] = `/work/other-${n}`;
      env['SHLVL'] = String(n);
      env['_'] = `/usr/bin/node-${n}`;
      env['WT_SESSION'] = crypto.randomUUID();
    };
    expect(keyUnder(window(1))).toBe(keyUnder(window(2)));
  });

  it.runIf(process.platform === 'win32')('on Windows a name counts in any case, as the platform reads it', () => {
    expect(keyUnder((env) => { env['WAIRON_TEST_NAME'] = 'a'; })).toBe(keyUnder((env) => { env['Wairon_Test_Name'] = 'a'; }));
  });

  it('a variable the deny-list does not name splits sharing', () => {
    expect(keyUnder((env) => { env['WAIRON_TEST_SPLIT'] = 'a'; })).not.toBe(keyUnder((env) => { env['WAIRON_TEST_SPLIT'] = 'b'; }));
  });

  it('names the dropped variables, and forgetSessionVariables removes them and nothing else', () => {
    process.env['CLAUDE_CODE_SESSION_ID'] = 'one';
    process.env['NODE_OPTIONS'] = '--enable-source-maps';
    process.env['WAIRON_SHARED_ATTEMPT'] = 'attempt';
    const ep = endpoint();
    expect(ep.droppedVariables).toEqual(expect.arrayContaining(['CLAUDE_CODE_SESSION_ID', 'WAIRON_SHARED_ATTEMPT']));
    forgetSessionVariables(ep);
    expect(process.env['CLAUDE_CODE_SESSION_ID']).toBeUndefined();
    expect(process.env['WAIRON_SHARED_ATTEMPT']).toBeUndefined();
    expect(process.env['NODE_OPTIONS']).toBe('--enable-source-maps');
  });

  it('derives the address from the key, and makes the run folder', () => {
    const ep = endpoint();
    expect(ep.key).toMatch(/^[0-9a-f]{16}$/);
    expect(ep.address).toBe(process.platform === 'win32' ? `\\\\.\\pipe\\wairon-${ep.key}` : path.join(ep.runFolder, `${ep.key}.sock`));
    expect(fs.statSync(ep.runFolder).isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(ep.runFolder).mode & 0o777).toBe(0o700);
  });
});

describe('the mutual token proof', () => {
  const token = crypto.randomBytes(32).toString('hex');
  const relayProof = (endpointNonce: string, relayNonce: string): string =>
    crypto.createHmac('sha256', token).update(`wairon-shared-relay${endpointNonce}${relayNonce}`).digest('hex');

  it('the endpoint proves it knows the token over the relay nonce and a fresh nonce of its own', () => {
    const relayNonce = crypto.randomBytes(32).toString('hex');
    const challenge = answerChallenge(token, relayNonce);
    const expected = crypto.createHmac('sha256', token).update(`wairon-shared-server${relayNonce}${challenge.nonce}`).digest('hex');
    expect(challenge.proof).toBe(expected);
    expect(answerChallenge(token, relayNonce).nonce).not.toBe(challenge.nonce);
  });

  it('the relay proves it knows the token over both nonces', () => {
    const relayNonce = crypto.randomBytes(32).toString('hex');
    const { nonce } = answerChallenge(token, relayNonce);
    expect(checkProof(token, nonce, relayProof(nonce, relayNonce), relayNonce)).toBe(true);
    expect(checkProof('another token', nonce, relayProof(nonce, relayNonce), relayNonce)).toBe(false);
    expect(checkProof(token, nonce, relayProof(relayNonce, nonce), relayNonce)).toBe(false);
    expect(checkProof(token, nonce, 'short', relayNonce)).toBe(false);
  });

  it('refuses a reflection: the endpoint\'s own answer is never a relay\'s proof', () => {
    // A caller that sends the endpoint's nonce back as its own gets an answer it cannot use as a proof.
    const relayNonce = crypto.randomBytes(32).toString('hex');
    const first = answerChallenge(token, relayNonce);
    const reflected = answerChallenge(token, first.nonce);
    expect(checkProof(token, first.nonce, first.proof, relayNonce)).toBe(false);
    expect(checkProof(token, first.nonce, reflected.proof, relayNonce)).toBe(false);
  });
});

/** A stand-in endpoint listening on the endpoint's address; `answer` answers each frame it is sent. */
async function standIn(ep: SharedEndpoint, answer: (frame: Record<string, unknown>, frames: Record<string, unknown>[]) => unknown): Promise<Record<string, unknown>[]> {
  const frames: Record<string, unknown>[] = [];
  const server = net.createServer((socket) => {
    let buffered = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      let end: number;
      while ((end = buffered.indexOf('\n')) >= 0) {
        const frame = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>;
        buffered = buffered.slice(end + 1);
        frames.push(frame);
        const reply = answer(frame, frames);
        if (reply === undefined) continue;
        if (reply === null) { socket.destroy(); return; }
        socket.write(`${JSON.stringify(reply)}\n`);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(ep.address, () => resolve()));
  return frames;
}

const hello: SharedSessionHello = { binding: { root: process.cwd(), folder: process.cwd(), how: 'cwd' }, sessionId: 's-1', practices: [] };
const soon = (): number => Date.now() + 3000;

describe('shared_server_adapter.connect', () => {
  it('admits a session once both sides proved the token, and only then sends the hello', async () => {
    const ep = endpoint();
    const token = writeToken(ep);
    let endpointNonce = '';
    let relayNonce = '';
    const frames = await standIn(ep, (frame) => {
      if (frame['verb'] === 'challenge') {
        relayNonce = String(frame['nonce']);
        const c = answerChallenge(token, relayNonce);
        endpointNonce = c.nonce;
        return c;
      }
      const ok = checkProof(token, endpointNonce, String(frame['proof']), relayNonce);
      return { accepted: ok, announcement: 'project demo at /work', processId: 42, logFile: '/log' };
    });
    const result = await connect(ep, hello, false, soon());
    expect(result.outcome).toBe('admitted');
    expect(result.admission).toMatchObject({ accepted: true, processId: 42, announcement: 'project demo at /work' });
    expect(frames.map((f) => f['verb'])).toEqual(['challenge', 'openSession']);
    expect(frames[1]!['hello']).toEqual(hello);
    // The token itself never crosses.
    expect(JSON.stringify(frames)).not.toContain(token);
    result.connection?.destroy();
  });

  it('an endpoint that cannot prove the token is unproven, then an impostor, and is sent nothing but the nonce', async () => {
    const ep = endpoint();
    writeToken(ep);
    const frames = await standIn(ep, () => ({ proof: 'f'.repeat(64), nonce: 'a'.repeat(64) }));
    expect((await connect(ep, hello, false, soon())).outcome).toBe('unproven');
    expect((await connect(ep, hello, true, soon())).outcome).toBe('impostor');
    expect(frames.every((f) => f['verb'] === 'challenge')).toBe(true);
  });

  it('answers unreachable when nothing listens, when the token file is not there, and when the challenge is never answered', async () => {
    const ep = endpoint();
    expect((await connect(ep, hello, false, soon())).outcome).toBe('unreachable');
    const token = writeToken(ep);
    await standIn(ep, (frame) => answerChallenge(token, String(frame['nonce'])));
    clearEndpoint(ep, token);
    expect((await connect(ep, hello, false, soon())).outcome).toBe('unreachable');
  });

  it('a stalled endpoint is unreachable once the deadline passes', async () => {
    const ep = endpoint();
    writeToken(ep);
    await standIn(ep, () => undefined);
    const began = Date.now();
    expect((await connect(ep, hello, false, Date.now() + 400)).outcome).toBe('unreachable');
    expect(Date.now() - began).toBeLessThan(2500);
  });

  it('answers refused with the shared wairon\'s reason', async () => {
    const ep = endpoint();
    const token = writeToken(ep);
    await standIn(ep, (frame) => (frame['verb'] === 'challenge'
      ? answerChallenge(token, String(frame['nonce']))
      : { accepted: false, reason: 'no room', processId: 1, logFile: '/log' }));
    const result = await connect(ep, hello, false, soon());
    expect(result).toMatchObject({ outcome: 'refused', reason: 'no room' });
  });
});

describe('shared_server_adapter.start', () => {
  it('a live endpoint is used, never started again', async () => {
    const ep = endpoint();
    await standIn(ep, () => undefined);
    expect(await start(ep, 1000)).toBeNull();
    expect(fs.existsSync(path.join(ep.runFolder, `${ep.key}.lock`))).toBe(false);
  });

  it('a spent admission budget answers that the bound passed, starting nothing', async () => {
    const ep = endpoint();
    expect(await start(ep, 1000, 0)).toMatch(/did not come up within the bound/);
    expect(fs.existsSync(path.join(ep.runFolder, `${ep.key}.lock`))).toBe(false);
  });

  it('a lock another live relay holds is waited on, and the wait ends at the budget', async () => {
    const ep = endpoint();
    fs.writeFileSync(path.join(ep.runFolder, `${ep.key}.lock`), JSON.stringify({ pid: process.pid, attempt: 'theirs' }));
    const began = Date.now();
    expect(await start(ep, 500, 1200)).toMatch(/did not come up within the bound/);
    expect(Date.now() - began).toBeLessThan(4000);
    // A lock that is not this relay's own is left alone.
    expect(fs.existsSync(path.join(ep.runFolder, `${ep.key}.lock`))).toBe(true);
  });

  it('a waiter reads the holder\'s start failure at once', async () => {
    const ep = endpoint();
    fs.writeFileSync(path.join(ep.runFolder, `${ep.key}.lock`), JSON.stringify({ pid: process.pid, attempt: 'theirs' }));
    fs.writeFileSync(path.join(ep.runFolder, `${ep.key}.failed`), JSON.stringify({ attempt: 'theirs', reason: 'EACCES' }));
    expect(await start(ep, 500, 5000)).toMatch(/could not bind its endpoint \(EACCES\)/);
  });
});

describe('the framed transport', () => {
  it('a primed transport delivers the replayed initialization first and swallows only the duplicate initialize answer', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const initialize = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }));
    const initialized = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    const transport = new FramedTransport(input, output, { frames: [initialize, initialized], pending: Buffer.from('{"jsonrpc":"2.0","id":3,'), swallowAnswerTo: '0' });
    const seen: unknown[] = [];
    transport.onmessage = (m) => seen.push(m);
    await transport.start();
    input.write('"method":"tools/list"}\n');
    await new Promise((r) => setImmediate(r));
    expect(seen).toEqual([
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    ]);
    const written: string[] = [];
    output.on('data', (c: Buffer) => written.push(c.toString('utf8')));
    await transport.send({ jsonrpc: '2.0', id: 9, method: 'roots/list' });
    await transport.send({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 'x', capabilities: {}, serverInfo: { name: 'w', version: '1' } } });
    await transport.send({ jsonrpc: '2.0', id: 3, result: { tools: [] } });
    expect(written.join('')).toBe(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'roots/list' })}\n${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { tools: [] } })}\n`);
    let closed = 0;
    transport.onclose = () => { closed++; };
    input.end();
    await new Promise((r) => setImmediate(r));
    expect(closed).toBe(1);
  });
});
