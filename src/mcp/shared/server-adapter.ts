// ---------------------------------------------------------------------------
// shared_server_adapter — the mechanics of the one shared wairon per user,
// build and environment, for both of its ends, and none of its policy.
//
// Node's net module for the named pipe and the Unix socket, newline-delimited
// JSON-RPC frames as the MCP stdio transport writes them, node:crypto for the
// token, the nonces and the HMAC, process_adapter.startDetached to start the
// shared process detached, and the files adapter for the run folder's files.
// Part of the relay's small module set: it imports nothing of the MCP server,
// the core or the validator. Holds no state between calls: the journal is the
// caller's, and so is the rule that makes a binding of the client's roots.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as files from '../../io/files.js';
import * as processes from '../../io/process.js';
import { folderKey } from '../../utils/fs.js';
import { captureBuildStamp, type BuildStamp } from '../build.js';
import { BINDING_META } from './common.js';
import { FramedTransport, type McpTransport } from './transport.js';
import type {
  RelayEnd, RelayEndKind, RelayJournal, RootsFollower, SharedAdmission, SharedChallenge, SharedConnection,
  SharedConnectResult, SharedEndpoint, SharedSessionHello, SocketIdentity,
} from './types.js';

// -- The key ----------------------------------------------------------------

/**
 * The variables known to differ per session, left out of the key: an AI host's per-session ids,
 * ports and folders, an editor's per-window IPC handles and debug endpoints, a crash reporter's
 * per-process pipe, the shell's per-process bookkeeping, and the variables a starter adds for the
 * shared process. An unlisted variable can only split sharing, never mix environments.
 */
const SESSION_VARIABLES: ReadonlyArray<string | RegExp> = [
  // The project folder an install pins: the session's own value travels in its hello.
  'WAIRON_PROJECT_DIR',
  // AI hosts: Claude Code (wairon reads none of CLAUDE_CODE_*; CLAUDE_CONFIG_DIR stays in the key), Gemini CLI.
  /^CLAUDE_CODE_/, 'CLAUDE_PID', 'CLAUDE_EFFORT', /^GEMINI_CLI_IDE_/,
  // The session's folder, under the name its host gives it: Claude Code, Cursor.
  'CLAUDE_PROJECT_DIR', 'WORKSPACE_FOLDER_PATHS',
  'BRIDGE_SESSION_ID', 'CHILD_SESSION', 'CHILD_NOTES_DIR',
  // Editors: per-window IPC handles, askpass bridges and debug endpoints.
  /^VSCODE_.*IPC/, /^VSCODE_GIT_ASKPASS_/, 'VSCODE_DEBUGPY_ADAPTER_ENDPOINTS', 'VSCODE_JDWP_ADAPTER_ENDPOINTS',
  'VSCODE_PID', 'VSCODE_CWD', 'COPILOT_DEBUG_NONCE', /^EFC_/,
  // A crash reporter's per-process pipe, and a per-session interpreter hook.
  'CHROME_CRASHPAD_PIPE_NAME', 'PYTHONSTARTUP',
  // The shell's per-process bookkeeping and terminal sessions.
  'PWD', 'OLDPWD', 'SHLVL', '_', 'TERM_SESSION_ID', 'WT_SESSION', 'ITERM_SESSION_ID',
  // What a starter adds for the shared process (PKG_EXECPATH: a packaged starter keeps its child the CLI).
  'WAIRON_SHARED_ATTEMPT', 'PKG_EXECPATH',
];

/** Whether a variable is one the deny-list names (names compare case-insensitively on Windows, as the platform does). */
function isSessionVariable(name: string): boolean {
  const win = process.platform === 'win32';
  const spelled = win ? name.toUpperCase() : name;
  return SESSION_VARIABLES.some((entry) => (typeof entry === 'string' ? (win ? entry.toUpperCase() : entry) === spelled : entry.test(spelled)));
}

/** The key: a hash of the stamp and the environment minus the deny-list, and the names it dropped. */
function keyOf(stamp: BuildStamp, env: NodeJS.ProcessEnv): { key: string; dropped: string[] } {
  const dropped: string[] = [];
  const kept: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isSessionVariable(name)) dropped.push(name);
    // Windows reads a name in any case, and the shells spell them differently (Path, PATH).
    else kept.push([process.platform === 'win32' ? name.toUpperCase() : name, value]);
  }
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify({ path: stamp.path, size: stamp.size, mtimeMs: stamp.mtimeMs, source: stamp.source?.digest ?? null }));
  hash.update(JSON.stringify(kept));
  return { key: hash.digest('hex').slice(0, 16), dropped: dropped.sort() };
}

/** The per-user run folder: under %LOCALAPPDATA% on Windows; XDG_RUNTIME_DIR's wairon folder, else under the wairon home, on POSIX. */
function runFolderOf(env: NodeJS.ProcessEnv): string {
  if (process.platform === 'win32') return path.join(env['LOCALAPPDATA'] || path.join(os.homedir(), 'AppData', 'Local'), 'wairon', 'run');
  if (env['XDG_RUNTIME_DIR']) return path.join(env['XDG_RUNTIME_DIR'], 'wairon');
  return path.join(env['WAIRON_CONFIG_DIR'] || path.join(os.homedir(), '.wairon'), 'run');
}

/**
 * shared_server_adapter.endpoint — the endpoint of this build and environment, computed alike by
 * every relay and by the shared process.
 */
export function endpoint(): SharedEndpoint {
  // Step 1: the build half of the key: the dispatcher this process was started through, resolved.
  const dispatcher = process.argv[1] ?? process.execPath;
  const stamp = captureBuildStamp(dispatcher) ?? { path: path.resolve(dispatcher), mtimeMs: 0, size: 0 };
  // Step 2: the hash of the stamp and the environment minus the deny-list.
  const { key, dropped } = keyOf(stamp, process.env);
  // Step 3: the run folder and the address.
  const runFolder = runFolderOf(process.env);
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\wairon-${key}` : path.join(runFolder, `${key}.sock`);
  // Steps 4-5: the run folder made, and kept this user's own.
  try {
    files.ensureDir(runFolder);
    if (process.platform !== 'win32') files.chmod(runFolder, 0o700);
  } catch { /* an unusable run folder is refused by start and connect */ }
  // Step 6: the names the deny-list dropped, never their values.
  if (dropped.length > 0) process.stderr.write(`[wairon mcp] shared key ${key} leaves out ${dropped.join(', ')}\n`);
  // Step 7.
  return { key, address, runFolder, droppedVariables: dropped, stamp };
}

/** shared_server_adapter.forgetSessionVariables — remove every dropped name from this process's environment, so none reaches a thread or anything one starts. */
export function forgetSessionVariables(endpoint: SharedEndpoint): void {
  // Step 1.
  for (const name of endpoint.droppedVariables) delete process.env[name];
  // Step 2.
}

// -- The run folder's files ---------------------------------------------------

function lockFile(endpoint: SharedEndpoint): string { return path.join(endpoint.runFolder, `${endpoint.key}.lock`); }
function tokenFile(endpoint: SharedEndpoint): string { return path.join(endpoint.runFolder, `${endpoint.key}.token`); }
function failureFile(endpoint: SharedEndpoint): string { return path.join(endpoint.runFolder, `${endpoint.key}.failed`); }

/** A file's text, or null when it is absent or unreadable: never throws. */
function readOrNull(file: string): string | null {
  try { return files.readText(file); } catch { return null; }
}

/** Whether a file is there; a path that cannot be looked at counts as absent. */
function isPresent(file: string): boolean {
  try { return files.statOrNull(file) !== undefined; } catch { return false; }
}

/** Whether the run folder is this user's alone (POSIX: a folder owned by this user, mode 0700). */
function runFolderSafe(endpoint: SharedEndpoint): boolean {
  let s: files.FileStat;
  try { s = files.stat(endpoint.runFolder); } catch { return false; }
  if (!s.isDirectory()) return false;
  if (process.platform === 'win32') return true;
  const uid = typeof process.getuid === 'function' ? process.getuid() : s.uid;
  return s.uid === uid && (s.mode & 0o077) === 0;
}

function unsafeRunFolder(endpoint: SharedEndpoint): string {
  return `the run folder ${endpoint.runFolder} is not this user's alone (its owner or permissions let others in)`;
}

// -- Trying the endpoint --------------------------------------------------------

/** Try the endpoint once: false only when a connect fails with ENOENT or ECONNREFUSED (nothing listens). */
function tryEndpoint(address: string, boundMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    const settle = (live: boolean): void => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on('error', () => { /* closing */ });
      socket.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => settle(true), Math.max(1, boundMs));
    socket.once('connect', () => settle(true));
    socket.once('error', (e: NodeJS.ErrnoException) => settle(e.code !== 'ENOENT' && e.code !== 'ECONNREFUSED'));
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// -- start --------------------------------------------------------------------------

/** startBound: how long a start of the shared wairon may take to come up. WAIRON_SHARED_START_BOUND_MS sets it, at least 1 s. */
function startBoundMs(): number {
  const set = Number(process.env['WAIRON_SHARED_START_BOUND_MS']);
  return Number.isFinite(set) && set >= 1000 ? set : 15_000;
}

/** The margin past startBound after which a lock is judged abandoned. */
const ABANDON_MARGIN_MS = 5_000;
/** The pause between two tries of the endpoint, and before a round that follows a gone lock. */
const ROUND_PAUSE_MS = 100;

/** A start lock's record: the holder's process id and its start attempt id (both null in a lock just taken). */
interface LockRecord { pid: number | null; attempt: string | null }

/** The lock's record, or null when the lock file is gone. Never throws. */
function readLockRecord(endpoint: SharedEndpoint): LockRecord | null {
  const text = readOrNull(lockFile(endpoint));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; attempt?: unknown };
    return { pid: typeof parsed.pid === 'number' ? parsed.pid : null, attempt: typeof parsed.attempt === 'string' ? parsed.attempt : null };
  } catch {
    return { pid: null, attempt: null };
  }
}

/** How old the lock file is, or null when it is gone. Never throws. */
function lockAge(endpoint: SharedEndpoint): number | null {
  try {
    const s = files.statOrNull(lockFile(endpoint));
    return s ? Date.now() - s.mtimeMs : null;
  } catch {
    return null;
  }
}

/** Whether a process is alive (process.kill(pid, 0); EPERM: someone else's, alive). */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** The bind failure the start-failure file records for this attempt, or null (a file of another attempt is ignored). Never throws. */
function recordedFailure(endpoint: SharedEndpoint, attempt: string | null): string | null {
  if (attempt === null) return null;
  const text = readOrNull(failureFile(endpoint));
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { attempt?: unknown; reason?: unknown };
    return parsed.attempt === attempt ? `the shared wairon could not bind its endpoint (${String(parsed.reason)})` : null;
  } catch {
    return null;
  }
}

/** Take the start lock: the attempt id when this relay created the lock, null when it is taken; any other failure throws. */
function takeLock(endpoint: SharedEndpoint): string | null {
  let fd: files.Descriptor;
  try {
    fd = files.openNew(lockFile(endpoint));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  const attempt = crypto.randomUUID();
  try { files.writeDescriptor(fd, JSON.stringify({ pid: process.pid, attempt })); } finally { files.closeDescriptor(fd); }
  return attempt;
}

/**
 * Start this same build detached with the hidden `mcp shared` command: the handle, or why it could
 * not be started. No V8 flag is passed: --max-old-space-size would override the limit of every
 * project's thread at once, and without it each has Node's default limit for itself.
 */
async function startSharedProcess(endpoint: SharedEndpoint, attempt: string): Promise<processes.DetachedChild | string> {
  const packaged = typeof (process as { pkg?: unknown }).pkg !== 'undefined';
  const dispatcher = endpoint.stamp.path;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) env[name] = value;
  env['WAIRON_SHARED_ATTEMPT'] = attempt;
  if (packaged) env['PKG_EXECPATH'] = '';
  const command = packaged ? dispatcher : process.execPath;
  const args = packaged ? ['mcp', 'shared'] : [...(dispatcher.endsWith('.ts') ? process.execArgv : []), dispatcher, 'mcp', 'shared'];
  try {
    return await processes.startDetached(command, args, env, endpoint.runFolder);
  } catch (e) {
    return `the shared wairon could not be started (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** Why a start settled with nothing live by its deadline. */
function boundPassed(): string {
  return 'the shared wairon did not come up within the bound, so the endpoint is unreachable';
}

/** The holder's wait, on its own attempt and its own starter only, bounded by startBound from its start. Always settles. */
async function waitOnOwnStart(
  endpoint: SharedEndpoint, attempt: string, starter: processes.DetachedChild | string, handshakeMs: number, deadline: number,
): Promise<string | null> {
  const until = Math.min(deadline, Date.now() + startBoundMs());
  for (;;) {
    const left = until - Date.now();
    if (left <= 0) return boundPassed();
    if (await tryEndpoint(endpoint.address, Math.min(handshakeMs, left))) return null;
    const failure = recordedFailure(endpoint, attempt);
    if (failure !== null) return failure;
    const ended = typeof starter === 'string' ? starter : starter.exitCode !== null ? `the shared wairon it started ended (exit code ${starter.exitCode})` : null;
    if (ended !== null) {
      // A starter that lost the bind to another start ends while that one serves.
      const leftNow = until - Date.now();
      if (leftNow > 0 && await tryEndpoint(endpoint.address, Math.min(handshakeMs, leftNow))) return null;
      return ended;
    }
    await sleep(ROUND_PAUSE_MS);
  }
}

/** A waiter's wait on another relay's lock: settled (null or why), or undefined to go round again. */
async function waitOnOtherStart(endpoint: SharedEndpoint, first: LockRecord, handshakeMs: number, deadline: number): Promise<string | null | undefined> {
  let attempt = first.attempt;
  let pid = first.pid;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) return boundPassed();
    if (await tryEndpoint(endpoint.address, Math.min(handshakeMs, left))) return null;
    const record = readLockRecord(endpoint);
    if (record?.attempt) attempt = record.attempt;
    if (record?.pid) pid = record.pid;
    const failure = recordedFailure(endpoint, attempt);
    if (failure !== null) return failure;
    if (record === null) return undefined;
    if (pid !== null && !processAlive(pid)) return undefined;
    const age = lockAge(endpoint);
    if (age === null) return undefined;
    if (record.attempt === null && age > startBoundMs() + ABANDON_MARGIN_MS) return undefined;
    await sleep(ROUND_PAUSE_MS);
  }
}

/**
 * shared_server_adapter.start — bring up a shared wairon on the endpoint and wait for it, within one
 * start deadline (2 × startBound + 5 s, capped by budgetLeft). Answers null once the endpoint is
 * live, else why it did not come up. Never throws.
 */
export async function start(endpoint: SharedEndpoint, handshakeBound: number, budgetLeft?: number): Promise<string | null> {
  // Steps 1-2, 24: is the run folder this user's alone?
  if (!runFolderSafe(endpoint)) return unsafeRunFolder(endpoint);
  const bound = startBoundMs();
  const span = 2 * bound + ABANDON_MARGIN_MS;
  const deadline = Date.now() + (budgetLeft === undefined ? span : Math.min(span, budgetLeft));
  let owned: string | null = null;
  let answer: string | null | undefined;
  let pause = false;
  // Step 3: each round tries the endpoint, then takes the lock or waits on its holder.
  while (answer === undefined) {
    if (pause) await sleep(ROUND_PAUSE_MS);
    pause = false;
    const left = deadline - Date.now();
    if (left <= 0) { answer = boundPassed(); break; }
    // Steps 4-6: a shared wairon that is up is used, never started again.
    if (await tryEndpoint(endpoint.address, Math.min(handshakeBound, left))) { answer = null; break; }
    // Steps 7-8: only one relay starts the shared wairon.
    let attempt: string | null;
    try {
      attempt = takeLock(endpoint);
    } catch (e) {
      answer = `the start lock in ${endpoint.runFolder} could not be taken (${e instanceof Error ? e.message : String(e)})`;
      break;
    }
    if (attempt !== null) {
      // Steps 9, 16-18: the lock is this relay's: start the shared wairon and wait on its own attempt.
      owned = attempt;
      try { files.removeFileIfPresent(failureFile(endpoint)); } catch { /* a failure of another attempt is ignored anyway */ }
      const starter = await startSharedProcess(endpoint, attempt);
      answer = await waitOnOwnStart(endpoint, attempt, starter, handshakeBound, deadline);
      break;
    }
    // Steps 10-12: another relay holds it, or held it; a lock gone sends the relay round again.
    const record = readLockRecord(endpoint);
    const age = lockAge(endpoint);
    if (record === null || age === null) { pause = true; continue; }
    // Steps 13-15: an abandoned lock is removed, and the next round tries the endpoint first.
    if (age > bound + ABANDON_MARGIN_MS || (record.pid !== null && !processAlive(record.pid))) {
      try { files.removeFileIfPresent(lockFile(endpoint)); } catch { /* another relay removed it */ }
      pause = true;
      continue;
    }
    // Steps 18-19: wait on the holder's attempt; unsettled means go round again.
    answer = await waitOnOtherStart(endpoint, record, handshakeBound, deadline);
    if (answer === undefined) pause = true;
  }
  // Steps 20-22: release only this relay's own lock.
  if (owned !== null && readLockRecord(endpoint)?.attempt === owned) {
    try { files.removeFileIfPresent(lockFile(endpoint)); } catch { /* gone already */ }
  }
  // Step 23.
  return answer ?? null;
}

// -- connect --------------------------------------------------------------------

/** A connection being handshaken: its socket and the bytes read past the last whole line. */
interface Handshake { socket: net.Socket; buffered: Buffer; closed: boolean }

/** Connect to an address, waiting at most the bound for it to open; null when it did not. */
function openSocket(address: string, boundMs: number): Promise<net.Socket | null> {
  return new Promise((resolve) => {
    const socket = net.connect(address);
    const fail = (): void => { clearTimeout(timer); socket.removeAllListeners(); socket.on('error', () => {}); socket.destroy(); resolve(null); };
    const timer = setTimeout(fail, Math.max(1, boundMs));
    socket.once('error', fail);
    socket.once('connect', () => { clearTimeout(timer); socket.removeAllListeners(); resolve(socket); });
  });
}

/** Read one whole line, waiting at most the bound; null on a close, an error or a timeout. */
function readLine(hs: Handshake, boundMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    const take = (): boolean => {
      const end = hs.buffered.indexOf(10);
      if (end < 0) return false;
      const line = hs.buffered.toString('utf8', 0, end).replace(/\r$/, '');
      hs.buffered = hs.buffered.subarray(end + 1);
      finish(line);
      return true;
    };
    const onData = (chunk: Buffer): void => { hs.buffered = Buffer.concat([hs.buffered, chunk]); take(); };
    const onEnd = (): void => { hs.closed = true; finish(null); };
    const finish = (line: string | null): void => {
      clearTimeout(timer);
      hs.socket.off('data', onData);
      hs.socket.off('end', onEnd);
      hs.socket.off('close', onEnd);
      hs.socket.pause();
      resolve(line);
    };
    const timer = setTimeout(() => finish(null), Math.max(1, boundMs));
    if (take()) return;
    if (hs.closed) { finish(null); return; }
    hs.socket.on('data', onData);
    hs.socket.on('end', onEnd);
    hs.socket.on('close', onEnd);
    hs.socket.resume();
  });
}

/** A line read as a JSON object, or null for anything else. */
function objectOf(line: string | null): Record<string, unknown> | null {
  if (line === null) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function hmac(token: string, text: string): string {
  return crypto.createHmac('sha256', token).update(text, 'utf8').digest('hex');
}

/** Two proofs compared in constant time; one of another length is wrong. */
function sameProof(expected: string, given: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function closeSocket(socket: net.Socket): void {
  socket.removeAllListeners();
  socket.on('error', () => { /* closing */ });
  socket.destroy();
}

function notAdmitted(outcome: SharedConnectResult['outcome'], reason: string, socket: net.Socket | null, admission: SharedAdmission | null = null): SharedConnectResult {
  if (socket) closeSocket(socket);
  return { outcome, admission, connection: null, reason };
}

/**
 * shared_server_adapter.connect — reach the endpoint and have the session admitted, before any of
 * the session's frames is sent: the mutual proof first, then the hello. One deadline (a point in
 * time, epoch ms) bounds the connect, the challenge read and the admission read together.
 */
export async function connect(
  endpoint: SharedEndpoint, hello: SharedSessionHello, afterFailedProof: boolean, deadline: number,
): Promise<SharedConnectResult> {
  const left = (): number => Math.max(1, deadline - Date.now());
  // Steps 1-2, 20: a run folder that is not this user's alone is refused, nothing sent.
  if (!runFolderSafe(endpoint)) return notAdmitted('refused', unsafeRunFolder(endpoint), null);
  // Steps 3-4: connect, waiting at most until the deadline.
  const socket = await openSocket(endpoint.address, left());
  if (socket === null) return notAdmitted('unreachable', 'nothing accepted the connection within the bound', null);
  const hs: Handshake = { socket, buffered: Buffer.alloc(0), closed: false };
  socket.on('error', () => { hs.closed = true; });
  // Steps 5-6: the challenge verb, and the endpoint's answer.
  const relayNonce = crypto.randomBytes(32).toString('hex');
  socket.write(`${JSON.stringify({ verb: 'challenge', nonce: relayNonce })}\n`);
  const challenge = objectOf(await readLine(hs, left()));
  if (challenge === null || typeof challenge['proof'] !== 'string' || typeof challenge['nonce'] !== 'string') {
    return notAdmitted('unreachable', 'the connection closed before the challenge was answered', socket);
  }
  // Steps 7-8: the token file is looked for only after the answer.
  if (!isPresent(tokenFile(endpoint))) return notAdmitted('unreachable', 'the connection token file is not there', socket);
  // Step 9: read the connection token (gone since the look: unreachable as well).
  const token = readOrNull(tokenFile(endpoint))?.trim() ?? null;
  if (token === null) return notAdmitted('unreachable', 'the connection token file is not there', socket);
  const endpointNonce = challenge['nonce'];
  // Steps 10, 16-18: the endpoint's proof.
  if (!sameProof(hmac(token, `wairon-shared-server${relayNonce}${endpointNonce}`), challenge['proof'])) {
    return afterFailedProof
      ? notAdmitted('impostor', 'what listens on the endpoint failed the token proof again after a retry', socket)
      : notAdmitted('unproven', 'what listens on the endpoint failed the token proof', socket);
  }
  // Steps 11-12: this relay's proof with the hello (the openSession verb); the admission.
  const proof = hmac(token, `wairon-shared-relay${endpointNonce}${relayNonce}`);
  socket.write(`${JSON.stringify({ verb: 'openSession', proof, hello })}\n`);
  const admission = objectOf(await readLine(hs, left())) as SharedAdmission | null;
  if (admission === null || typeof admission.accepted !== 'boolean') {
    return notAdmitted('unreachable', 'the connection closed before the admission was read', socket);
  }
  // Steps 13, 15: refused, with the shared wairon's reason.
  if (!admission.accepted) return notAdmitted('refused', admission.reason ?? 'the shared wairon refused the session', socket, admission);
  // Step 14: admitted; bytes read past the admission go back to the connection.
  socket.removeAllListeners();
  if (hs.buffered.length > 0) socket.unshift(hs.buffered);
  return { outcome: 'admitted', admission, connection: socket, reason: null };
}

// -- The session's frames --------------------------------------------------------

/** A frame read as a JSON object, or null for anything else. */
function frameOf(line: Buffer): Record<string, unknown> | null {
  return objectOf(line.toString('utf8').replace(/\r$/, ''));
}

/** The JSON text of the journal's initialize id, or null when there is none. */
function initializeIdOf(journal: RelayJournal): string | null {
  if (journal.initializeRequest === null) return null;
  const frame = frameOf(journal.initializeRequest);
  return frame && frame['id'] !== undefined ? JSON.stringify(frame['id']) : null;
}

function copyJournal(journal: RelayJournal): RelayJournal {
  return { ...journal, practices: [...journal.practices], inFlight: [...journal.inFlight], roots: [...journal.roots] };
}

/** Note a client frame in the journal; answers the id of an sdd_use_practices call when it is one. */
function noteClientFrame(journal: RelayJournal, line: Buffer, frame: Record<string, unknown>): string | null {
  const method = frame['method'];
  if (method === 'initialize' && frame['id'] !== undefined) {
    journal.initializeRequest = Buffer.from(line);
    journal.initializeAnswered = false;
    return null;
  }
  if (method === 'notifications/initialized') {
    journal.initializedNotification = Buffer.from(line);
    return null;
  }
  if (method === 'notifications/cancelled') {
    // The protocol library never answers a cancelled request.
    const cancelled = JSON.stringify((frame['params'] as { requestId?: unknown } | undefined)?.requestId);
    journal.inFlight = journal.inFlight.filter((pending) => pending !== cancelled);
    return null;
  }
  if (typeof method !== 'string' || frame['id'] === undefined) return null;
  const id = JSON.stringify(frame['id']);
  journal.inFlight.push(id);
  const params = frame['params'] as { name?: unknown } | undefined;
  return method === 'tools/call' && params?.name === 'sdd_use_practices' ? id : null;
}

/**
 * The roots a client frame answers a roots/list request with, when it is such an answer (its request
 * is then no longer waited for); null for any other frame, an error answer included.
 */
function rootsAnsweredBy(frame: Record<string, unknown>, rootsAsked: Set<string>): string[] | null {
  if (frame['method'] !== undefined || frame['id'] === undefined || !rootsAsked.delete(JSON.stringify(frame['id']))) return null;
  const roots = (frame['result'] as { roots?: unknown } | undefined)?.roots;
  if (!Array.isArray(roots)) return null;
  const uris = roots.map((r) => (r as { uri?: unknown } | null)?.uri);
  return uris.every((u) => typeof u === 'string') ? uris as string[] : null;
}

/** Whether the client names the roots it named last, in the same order. */
function sameRoots(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((uri, i) => uri === b[i]);
}

/**
 * What the server gets instead of the client's roots: an answer whose list is empty and that carries
 * the binding they give, which the session on the project's thread takes without looking at a folder.
 * The list is there, since the protocol library refuses an answer without one.
 */
function bindingAnswer(id: unknown, journal: RelayJournal): Buffer {
  return Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result: { roots: [], _meta: { [BINDING_META]: journal.binding } } })}\n`, 'utf8');
}

/**
 * The session's practice entries in a successful sdd_use_practices answer (its `session` field), or
 * null when it holds none. The tool answers its report as JSON text, which a notice (a stale server's)
 * may precede or follow: the report runs from the first line that opens an object to the next that closes it.
 */
function sessionPracticesIn(answer: unknown): string[] | null {
  const result = answer as { isError?: unknown; content?: { type?: unknown; text?: unknown }[]; structuredContent?: unknown } | undefined;
  if (!result || result.isError === true) return null;
  const text = Array.isArray(result.content) ? result.content[0]?.text : undefined;
  const report = result.structuredContent ?? objectOf(typeof text === 'string' ? /^\{$[^]*?^\}$/m.exec(text)?.[0] ?? null : null);
  const session = (report as { session?: unknown } | null)?.session;
  return Array.isArray(session) && session.every((s) => typeof s === 'string') ? [...session as string[]] : null;
}

/** Note a server frame in the journal; answers whether it is held back (a replayed initialize's duplicate answer). */
function noteServerFrame(journal: RelayJournal, line: Buffer, practiceCalls: Set<string>, rootsAsked: Set<string>): boolean {
  const frame = frameOf(line);
  if (frame === null || frame['id'] === undefined) return false;
  const id = JSON.stringify(frame['id']);
  if (frame['method'] !== undefined) {
    if (frame['method'] === 'roots/list') rootsAsked.add(id);
    return false;
  }
  if (id === initializeIdOf(journal)) {
    if (journal.initializeAnswered) return true;
    journal.initializeAnswered = true;
    return false;
  }
  journal.inFlight = journal.inFlight.filter((pending) => pending !== id);
  if (practiceCalls.delete(id)) {
    const session = sessionPracticesIn(frame['result']);
    if (session !== null) journal.practices = session;
  }
  return false;
}

/** How long a relay whose client closed its end goes on carrying the answers it still waits for. */
const LAST_ANSWERS_MS = 10_000;

/**
 * shared_server_adapter.pump — carry whole frames between stdin and the admitted connection, keeping
 * the journal, until stdin closes and nothing of the client's is unanswered any more, or
 * LAST_ANSWERS_MS passed (ended: a client that closed its end may read on), the connection drops (dropped), or this relay lets go of
 * it with nothing of the client's unanswered: no frame went either way for parkAfter ms (parked), or
 * the client's roots bind the session to another project than the one it was bound to when this pump
 * began (moved). The client's answer to a roots/list request is read here: follow makes the binding
 * of other roots than the journal holds, and the server gets that binding instead of the roots. The
 * journal's pending client bytes were sent by replay already: they open the first frame read here.
 */
export function pump(connection: SharedConnection, journal: RelayJournal, parkAfter: number, follow: RootsFollower): Promise<RelayEnd> {
  return new Promise((resolve) => {
    // Step 1: whole frames only, each way, noting the journal.
    const j = copyJournal(journal);
    const openedFor = folderKey(j.binding.root);
    const stdin = process.stdin;
    const stdout = process.stdout;
    let clientBuf: Buffer = Buffer.from(j.pendingClientBytes);
    let clientSent = clientBuf.length;
    let serverBuf: Buffer = Buffer.alloc(0);
    const practiceCalls = new Set<string>();
    const rootsAsked = new Set<string>();
    let parkTimer: NodeJS.Timeout | null = null;
    let lastAnswersTimer: NodeJS.Timeout | null = null;
    let stdinEnded = false;
    let done = false;

    // Nothing of the client's is unanswered or half read: only then may this relay close the connection itself.
    const settled = (): boolean => j.inFlight.length === 0 && j.initializeAnswered && clientBuf.length === 0;
    // Each frame starts the park time over; what keeps a session awake when it runs out ends with a frame.
    const frameWent = (): void => {
      if (parkTimer) clearTimeout(parkTimer);
      if (stdinEnded) return;
      parkTimer = setTimeout(() => { if (settled()) finish('parked'); }, parkAfter);
    };
    const letGoWhenMoved = (): void => {
      if (!done && !stdinEnded && settled() && folderKey(j.binding.root) !== openedFor) finish('moved');
    };
    // Once the client closed its end: over as soon as it waits for no answer.
    const overWhenAnswered = (): void => {
      if (stdinEnded && j.inFlight.length === 0 && (j.initializeRequest === null || j.initializeAnswered)) finish('ended');
    };
    // A client frame as the server gets it: an answer with the client's roots becomes one with their binding.
    const clientFrame = (frame: Buffer): Buffer => {
      const rest = frame.subarray(clientSent);
      const line = frame.subarray(0, frame.length - 1);
      const read = frameOf(line);
      if (read === null) return rest;
      const practices = noteClientFrame(j, line, read);
      if (practices !== null) practiceCalls.add(practices);
      const roots = rootsAnsweredBy(read, rootsAsked);
      if (roots === null) return rest;
      if (!sameRoots(roots, j.roots)) {
        j.binding = follow(j.binding, roots);
        j.roots = roots;
      }
      // An answer whose first bytes the replay sent already goes on as the client wrote it.
      return clientSent > 0 ? rest : bindingAnswer(read['id'], j);
    };
    const onClient = (chunk: Buffer | string): void => {
      clientBuf = Buffer.concat([clientBuf, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
      for (let end = clientBuf.indexOf(10); end >= 0; end = clientBuf.indexOf(10)) {
        const frame = clientBuf.subarray(0, end + 1);
        if (!connection.write(clientFrame(frame))) {
          stdin.pause();
          connection.once('drain', () => { if (!done) stdin.resume(); });
        }
        clientSent = 0;
        clientBuf = clientBuf.subarray(end + 1);
        frameWent();
      }
      letGoWhenMoved();
    };
    const onServer = (chunk: Buffer): void => {
      serverBuf = Buffer.concat([serverBuf, chunk]);
      for (let end = serverBuf.indexOf(10); end >= 0; end = serverBuf.indexOf(10)) {
        const frame = serverBuf.subarray(0, end + 1);
        serverBuf = serverBuf.subarray(end + 1);
        frameWent();
        if (noteServerFrame(j, frame.subarray(0, end), practiceCalls, rootsAsked)) continue;
        if (!stdout.write(frame)) {
          connection.pause();
          stdout.once('drain', () => { if (!done) connection.resume(); });
        }
      }
      overWhenAnswered();
      letGoWhenMoved();
    };
    const finish = (kind: RelayEndKind): void => {
      if (done) return;
      done = true;
      if (parkTimer) clearTimeout(parkTimer);
      if (lastAnswersTimer) clearTimeout(lastAnswersTimer);
      stdin.off('data', onClient);
      stdin.off('end', onStdinEnd);
      connection.off('data', onServer);
      connection.off('close', onDrop);
      connection.off('end', onDrop);
      stdin.pause();
      j.pendingClientBytes = kind === 'dropped' ? Buffer.from(clientBuf) : Buffer.alloc(0);
      // Steps 2-3, 5-6: the session ended, or this relay lets go: close the connection, what was written on it first. A dropped one is gone already.
      if (kind === 'dropped') connection.destroy();
      else {
        connection.end(() => { if (kind !== 'ended') connection.destroy(); });
        connection.resume();
      }
      // Steps 4, 7, 8.
      resolve({ kind, journal: j });
    };
    const onStdinEnd = (): void => {
      stdinEnded = true;
      if (parkTimer) clearTimeout(parkTimer);
      lastAnswersTimer = setTimeout(() => finish('ended'), LAST_ANSWERS_MS);
      overWhenAnswered();
    };
    const onDrop = (): void => finish('dropped');
    connection.on('error', () => { /* a drop is told by its close */ });
    connection.on('data', onServer);
    connection.on('close', onDrop);
    connection.on('end', onDrop);
    stdin.on('data', onClient);
    stdin.on('end', onStdinEnd);
    frameWent();
    connection.resume();
    if (stdin.readableEnded) onStdinEnd();
    else stdin.resume();
  });
}

/**
 * shared_server_adapter.awaitClient — wait, holding no connection, for the client's next bytes (true,
 * left unread for the next pump) or the end of its session (false, at once when stdin ended already).
 */
export function awaitClient(): Promise<boolean> {
  const stdin = process.stdin;
  return new Promise((resolve) => {
    const settle = (more: boolean): void => {
      stdin.off('readable', onReadable);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      resolve(more);
    };
    const onReadable = (): void => {
      if (stdin.readableLength > 0) settle(true);
      // An empty readable is how an end shows first: reading nothing lets the stream say so.
      else stdin.read(0);
    };
    const onEnd = (): void => settle(false);
    if (stdin.readableLength > 0) { resolve(true); return; }
    if (stdin.readableEnded || stdin.destroyed) { resolve(false); return; }
    stdin.on('readable', onReadable);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
  });
}

/**
 * shared_server_adapter.replay — initialize a server taking the session over as the client believes
 * it stands. The server's answer to the replayed initialize is held back by the pump that follows
 * when the client already had one, and delivered when it had not.
 */
export async function replay(connection: SharedConnection, journal: RelayJournal): Promise<void> {
  // Steps 1, 8: a first connection sends nothing.
  if (journal.initializeRequest === null) return;
  // Step 2: the initialize, the initialized notification, then the pending client bytes.
  const parts: Buffer[] = [journal.initializeRequest, Buffer.from('\n')];
  if (journal.initializedNotification !== null) parts.push(journal.initializedNotification, Buffer.from('\n'));
  if (journal.pendingClientBytes.length > 0) parts.push(journal.pendingClientBytes);
  await new Promise<void>((resolve) => {
    if (connection.write(Buffer.concat(parts))) resolve();
    else connection.once('drain', () => resolve());
  });
  // Steps 3-7: held back (answered already) or delivered (not yet answered) by pump, every other frame in order.
}

/** shared_server_adapter.answerInFlight — answer each request in flight with an error to call again, and clear them. */
export function answerInFlight(journal: RelayJournal): RelayJournal {
  // Step 1: the initialize is never among them: it is replayed.
  for (const id of journal.inFlight) {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: JSON.parse(id) as unknown,
      error: { code: -32000, message: 'The shared wairon stopped while this call ran. If the call changes something, look first whether that was done; then call it again.' },
    })}\n`);
  }
  // Step 2.
  return { ...copyJournal(journal), inFlight: [] };
}

/**
 * shared_server_adapter.resumeHere — the transport a session goes on in this process after losing the
 * shared wairon: this process's stdio, primed with the journal's initialization and pending bytes.
 */
export function resumeHere(journal: RelayJournal): McpTransport {
  // Step 1.
  const frames = [journal.initializeRequest, journal.initializedNotification].filter((f): f is Buffer => f !== null);
  const transport = new FramedTransport(process.stdin, process.stdout, {
    frames,
    pending: journal.pendingClientBytes,
    swallowAnswerTo: journal.initializeAnswered ? initializeIdOf(journal) : null,
  });
  // Step 2.
  return transport;
}

// -- The shared process's own files ----------------------------------------------

/** The most a log file of one start holds before it is cut. */
const LOG_CAP_BYTES = 10 * 1024 * 1024;

/** shared_server_adapter.redirectLog — send this process's stderr to a new log file of this start; answers its path. */
export function redirectLog(endpoint: SharedEndpoint): string {
  // Steps 1-2: all but the newest three earlier logs removed.
  let earlier: string[];
  try { earlier = files.list(endpoint.runFolder).filter((n) => n.startsWith(`${endpoint.key}-`) && n.endsWith('.log')).sort(); } catch { earlier = []; }
  for (const name of earlier.slice(0, Math.max(0, earlier.length - 3))) {
    try { files.removeFileIfPresent(path.join(endpoint.runFolder, name)); } catch { /* still open elsewhere */ }
  }
  // Step 3: a new log, named by the key and the start time.
  const file = path.join(endpoint.runFolder, `${endpoint.key}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const stream = files.openWriteStream(file);
  stream.on('error', () => { /* a log that cannot be written loses its lines, never the process */ });
  // Step 4: every line stamped with the time, until the cap.
  let written = 0;
  let partial = '';
  let cut = false;
  const write = (text: string): void => {
    if (cut) return;
    const lines = (partial + text).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      const stamped = `${new Date().toISOString()} ${line}\n`;
      if (written + stamped.length > LOG_CAP_BYTES) {
        stream.write(`${new Date().toISOString()} [wairon mcp] the log reached 10 MB and was cut here\n`);
        cut = true;
        return;
      }
      written += stamped.length;
      stream.write(stamped);
    }
  };
  process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, callback?: unknown): boolean => {
    write(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const done = typeof encoding === 'function' ? encoding : callback;
    if (typeof done === 'function') (done as () => void)();
    return true;
  }) as typeof process.stderr.write;
  // Step 5.
  return file;
}

/** shared_server_adapter.writeToken — draw a fresh connection token and write it, readable by this user only. */
export function writeToken(endpoint: SharedEndpoint): string {
  // Step 1.
  const token = crypto.randomBytes(32).toString('hex');
  // Step 2: replacing any earlier one.
  files.writeText(tokenFile(endpoint), token, { mode: 0o600 });
  if (process.platform !== 'win32') files.chmod(tokenFile(endpoint), 0o600);
  // Step 3.
  return token;
}

/** shared_server_adapter.clearEndpoint — remove this process's token file, only while it still holds its token. */
export function clearEndpoint(endpoint: SharedEndpoint, token: string): void {
  // Steps 1-3.
  if (readOrNull(tokenFile(endpoint))?.trim() === token) {
    try { files.removeFileIfPresent(tokenFile(endpoint)); } catch { /* gone already */ }
  }
  // Step 4: the socket goes with the closing of this process's own server.
}

/** shared_server_adapter.readToken — the connection token the endpoint's token file holds now, trimmed; null when none. */
export function readToken(endpoint: SharedEndpoint): string | null {
  // Step 1: a missing or unreadable file answers none.
  const text = readOrNull(tokenFile(endpoint));
  // Step 2.
  return text === null ? null : text.trim();
}

/** shared_server_adapter.socketIdentity — the device and inode the POSIX socket path holds now; null on Windows or when missing. */
export function socketIdentity(endpoint: SharedEndpoint): SocketIdentity | null {
  // Steps 1-2: a named pipe leaves no file.
  if (process.platform === 'win32') return null;
  // Step 3: a missing path answers none.
  let s: files.FileStat;
  try { s = files.stat(endpoint.address); } catch { return null; }
  // Step 4.
  return { dev: s.dev, ino: s.ino };
}

/**
 * shared_server_adapter.clearStaleSocket — before the bind, unlink the POSIX socket path only when a
 * connect to it answers ECONNREFUSED (a crashed shared wairon's leftover). Never throws.
 */
export async function clearStaleSocket(endpoint: SharedEndpoint): Promise<void> {
  // Steps 1-2: a named pipe leaves no file to clear.
  if (process.platform === 'win32') return;
  // Steps 3-4, 9: a path that is not there is left as it is.
  if (!isThere(endpoint.address)) return;
  // Steps 5-6, 9: only a refused connect marks a leftover; anything else is left alone.
  if (!(await refusesConnect(endpoint.address))) return;
  // Steps 7-8: a failed unlink is ignored, so the bind reports why it failed.
  try { files.removeFileIfPresent(endpoint.address); } catch { /* the bind then says why */ }
}

/** Whether a path exists; one that cannot be looked at counts as absent. */
function isThere(file: string): boolean {
  try { return files.exists(file); } catch { return false; }
}

/** Connect to a socket path and close the probe at once: whether the connect answered ECONNREFUSED. */
function refusesConnect(address: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = net.connect(address);
    probe.once('connect', () => { probe.destroy(); resolve(false); });
    probe.once('error', (e: NodeJS.ErrnoException) => { probe.destroy(); resolve(e.code === 'ECONNREFUSED'); });
  });
}

/** shared_server_adapter.recordStartFailure — write why this shared wairon could not bind, under its start attempt. */
export function recordStartFailure(endpoint: SharedEndpoint, reason: string, attempt: string): void {
  // Step 1.
  try {
    files.writeText(failureFile(endpoint), JSON.stringify({ attempt, reason: reason.split(/\r?\n/)[0] }), { mode: 0o600 });
  } catch { /* the waiting relays then wait out their bound */ }
  // Step 2.
}

/** shared_server_adapter.answerChallenge — a fresh nonce of the endpoint's and its proof over both nonces. */
export function answerChallenge(token: string, nonce: string): SharedChallenge {
  // Step 1: the label and the endpoint's own nonce keep it from ever being a relay's proof.
  const endpointNonce = crypto.randomBytes(32).toString('hex');
  const proof = hmac(token, `wairon-shared-server${nonce}${endpointNonce}`);
  // Step 2.
  return { proof, nonce: endpointNonce };
}

/** shared_server_adapter.checkProof — whether a relay's proof is right over this connection's two nonces, in constant time. */
export function checkProof(token: string, nonce: string, proof: string, relayNonce: string): boolean {
  // Steps 1-2.
  return sameProof(hmac(token, `wairon-shared-relay${nonce}${relayNonce}`), proof);
}
