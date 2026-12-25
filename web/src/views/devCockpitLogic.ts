/**
 * Pure logic behind the `wairon dev` cockpit's action bar and lock confirmation: when there is something
 * to approve, which specs moved and which subsystem they belong to. Kept free of React so it is testable
 * on its own.
 */

import type { ApprovalSettings, ApprovalSettingsLevel, ApprovalSettingsOverride, DevReviewState, MemberApproval, SpecChange } from '../types';

/** What the server's GET /web/dev/approval answers (the DevApproval type). */
export interface ApprovalVerdictData {
  text: string;
  drifted: boolean;
  moved?: string[];
}
export interface DevApprovalData {
  approved: boolean;
  approvedAt?: string;
  approvedBy?: string;
  verdict: ApprovalVerdictData;
  /** The branch the served checkout has now. */
  branch?: string;
  /** The checkout's HEAD commit, when the server sends it (shown short on a detached HEAD). */
  commit?: string;
  /** The served project's name (its system spec's name); absent when unreadable. */
  projectName?: string;
  /** Direct member projects and their own approval state (absent without members). */
  members?: MemberApproval[];
  /** Whether a human stands behind the approval on record: false when an agent approved it. */
  ratified?: boolean;
}

/** The part of a graph node this logic reads. */
export interface ScopeNode {
  id: string;
  kind: string;
  parentId?: string;
}

export interface MovedSpec {
  mark: '~' | '+' | '-';
  path: string;
  /** The folder under .wai/specs (components, subsystems, ...) when the path has one. */
  folder?: string;
  /** The spec id: the file's base name. */
  id: string;
}

/** Parse the verdict's `~ path` / `+ path` / `- path` entries. */
export function parseMoved(moved: string[] | undefined): MovedSpec[] {
  const out: MovedSpec[] = [];
  for (const raw of moved ?? []) {
    const m = /^([~+-])\s+(.+?)\s*$/.exec(raw);
    if (!m) continue;
    // A renamed or relocated entry reads "old -> new": the new place is the spec.
    const path = m[2].split(' -> ').pop()!.replace(/[\\]/g, '/');
    const parts = path.split('/');
    const base = parts[parts.length - 1].replace(/\.(ya?ml|json)$/i, '');
    const at = parts.lastIndexOf('specs');
    const folder = at >= 0 && at < parts.length - 2 ? parts[at + 1] : undefined;
    out.push({ mark: m[1] as MovedSpec['mark'], path, folder, id: base });
  }
  return out;
}

const FOLDER_KIND: Record<string, string> = {
  subsystems: 'subsystem',
  components: 'component',
  interfaces: 'interface',
  implementations: 'implementation',
  types: 'type',
};

/** The subsystem a spec belongs to, walking the graph's parent chain; undefined when the data cannot say. */
export function subsystemOfSpec(kind: string, id: string, nodes: ScopeNode[]): string | undefined {
  if (kind === 'subsystem') return nodes.some((n) => n.kind === 'subsystem' && n.id === id) ? id : undefined;
  const byId = new Map<string, ScopeNode>();
  for (const n of nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  let cur = nodes.find((n) => n.kind === kind && n.id === id) ?? byId.get(id);
  for (let hops = 0; cur && hops < 8; hops++) {
    if (cur.kind === 'subsystem') return cur.id;
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return undefined;
}

export interface BarState {
  show: boolean;
  /**
   * What the bar offers: Review (the review screen) while the lock is not ready, Lock once it is, Ratify for an
   * agent's lock, and none (only the line) for member projects, which are approved at their own roots.
   */
  action: 'review' | 'lock' | 'ratify' | 'none';
  /** The line to show. */
  line: string;
}

/** Whether the lock may run on the design as it stands: the readiness the server computed under the settings in force. */
export function designApproved(review: DevReviewState | undefined): boolean {
  return !!review && review.readiness.ready;
}

/** Whether the review screen offers Approve: a human approves, and none stands behind this design yet. */
export function offersApprove(review: DevReviewState | undefined): boolean {
  return !!review && !review.readiness.ready && review.readiness.settings.approver === 'human' && !review.readiness.approval;
}

/** What is still missing before the lock may run, as one line: the first sentence, plus a count of the rest. */
export function missingLine(review: DevReviewState | undefined): string {
  const m = review?.readiness.missing ?? [];
  if (m.length === 0) return '';
  return m.length === 1 ? m[0] : `${m[0]} (and ${m.length - 1} more)`;
}

/** Whether the lock on record was taken under an agent's approval and no human has run `wairon lock` on it. */
export function isUnratified(approval: Pick<DevApprovalData, 'approved' | 'ratified'> | undefined): boolean {
  return !!approval && approval.approved && approval.ratified === false;
}

/** Whether the floating bar shows, what it offers and what it says. */
export function barState(approval: DevApprovalData | undefined, review?: DevReviewState): BarState {
  if (!approval) return { show: false, action: 'none', line: '' };
  const driftedMembers = membersToLock(approval);
  const ownMoved = !approval.approved || approval.verdict.drifted;
  if (!ownMoved) {
    if (isUnratified(approval)) {
      return { show: true, action: 'ratify', line: 'The lock on record was taken by an agent: no human stands behind it yet.' };
    }
    if (driftedMembers.length > 0) return { show: true, action: 'none', line: memberChangedText(driftedMembers) };
    return { show: false, action: 'none', line: '' };
  }
  const tail = driftedMembers.length > 0 ? ` ${memberChangedText(driftedMembers)}` : '';
  if (designApproved(review)) {
    return { show: true, action: 'lock', line: `Approved - the agent locks it.${tail}` };
  }
  const missing = missingLine(review);
  if (missing) return { show: true, action: 'review', line: `${missing}${tail}` };
  if (!approval.approved) return { show: true, action: 'review', line: `This design has not been approved yet.${tail}` };
  const stamp = approval.approvedBy || approval.approvedAt
    ? `Last locked${approval.approvedBy ? ` by ${approval.approvedBy}` : ''}${approval.approvedAt ? ` ${new Date(approval.approvedAt).toLocaleString()}` : ''}. `
    : '';
  const n = approval.verdict.moved?.length ?? 0;
  return { show: true, action: 'review', line: `${stamp}${n > 0 ? `${n} spec${n === 1 ? '' : 's'} changed since.` : 'The design changed since.'}${tail}` };
}

/** The notice shown when the checkout's branch changed between two approval reads; none on the first read or when nothing changed. */
export function branchChangeNotice(previous: { seen: boolean; branch?: string }, branch: string | undefined): string | undefined {
  if (!previous.seen || previous.branch === branch) return undefined;
  return `The checkout switched from ${previous.branch ?? 'a detached HEAD'} to ${branch ?? 'a detached HEAD'}.`;
}

/** What the header's branch chip says: the branch, else the short commit of a detached HEAD; none when neither is known. */
export function branchChipText(approval: Pick<DevApprovalData, 'branch' | 'commit'> | undefined): string | undefined {
  if (approval?.branch) return approval.branch;
  if (approval?.commit) return approval.commit.slice(0, 7);
  return undefined;
}

/** The one-line approval state the specs view shows: what is true now, never "approved" once the design moved. */
export function approvalStatusLine(approval: DevApprovalData | undefined): string | undefined {
  if (!approval) return undefined;
  if (!approval.approved) return 'This design has not been locked yet.';
  if (approval.verdict.drifted) {
    const n = approval.verdict.moved?.length ?? 0;
    return n > 0 ? `${n} spec${n === 1 ? '' : 's'} changed since the last approval.` : 'The design changed since the last approval.';
  }
  if (isUnratified(approval)) return 'Locked by an agent - unratified until a human runs the lock.';
  return 'This project is approved - saving a spec change puts that spec back in flux until it is approved again.';
}

/** Whether a Lock action belongs in place (specs / diagrams view): something to approve, or an agent's lock to ratify. */
export function offersLockInPlace(approval: DevApprovalData | undefined): boolean {
  return !!approval && (!approval.approved || approval.verdict.drifted || isUnratified(approval));
}

/** The subsystem a canvas route is inside: the first route segment naming a known subsystem. */
export function subsystemOfRoute(route: string, nodes: ScopeNode[]): string | undefined {
  const subs = new Set(nodes.filter((n) => n.kind === 'subsystem').map((n) => n.id));
  for (const seg of route.split('/').filter(Boolean)) {
    const id = decodeURIComponent(seg);
    if (subs.has(id)) return id;
  }
  return undefined;
}

/**
 * The request body of POST /web/dev/commands for a lock (a member project's, when named): the
 * identity of the review the page shows, so only the design its reviewer saw is locked.
 */
export function lockBody(expectedStateId: string, member?: string): { command: 'lock'; expectedStateId: string; member?: string } {
  return member ? { command: 'lock', expectedStateId, member } : { command: 'lock', expectedStateId };
}

/**
 * The lock dialog's Confirm, bound to what the dialog shows: `shown` is the identity it snapshotted
 * with its findings when it opened (or when the human last asked to see the new design), `live` the
 * identity the page reads now. Confirm sends `shown`, and only while it is still the live one and
 * nothing is reloading. Once the design moves, nothing re-arms Confirm on its own: `moved` stays true
 * until the human's explicit Show the new design adopts the live identity (the dialog's own action).
 */
export function lockDialogState(
  shown: string | undefined,
  live: string | undefined,
  refreshing: boolean,
  running: boolean,
): { canConfirm: boolean; moved: boolean } {
  const moved = shown !== undefined && live !== undefined && shown !== live;
  return { moved, canConfirm: !running && !refreshing && shown !== undefined && shown === live };
}

/**
 * What the lock dialog says above Confirm while it is off for want of a read: `changed` when the design
 * moved after the identity it shows, `unread` when it opened before the page had read any identity (the
 * design did not change: it was never shown), none otherwise. Both offer the one action that reads the
 * findings and adopts that read.
 */
export function lockDialogNotice(shown: string | undefined, live: string | undefined): 'changed' | 'unread' | null {
  if (shown === undefined) return live !== undefined ? 'unread' : null;
  return live !== undefined && shown !== live ? 'changed' : null;
}

/** What the lock dialog shows: one read of the findings and the identity it was read for. */
export interface LockSnapshot<F> {
  stateId: string | undefined;
  findings: F;
}

/**
 * Show the new design: read its findings ONCE and adopt exactly that read with the identity it was
 * read for — never a second read the dialog did not check. A failed read adopts nothing: the old
 * snapshot stays (Confirm stays off) and the error is answered.
 */
export async function readNewDesign<F>(
  shown: LockSnapshot<F> | undefined,
  live: string | undefined,
  read: () => Promise<F>,
): Promise<{ snapshot: LockSnapshot<F> | undefined; error?: string }> {
  try {
    const findings = await read();
    return { snapshot: { stateId: live, findings } };
  } catch (e) {
    return { snapshot: shown, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether a lock's printed output says it was refused because the design moved since the review shown. */
export function lockStateMoved(output: readonly string[]): boolean {
  return output.some((line) => line.includes('REVIEW_STATE_MOVED'));
}

// Member projects.

/** The label a member goes by: its alias, else its key. */
export function memberName(m: Pick<MemberApproval, 'alias' | 'key'>): string {
  return m.alias || m.key;
}

/** The direct members whose own approval is owed and that hold something to approve. */
export function membersToLock(approval: Pick<DevApprovalData, 'members'> | undefined): MemberApproval[] {
  return (approval?.members ?? []).filter((m) => m.state !== 'approved' && m.approvable !== false);
}

/**
 * How the member projects owing a review are offered: none at all; one as its own "Review <member>" button; more
 * as one "Review members (N)" menu, so a family with many members never grows a row of buttons off the screen.
 */
export function memberReviewOffer(members: MemberApproval[]): { kind: 'none' } | { kind: 'single'; label: string } | { kind: 'menu'; label: string } {
  if (members.length === 0) return { kind: 'none' };
  if (members.length === 1) return { kind: 'single', label: `Review ${memberName(members[0])}` };
  return { kind: 'menu', label: `Review members (${members.length})` };
}

/** Why a member project's own approval is owed, in its own terms: a never-locked one says so; a drifted one names what moved. */
export function memberReason(m: MemberApproval): string {
  if (m.state === 'never') return 'never locked';
  const why: string[] = [];
  if (m.owed) why.push(m.owed);
  else if (m.partsMoved && m.partsMoved.length > 0) why.push(`${m.partsMoved.join(', ')} changed`);
  else why.push('changed');
  for (const d of m.inputs ?? []) why.push(d.sentence);
  return why.join('; ');
}

function memberChangedText(members: MemberApproval[]): string {
  return members
    .map((m) => `Member project ${memberName(m)} ${m.state === 'never' ? 'is not approved' : 'changed since its approval'}.`)
    .join(' ');
}

// Field-level changes of a changed spec (the review screen's change list).

/** The key the server files a spec's field changes under: its path as the diff names it. */
export function fieldChangesOf(review: DevReviewState | undefined, m: Pick<MovedSpec, 'path' | 'id'>): SpecChange[] | undefined {
  const f = review?.changed.fields;
  if (!f) return undefined;
  return f[m.path] ?? f[m.id];
}

/** A value as text: a string as it is (no quotes or escapes), anything else as JSON; `long` when it deserves a collapsible. */
export function formatValue(v: unknown): { text: string; long: boolean } {
  if (v === undefined) return { text: '(none)', long: false };
  let text: string;
  if (typeof v === 'string') text = v;
  else {
    try {
      text = JSON.stringify(v) ?? String(v);
    } catch {
      text = String(v);
    }
  }
  return { text, long: text.length > 80 || text.includes('\n') };
}

/** One run of a word diff: kept, removed from the before text, or added in the after text. */
export interface DiffToken {
  op: 'same' | 'del' | 'add';
  text: string;
}

const DIFF_CELL_LIMIT = 4_000_000;

/** A word-level diff (longest common subsequence over word and whitespace tokens); adjacent runs of one op are merged. */
export function diffWords(before: string, after: string): DiffToken[] {
  const a = before.match(/\s+|\S+/g) ?? [];
  const b = after.match(/\s+|\S+/g) ?? [];
  const out: DiffToken[] = [];
  const push = (op: DiffToken['op'], text: string) => {
    const last = out[out.length - 1];
    if (last && last.op === op) last.text += text;
    else out.push({ op, text });
  };
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  for (const t of a.slice(0, head)) push('same', t);
  if (am.length * bm.length > DIFF_CELL_LIMIT) {
    if (am.length) push('del', am.join(''));
    if (bm.length) push('add', bm.join(''));
  } else {
    const w = bm.length + 1;
    const lcs = new Uint32Array((am.length + 1) * w);
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < am.length && j < bm.length) {
      if (am[i] === bm[j]) {
        push('same', am[i]);
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) push('del', am[i++]);
      else push('add', bm[j++]);
    }
    while (i < am.length) push('del', am[i++]);
    while (j < bm.length) push('add', bm[j++]);
  }
  for (const t of a.slice(a.length - tail)) push('same', t);
  return out;
}

/** A diff reduced to its changed words with `context` words of unchanged text around them; the rest becomes an ellipsis. */
export function diffSummary(tokens: DiffToken[], context = 3): DiffToken[] {
  const out: DiffToken[] = [];
  tokens.forEach((t, n) => {
    if (t.op !== 'same') {
      out.push(t);
      return;
    }
    const words = t.text.split(/(\s+)/).filter((x) => x !== '');
    const hasPrev = n > 0;
    const hasNext = n < tokens.length - 1;
    // Words alternate with whitespace entries, so 2 * context entries is `context` words.
    const keep = context * 2;
    if ((!hasPrev && !hasNext) || words.length <= keep * (hasPrev && hasNext ? 2 : 1) + 1) {
      out.push(t);
      return;
    }
    const lead = hasPrev ? words.slice(0, keep).join('').trimEnd() + ' ' : '';
    const trail = hasNext ? ' ' + words.slice(words.length - keep).join('').trimStart() : '';
    out.push({ op: 'same', text: `${lead}...${trail}` });
  });
  return out;
}

export interface FieldChangeRow {
  path: string;
  change: SpecChange['change'];
  before: { text: string; long: boolean } | null;
  after: { text: string; long: boolean } | null;
  /** The whole row would be long: render it collapsed. */
  long: boolean;
  /** A word diff, when a text was changed to another text. */
  diff?: DiffToken[];
}

/** One change as the row the review screen renders: path, kind, and before -> after where the kind has them. */
export function fieldChangeRow(c: SpecChange): FieldChangeRow {
  const hasBefore = c.change === 'set' || c.change === 'removed' || c.change === 'cleared' || c.change === 'relocated' || c.change === 'renumbered' || c.change === 'reordered';
  const hasAfter = c.change === 'set' || c.change === 'added' || c.change === 'relocated' || c.change === 'renumbered' || c.change === 'reordered';
  const before = hasBefore && c.before !== undefined ? formatValue(c.before) : null;
  const after = hasAfter && c.after !== undefined ? formatValue(c.after) : null;
  const row: FieldChangeRow = { path: c.path, change: c.change, before, after, long: !!(before?.long || after?.long) };
  if (c.change === 'set' && typeof c.before === 'string' && typeof c.after === 'string' && row.long) row.diff = diffWords(c.before, c.after);
  return row;
}

// Changed specs: the specs page banner, tree markers and the changes panel.

export type ChangeMark = '~' | '+' | '-';

/** The route kind of a moved spec's folder (the SpecKind the specs page opens). */
export function movedKind(m: Pick<MovedSpec, 'folder'>): string | undefined {
  return m.folder ? FOLDER_KIND[m.folder] : undefined;
}

/** The specs-page path of a spec: /specs/<kind>/<id with :: as path segments>. */
export function specRoute(kind: string, id: string): string {
  return `/specs/${kind}/${id.split('::').map(encodeURIComponent).join('/')}`;
}

/**
 * Which tree node each added/changed spec marks. An interface or implementation marks the component it
 * belongs to (the tree lists components only); a removed spec is not in the tree and marks nothing.
 * An id the tree does not hold is left out.
 */
export function changeMarks(moved: MovedSpec[], nodes: ScopeNode[]): Map<string, ChangeMark> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<string, ChangeMark>();
  for (const m of moved) {
    if (m.mark === '-') continue;
    let node = byId.get(m.id);
    if (!node) continue;
    if ((node.kind === 'interface' || node.kind === 'implementation') && node.parentId) node = byId.get(node.parentId) ?? node;
    // An added (+) spec stays added even when a changed one lands on the same node.
    if (out.get(node.id) !== '+') out.set(node.id, m.mark);
  }
  return out;
}

export interface ChangeGroup {
  /** The subsystem; '' for specs the data cannot place. */
  subsystem: string;
  items: MovedSpec[];
}

/** The moved specs grouped by subsystem (placed groups sorted, unplaced last), each group sorted by id. */
export function groupMoved(moved: MovedSpec[], nodes: ScopeNode[]): ChangeGroup[] {
  const groups = new Map<string, MovedSpec[]>();
  for (const m of moved) {
    const kind = movedKind(m);
    const sub = kind ? subsystemOfSpec(kind, m.id, nodes) ?? '' : '';
    groups.set(sub, [...(groups.get(sub) ?? []), m]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([subsystem, items]) => ({ subsystem, items: items.slice().sort((x, y) => x.id.localeCompare(y.id)) }));
}

/** What the changes button counts: moved specs plus member projects owed an approval. */
export function changeCount(approval: DevApprovalData | undefined): number {
  if (!approval) return 0;
  return (approval.verdict.moved?.length ?? 0) + membersToLock(approval).length;
}

export interface BannerState {
  show: boolean;
  /** Whether the project was never locked (no change list). */
  never: boolean;
  /** The banner line. */
  text: string;
  /** Own specs that changed. */
  specs: number;
  /** Member projects owed an approval. */
  members: MemberApproval[];
}

/** The specs page's approval banner: none for an approved, unchanged design (members included). */
export function bannerState(approval: DevApprovalData | undefined): BannerState {
  const none: BannerState = { show: false, never: false, text: '', specs: 0, members: [] };
  if (!approval) return none;
  const members = membersToLock(approval);
  if (!approval.approved) {
    return { show: true, never: true, text: 'This design has not been locked yet.', specs: 0, members };
  }
  const specs = approval.verdict.moved?.length ?? 0;
  if (!approval.verdict.drifted && members.length === 0) {
    return isUnratified(approval)
      ? { show: true, never: false, text: 'Locked by an agent - unratified', specs: 0, members }
      : none;
  }
  const parts: string[] = [];
  if (specs > 0) parts.push(`${specs} spec${specs === 1 ? '' : 's'} changed`);
  else if (approval.verdict.drifted) parts.push('The design changed');
  if (members.length > 0) parts.push(`member project ${members.map(memberName).join(', ')} changed`);
  const text = parts.join(' · ');
  return { show: true, never: false, text: text.charAt(0).toUpperCase() + text.slice(1), specs, members };
}

// Naming the page after the project it serves.

/** The label shown in the dev header: the L0 system name, else the fallback. */
export function projectLabel(systemName: string | undefined | null, fallback = 'project'): string {
  const n = (systemName ?? '').trim();
  return n || fallback;
}

/** document.title of a `wairon dev` page. */
export function devPageTitle(name: string): string {
  return `${name} · wairon dev`;
}

/** document.title of a hosted page; without a project it is just the product name. */
export function hostedPageTitle(name?: string | null): string {
  const n = (name ?? '').trim();
  return n ? `${n} · wairon` : 'wairon';
}

// Review screen: changed specs, agent review, settings, copy references.

/** The diff's changed, added and removed specs as the `~ path` / `+ path` / `- path` entries parseMoved reads. */
export function reviewMoved(review: DevReviewState | undefined): string[] {
  const d = review?.changed.diff;
  if (!d) return [];
  return [...d.changed.map((p) => `~ ${p}`), ...d.added.map((p) => `+ ${p}`), ...d.removed.map((p) => `- ${p}`)];
}

/** What the baseline line says: since when and by whom a human last looked, or that there is none. */
export function baselineLine(review: DevReviewState | undefined): string {
  const c = review?.changed;
  if (!c || !c.baseline) return 'No approval or lock on record: the whole design is new to a reviewer.';
  return `Changed since the ${c.baseline === 'approval' ? 'last approval' : 'last lock'}${c.since ? ` (${c.since})` : ''}.`;
}

/** The moved specs plus a changed-component mark per id the server named, for tree markers. */
export function markedSpecs(moved: MovedSpec[], changedComponents: string[] | undefined): MovedSpec[] {
  const have = new Set(moved.filter((m) => m.mark !== '-').map((m) => m.id));
  const extra: MovedSpec[] = (changedComponents ?? [])
    .filter((id) => !have.has(id))
    .map((id) => ({ mark: '~' as const, path: id, folder: 'components', id }));
  return [...moved, ...extra];
}

/** What the agent review section says: the verdict, or that none was recorded. */
export function agentReviewLine(review: DevReviewState | undefined): string {
  const r = review?.readiness.agentReview;
  if (!r) return review?.readiness.settings.agentReview ? 'No agent review of this design yet.' : 'Agent review is off.';
  return r.verdict === 'approved' ? 'The agent review approved this design.' : 'The agent review asked for changes.';
}

/** The prompt a human pastes into a fresh session so an agent reviews the design. */
export function reviewPrompt(projectId: string, intent: string): string {
  return `Use the sdd-review skill to review the design of project ${projectId}. Intent of this change: ${intent.trim() || '(state the intent of this change)'}`;
}

/** Whether the review screen explains that an agent, not the human, approves: the setting says agent and nothing approves yet. */
export function agentApproves(review: DevReviewState | undefined): boolean {
  return !!review && !review.readiness.ready && review.readiness.settings.approver === 'agent';
}

const LEVEL_LABEL: Record<ApprovalSettingsLevel, string> = { project: 'this project', family: 'the family root', instance: 'the instance default', machine: 'this machine', default: 'the default' };

/** The level a setting came from, as the toggles show it. */
export function levelLabel(from: ApprovalSettingsLevel): string {
  return LEVEL_LABEL[from];
}

/** The body of POST /web/dev/approval-settings for flipping one toggle at a level. */
export function settingsBody(
  level: 'project' | 'machine', change: ApprovalSettingsOverride, reset?: boolean,
): { level: 'project' | 'machine'; change: ApprovalSettingsOverride; reset?: boolean } {
  return reset ? { level, change: {}, reset: true } : { level, change };
}

/** The toggled value of one setting, as the override to post. */
export function toggled(settings: ApprovalSettings, which: 'approver' | 'agentReview'): ApprovalSettingsOverride {
  return which === 'approver'
    ? { approver: settings.approver === 'human' ? 'agent' : 'human' }
    : { agentReview: !settings.agentReview };
}

// Copy references: what a human pastes into the agent conversation to name one thing in the design.

/** A component: `<subsystem>/<component>`. */
export function refComponent(subsystem: string, component: string): string {
  return `${subsystem}/${component}`;
}
/** A link between two components. */
export function refEdge(from: string, to: string, kind = 'dependsOn'): string {
  return `${from} -> ${to} (${kind})`;
}
/** A contract method of a component: `<component>.<method>`. */
export function refMethod(component: string, method: string): string {
  return `${component}.${method}`;
}
/** One narrative step: `<implementation>.<method> step <n>`, with ` -> <component>.<method>` when it calls a collaborator. */
export function refStep(implementation: string, method: string, step: number, component?: string, calledMethod?: string): string {
  const at = `${implementation}.${method} step ${step}`;
  return component && calledMethod ? `${at} -> ${component}.${calledMethod}` : at;
}

/** The reference builders the canvas engine offers its copy buttons (one source for the formats above). */
export const canvasRefs = {
  component: refComponent,
  edge: refEdge,
  method: refMethod,
  step: refStep,
};

/** The query string of GET /web/dev/review for the served project (no member) or a direct member project. */
export function reviewQuery(member?: string): string {
  return member ? `?member=${encodeURIComponent(member)}` : '';
}

/**
 * The body of POST /web/dev/review/approve for the served project or a direct member project: the
 * identity of the review shown (its readiness.stateId), so only the design the reviewer saw is approved.
 */
export function approveBody(expectedStateId: string, member?: string): { expectedStateId: string; member?: string } {
  return member ? { expectedStateId, member } : { expectedStateId };
}

/** Whether an Approve (or a Lock) was refused because the design moved since the review was shown. */
export function reviewStateMoved(err: unknown): boolean {
  return err instanceof Error && /^REVIEW_STATE_MOVED\b/.test(err.message);
}

/** What the reviewer is told when the design moved under the review they were reading. */
export const REVIEW_STATE_MOVED_LINE =
  'The design changed while you were reviewing it, so nothing was approved. The review now shows the new changes: look at them and approve again.';

/** The member projects the review screen can switch to: those that hold something to approve, by name. */
export function reviewableMembers(approval: Pick<DevApprovalData, 'members'> | undefined): string[] {
  return (approval?.members ?? []).filter((m) => m.approvable !== false).map(memberName);
}

// Project actions: the canvas sidebar's Actions tab on the dev page.

/** What the canvas asks actions for: the served system (its root panel) or a member project node (its alias). */
export type ProjectActionRef = { kind: 'system' } | { kind: 'member'; alias: string };

/** What the sidebar shows for one project: a status line and the buttons. */
export interface ProjectActions {
  status: string;
  actions: { id: string; label: string; primary?: boolean }[];
}

/** The approval status line and actions of the served system or a member project; null when the cockpit knows nothing of it. */
export function projectActionsFor(approval: DevApprovalData | undefined, review: DevReviewState | undefined, ref: ProjectActionRef): ProjectActions | null {
  if (!approval) return null;
  if (ref.kind === 'system') {
    const bar = barState(approval, review);
    const status = approvalStatusLine(approval) ?? '';
    const actions: ProjectActions['actions'] = [{ id: 'review', label: 'Review', primary: bar.action === 'review' }];
    if (bar.action === 'lock' || bar.action === 'ratify') {
      actions.push({ id: 'lock', label: bar.action === 'ratify' ? 'Lock to ratify' : 'Lock', primary: true });
    }
    return { status, actions };
  }
  const m = (approval.members ?? []).find((x) => x.alias === ref.alias || x.key === ref.alias);
  if (!m) return null;
  const name = memberName(m);
  const status =
    m.state === 'approved'
      ? `Member project ${name} is approved.`
      : `Member project ${name} ${m.state === 'never' ? 'is not approved' : 'changed since its approval'}.`;
  return { status, actions: m.approvable === false ? [] : [{ id: 'review', label: 'Review', primary: m.state !== 'approved' }] };
}
