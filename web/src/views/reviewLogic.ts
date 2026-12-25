/**
 * Pure logic behind the design review screen (dev page today, hosted later): the changed specs grouped by
 * subsystem and component, a one-line summary of each spec's field changes, where a spec sits on the canvas,
 * which spec a reviewer's reference names, the per-viewer "seen" marks and a selection model for bulk actions.
 * Free of React and of the browser (storage is passed in), so it is testable on its own.
 */

import type { ApprovalSettings, DesignReview, DevReviewState, FindingRuling, FindingRulingRequest, FindingSeverity, ReviewFinding, ReviewReport, SpecChange } from '../types';
import { fieldChangesOf, movedKind, type MovedSpec, type ScopeNode } from './devCockpitLogic';

// ── Kinds ────────────────────────────────────────────────────────────────────

/** What a changed spec is, as the card's badge names it (an interface is a component's contract). */
export function kindLabel(m: Pick<MovedSpec, 'folder' | 'id'>): string {
  switch (m.folder) {
    case 'subsystems':
      return 'subsystem';
    case 'components':
      return 'component';
    case 'interfaces':
      return 'contract';
    case 'implementations':
      return 'implementation';
    case 'types':
      return 'type';
    case 'groups':
      return 'group';
    case undefined:
      return m.id === 'system' ? 'system' : 'spec';
    default:
      return m.folder.replace(/s$/, '');
  }
}

// ── Grouping: subsystem -> component -> spec ─────────────────────────────────

/** One changed spec as a card shows it. */
export interface ChangeEntry {
  spec: MovedSpec;
  /** The badge: component, contract, implementation, type, subsystem... */
  kind: string;
  /** The subsystem it belongs to; '' when the data cannot place it. */
  subsystem: string;
  /** The component it belongs to (itself for a component, its owner for a contract or implementation). */
  component?: string;
  /** One line on what changed, from the field diff when the server gave one. */
  summary: string;
}

export interface ComponentChanges {
  component: string;
  entries: ChangeEntry[];
}

export interface SubsystemChanges {
  /** '' for specs the data cannot place. */
  subsystem: string;
  /** Specs of the subsystem itself that belong to no component: the subsystem spec, its types. */
  own: ChangeEntry[];
  components: ComponentChanges[];
  /** All entries, own and per component. */
  count: number;
}

function nodeOf(nodes: ScopeNode[], id: string, kind?: string): ScopeNode | undefined {
  return (kind ? nodes.find((n) => n.id === id && n.kind === kind) : undefined) ?? nodes.find((n) => n.id === id);
}

/** The subsystem a node sits in: itself, or the first subsystem up its parent chain. */
function subsystemOfNode(nodes: ScopeNode[], start: ScopeNode | undefined): string | undefined {
  let cur = start;
  for (let hops = 0; cur && hops < 12; hops++) {
    if (cur.kind === 'subsystem') return cur.id;
    cur = cur.parentId ? nodeOf(nodes, cur.parentId, 'component') ?? nodeOf(nodes, cur.parentId) : undefined;
  }
  return undefined;
}

/** Where a changed spec sits: its subsystem and, for component-level specs, its component. */
export function placeSpec(m: Pick<MovedSpec, 'folder' | 'id'>, nodes: ScopeNode[]): { subsystem: string; component?: string } {
  const kind = movedKind(m);
  if (kind === 'subsystem') return { subsystem: m.id };
  const node = kind ? nodeOf(nodes, m.id, kind) : nodeOf(nodes, m.id);
  if (!node) return { subsystem: '', component: kind === 'component' ? m.id : undefined };
  let component: string | undefined;
  if (node.kind === 'component') component = node.id;
  else if ((node.kind === 'interface' || node.kind === 'implementation') && node.parentId) component = node.parentId;
  return { subsystem: subsystemOfNode(nodes, node) ?? '', component };
}

/** One line on a spec's changes: "added", "removed", "3 fields set, 1 added", or "changed as a whole". */
export function changeSummary(m: Pick<MovedSpec, 'mark'>, fields: SpecChange[] | undefined): string {
  if (m.mark === '+') return 'added';
  if (m.mark === '-') return 'removed';
  if (!fields || fields.length === 0) return 'changed as a whole';
  const counts = new Map<string, number>();
  for (const f of fields) counts.set(f.change, (counts.get(f.change) ?? 0) + 1);
  const order: SpecChange['change'][] = ['set', 'added', 'removed', 'cleared', 'renumbered', 'relocated', 'reordered'];
  const parts = order.filter((c) => counts.has(c)).map((c) => `${counts.get(c)} ${c}`);
  return `${fields.length} field${fields.length === 1 ? '' : 's'} changed (${parts.join(', ')})`;
}

/** The changed specs as cards, grouped by subsystem (placed ones sorted, unplaced last), then by component. */
export function groupChanges(moved: MovedSpec[], nodes: ScopeNode[], review?: DevReviewState): SubsystemChanges[] {
  const subs = new Map<string, { own: ChangeEntry[]; comps: Map<string, ChangeEntry[]> }>();
  for (const m of moved) {
    const at = placeSpec(m, nodes);
    const entry: ChangeEntry = {
      spec: m,
      kind: kindLabel(m),
      subsystem: at.subsystem,
      component: at.component,
      summary: changeSummary(m, m.mark === '~' ? fieldChangesOf(review, m) : undefined),
    };
    const g = subs.get(at.subsystem) ?? { own: [], comps: new Map<string, ChangeEntry[]>() };
    subs.set(at.subsystem, g);
    if (at.component) g.comps.set(at.component, [...(g.comps.get(at.component) ?? []), entry]);
    else g.own.push(entry);
  }
  const KIND_ORDER = ['component', 'contract', 'implementation'];
  const byKind = (a: ChangeEntry, b: ChangeEntry) =>
    (KIND_ORDER.indexOf(a.kind) + 1 || 9) - (KIND_ORDER.indexOf(b.kind) + 1 || 9) || a.spec.id.localeCompare(b.spec.id);
  return [...subs.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([subsystem, g]) => {
      const components = [...g.comps.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([component, entries]) => ({ component, entries: entries.slice().sort(byKind) }));
      const own = g.own.slice().sort((a, b) => (a.kind === 'subsystem' ? -1 : b.kind === 'subsystem' ? 1 : a.spec.id.localeCompare(b.spec.id)));
      return { subsystem, own, components, count: own.length + components.reduce((n, c) => n + c.entries.length, 0) };
    });
}

// ── Canvas targets ───────────────────────────────────────────────────────────

/** Where the canvas shows a spec: the route of the view holding it and, for a component, the component to select. */
export interface CanvasTarget {
  /** The engine route ('' is the system view): a subsystem id's `::` segments, or `types/<subsystem>`. */
  route: string;
  /** The component to select in that view (the URL's `#focus=`). */
  focus?: string;
}

function routeOfSubsystem(id: string): string {
  return id.split('::').map(encodeURIComponent).join('/');
}

/** Where on the canvas a spec of this kind and id shows; null for a spec the canvas does not draw (or a removed one). */
export function canvasTarget(kind: string, id: string, nodes: ScopeNode[]): CanvasTarget | null {
  if (kind === 'subsystem') return { route: routeOfSubsystem(id) };
  if (kind === 'type') {
    const t = nodeOf(nodes, id, 'type');
    return { route: t?.parentId ? `types/${routeOfSubsystem(t.parentId)}` : 'types' };
  }
  let component = id;
  if (kind === 'interface' || kind === 'contract' || kind === 'implementation') {
    const n = nodeOf(nodes, id, kind === 'contract' ? 'interface' : kind);
    if (!n?.parentId) return null;
    component = n.parentId;
  } else if (kind !== 'component') {
    return null;
  }
  const c = nodeOf(nodes, component, 'component');
  const sub = c ? subsystemOfNode(nodes, c) : undefined;
  return { route: sub ? routeOfSubsystem(sub) : '', focus: component };
}

/** The app path of a canvas target for a project: `/canvas/<project>/<route>#focus=<component>`. */
export function canvasPath(projectId: string, t: CanvasTarget): string {
  return `/canvas/${encodeURIComponent(projectId)}${t.route ? `/${t.route}` : ''}${t.focus ? `#focus=${t.focus}` : ''}`;
}

/** The canvas target of a changed spec; null for a removed one. */
export function entryTarget(e: ChangeEntry, nodes: ScopeNode[]): CanvasTarget | null {
  if (e.spec.mark === '-') return null;
  const kind = movedKind(e.spec);
  return kind ? canvasTarget(kind, e.spec.id, nodes) : null;
}

// ── References: which spec a reviewer's ref names ─────────────────────────────

/** A spec a reference can name. */
export interface SpecRef {
  kind: string;
  id: string;
}

/** The more specific a kind, the better it explains a reference that names several specs. */
const REF_RANK: Record<string, number> = { implementation: 0, interface: 1, component: 2, type: 3, subsystem: 4 };

/** The identifiers in a reference's text: words of letters, digits, `_` and `-`, with `::` qualifiers kept. */
export function refTokens(ref: string): string[] {
  const out: string[] = [];
  const re = /[A-Za-z_][\w-]*(?:::[A-Za-z_][\w-]*)*/g;
  for (const m of ref.matchAll(re)) {
    const t = m[0].replace(/-+$/, '');
    if (!t) continue;
    out.push(t);
    // A qualified id also names its last segment (a reference may use the bare id).
    if (t.includes('::')) out.push(t.split('::').pop()!);
  }
  return out;
}

/** The specs a reference names, most specific first (an implementation before its component before its subsystem). */
export function refSpecs(ref: string, nodes: ScopeNode[]): SpecRef[] {
  const tokens = new Set(refTokens(ref.replace(/\.(ya?ml|json)\b/gi, '')));
  const found: SpecRef[] = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    if (!(n.kind in REF_RANK) || !tokens.has(n.id)) continue;
    const key = `${n.kind}:${n.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ kind: n.kind, id: n.id });
  }
  return found.sort((a, b) => REF_RANK[a.kind] - REF_RANK[b.kind] || a.id.localeCompare(b.id));
}

/** The one spec a reference is about: the most specific one it names, or null. */
export function resolveRef(ref: string, nodes: ScopeNode[]): SpecRef | null {
  return refSpecs(ref, nodes)[0] ?? null;
}

/** Whether a reference names one of these ids as a whole identifier. */
export function refNames(ref: string, ids: Iterable<string>): boolean {
  const tokens = new Set(refTokens(ref));
  for (const id of ids) if (id && tokens.has(id)) return true;
  return false;
}

/** The ids a canvas selection stands for: a component with its contracts and implementations, or a subsystem. */
export function relatedIds(kind: string, id: string, nodes: ScopeNode[], extra: string[] = []): string[] {
  const out = new Set<string>([id, ...extra]);
  if (kind === 'component') for (const n of nodes) if ((n.kind === 'interface' || n.kind === 'implementation') && n.parentId === id) out.add(n.id);
  return [...out];
}

/** The part of an agent review's report about some specs: its findings and its verified and not verified claims. */
export interface ReportSlice {
  findings: ReviewReport['findings'];
  verified: ReviewReport['checked'];
  notVerified: ReviewReport['unchecked'];
}

export function reportAbout(report: ReviewReport | undefined, ids: string[]): ReportSlice {
  if (!report) return { findings: [], verified: [], notVerified: [] };
  return {
    findings: findingsAbout(report, ids).map((x) => x.finding),
    verified: report.checked.filter((c) => refNames(c.ref, ids)),
    notVerified: report.unchecked.filter((u) => refNames(u.ref, ids)),
  };
}

/**
 * The findings about some specs, each with its 0-based stored position (what a ruling names): a finding whose
 * `spec` is one of the ids, or whose reference names one.
 */
export function findingsAbout(report: ReviewReport | undefined, ids: string[]): { finding: ReviewFinding; index: number }[] {
  const want = new Set(ids);
  return (report?.findings ?? []).flatMap((finding, index) =>
    (finding.spec && want.has(finding.spec)) || refNames(finding.ref, ids) ? [{ finding, index }] : [],
  );
}

export function sliceSize(s: ReportSlice): number {
  return s.findings.length + s.verified.length + s.notVerified.length;
}

/** The agent review a reader is shown: the one of the design as it stands, else the last one of an earlier version. */
export function shownAgentReview(review: DevReviewState | undefined): { review: DesignReview; current: boolean } | null {
  const r = review?.readiness.agentReview;
  if (r) return { review: r, current: true };
  const last = review?.readiness.lastAgentReview;
  return last ? { review: last, current: false } : null;
}

// ── Seen marks (per viewer) ──────────────────────────────────────────────────

/** The storage the seen marks live in (window.localStorage in the browser; any Storage-like map in tests). */
export interface MarkStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A short, stable hash of a text (FNV-1a, 32 bit, hex). */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/**
 * What a seen mark is tied to: the spec's own digest when the server gives one; else a hash of its field
 * changes, so a further edit of that spec clears the mark; else (an added spec, or one the server cannot
 * diff) the design's state id, which clears it on any design change.
 */
export function specDigest(review: DevReviewState | undefined, m: Pick<MovedSpec, 'mark' | 'path' | 'id'>, serverDigest?: string): string {
  if (serverDigest) return `d:${serverDigest}`;
  const fields = m.mark === '~' ? fieldChangesOf(review, m) : undefined;
  if (fields && fields.length > 0) return `f:${shortHash(JSON.stringify(fields))}`;
  return `s:${m.mark}:${review?.readiness.stateId ?? ''}`;
}

/** The server's current design digest of a changed spec (DevReviewState.specDigests, keyed as the diff names it), when it gives one. */
export function serverDigestOf(review: DevReviewState | undefined, path: string): string | undefined {
  const map = review?.specDigests;
  if (!map) return undefined;
  if (map[path]) return map[path];
  const slash = (t: string) => t.split('\\').join('/');
  const want = slash(path);
  for (const [k, v] of Object.entries(map)) if (slash(k) === want) return v;
  return undefined;
}

const SEEN_PREFIX = 'wairon:review-seen:';

/** The storage key of one seen mark: project, spec path and the spec's current digest. */
export function seenKey(project: string, path: string, digest: string): string {
  return `${SEEN_PREFIX}${encodeURIComponent(project)}:${encodeURIComponent(path)}:${digest}`;
}

export function readSeen(store: MarkStore | null | undefined, key: string): boolean {
  try {
    return !!store && store.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function writeSeen(store: MarkStore | null | undefined, key: string, seen: boolean): void {
  try {
    if (!store) return;
    if (seen) store.setItem(key, '1');
    else store.removeItem(key);
  } catch {
    // Storage blocked or full: the mark lives for this view only.
  }
}

/** "N of M seen". */
export function seenLine(seen: number, total: number): string {
  return `${seen} of ${total} seen`;
}

// ── Selection (bulk actions) ─────────────────────────────────────────────────

/** Toggle one key in a selection (a new set; the old one is left as it was). */
export function toggleSelected(sel: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(sel);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Select all of these keys, or none of them when all are selected already. */
export function toggleAll(sel: ReadonlySet<string>, keys: string[]): Set<string> {
  const all = keys.length > 0 && keys.every((k) => sel.has(k));
  const next = new Set(sel);
  for (const k of keys) {
    if (all) next.delete(k);
    else next.add(k);
  }
  return next;
}

/** The finding keys a selection model uses: stable within one report (ref, text and position). */
export function findingKey(f: { ref: string; text: string }, n: number): string {
  return `${n}:${shortHash(`${f.ref} | ${f.text}`)}`;
}

/** The 0-based stored position a finding key names (its leading number); null for a key not made by findingKey. */
export function keyIndex(key: string): number | null {
  const m = /^(\d+):/.exec(key);
  return m ? Number(m[1]) : null;
}

/** The 0-based positions a selection names, ascending, each once. */
export function selectedIndices(sel: ReadonlySet<string>): number[] {
  const out = new Set<number>();
  for (const k of sel) {
    const i = keyIndex(k);
    if (i !== null) out.add(i);
  }
  return [...out].sort((a, b) => a - b);
}

/** The keys of the open (not ignored) findings: what "select all open" selects. */
export function openFindingKeys(findings: ReviewFinding[]): string[] {
  return findings.flatMap((f, n) => (f.ruling ? [] : [findingKey(f, n)]));
}

// ── Severities, the review gate and rulings ──────────────────────────────────

/** The severities, lowest first: the order the review gate compares in. */
export const SEVERITIES: readonly FindingSeverity[] = ['note', 'warning', 'error', 'critical'];

/** The gates a project may set (note is refused by the server). */
export const REVIEW_GATES: readonly FindingSeverity[] = ['warning', 'error', 'critical'];

/** A finding's severity; one stored before severities existed reads as error. */
export function severityOf(f: Pick<ReviewFinding, 'severity'>): FindingSeverity {
  return f.severity ?? 'error';
}

export function severityRank(s: FindingSeverity | undefined): number {
  return SEVERITIES.indexOf(s ?? 'error');
}

/** The gate in force; a server that names none applies error. */
export function gateOf(settings: Pick<ApprovalSettings, 'reviewGate'> | undefined): FindingSeverity {
  return settings?.reviewGate ?? 'error';
}

/** Whether a finding blocks approval under a gate: open (no ruling) and at or above it. */
export function findingBlocks(f: Pick<ReviewFinding, 'severity' | 'ruling'>, gate: FindingSeverity): boolean {
  return !f.ruling && severityRank(f.severity) >= severityRank(gate);
}

/** The 0-based positions of the findings that block approval under a gate. */
export function blockingIndices(report: Pick<ReviewReport, 'findings'> | undefined, gate: FindingSeverity): number[] {
  const out: number[] = [];
  (report?.findings ?? []).forEach((f, i) => {
    if (findingBlocks(f, gate)) out.push(i);
  });
  return out;
}

/**
 * How many findings block Approve on a review page: only the agent review of the design as it stands counts
 * (one of an earlier version blocks nothing, a new review is owed instead).
 */
export function blockingCount(review: DevReviewState | undefined): number {
  const r = review?.readiness.agentReview;
  return r ? blockingIndices(r.report, gateOf(review?.readiness.settings)).length : 0;
}

/** Counts over a report: open findings per severity, open security findings, and how many are ignored. */
export interface SeverityCounts {
  critical: number;
  error: number;
  warning: number;
  note: number;
  security: number;
  ignored: number;
}

export function severityCounts(findings: ReviewFinding[] | undefined): SeverityCounts {
  const c: SeverityCounts = { critical: 0, error: 0, warning: 0, note: 0, security: 0, ignored: 0 };
  for (const f of findings ?? []) {
    if (f.ruling) {
      c.ignored++;
      continue;
    }
    c[severityOf(f)]++;
    if (f.security) c.security++;
  }
  return c;
}

/** The approve bar's line: what blocks (with the gate), or the open findings below the gate that do not. */
export function approveBlockLine(review: DevReviewState | undefined): string {
  const gate = gateOf(review?.readiness.settings);
  const blocking = blockingCount(review);
  if (blocking > 0) return `${blocking} open finding${blocking === 1 ? '' : 's'} at or above ${gate} block${blocking === 1 ? 's' : ''} approval`;
  const c = severityCounts(review?.readiness.agentReview?.report?.findings);
  const below = SEVERITIES.filter((s) => severityRank(s) < severityRank(gate) && c[s] > 0).reverse();
  return below.length ? `Open below the gate: ${below.map((s) => `${c[s]} ${s}${c[s] === 1 ? '' : 's'}`).join(', ')}` : '';
}

/** The highest severity among a list of findings that are still open; null when none is. */
export function highestOpen(findings: ReviewFinding[]): FindingSeverity | null {
  let best: FindingSeverity | null = null;
  for (const f of findings) {
    if (f.ruling) continue;
    if (best === null || severityRank(f.severity) > severityRank(best)) best = severityOf(f);
  }
  return best;
}

/**
 * The component each open finding is about, with the highest severity per component: the finding's `spec`
 * when it names one (a contract or implementation counts for its component), else the most specific spec its
 * reference names. A finding about a subsystem or type marks that node.
 */
export function findingMarks(findings: ReviewFinding[] | undefined, nodes: ScopeNode[]): Record<string, FindingSeverity> {
  const out: Record<string, FindingSeverity> = {};
  for (const f of findings ?? []) {
    if (f.ruling) continue;
    const target = findingTarget(f, nodes);
    if (!target) continue;
    let id = target.id;
    if (target.kind === 'interface' || target.kind === 'implementation') {
      const n = nodeOf(nodes, target.id, target.kind);
      if (n?.parentId) id = n.parentId;
    }
    if (!(id in out) || severityRank(f.severity) > severityRank(out[id])) out[id] = severityOf(f);
  }
  return out;
}

/** The spec a finding is about: its `spec` field when the tree holds that id, else what its reference names. */
export function findingTarget(f: Pick<ReviewFinding, 'ref' | 'spec'>, nodes: ScopeNode[]): SpecRef | null {
  if (f.spec) {
    const hits = nodes.filter((n) => n.id === f.spec && n.kind in REF_RANK);
    if (hits.length > 0) {
      const best = hits.sort((a, b) => REF_RANK[a.kind] - REF_RANK[b.kind])[0];
      return { kind: best.kind, id: best.id };
    }
  }
  return resolveRef(f.ref, nodes);
}

/** One line on a ruling: who ignored it, when, why, and whether the core carried it from the previous review. */
export function rulingLine(r: FindingRuling, when: (iso: string) => string = (iso) => new Date(iso).toLocaleString()): string {
  const at = r.at ? ` ${when(r.at)}` : '';
  return `Ignored by ${r.by || 'unknown'}${at}${r.reason ? `: ${r.reason}` : ''}${r.via === 'carried' ? ' (carried from the previous review)' : ''}`;
}

/** The rulings a call sends: one per position, each with the one reason (none on an undo). */
export function rulingRequests(indices: number[], reason?: string, undo?: boolean): FindingRulingRequest[] {
  const why = undo ? undefined : reason?.trim() || undefined;
  return [...new Set(indices)].sort((a, b) => a - b).map((index) => (why ? { index, reason: why } : { index }));
}

/** The body of POST /web/dev/review/rule (member: a direct member project) or /web/projects/review/rule (projectId). */
export function ruleBody(
  reviewedAt: string,
  indices: number[],
  opts: { reason?: string; undo?: boolean; member?: string; projectId?: string } = {},
): { reviewedAt: string; rulings: FindingRulingRequest[]; undo?: boolean; member?: string; projectId?: string } {
  return {
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    reviewedAt,
    rulings: rulingRequests(indices, opts.reason, opts.undo),
    ...(opts.undo ? { undo: true } : {}),
    ...(opts.member ? { member: opts.member } : {}),
  };
}

/**
 * The body that undoes a ruling call: the same review and the same positions with the opposite action. An
 * ignore's undo restores (no reasons); a restore's undo ignores again, each with the reason it carried before
 * (`prior`, by position) when it had one.
 */
export function undoBody<B extends { rulings: FindingRulingRequest[]; undo?: boolean }>(body: B, prior: Record<number, string> = {}): B {
  const { undo, ...rest } = body;
  const rulings = body.rulings.map((r) => (undo && prior[r.index] ? { index: r.index, reason: prior[r.index] } : { index: r.index }));
  return { ...rest, rulings, ...(undo ? {} : { undo: true }) } as B;
}

/** The toast after a ruling call. */
export function rulingToast(count: number, undo: boolean): string {
  return `${undo ? 'Restored' : 'Ignored'} ${count} finding${count === 1 ? '' : 's'}`;
}

/** Whether an error answers that a newer agent review replaced the one ruled on. */
export function isStaleRuling(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e ?? '');
  return /RULING_REVIEW_STALE/.test(m);
}

// ── Canvas model as scope nodes ──────────────────────────────────────────────

interface ModelLike {
  subsystems?: { id: string }[];
  components?: { id: string; subsystem?: string; interfaces?: { id: string }[]; narratives?: { implementation?: string }[] }[];
  types?: { id: string; subsystem?: string }[];
}

/**
 * The canvas model's specs as the scope nodes the reference matching reads: subsystems (a nested one under
 * its parent), components under their subsystem, contracts and implementations under their component, types
 * under their subsystem.
 */
export function nodesFromModel(model: unknown): ScopeNode[] {
  const m = (model ?? {}) as ModelLike;
  const out: ScopeNode[] = [];
  for (const s of m.subsystems ?? []) {
    const cut = s.id.lastIndexOf('::');
    out.push({ id: s.id, kind: 'subsystem', ...(cut > 0 ? { parentId: s.id.slice(0, cut) } : {}) });
  }
  for (const c of m.components ?? []) {
    out.push({ id: c.id, kind: 'component', ...(c.subsystem ? { parentId: c.subsystem } : {}) });
    for (const i of c.interfaces ?? []) out.push({ id: i.id, kind: 'interface', parentId: c.id });
    const impls = new Set((c.narratives ?? []).map((n) => n.implementation).filter((x): x is string => !!x));
    for (const id of impls) out.push({ id, kind: 'implementation', parentId: c.id });
  }
  for (const t of m.types ?? []) out.push({ id: t.id, kind: 'type', ...(t.subsystem ? { parentId: t.subsystem } : {}) });
  return out;
}

// ── The lock's answer ────────────────────────────────────────────────────────

/** What a hosted project:lock answered, as far as the page reads it. */
export interface LockAnswer {
  kept?: boolean;
  nothingToApprove?: boolean;
  lock?: { status?: string } | null;
}

/**
 * What the page says after a Lock: that nothing was approvable (nothing written), that the record on
 * file was kept (nothing written), or that the project was locked — never "Locked" for a lock that
 * wrote nothing.
 */
export function lockAnswerText(projectId: string, answer: LockAnswer | null | undefined): string {
  if (answer?.nothingToApprove) return `Nothing to approve in ${projectId} yet: it holds only its L0. Nothing was locked.`;
  if (answer?.kept) return `${projectId} was already locked for this design: the record was kept, nothing was written.`;
  return `Locked ${projectId}`;
}
