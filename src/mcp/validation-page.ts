// sdd_mcp / validation_page — what sdd_validate_tree answers: the whole run's
// verdict and counts, and one page of the findings that match the filters.
// Pure: no IO. A refused request throws a ValidationPageRefusal.

import { createHash } from 'node:crypto';
import type { ValidationIssue } from '../core/validation.js';
import type { IssueSeverity } from '../core/rules/types.js';

export interface FindingTotals { errors: number; warnings: number; notices: number }
export interface CodeCount { code: string; severity: IssueSeverity; count: number }
export interface FindingPageInfo { matched: number; offset: number; returned: number; nextCursor?: string }
export interface FindingPageRequest {
  codes?: string[];
  severity?: IssueSeverity;
  spec?: string;
  limit?: number;
  cursor?: string;
  all?: boolean;
}

/** The run's verdict, as the validator reports it (hint already composed by the caller). */
export interface ValidationRunVerdict {
  validatorVersion: string;
  valid: boolean;
  hint?: string;
  projects?: unknown[];
}

export interface ValidationPage {
  validatorVersion: string;
  valid: boolean;
  totals: FindingTotals;
  byCode: CodeCount[];
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  notices: ValidationIssue[];
  page: FindingPageInfo;
  hint?: string;
  projects?: unknown[];
}

export const DEFAULT_PAGE_LIMIT = 25;
export const MAX_PAGE_LIMIT = 500;

export class ValidationPageRefusal extends Error {
  constructor(readonly reason: 'bad-request' | 'bad-cursor' | 'cursor-mismatch' | 'findings-changed', message: string) {
    super(message);
    this.name = 'ValidationPageRefusal';
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const ASK_AGAIN = 'Ask again without a cursor.';

function filterDigest(request: FindingPageRequest): string {
  return sha256(JSON.stringify({
    codes: request.codes ? [...request.codes].sort() : null,
    severity: request.severity ?? null,
    spec: request.spec ?? null,
  }));
}

function listDigest(matched: ValidationIssue[]): string {
  return sha256(matched.map((f) => `${f.code}|${f.severity}|${f.specId ?? ''}|${f.message}`).join('\n'));
}

function encodeCursor(offset: number, filters: string, list: string): string {
  return Buffer.from(JSON.stringify({ o: offset, f: filters, l: list }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): { o: number; f: string; l: string } {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o: unknown; f: unknown; l: unknown };
    if (typeof v.o === 'number' && Number.isInteger(v.o) && v.o >= 0 && typeof v.f === 'string' && typeof v.l === 'string') {
      return { o: v.o, f: v.f, l: v.l };
    }
  } catch { /* fall through */ }
  throw new ValidationPageRefusal('bad-cursor', `The cursor does not decode. ${ASK_AGAIN}`);
}

const ORDER: IssueSeverity[] = ['error', 'warning', 'notice'];

/**
 * The request's own shape, refused before any run: `all` beside limit or
 * cursor, or a limit out of range. Answers the page size.
 */
export function checkRequest(request: FindingPageRequest): number {
  if (request.all === true && (request.limit !== undefined || request.cursor !== undefined)) {
    throw new ValidationPageRefusal('bad-request', 'all cannot be combined with limit or cursor: ask for every finding (all) or for pages (limit, cursor), not both.');
  }
  const limit = request.limit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw new ValidationPageRefusal('bad-request', `limit must be a whole number from 1 to ${MAX_PAGE_LIMIT}.`);
  }
  return limit;
}

/** validation_page.of — build the answer from the run's verdict, every finding and the request. */
export function of(result: ValidationRunVerdict, findings: ValidationIssue[], request: FindingPageRequest): ValidationPage {
  const limit = checkRequest(request);

  // Totals and byCode over every finding of the run.
  const totals: FindingTotals = { errors: 0, warnings: 0, notices: 0 };
  const counts = new Map<string, CodeCount>();
  for (const f of findings) {
    if (f.severity === 'error') totals.errors++;
    else if (f.severity === 'warning') totals.warnings++;
    else totals.notices++;
    const key = `${f.code}|${f.severity}`;
    const c = counts.get(key);
    if (c) c.count++;
    else counts.set(key, { code: f.code, severity: f.severity, count: 1 });
  }
  const byCode = [...counts.values()].sort((a, b) => b.count - a.count);

  // One ordered list: errors, warnings, notices, each in the run's order; then the filters.
  const ordered = ORDER.flatMap((sev) => findings.filter((f) => f.severity === sev));
  const codeSet = request.codes && request.codes.length > 0 ? new Set(request.codes) : null;
  const matched = ordered.filter((f) =>
    (codeSet === null || codeSet.has(f.code))
    && (request.severity === undefined || f.severity === request.severity)
    && (request.spec === undefined || f.specId === request.spec));

  const filters = filterDigest(request);
  const list = listDigest(matched);
  let offset = 0;
  if (request.cursor !== undefined) {
    const c = decodeCursor(request.cursor);
    if (c.f !== filters) {
      throw new ValidationPageRefusal('cursor-mismatch', `The cursor was made for other filters than these. ${ASK_AGAIN}`);
    }
    if (c.l !== list) {
      throw new ValidationPageRefusal('findings-changed', `The matching findings changed since that page (the tree or the code moved). ${ASK_AGAIN}`);
    }
    // A cursor this list never made: every page it hands out starts inside it.
    if (c.o >= matched.length) {
      throw new ValidationPageRefusal('findings-changed', `The cursor points past the ${matched.length} matching finding(s). ${ASK_AGAIN}`);
    }
    offset = c.o;
  }

  const slice = request.all === true ? matched.slice() : matched.slice(offset, offset + limit);
  const end = (request.all === true ? 0 : offset) + slice.length;
  const nextCursor = request.all !== true && end < matched.length ? encodeCursor(end, filters, list) : undefined;
  const info: FindingPageInfo = { matched: matched.length, offset: request.all === true ? 0 : offset, returned: slice.length, ...(nextCursor ? { nextCursor } : {}) };

  const where = request.all === true
    ? `Showing all ${matched.length} matching finding(s).`
    : matched.length === 0
      ? 'No finding matches.'
      : `Showing findings ${offset + 1}-${end} of ${matched.length} matching.`;
  const next = nextCursor
    ? ' Pass `cursor` (the page\'s nextCursor) for the next page, narrow with codes, severity or spec, or pass all: true for every finding.'
    : '';
  const hint = [result.hint, where + next].filter((h): h is string => !!h).join(' ');

  return {
    validatorVersion: result.validatorVersion,
    valid: result.valid,
    totals,
    byCode,
    errors: slice.filter((f) => f.severity === 'error'),
    warnings: slice.filter((f) => f.severity === 'warning'),
    notices: slice.filter((f) => f.severity === 'notice'),
    page: info,
    hint,
    ...(result.projects ? { projects: result.projects } : {}),
  };
}
