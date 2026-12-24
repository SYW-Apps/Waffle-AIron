import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { of, checkRequest, ValidationPageRefusal, type FindingPageRequest } from '../../src/mcp/validation-page.js';
import type { ValidationIssue } from '../../src/core/validation.js';

// validation_page.of: the pure paging of sdd_validate_tree's findings.

const verdict = { validatorVersion: '7.0.0', valid: false, hint: 'Run hint.' };

function issue(severity: ValidationIssue['severity'], code: string, specId: string, n = 0): ValidationIssue {
  return { severity, code, specId, message: `${code} on ${specId} #${n}` };
}

/** 3 errors (E1 x2, E2), 40 warnings (W1), 5 notices (N1), interleaved in the run. */
function run(): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (let i = 0; i < 40; i++) out.push(issue('warning', 'W1', `s${i % 4}`, i));
  out.push(issue('notice', 'N1', 'a'));
  out.push(issue('error', 'E1', 'a', 1), issue('error', 'E1', 'b', 2), issue('error', 'E2', 'a', 3));
  for (let i = 0; i < 4; i++) out.push(issue('notice', 'N1', `n${i}`, i));
  return out;
}

const refusal = (fn: () => unknown): ValidationPageRefusal => {
  try { fn(); } catch (e) { if (e instanceof ValidationPageRefusal) return e; throw e; }
  throw new Error('expected a refusal');
};

describe('validation_page.of', () => {
  it('counts the whole run and orders errors, warnings, notices on the first page', () => {
    const p = of(verdict, run(), {});
    expect(p.totals).toEqual({ errors: 3, warnings: 40, notices: 5 });
    expect(p.byCode.map((c) => [c.code, c.severity, c.count])).toEqual([
      ['W1', 'warning', 40], ['N1', 'notice', 5], ['E1', 'error', 2], ['E2', 'error', 1],
    ]);
    expect(p.valid).toBe(false);
    expect(p.errors.map((f) => f.code)).toEqual(['E1', 'E1', 'E2']);
    expect(p.warnings).toHaveLength(22);
    expect(p.notices).toHaveLength(0);
    expect(p.page).toMatchObject({ matched: 48, offset: 0, returned: 25 });
    expect(p.page.nextCursor).toBeTruthy();
    expect(p.hint).toMatch(/^Run hint\. Showing findings 1-25 of 48/);
  });

  it('walks every page with the cursor and meets each finding once, in order', () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const p = of(verdict, run(), { limit: 10, cursor });
      seen.push(...[...p.errors, ...p.warnings, ...p.notices].map((f) => f.message));
      cursor = p.page.nextCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(5);
    expect(seen).toHaveLength(48);
    expect(new Set(seen).size).toBe(48);
    expect(seen.slice(0, 3)).toEqual(['E1 on a #1', 'E1 on b #2', 'E2 on a #3']);
  });

  it('filters by codes, severity and spec; totals stay whole-run', () => {
    expect(of(verdict, run(), { codes: ['E1', 'E2'] }).page.matched).toBe(3);
    expect(of(verdict, run(), { severity: 'notice' }).notices).toHaveLength(5);
    const bySpec = of(verdict, run(), { spec: 'a' });
    expect(bySpec.page.matched).toBe(3);
    expect(bySpec.totals).toEqual({ errors: 3, warnings: 40, notices: 5 });
    expect(of(verdict, run(), { codes: ['NOPE'] }).hint).toMatch(/No finding matches/);
  });

  it('all returns every matching finding and no cursor', () => {
    const p = of(verdict, run(), { all: true });
    expect(p.page).toEqual({ matched: 48, offset: 0, returned: 48 });
    expect(p.warnings).toHaveLength(40);
    expect(of(verdict, run(), { all: true, severity: 'error' }).errors).toHaveLength(3);
  });

  it('refuses all beside limit or cursor, and a limit out of range', () => {
    expect(refusal(() => of(verdict, run(), { all: true, limit: 5 })).reason).toBe('bad-request');
    expect(refusal(() => of(verdict, run(), { all: true, cursor: 'x' })).reason).toBe('bad-request');
    expect(refusal(() => of(verdict, run(), { limit: 0 })).reason).toBe('bad-request');
    expect(refusal(() => of(verdict, run(), { limit: 501 })).reason).toBe('bad-request');
    expect(() => of(verdict, run(), { limit: 500 })).not.toThrow();
  });

  it('refuses a cursor that does not decode', () => {
    expect(refusal(() => of(verdict, run(), { cursor: '!!not-base64-json' })).reason).toBe('bad-cursor');
  });

  it('refuses a cursor made for other filters (cursor-mismatch) and says to ask again', () => {
    const first = of(verdict, run(), { limit: 5, severity: 'warning' });
    const r = refusal(() => of(verdict, run(), { limit: 5, severity: 'notice', cursor: first.page.nextCursor }));
    expect(r.reason).toBe('cursor-mismatch');
    expect(r.message).toMatch(/without a cursor/);
  });

  it('refuses a cursor once the matched findings changed (findings-changed)', () => {
    const request: FindingPageRequest = { limit: 5 };
    const first = of(verdict, run(), request);
    const moved = run();
    moved.push(issue('warning', 'W1', 'late', 99));
    const r = refusal(() => of(verdict, moved, { ...request, cursor: first.page.nextCursor }));
    expect(r.reason).toBe('findings-changed');
    expect(r.message).toMatch(/without a cursor/);
    // The same run still accepts it.
    expect(of(verdict, run(), { ...request, cursor: first.page.nextCursor }).page.offset).toBe(5);
  });

  it('refuses a cursor whose offset points past the matched findings (findings-changed)', () => {
    const first = of(verdict, run(), { limit: 5 });
    const decoded = JSON.parse(Buffer.from(first.page.nextCursor!, 'base64url').toString('utf8'));
    for (const o of [48, 1000]) {
      const forged = Buffer.from(JSON.stringify({ ...decoded, o }), 'utf8').toString('base64url');
      const r = refusal(() => of(verdict, run(), { limit: 5, cursor: forged }));
      expect(r.reason).toBe('findings-changed');
      expect(r.message).toMatch(/without a cursor/);
    }
    const last = Buffer.from(JSON.stringify({ ...decoded, o: 47 }), 'utf8').toString('base64url');
    expect(of(verdict, run(), { limit: 5, cursor: last }).page).toMatchObject({ offset: 47, returned: 1 });
  });

  it('checkRequest refuses the request shape on its own, before any run', () => {
    expect(refusal(() => checkRequest({ all: true, limit: 5 })).reason).toBe('bad-request');
    expect(refusal(() => checkRequest({ all: true, cursor: 'x' })).reason).toBe('bad-request');
    expect(refusal(() => checkRequest({ limit: 0 })).reason).toBe('bad-request');
    expect(refusal(() => checkRequest({ limit: 2.5 })).reason).toBe('bad-request');
    expect(checkRequest({})).toBe(25);
    expect(checkRequest({ all: true })).toBe(25);
  });

  it('keeps projects and valid of the whole run', () => {
    const p = of({ ...verdict, valid: true, projects: [{ key: '' }] }, [issue('notice', 'N1', 'a')], { severity: 'error' });
    expect(p.valid).toBe(true);
    expect(p.projects).toEqual([{ key: '' }]);
    expect(p.totals.notices).toBe(1);
  });
});

describe('sdd_validate_tree refuses the paging request before the gate runs', () => {
  let dir: string;
  let client: Client;

  beforeEach(async () => {
    // No .wai here: a gate that ran first would answer "not initialized".
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-page-early-'));
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    invalidateSpecCache();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'validation-page-test', version: '0.0.1' });
    await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
  });

  afterEach(async () => {
    try { await client.close(); } catch { /* already gone */ }
    vi.restoreAllMocks();
    invalidateSpecCache();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  const text = (r: { content?: unknown }): string => (r.content as { text: string }[])[0].text;

  it('refuses all beside limit or cursor', async () => {
    for (const args of [{ all: true, limit: 5 }, { all: true, cursor: 'x' }]) {
      const r = await client.callTool({ name: 'sdd_validate_tree', arguments: args });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/all cannot be combined with limit or cursor/);
    }
  });

  it('refuses a limit out of range', async () => {
    const r = await client.callTool({ name: 'sdd_validate_tree', arguments: { limit: 501 } });
    expect(r.isError).toBe(true);
    expect(text(r)).not.toMatch(/not initialized/i);
    expect(text(r)).toMatch(/limit/);
  });
});
