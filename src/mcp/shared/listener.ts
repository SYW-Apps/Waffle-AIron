// ---------------------------------------------------------------------------
// shared_endpoint_portal — the shared wairon's front door: the handlers its
// supervisor's listener runs on each connection's first two frames.
// The first frame is the relay's challenge, the second its proof with the
// session's hello; the connection keeps both nonces in between, and a frame out
// of this order closes the connection unanswered. Once an accepted admission is
// written, the connection carries the session's frames to and from the thread of
// its project.
// ---------------------------------------------------------------------------

import type * as net from 'net';
import type { SessionBinding } from './session-binding.js';
import type { SharedAdmission, SharedChallenge, SharedConnection, SharedSessionHello } from './types.js';

/** The shared wairon supervisor's verbs this Portal hands each connection to. */
export interface SessionAdmission {
  prove(nonce: string): SharedChallenge;
  admit(proof: string, endpointNonce: string, hello: SharedSessionHello, connection: SharedConnection, relayNonce: string): Promise<SharedAdmission>;
}

/** How long a connection may stay silent before its handshake is given up. */
const HANDSHAKE_IDLE_MS = 30_000;

/** A binding as the relay sends it, or null when the value is none. */
function bindingOf(value: unknown): SessionBinding | null {
  if (value === null || typeof value !== 'object') return null;
  const { root, folder, how } = value as Record<string, unknown>;
  if (typeof root !== 'string' || root === '' || typeof folder !== 'string' || typeof how !== 'string') return null;
  return { root, folder, how };
}

/** A hello as the relay sends it, or null when the value is none. */
function helloOf(value: unknown): SharedSessionHello | null {
  if (value === null || typeof value !== 'object') return null;
  const h = value as Record<string, unknown>;
  const binding = bindingOf(h['binding']);
  if (binding === null || typeof h['sessionId'] !== 'string' || h['sessionId'] === '') return null;
  const practices = Array.isArray(h['practices']) && h['practices'].every((p) => typeof p === 'string') ? h['practices'] as string[] : null;
  if (practices === null) return null;
  return { binding, sessionId: h['sessionId'], practices };
}

/** One connection to the shared endpoint, before and during its handshake. */
class EndpointConnection {
  private relayNonce: string | null = null;
  private endpointNonce: string | null = null;

  constructor(private readonly socket: net.Socket, private readonly supervisor: SessionAdmission) {}

  /** shared_endpoint_portal.challenge — the relay's nonce, answered with the endpoint's proof and nonce. */
  challenge(nonce: string): SharedChallenge {
    // Step 1: the first frame is the relay's nonce (read by the caller).
    // Step 2: the supervisor proves the token over it.
    const challenge = this.supervisor.prove(nonce);
    // Step 3: both nonces kept on the connection.
    this.relayNonce = nonce;
    this.endpointNonce = challenge.nonce;
    return challenge;
  }

  /** shared_endpoint_portal.openSession — the relay's proof with the hello, admitted (or refused) by the supervisor. */
  async openSession(proof: string, hello: SharedSessionHello): Promise<SharedAdmission> {
    // Step 1: the second frame is the proof and the hello (read by the caller).
    // Step 2: the supervisor admits it, writing an accepted admission itself before the session is connected.
    // Steps 2, 4: an admission that fails (the shared wairon was told to end) fails this call, and the router closes the connection unanswered.
    const admission = await this.supervisor.admit(proof, this.endpointNonce ?? '', hello, this.socket, this.relayNonce ?? '');
    // Step 3: a refused connection is closed after the answer.
    if (!admission.accepted) this.socket.end(`${JSON.stringify(admission)}\n`);
    return admission;
  }
}

/**
 * The listener's handler for one connection (the Portal's router): read the challenge, then the
 * proof and the hello, each as one newline-delimited frame; anything else closes it unanswered.
 */
export function handleConnection(socket: net.Socket, supervisor: SessionAdmission): void {
  const connection = new EndpointConnection(socket, supervisor);
  let buffered: Buffer = Buffer.alloc(0);
  let stage: 'challenge' | 'openSession' | 'admitted' = 'challenge';
  const drop = (): void => { socket.removeAllListeners('data'); socket.destroy(); };
  socket.on('error', () => { /* a relay that went away */ });
  socket.setTimeout(HANDSHAKE_IDLE_MS, () => { if (stage !== 'admitted') drop(); });
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf(10);
    if (end < 0) return;
    const line = buffered.toString('utf8', 0, end).replace(/\r$/, '');
    buffered = buffered.subarray(end + 1);
    let frame: Record<string, unknown> | null = null;
    try { frame = JSON.parse(line) as Record<string, unknown>; } catch { frame = null; }
    if (frame === null || typeof frame !== 'object' || frame['verb'] !== stage) { drop(); return; }
    if (stage === 'challenge') {
      if (typeof frame['nonce'] !== 'string' || frame['nonce'] === '') { drop(); return; }
      let answer: SharedChallenge;
      try { answer = connection.challenge(frame['nonce']); } catch { drop(); return; }
      stage = 'openSession';
      socket.write(`${JSON.stringify(answer)}\n`);
      if (buffered.indexOf(10) >= 0) onData(Buffer.alloc(0));
      return;
    }
    const hello = helloOf(frame['hello']);
    if (typeof frame['proof'] !== 'string' || hello === null) { drop(); return; }
    stage = 'admitted';
    socket.off('data', onData);
    socket.setTimeout(0);
    socket.pause();
    if (buffered.length > 0) socket.unshift(buffered);
    void connection.openSession(frame['proof'], hello).catch(() => drop());
  };
  socket.on('data', onData);
}
