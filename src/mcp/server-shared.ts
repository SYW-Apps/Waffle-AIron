// Helpers the MCP server's modules share: the tool-result builders, the call
// metadata type, the resource mime type and the session identity. No spec names
// this file; it holds what src/mcp/server.ts, orchestrator.ts and
// hosting-portal.ts all use, so none of them has to import another's code.
import * as crypto from 'crypto';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { computeApprovalId } from './adapters/validator.js';
import { getRequestSessionId } from '../utils/fs.js';

export const SKILL_RESOURCE_MIME = 'text/markdown';

/** What the SDK hands a tool handler beside its arguments: the cancel signal, the call's metadata and the way to notify the client. */
export interface ToolExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>;
}

/** The id of this server process's session: made once, sent with every agent review and lock so a review shows which session recorded it. */
export const SERVER_SESSION_ID = crypto.randomUUID();

/**
 * The id of the session a call runs in: the session's own, from its scope (minted by its
 * `wairon mcp serve` and kept across a restart of the shared wairon), else this process's
 * (a server no session opened: the hosted per-request server, an in-process test).
 */
export function currentSessionId(): string {
  return getRequestSessionId() ?? SERVER_SESSION_ID;
}

/**
 * A result carrying both channels: the sentence, and the same outcome as data. `message` is what the
 * sentence tells the agent to know or do next and the data has no field for: a client can hand its agent
 * the data alone, so it travels there too.
 */
export function structured(content: string, data: object, message?: string): CallToolResult {
  return { content: [{ type: 'text', text: content }], structuredContent: { ...data, ...(message ? { message } : {}) } };
}

/**
 * THE one rendering of a tool refusal: a single `Error: ` prefix, whatever the
 * handler caught. `String(e)` of an Error already reads "Error: …", and a
 * refusal wrapped by a layer below may carry its own, so every leading
 * "Error:" is folded into the one this adds — here, once, rather than tool by
 * tool, which is how the doubled prefix survived a fix on the create tools.
 */
export function errText(message: string): CallToolResult {
  return { content: [{ type: 'text', text: `Error: ${withoutErrorPrefixes(message)}` }], isError: true };
}

/** The message with every leading "Error:" (and the whitespace around each) taken off. */
export function withoutErrorPrefixes(message: string): string {
  let rest = message;
  for (;;) {
    const trimmed = rest.trimStart();
    if (!trimmed.startsWith('Error:')) return rest;
    rest = trimmed.slice('Error:'.length).trimStart();
  }
}

/**
 * A thrown refusal answered as its own sentence. The authoring seam's refusals
 * (a missing parent, a status a restatement would lower, an unresolved label)
 * are written to be read as they stand, so they are not wrapped a second time
 * in the error's own "Error:" prefix.
 */
export function errMessage(e: unknown): CallToolResult {
  return errText(e instanceof Error ? e.message : String(e));
}

/** The identity of the design as it stands, spelled as the review and the lock compare it (`<algorithm>:<digest>`). */
export function currentApprovalId(): string {
  const id = computeApprovalId();
  return `${id.algorithm}:${id.digest}`;
}
