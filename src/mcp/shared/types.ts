// ---------------------------------------------------------------------------
// The shared wairon's value types: what a relay, the shared server adapter,
// the session supervision and the hosting portal hand each other. Types only:
// this module is part of the relay's small bundle (dist/cli/relay.js), so it
// imports nothing at run time (every import here is a type).
// ---------------------------------------------------------------------------

import type * as net from 'net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { BuildStamp } from '../build.js';

/** shared_endpoint — where the shared wairon of one build and one environment listens for this user. */
export interface SharedEndpoint {
  /** The short endpoint key: a hash of the build stamp and the environment minus the deny-list. */
  key: string;
  /** \\.\pipe\wairon-<key> on Windows, <run folder>/<key>.sock on POSIX. */
  address: string;
  /** The per-user run folder: the start lock, the token file, the logs and the POSIX socket. */
  runFolder: string;
  /** The names the deny-list left out of the key. */
  droppedVariables: string[];
  /** The build stamp the key was computed from. */
  stamp: BuildStamp;
}

/** shared_session_hello — what a session tells the wairon that serves it before its first MCP message. */
export interface SharedSessionHello {
  /** The working folder the session's `wairon mcp serve` was started in, absolute. */
  launchFolder: string;
  /** WAIRON_PROJECT_DIR as the session's process saw it, when set. */
  projectDir?: string;
  /** The session's id, minted once when its `wairon mcp serve` starts. */
  sessionId: string;
  /** The practice entries the session picked so far; empty for a new session. */
  practices: string[];
}

/** shared_challenge — the shared wairon's half of the mutual proof. */
export interface SharedChallenge {
  /** HMAC-SHA256(token, "wairon-shared-server" ‖ relayNonce ‖ endpointNonce), hex. */
  proof: string;
  /** A fresh random nonce of the endpoint's, hex. */
  nonce: string;
}

/** shared_admission — the shared wairon's answer to a session's hello. */
export interface SharedAdmission {
  accepted: boolean;
  /** When accepted: the session's binding announcement. */
  announcement?: string;
  /** When refused: why, in one sentence. */
  reason?: string;
  /** The shared wairon's process id. */
  processId: number;
  /** The log file this start of the shared wairon writes. */
  logFile: string;
}

/** shared_connect_outcome — what came of reaching the shared endpoint with a session's hello. */
export type SharedConnectOutcome = 'admitted' | 'unreachable' | 'impostor' | 'refused' | 'unproven';

/** shared_connection — one admitted connection to the shared endpoint (an opaque socket). */
export type SharedConnection = net.Socket;

/** shared_connect_result — what reaching the shared endpoint with a hello answered. */
export interface SharedConnectResult {
  outcome: SharedConnectOutcome;
  admission: SharedAdmission | null;
  connection: SharedConnection | null;
  reason: string | null;
}

/** relay_journal — what a relay keeps of its session across connections. */
export interface RelayJournal {
  sessionId: string;
  /** The `session` entries of the last successful sdd_use_practices answer. */
  practices: string[];
  /** The session's initialize request as the client sent it; null before it was sent. */
  initializeRequest: Buffer | null;
  /** Whether the client has had the answer to its initialize. */
  initializeAnswered: boolean;
  /** The session's initialized notification as the client sent it; null before it was sent. */
  initializedNotification: Buffer | null;
  /** The ids (the JSON text of each) of the client's requests sent and not answered yet, the initialize excluded. */
  inFlight: string[];
  /** The bytes of a client frame read but not complete when the connection dropped; empty when none. */
  pendingClientBytes: Buffer;
}

/** relay_end_kind — why the frames over one admitted connection stopped. */
export type RelayEndKind = 'ended' | 'dropped';

/** relay_end — how the frames over one admitted connection stopped, with the journal as it stands then. */
export interface RelayEnd {
  kind: RelayEndKind;
  journal: RelayJournal;
}

/** relay_outcome — what the relay did with a session. */
export type RelayOutcome = 'relayed' | 'serve_here';

/** relay_result — what the relay answers its caller. */
export interface RelayResult {
  outcome: RelayOutcome;
  journal: RelayJournal;
  /** The build stamp the relay took of its dispatcher at its start; null when it could not be stamped. */
  buildStamp: BuildStamp | null;
}

/** socket_identity — which socket file a POSIX socket path holds now: its device and inode. */
export interface SocketIdentity {
  /** The device the socket file is on. */
  dev: number;
  /** The socket file's inode on that device. */
  ino: number;
}

/** What a session's server is built with (the mcp_server_options fields a session sets). */
export interface SessionServerOptions {
  /** The session's practice entries, so its practice store starts from them. */
  practices?: string[];
}

/** mcp_server_factory — how a session's server is built: a factory over createMcpServer closing over a build stamp. */
export type McpServerFactory = (options?: SessionServerOptions) => McpServer;
