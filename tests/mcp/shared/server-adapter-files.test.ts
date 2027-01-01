import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  clearStaleSocket, endpoint, readToken, socketIdentity, writeToken,
} from '../../../src/mcp/shared/server-adapter.js';

// ---------------------------------------------------------------------------
// shared_server_adapter's run-folder verbs the shared wairon's supervisor calls:
// readToken (the token file's content, or none), socketIdentity (the device and
// inode a POSIX socket path holds, none on Windows) and clearStaleSocket (only
// a refused socket path is unlinked before the bind). Nothing starts a process.
// ---------------------------------------------------------------------------

const posix = process.platform !== 'win32';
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

/** A listener on a path, closed after the test. */
async function listenOn(address: string): Promise<net.Server> {
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end(); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(address, () => resolve()));
  return server;
}

/** Whether a connect to the path is accepted. */
function accepts(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(address);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', () => { probe.destroy(); resolve(false); });
  });
}

const tokenPath = (ep: ReturnType<typeof endpoint>): string => path.join(ep.runFolder, `${ep.key}.token`);

describe('shared_server_adapter.readToken', () => {
  it('answers none when the token file is not there', () => {
    expect(readToken(endpoint())).toBeNull();
  });

  it('answers the token writeToken wrote', () => {
    const ep = endpoint();
    const token = writeToken(ep);
    expect(readToken(ep)).toBe(token);
  });

  it('answers the file content trimmed', () => {
    const ep = endpoint();
    fs.writeFileSync(tokenPath(ep), '  abc123\r\n');
    expect(readToken(ep)).toBe('abc123');
  });

  it('answers none when the token path cannot be read as a file', () => {
    const ep = endpoint();
    fs.mkdirSync(tokenPath(ep));
    expect(readToken(ep)).toBeNull();
  });
});

describe('shared_server_adapter.writeToken', () => {
  it.skipIf(!posix)('creates the token file readable by this user only, and resets an earlier file to that', () => {
    const ep = endpoint();
    fs.writeFileSync(tokenPath(ep), 'old', { mode: 0o644 });
    fs.chmodSync(tokenPath(ep), 0o644);
    writeToken(ep);
    expect(fs.statSync(tokenPath(ep)).mode & 0o777).toBe(0o600);
  });
});

describe('shared_server_adapter.socketIdentity', () => {
  it.skipIf(posix)('answers none on Windows, where a named pipe leaves no file', async () => {
    const ep = endpoint();
    await listenOn(ep.address);
    expect(socketIdentity(ep)).toBeNull();
  });

  it.skipIf(!posix)('answers none when the socket path is missing', () => {
    expect(socketIdentity(endpoint())).toBeNull();
  });

  it.skipIf(!posix)('answers the device and inode of the socket the path holds', async () => {
    const ep = endpoint();
    await listenOn(ep.address);
    const s = fs.statSync(ep.address);
    expect(socketIdentity(ep)).toEqual({ dev: s.dev, ino: s.ino });
  });
});

describe('shared_server_adapter.clearStaleSocket', () => {
  it('leaves a path a listener accepts on alone', async () => {
    const ep = endpoint();
    await listenOn(ep.address);
    await clearStaleSocket(ep);
    expect(await accepts(ep.address)).toBe(true);
  });

  it('does nothing when the socket path is not there', async () => {
    const ep = endpoint();
    await expect(clearStaleSocket(ep)).resolves.toBeUndefined();
    if (posix) expect(fs.existsSync(ep.address)).toBe(false);
  });

  it.skipIf(!posix)('unlinks a socket path whose connect is refused (a crashed shared wairon\'s leftover)', async () => {
    const ep = endpoint();
    // A socket file nothing listens on: a hard link to a listener's socket outlives the listener's close.
    const elsewhere = path.join(ep.runFolder, 'elsewhere.sock');
    const server = await listenOn(elsewhere);
    fs.linkSync(elsewhere, ep.address);
    servers = servers.filter((s) => s !== server);
    await new Promise((resolve) => server.close(() => resolve(null)));
    expect(fs.existsSync(ep.address)).toBe(true);
    await clearStaleSocket(ep);
    expect(fs.existsSync(ep.address)).toBe(false);
  });
});
