import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { get, post } from '../api';
import { AsyncButton, AsyncView, Badge, Button, ErrorNote, Modal, Select, Spinner, useAsync, useToast, type Async } from '../ui';
import { SywSegmented } from '@syw/design-react';
import { ThemeSections } from '../ThemeControls';
import { copyText } from '../components/CopyId';
import type { ApprovalSettings, DesignReview, DevCommandResult, DevReviewState, DevStatus, FindingSeverity, MemberApproval, SpecChange } from '../types';
import {
  memberReviewOffer,
  agentApproves,
  agentReviewLine,
  diffSummary,
  reviewPrompt,
  type DiffToken,
  approveBody,
  reviewStateMoved,
  REVIEW_STATE_MOVED_LINE,
  barState,
  baselineLine,
  branchChipText,
  branchChangeNotice,
  bannerState,
  changeCount,
  designApproved,
  fieldChangeRow,
  fieldChangesOf,
  groupMoved,
  missingLine,
  offersApprove,
  isUnratified,
  levelLabel,
  lockBody,
  lockStateMoved,
  lockDialogState,
  readNewDesign,
  lockDialogNotice,
  type LockSnapshot,
  memberName,
  membersToLock,
  memberReason,
  movedKind,
  offersLockInPlace,
  parseMoved,
  projectActionsFor,
  refComponent,
  reviewMoved,
  reviewQuery,
  reviewableMembers,
  settingsBody,
  specRoute,
  toggled,
  type DevApprovalData,
  type MovedSpec,
  type ProjectActionRef,
  type ProjectActions,
  type ScopeNode,
} from './devCockpitLogic';
import {
  approveBlockLine,
  blockingCount,
  canvasPath,
  entryTarget,
  findingTarget,
  gateOf,
  REVIEW_GATES,
  serverDigestOf,
  groupChanges,
  readSeen,
  seenKey,
  shownAgentReview,
  specDigest,
  writeSeen,
  canvasTarget,
  type ChangeEntry,
  type MarkStore,
  type SpecRef,
} from './reviewLogic';
import { ChangeCard, ReviewReportCards, SeenMeter, SeverityCounts, useFindingRuling, type RuleFindings } from './ReviewCards';

/**
 * The `wairon dev` cockpit, browser side. Mounted only by the local dev shell (the session context says
 * `local`), because the server mounts the /web/dev/* routes only under dev mode. The whole page is the cockpit:
 *
 *  - CockpitProvider: reads the approval state (GET /web/dev/approval), the review state (GET /web/dev/review)
 *    and the approval settings on load and on every `project:<id>` / `reviews` realtime nudge (no polling), and
 *    shows the floating action bar on every view while there is something to approve: Review (then Approve) for
 *    a design no one approved yet, then Lock (the agent locks an approved design; the human may lock it
 *    themselves), and Lock to ratify an agent's lock.
 *  - LockModal: every lock is confirmed here - what moved since the last lock, the current warnings - then runs
 *    and shows the output. Nothing locks without the confirm.
 *  - ReviewScreen: a summary (specs changed, the agent review's state, findings, how many the reader has seen),
 *    the changed specs as cards by subsystem and component (each with Show in canvas, its field changes and a
 *    per-viewer seen mark), the agent reviewer's report as cards, the approval settings, and one Approve button
 *    while the design as it stands is not approved (never blocked by unseen specs).
 *  - ApprovalToggles: the header's two settings (who approves, agent review) with the level each came from.
 *  - LockInPlaceButton: the Lock action the specs and diagrams views carry.
 *  - SettingsCog: the header cog; appearance, the approval settings, plus Generate and Doctor --fix.
 */

const DEV_PROJECT_ID = 'local';

interface Findings {
  errors: any[];
  warnings: any[];
}

/**
 * The served project's findings as the lock judges them, read from the dev server's own route: it
 * validates on the validation thread, so an Approve clicked meanwhile is answered at once (an MCP
 * sdd_validate_tree call would hold the server until it finished).
 */
async function devFindings(): Promise<Findings> {
  const r = await get<{ issues?: Array<{ severity: string }> }>('/web/dev/findings');
  const issues = r.issues ?? [];
  return { errors: issues.filter((i) => i.severity === 'error'), warnings: issues.filter((i) => i.severity === 'warning') };
}

interface Cockpit {
  approval?: DevApprovalData;
  review?: DevReviewState;
  settings?: ApprovalSettings;
  nodes: ScopeNode[];
  /** Open the lock confirmation; `member` (a member project's alias) locks that member project. */
  openLock: (member?: string) => void;
  /** Open the review screen for the served project, or for a direct member project (its alias). */
  openReview: (member?: string) => void;
  /** Whether the header's settings panel is open, and whether it was asked to focus the approval section. */
  settingsOpen: boolean;
  settingsFocusApproval: boolean;
  /** Open (or close) the header settings panel; `focusApproval` scrolls it to the approval settings. */
  setSettingsOpen: (open: boolean, focusApproval?: boolean) => void;
  /** Read the approval, review and settings again; settles once all three show the new state. */
  reload: () => Promise<void>;
}

const CockpitContext = createContext<Cockpit | null>(null);

function useCockpit(): Cockpit {
  const c = useContext(CockpitContext);
  if (!c) throw new Error('useCockpit outside CockpitProvider');
  return c;
}

// ── Provider, bar ────────────────────────────────────────────────────────────

export function CockpitProvider(props: { children: ReactNode }) {
  const approvalState = useAsync<DevApprovalData | null>(
    () => get<DevApprovalData>('/web/dev/approval').catch(() => null),
    [],
    [`project:${DEV_PROJECT_ID}`, 'reviews'],
  );
  const reviewState = useAsync<DevReviewState | null>(
    () => get<DevReviewState>('/web/dev/review').catch(() => null),
    [],
    [`project:${DEV_PROJECT_ID}`, 'reviews'],
  );
  const settingsState = useAsync<ApprovalSettings | null>(
    () => get<ApprovalSettings>('/web/dev/approval-settings').catch(() => null),
    [],
    ['reviews'],
  );
  const approval = approvalState.data ?? undefined;
  const review = reviewState.data ?? undefined;
  const settings = settingsState.data ?? review?.readiness.settings;
  const toast = useToast();
  // A banner when the checkout's branch changes between two reads of the approval state.
  const lastBranch = useRef<{ seen: boolean; branch?: string }>({ seen: false });
  useEffect(() => {
    if (approvalState.data === undefined || approvalState.data === null) return;
    const branch = approvalState.data.branch;
    const notice = branchChangeNotice(lastBranch.current, branch);
    if (notice) toast.ok(notice);
    lastBranch.current = { seen: true, branch };
  }, [approvalState.data]);

  // The spec tree is only needed to place moved specs in a subsystem, i.e. while something moved.
  const need = !!approval && (!approval.approved || approval.verdict.drifted || membersToLock(approval).length > 0);
  const graph = useAsync<{ nodes: ScopeNode[] }>(
    async () => (need ? get<{ nodes: ScopeNode[] }>(`/web/graph?tier=project&projectId=${DEV_PROJECT_ID}&level=4`) : { nodes: [] }),
    [need],
    need ? [`project:${DEV_PROJECT_ID}`] : [],
  );
  const nodes = useMemo(() => graph.data?.nodes ?? [], [graph.data]);

  const [lock, setLock] = useState<{ member?: string } | null>(null);
  const [reviewOpen, setReviewOpen] = useState<{ member?: string } | null>(null);
  const [settingsPanel, setSettingsPanel] = useState({ open: false, focusApproval: false });
  const reload = async () => {
    await Promise.all([approvalState.reload(), reviewState.reload(), settingsState.reload()]);
  };

  const ctx: Cockpit = {
    approval,
    review,
    settings,
    nodes,
    openLock: (member) => setLock({ member }),
    openReview: (member) => setReviewOpen({ member }),
    settingsOpen: settingsPanel.open,
    settingsFocusApproval: settingsPanel.focusApproval,
    setSettingsOpen: (open, focusApproval = false) => setSettingsPanel({ open, focusApproval: open && focusApproval }),
    reload,
  };
  const bar = barState(approval, review);
  const changes = changeCount(approval);

  return (
    <CockpitContext.Provider value={ctx}>
      {props.children}
      {bar.show && !reviewOpen && !lock && (
        <div className="syw-card cockpit-bar" role="status">
          <div className="cockpit-bar-text">
            <strong>{bar.line}</strong>
            {approval?.branch && <span className="dim"> on {approval.branch}</span>}
            {bar.action === 'review' && approval?.verdict.text && approval.verdict.drifted && (
              <span className="dim"> {firstLine(approval.verdict.text)}</span>
            )}
          </div>
          {changes > 0 && <ChangesButton approval={approval} nodes={nodes} />}
          {bar.action === 'review' && (
            <Button size="sm" variant="primary" onClick={() => ctx.openReview(undefined)}>
              Review
            </Button>
          )}
          {(bar.action === 'lock' || bar.action === 'ratify') && (
            <Button size="sm" variant="primary" onClick={() => ctx.openLock(undefined)}>
              {bar.action === 'ratify' ? 'Lock to ratify' : 'Lock'}
            </Button>
          )}
          <MemberReviewMenu
            members={membersToLock(approval)}
            primary={bar.action === 'none'}
            opensUp
            onReview={(name) => ctx.openReview(name)}
          />
        </div>
      )}
      {reviewOpen && <ReviewScreen initialMember={reviewOpen.member} onClose={() => setReviewOpen(null)} />}
      {lock && (
        <LockModal
          initialMember={lock.member}
          stateId={review?.readiness.stateId}
          run={async (member, stateId) => {
            const res = await post<DevCommandResult>('/web/dev/commands', lockBody(stateId, member));
            reload();
            return res;
          }}
          onClose={() => setLock(null)}
        />
      )}
    </CockpitContext.Provider>
  );
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
}

// ── Copy reference ───────────────────────────────────────────────────────────

/** Copies one reference to the clipboard and says so (or says it could not): what the canvas's copy buttons call. */
export function useCopyRef(): (text: string) => Promise<void> {
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  return useMemo(
    () => async (text: string) => {
      if (await copyText(text)) toastRef.current.ok(`Copied: ${text}`);
      else toastRef.current.bad('Could not copy to the clipboard');
    },
    [],
  );
}

/** A small button copying one reference (a component, an edge, a step) to paste into the agent conversation. */
export function CopyRef(props: { text: string; label?: string }) {
  const copy = useCopyRef();
  return (
    <button
      type="button"
      className="syw-button syw-button--ghost btn-sm copy-ref"
      aria-label={`Copy reference ${props.text}`}
      title={`Copy: ${props.text}`}
      onClick={(e) => {
        e.stopPropagation();
        void copy(props.text);
      }}
    >
      {props.label ?? 'Copy ref'}
    </button>
  );
}

// ── Changes: list, panel, banner ───────────────────────────────────────────────

const MARK_TITLE: Record<MovedSpec['mark'], string> = {
  '~': 'changed since the baseline',
  '+': 'added since the baseline',
  '-': 'removed since the baseline',
};

/** A before or after value: short ones inline, long ones collapsed. */
function FieldValue(props: { v: { text: string; long: boolean } }) {
  return props.v.long ? (
    <details className="field-value">
      <summary className="dim">{firstLine(props.v.text).slice(0, 120)}{props.v.text.length > 120 || props.v.text.includes('\n') ? ' ...' : ''}</summary>
      <pre className="cmd-output">{props.v.text}</pre>
    </details>
  ) : (
    <code className="field-value">{props.v.text}</code>
  );
}

function DiffTokens(props: { tokens: DiffToken[] }) {
  return (
    <>
      {props.tokens.map((t, n) =>
        t.op === 'same' ? <span key={n}>{t.text}</span> : t.op === 'del' ? <del key={n} className="diff-del">{t.text}</del> : <ins key={n} className="diff-add">{t.text}</ins>,
      )}
    </>
  );
}

/** A changed text: the summary line holds the changed words with a little context, the opened body the whole text, marked. */
function DiffValue(props: { tokens: DiffToken[] }) {
  return (
    <details className="field-value field-diff">
      <summary><DiffTokens tokens={diffSummary(props.tokens)} /></summary>
      <pre className="cmd-output"><DiffTokens tokens={props.tokens} /></pre>
    </details>
  );
}

/**
 * The field-level changes of one changed spec: path, kind, and before -> after. Without them (the server could not
 * say, or the spec was added or removed) the spec reads as changed as a whole.
 */
export function FieldChanges(props: { review?: DevReviewState; spec: MovedSpec }) {
  if (props.spec.mark !== '~') return null;
  const changes = fieldChangesOf(props.review, props.spec);
  if (!changes) return <div className="field-changes dim">changed as a whole</div>;
  return <ChangeRows changes={changes} />;
}

/** A spec's field changes as rows: path, kind, and before -> after. */
export function ChangeRows(props: { changes: SpecChange[] }) {
  const changes = props.changes;
  if (changes.length === 0) return null;
  return (
    <ul className="field-changes">
      {changes.map((c, n) => {
        const r = fieldChangeRow(c);
        return (
          <li key={`${c.path}:${n}`} className="field-change">
            <code className="field-path">{c.path}</code> <span className="dim">{r.change}</span>
            {r.diff ? (
              <DiffValue tokens={r.diff} />
            ) : r.before && (
              <>
                {' '}
                <FieldValue v={r.before} />
              </>
            )}
            {!r.diff && r.before && r.after && <span className="dim"> -&gt; </span>}
            {!r.diff && r.after && (
              <>
                {' '}
                <FieldValue v={r.after} />
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Moved specs grouped by subsystem; a spec opens on the Specs page, a removed one is struck through, a component copies its reference. */
function ChangeList(props: { moved: MovedSpec[]; nodes: ScopeNode[]; onOpen: (kind: string, id: string) => void; review?: DevReviewState; collapsible?: boolean }) {
  const groups = groupMoved(props.moved, props.nodes);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const allOpen = groups.length > 0 && groups.every((g) => open[g.subsystem]);
  const wrap = (g: { subsystem: string; items: MovedSpec[] }, children: ReactNode) =>
    props.collapsible ? (
      <details
        key={g.subsystem || "(other)"}
        className="change-group"
        open={!!open[g.subsystem]}
        onToggle={(e) => {
          const o = (e.currentTarget as HTMLDetailsElement).open;
          setOpen((cur) => (!!cur[g.subsystem] === o ? cur : { ...cur, [g.subsystem]: o }));
        }}
      >
        <summary className="change-group-head">
          {g.subsystem || 'Other'} <span className="dim">({g.items.length} spec{g.items.length === 1 ? '' : 's'} changed)</span>
        </summary>
        {children}
      </details>
    ) : (
      <div key={g.subsystem || "(other)"} className="change-group">
        <span className="change-group-head">{g.subsystem || 'Other'}</span>
        {children}
      </div>
    );
  return (
    <div className="change-list">
      {props.collapsible && groups.length > 0 && (
        <div>
          <Button size="sm" onClick={() => setOpen(Object.fromEntries(groups.map((g) => [g.subsystem, !allOpen])))}>
            {allOpen ? 'Collapse all' : 'Expand all'}
          </Button>
        </div>
      )}
      {groups.map((g) => wrap(g, g.items.map((m) => {
            const kind = movedKind(m);
            const label = (
              <>
                <span className={`change-mark mark-${m.mark === '~' ? 'chg' : m.mark === '+' ? 'add' : 'del'}`} aria-hidden="true">{m.mark}</span>
                <span className="change-name">{m.id}</span>
                {m.folder && <span className="dim change-folder">{m.folder}</span>}
              </>
            );
            const item = m.mark !== '-' && kind ? (
              <button type="button" className="change-item" title={`${MARK_TITLE[m.mark]} - open`} onClick={() => props.onOpen(kind, m.id)}>
                {label}
              </button>
            ) : (
              <span className={m.mark === '-' ? 'change-item is-removed' : 'change-item'} title={MARK_TITLE[m.mark]}>
                {label}
              </span>
            );
            return (
              <div key={m.path} className="change-row">
                {item}
                {m.mark !== '-' && m.folder === 'components' && g.subsystem && <CopyRef text={refComponent(g.subsystem, m.id)} />}
                {props.review && <FieldChanges review={props.review} spec={m} />}
              </div>
            );
          })))}
    </div>
  );
}

/** The floating bar's "N changes" button and its popover: changed specs by subsystem, drifted member projects with Lock. */
function ChangesButton(props: { approval?: DevApprovalData; nodes: ScopeNode[] }) {
  const { openReview } = useCockpit();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const n = changeCount(props.approval);
  const moved = parseMoved(props.approval?.verdict.moved);
  const members = membersToLock(props.approval);
  return (
    <div className="changes-wrap" ref={rootRef}>
      <Button size="sm" onClick={() => setOpen((o) => !o)}>
        {n} change{n === 1 ? '' : 's'}
      </Button>
      {open && (
        <div className="syw-popover changes-pop" role="group" aria-label="Changes since the last lock">
          {moved.length > 0 && (
            <ChangeList
              moved={moved}
              nodes={props.nodes}
              onOpen={(kind, id) => {
                setOpen(false);
                nav(specRoute(kind, id));
              }}
            />
          )}
          {members.length > 0 && (
            <div className="change-group">
              <span className="change-group-head">Member projects</span>
              {members.map((m) => (
                <div key={m.key} className="change-member">
                  <span className="change-name">{memberName(m)}</span>
                  <span className="dim">{memberReason(m)}</span>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setOpen(false);
                      openReview(memberName(m));
                    }}
                  >
                    Review
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Review for the member projects whose own approval is owed: one member is its own "Review <member>" button; more
 * are one "Review members (N)" button opening a menu of them, each with why it is owed, so the bar and the banner
 * stay one row however many members a family has.
 */
function MemberReviewMenu(props: { members: MemberApproval[]; primary: boolean; opensUp?: boolean; onReview: (member: string) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const offer = memberReviewOffer(props.members);
  if (offer.kind === 'none') return null;
  const variant = props.primary ? 'primary' : undefined;
  if (offer.kind === 'single') {
    const m = props.members[0];
    return (
      <Button size="sm" variant={variant} title={memberReason(m)} onClick={() => props.onReview(memberName(m))}>
        {offer.label}
      </Button>
    );
  }
  return (
    <div className="member-review-wrap" ref={rootRef}>
      <button
        type="button"
        className={`syw-button btn-sm ${props.primary ? 'syw-button--primary' : ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {offer.label} ▾
      </button>
      {open && (
        <div className={`syw-popover member-review-pop ${props.opensUp ? 'opens-up' : ''}`} role="menu" aria-label="Member projects to review">
          {props.members.map((m) => (
            <div key={m.key} className="change-member" role="none">
              <span className="change-name">{memberName(m)}</span>
              <span className="dim">{memberReason(m)}</span>
              <button
                type="button"
                className="syw-button syw-button--primary btn-sm"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  props.onReview(memberName(m));
                }}
              >
                Review
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The specs page's approval banner: nothing while the design is approved, ratified and unchanged; otherwise one
 * row with what changed, a Show changes toggle, and Review (not approved yet) or Lock.
 */
export function ApprovalBanner() {
  const { approval, review, nodes, openLock, openReview } = useCockpit();
  const nav = useNavigate();
  const [showList, setShowList] = useState(false);
  const b = bannerState(approval);
  if (!b.show) return null;
  const moved = parseMoved(approval?.verdict.moved);
  const bar = barState(approval, review);
  return (
    <div className="syw-alert syw-alert--warning lock-banner approval-banner" role="status">
      <div className="approval-banner-row">
        <span className="approval-banner-text">{b.text}</span>
        <span className="syw-header__spacer" />
        {moved.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setShowList((v) => !v)}>
            {showList ? 'Hide changes' : 'Show changes'}
          </Button>
        )}
        {bar.action === 'review' && (
          <Button size="sm" variant="primary" onClick={() => openReview(undefined)}>
            Review
          </Button>
        )}
        {(bar.action === 'lock' || bar.action === 'ratify') && (
          <Button size="sm" variant="primary" onClick={() => openLock(undefined)}>
            {bar.action === 'ratify' ? 'Lock to ratify' : 'Lock'}
          </Button>
        )}
        <MemberReviewMenu members={b.members} primary={bar.action === 'none'} onReview={(name) => openReview(name)} />
      </div>
      {showList && moved.length > 0 && (
        <ChangeList moved={moved} nodes={nodes} onOpen={(kind, id) => nav(specRoute(kind, id))} />
      )}
    </div>
  );
}

// ── Lock in place ────────────────────────────────────────────────────────────

/**
 * The Lock action of the specs and diagrams views. Shows only while the design is unlocked or moved, or an
 * agent's lock awaits ratification. A design no one approved yet opens the review screen (Approve) instead.
 */
export function LockInPlaceButton() {
  const { approval, review, openLock, openReview } = useCockpit();
  if (!offersLockInPlace(approval)) return null;
  if (isUnratified(approval) && !approval?.verdict.drifted) {
    return (
      <Button size="sm" variant="primary" title="A human runs the lock on the design the agent locked" onClick={() => openLock()}>
        Lock to ratify
      </Button>
    );
  }
  if (!designApproved(review)) {
    return (
      <Button size="sm" variant="primary" title="Review what changed and approve the design" onClick={() => openReview(undefined)}>
        Review
      </Button>
    );
  }
  return (
    <Button size="sm" variant="primary" title="Approved - the agent locks it; lock it yourself instead" onClick={() => openLock()}>
      Lock
    </Button>
  );
}

/** The dev approval state, for views that show it as a line (the floating bar carries the Lock). */
export function useApproval(): DevApprovalData | undefined {
  return useCockpit().approval;
}

/**
 * The canvas sidebar's project actions (its Actions tab): the approval status of the served system and of each
 * member project, with Review (and Lock) opening the cockpit's own screens. `key` changes when the answers do.
 */
export function useProjectActions(): {
  projectActions: (ref: ProjectActionRef) => ProjectActions | null;
  onProjectAction: (ref: ProjectActionRef, actionId: string) => void;
  projectActionsKey: string;
} {
  const { approval, review, openReview, openLock } = useCockpit();
  return {
    projectActions: (ref) => projectActionsFor(approval, review, ref),
    onProjectAction: (ref, actionId) => {
      if (actionId === 'lock') {
        openLock(undefined);
        return;
      }
      if (actionId !== 'review') return;
      if (ref.kind === 'system') {
        openReview(undefined);
        return;
      }
      const m = (approval?.members ?? []).find((x) => x.alias === ref.alias || x.key === ref.alias);
      openReview(m ? memberName(m) : ref.alias);
    },
    projectActionsKey: JSON.stringify([approval?.approved, approval?.verdict.drifted, approval?.ratified, approval?.members, review?.readiness.ready, review?.readiness.missing]),
  };
}

/** The review state (the components that changed since the baseline, the readiness), for marking them. */
export function useReviewState(): DevReviewState | undefined {
  return useCockpit().review;
}

/** The header's branch chip: the checkout's branch (or a detached HEAD's short commit). Absent outside a git checkout. */
export function BranchChip() {
  const approval = useCockpit().approval;
  const text = branchChipText(approval);
  if (!text) return null;
  const detached = !approval?.branch;
  return (
    <span className="syw-chip badge badge-neutral branch-chip" data-tip={detached ? 'Detached HEAD' : 'Current git branch'} tabIndex={0}>
      <span aria-hidden="true">⎇</span>
      <span className="branch-chip-name">{text}</span>
    </span>
  );
}

/** The spec-tree nodes the cockpit holds (loaded while something moved), for placing a view in a subsystem. */
export function useScopeNodes(): ScopeNode[] {
  return useCockpit().nodes;
}

// ── Lock confirmation ────────────────────────────────────────────────────────

export function LockModal(props: {
  /** Lock this member project (its alias) instead of the served project. */
  initialMember?: string;
  /** The approval identity of the review the page shows: the lock locks only that design. */
  stateId?: string;
  run: (member: string | undefined, stateId: string) => Promise<DevCommandResult>;
  onClose: () => void;
  /** Called when the modal is closed after a lock that succeeded. */
  onLocked?: () => void;
}) {
  const { approval } = useCockpit();
  const member = props.initialMember;
  const ratify = !member && isUnratified(approval);
  const [phase, setPhase] = useState<'confirm' | 'running' | 'done'>('confirm');
  const [result, setResult] = useState<DevCommandResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const opened = useAsync<Findings>(async () => {
    return devFindings();
  }, []);
  const moved = parseMoved(approval?.verdict.moved);
  // The identity the dialog shows, snapshotted with its findings: Confirm locks exactly this one, and
  // only the human's Show the new design adopts a newer one — nothing re-arms Confirm on its own.
  const [openedId] = useState<string | undefined>(props.stateId);
  const [snapshot, setSnapshot] = useState<LockSnapshot<Findings> | undefined>(undefined);
  const shown = snapshot ? snapshot.stateId : openedId;
  // The findings shown are the read the snapshot holds: the one the dialog opened with until a new one is adopted.
  const findings: Async<Findings> = snapshot
    ? { data: snapshot.findings, loading: false, error: undefined, reload: async () => undefined }
    : opened;
  const [refreshing, setRefreshing] = useState(false);
  const dialog = lockDialogState(shown, props.stateId, refreshing, phase === 'running');
  const notice = lockDialogNotice(shown, props.stateId);
  async function showNewDesign() {
    setRefreshing(true);
    setFailure(null);
    // One read, adopted with the identity it was read for; a failed read keeps the old snapshot (Confirm stays off) and says why.
    const next = await readNewDesign(snapshot, props.stateId, devFindings);
    if (next.error === undefined && next.snapshot) {
      setSnapshot(next.snapshot);
      setResult(null);
      setPhase('confirm');
    } else {
      setFailure(`The new design's findings could not be read, so nothing changed and Confirm stays off: ${next.error ?? 'no findings'}`);
    }
    setRefreshing(false);
  }

  async function confirm() {
    if (!dialog.canConfirm || shown === undefined) return;
    setPhase('running');
    setFailure(null);
    try {
      const ran = await props.run(member, shown);
      if (!ran.ok && lockStateMoved(ran.output)) {
        setFailure('The design changed since this dialog was opened, so nothing was locked. Show the new design, review its findings, and lock again.');
      }
      setResult(ran);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
    setPhase('done');
  }
  const close = () => {
    if (phase === 'running') return;
    if (result?.ok) props.onLocked?.();
    props.onClose();
  };

  return (
    <Modal
      wide
      title={member ? `Lock member project ${member}` : ratify ? 'Lock to ratify' : 'Lock the design'}
      onClose={close}
      footer={
        <>
          <Button onClick={close} disabled={phase === 'running'}>
            {phase === 'done' ? 'Close' : 'Cancel'}
          </Button>
          {phase !== 'done' && (
            <Button variant="primary" onClick={confirm} disabled={!dialog.canConfirm}>
              {phase === 'running' ? <Spinner inline /> : 'Confirm lock'}
            </Button>
          )}
        </>
      }
    >
      <div className="stack-lg">
        {phase === 'confirm' && failure && <ErrorNote>{failure}</ErrorNote>}
        {notice !== null && phase !== 'running' && (
          <div className="row-actions">
            <p className="hint review-blocked">
              {notice === 'changed'
                ? 'The design changed: review the new findings before you lock. Confirm stays off until you do.'
                : 'This dialog opened before the design was read: read its findings before you lock. Confirm stays off until you do.'}
            </p>
            <Button onClick={() => void showNewDesign()} disabled={refreshing}>
              {refreshing ? <Spinner inline /> : notice === 'changed' ? 'Show the new design' : 'Show the design'}
            </Button>
          </div>
        )}
        {phase === 'confirm' && (
          <>
            <p className="hint">
              {ratify
                ? 'An agent locked this design: no human stands behind it yet. Locking it again records your git identity as the approver and ratifies it.'
                : 'Locking approves the design as it is now and records your git identity as the approver. Nothing is locked until you confirm.'}
              {approval?.approvedAt
                ? ` Last locked ${approval.approvedBy ? `by ${approval.approvedBy} ` : ''}${new Date(approval.approvedAt).toLocaleString()}.`
                : ''}
            </p>
            <section className="stack-sm">
              <h4>Changed since the last lock</h4>
              {member ? (
                <p className="hint">A member project is locked at its own folder; its changes are listed there. Lock this project after it, as its pin of the member changes.</p>
              ) : moved.length === 0 ? (
                <p className="hint">{approval?.approved ? 'No spec has changed since the last lock.' : 'The design has no lock yet.'}</p>
              ) : (
                <pre className="cmd-output">{moved.map((m) => `${m.mark} ${m.path}`).join('\n')}</pre>
              )}
            </section>
            <section className="stack-sm">
              <h4>Current findings</h4>
              <FindingsList state={findings} />
            </section>
          </>
        )}
        {phase === 'running' && (
          <p>
            <Spinner inline /> Running the lock...
          </p>
        )}
        {phase === 'done' && (
          <section className="stack-sm">
            {failure ? (
              <ErrorNote>{failure}</ErrorNote>
            ) : (
              <h4>
                lock <Badge tone={result?.ok ? 'ok' : 'bad'}>{result?.ok ? 'locked' : 'failed'}</Badge>
              </h4>
            )}
            {result && <pre className="cmd-output">{result.output.join('\n') || '(no output)'}</pre>}
          </section>
        )}
      </div>
    </Modal>
  );
}

function FindingsList(props: { state: ReturnType<typeof useAsync<Findings>> }) {
  return (
    <AsyncView state={props.state}>
      {(f) => (
        <>
          <p>
            <Badge tone={f.errors.length ? 'bad' : 'ok'}>{f.errors.length} errors</Badge>{' '}
            <Badge tone={f.warnings.length ? 'warn' : 'ok'}>{f.warnings.length} warnings</Badge>
          </p>
          {[
            ...f.errors.map((i) => ({ i, sev: 'error' as const })),
            ...f.warnings.map((i) => ({ i, sev: 'warn' as const })),
          ]
            .slice(0, 30)
            .map(({ i, sev }, n) => (
              <div key={n} className="review-finding">
                <div className="finding-row">
                  <span className={`syw-chip badge ${sev === 'error' ? 'badge-bad' : 'badge-warn'}`}>{sev}</span>
                  {i.code ? <code className="syw-chip badge badge-neutral finding-code">{i.code}</code> : null}
                </div>
                <div className="finding-msg">{i.message}</div>
                {i.specId ? <span className="finding-meta">{i.specId}</span> : null}
              </div>
            ))}
        </>
      )}
    </AsyncView>
  );
}

// ── Approval settings ────────────────────────────────────────────────────────

/**
 * The two approval settings: who approves (human | agent) and agent review (on | off), each with the level it
 * came from, and a choice of which level a change is written at (this project or this machine).
 */
export function ApprovalSettingsPanel() {
  const { settings, reload } = useCockpit();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const rounds = settings?.reviewRounds ?? 5;
  const [roundsDraft, setRoundsDraft] = useState(String(rounds));
  useEffect(() => { setRoundsDraft(String(rounds)); }, [rounds]);
  if (!settings) return <p className="hint">The approval settings are not available.</p>;
  const ownSomewhere = settings.approverFrom === 'project' || settings.agentReviewFrom === 'project' || settings.reviewGateFrom === 'project'
    || settings.reviewRoundsFrom === 'project' || settings.notifyFrom === 'project';
  const gate = gateOf(settings);
  const notify = settings.notify !== false;

  // The round cap is written when the field is left or Enter is pressed; a value that is not a whole number of at least 1 is
  // refused here, naming it, as the core refuses it.
  function commitRounds() {
    if (busy) return;
    const text = roundsDraft.trim();
    if (text === String(rounds)) return;
    if (!/^\d+$/.test(text) || Number(text) < 1) {
      toast.bad(`The review round cap is a whole number of rounds, at least 1 (got "${roundsDraft}").`);
      setRoundsDraft(String(rounds));
      return;
    }
    const n = Number(text);
    void apply(settingsBody('project', { reviewRounds: n }), `A review series of this project now stops after ${n} round${n === 1 ? '' : 's'} without approving.`);
  }

  // Every change is written for this project only, saved at once, and confirmed with a toast. The machine
  // default stays the CLI's (`wairon approval --machine`), so a click here never changes other projects.
  async function apply(body: ReturnType<typeof settingsBody>, done: string) {
    setBusy(true);
    try {
      await post<ApprovalSettings>('/web/dev/approval-settings', body);
      toast.ok(done);
      reload();
    } catch (e) {
      toast.bad(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="settings-cmd approval-settings">
      <p className="hint">
        For this project only. A change is saved as soon as you pick it. A member project without its own setting follows its family root.
      </p>
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>Who approves</strong>
          <span className="hint">
            {settings.approver === 'human'
              ? 'A human approves; the agent then locks.'
              : 'An agent approves; the lock stays unratified until a human runs it.'}{' '}
            {originLine(settings.approverFrom, settings.approverRoot)}
          </span>
        </div>
        <SywSegmented
          aria-label="Who approves"
          value={settings.approver}
          options={[{ value: 'human', label: 'Human' }, { value: 'agent', label: 'Agent' }]}
          onChange={(v) => {
            if (busy || v === settings.approver) return;
            void apply(settingsBody('project', toggled(settings, 'approver')), `${v === 'agent' ? 'An agent' : 'A human'} now approves this project.`);
          }}
        />
      </div>
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>Agent review</strong>
          <span className="hint">
            {settings.agentReview ? 'An agent review (the sdd-review skill, in a fresh context) comes before the lock.' : 'No agent review is required before the lock.'}{' '}
            {originLine(settings.agentReviewFrom, settings.agentReviewRoot)}
          </span>
        </div>
        <SywSegmented
          aria-label="Agent review"
          value={settings.agentReview ? 'on' : 'off'}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
          onChange={(v) => {
            if (busy || (v === 'on') === settings.agentReview) return;
            void apply(settingsBody('project', toggled(settings, 'agentReview')), `Agent review is now ${v} for this project.`);
          }}
        />
      </div>
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>Review gate</strong>
          <span className="hint">
            Open agent-review findings at {gate} or above block approval; lower ones are shown but do not.{' '}
            {originLine(settings.reviewGateFrom ?? 'default', settings.reviewGateRoot)}
          </span>
        </div>
        <SywSegmented
          aria-label="Review gate"
          value={gate}
          options={REVIEW_GATES.map((g) => ({ value: g, label: g[0].toUpperCase() + g.slice(1) }))}
          onChange={(v) => {
            if (busy || v === gate) return;
            void apply(settingsBody('project', { reviewGate: v as FindingSeverity }), `Findings at ${v} or above now block approval of this project.`);
          }}
        />
      </div>
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>Review round cap</strong>
          <span className="hint">
            A review series that runs {rounds} round{rounds === 1 ? '' : 's'} without approving stops, and the agent brings its ledger to you.{' '}
            {originLine(settings.reviewRoundsFrom ?? 'default', settings.reviewRoundsRoot)}
          </span>
        </div>
        <input
          className="syw-input review-rounds-input"
          type="number"
          min={1}
          step={1}
          aria-label="Review round cap"
          value={roundsDraft}
          disabled={busy}
          onChange={(e) => setRoundsDraft(e.target.value)}
          onBlur={commitRounds}
          onKeyDown={(e) => { if (e.key === 'Enter') commitRounds(); }}
        />
      </div>
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>Desktop notification</strong>
          <span className="hint">
            {notify
              ? 'An agent waiting for your approval shows one desktop notification, linking this page.'
              : 'An agent waiting for your approval shows no desktop notification.'}{' '}
            {originLine(settings.notifyFrom ?? 'default', settings.notifyRoot)}
          </span>
        </div>
        <SywSegmented
          aria-label="Desktop notification"
          value={notify ? 'on' : 'off'}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
          onChange={(v) => {
            if (busy || (v === 'on') === notify) return;
            void apply(settingsBody('project', { notify: v === 'on' }), `Desktop notifications are now ${v} for this project.`);
          }}
        />
      </div>
      {ownSomewhere ? (
        <div className="settings-cmd-row">
          <div className="settings-cmd-text">
            <span className="hint">Drop this project's own settings to follow its family root, or this machine's default.</span>
          </div>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => apply(settingsBody('project', {}, true), "This project's own approval settings were cleared.")}>
            Clear own settings
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/** Where a setting in force came from, as one sentence. */
function originLine(from: ApprovalSettings['approverFrom'], root?: string): string {
  if (from === 'family') return `Follows the family project at ${root ?? 'an enclosing folder'}.`;
  if (from === 'project') return 'Set for this project.';
  return `From ${levelLabel(from)}.`;
}

/**
 * The header's approval indicator (who approves, agent review). The settings live in one place, the header
 * settings panel: a click opens it focused on the approval section.
 */
export function ApprovalToggles() {
  const { settings, settingsOpen, setSettingsOpen } = useCockpit();
  if (!settings) return null;
  return (
    <button
      type="button"
      className={`syw-button syw-button--ghost btn-sm approval-toggles ${settingsOpen ? 'is-open' : ''}`}
      aria-haspopup="true"
      aria-expanded={settingsOpen}
      onClick={() => setSettingsOpen(true, true)}
      data-tip={`Approval: ${settings.approver} approves (from ${levelLabel(settings.approverFrom)}); agent review ${settings.agentReview ? 'on' : 'off'} (from ${levelLabel(settings.agentReviewFrom)}); review gate ${gateOf(settings)}. Click to change.`}
    >
      <span>{settings.approver} approves</span>
      <span className="dim"> · review {settings.agentReview ? 'on' : 'off'}</span>
    </button>
  );
}

// ── Review screen ────────────────────────────────────────────────────────────

/** An agent review's report as cards (shared with the hosted review page): findings, then the claims verified and not verified. */
export function ReviewFindings(props: {
  r: DesignReview;
  resolve?: (f: { ref: string; spec?: string }) => SpecRef | null;
  onJump?: (t: SpecRef) => void;
  gate?: FindingSeverity;
  rule?: RuleFindings;
}) {
  return <ReviewReportCards r={props.r} resolve={props.resolve} onJump={props.onJump} gate={props.gate} rule={props.rule} />;
}

/**
 * The dev page's ruling calls on the agent review of the design as it stands, for the served project or a
 * direct member project; reload reads the review again (the page's state and, for a member, its own read).
 */
export function useDevFindingRuling(review: DevReviewState | undefined, member?: string, reloadMember?: () => unknown): RuleFindings | undefined {
  const { reload } = useCockpit();
  return useFindingRuling({
    path: '/web/dev/review/rule',
    review: review?.readiness.agentReview,
    scope: member ? { member } : undefined,
    reload: () => Promise.all([reload(), reloadMember?.()]),
  });
}

function AgentReviewSection(props: { review: DevReviewState; resolve: (f: { ref: string; spec?: string }) => SpecRef | null; onJump: (t: SpecRef) => void; rule?: RuleFindings }) {
  const shown = shownAgentReview(props.review);
  return (
    <section className="stack-sm review-section">
      <h4>Agent reviewer's report</h4>
      {!shown ? (
        <p className="hint">{agentReviewLine(props.review)}</p>
      ) : (
        <>
          {!shown.current && (
            <p className="hint">This report is of an earlier version of the design; the design changed since, so a new review is owed.</p>
          )}
          <ReviewFindings
            r={shown.review}
            resolve={props.resolve}
            onJump={props.onJump}
            gate={shown.current ? gateOf(props.review.readiness.settings) : undefined}
            rule={shown.current ? props.rule : undefined}
          />
        </>
      )}
    </section>
  );
}

/** The review screen's header: what changed, the agent review's state, the findings, and how much the reader has seen. */
function ReviewSummary(props: { review: DevReviewState; changed: number; seen: number; validator?: Findings }) {
  const shown = shownAgentReview(props.review);
  const r = shown?.review;
  const gate = gateOf(props.review.readiness.settings);
  const series = props.review.readiness.series;
  return (
    <section className="review-summary" aria-label="Review summary">
      <div className="review-stat">
        <span className="review-stat-label">Changed</span>
        <strong className="review-stat-value">{props.changed} spec{props.changed === 1 ? '' : 's'}</strong>
        <span className="hint">{baselineLine(props.review)}</span>
      </div>
      <div className="review-stat">
        <span className="review-stat-label">Agent review</span>
        {r ? (
          <>
            <span className="review-stat-value">
              <Badge tone={r.verdict === 'approved' ? 'ok' : 'warn'}>{r.verdict === 'approved' ? 'approved' : 'changes requested'}</Badge>
              {!shown!.current && <Badge tone="neutral">earlier version</Badge>}
            </span>
            <span className="hint">
              {r.reviewer.name || r.reviewer.id}, {new Date(r.at).toLocaleString()}
            </span>
            {r.round !== undefined && (
              <span className="hint">
                Round {r.round}{series ? ` of ${series.cap}` : ''}{r.kind ? `, a ${r.kind} round` : ''}
              </span>
            )}
          </>
        ) : (
          <span className="hint">{agentReviewLine(props.review)}</span>
        )}
      </div>
      <div className="review-stat">
        <span className="review-stat-label">Findings</span>
        <span className="review-stat-value">
          <SeverityCounts findings={r?.report?.findings} gate={gate} />
          {props.validator && (
            <>
              <Badge tone={props.validator.errors.length ? 'bad' : 'ok'}>{props.validator.errors.length} errors</Badge>
              <Badge tone={props.validator.warnings.length ? 'warn' : 'ok'}>{props.validator.warnings.length} warnings</Badge>
            </>
          )}
        </span>
      </div>
      {props.changed > 0 && (
        <div className="review-stat">
          <span className="review-stat-label">Seen by you</span>
          <SeenMeter seen={props.seen} total={props.changed} />
        </div>
      )}
    </section>
  );
}

/**
 * The review series' notices in the review screen: a sweep round owed after an approving delta round, and, when the
 * series stopped converging while the agent review asks for changes, a banner saying why, that the decision is the
 * human's, and the ledger folded under its count.
 */
function SeriesNotices(props: { review: DevReviewState }) {
  const readiness = props.review.readiness;
  const series = readiness.series;
  if (!series) return null;
  const latest = readiness.lastAgentReview ?? readiness.agentReview;
  const stopped = series.stopped !== undefined && latest != null && latest.verdict !== 'approved';
  return (
    <>
      {!stopped && series.next === 'sweep' && (
        <p className="review-sweep" role="status">
          The agent review approves from a delta round: a sweep round, reading the whole change cold once more, is owed before the lock.
        </p>
      )}
      {stopped && (
        <section className="review-stopped" role="alert" aria-label="Review series stopped">
          <strong>The review series stopped converging: {series.stopped}.</strong>
          <span>
            The agent starts no other reviewer. The decision is yours: more rounds (raise the review round cap), fixing chosen findings,
            ignoring the rest and approving, or checking chosen findings by hand.
          </span>
          {series.ledger.length > 0 && (
            <details className="review-fold">
              <summary>Ledger <span className="review-count">{series.ledger.length}</span></summary>
              <ul className="ledger-list">
                {series.ledger.map((entry) => (
                  <li key={entry.id} className="ledger-entry">
                    <span className="series-id">{entry.id}</span>
                    <Badge tone={entry.status === 'open' ? 'warn' : 'neutral'}>{entry.status}</Badge>
                    <span className="hint">{entry.severity}{entry.security ? ', security' : ''}</span>
                    <code className="review-ref">{entry.ref}</code>
                    <span className="hint">
                      {entry.firstRound === entry.lastRound ? `round ${entry.firstRound}` : `rounds ${entry.firstRound}–${entry.lastRound}`}
                    </span>
                    <span>{entry.text}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}
    </>
  );
}

/** This viewer's browser storage, or null where it is blocked (a private window, blocked site data). */
function viewerStore(): MarkStore | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

/**
 * The viewer's seen marks on the changed specs: one storage entry per spec, keyed by project, path and the
 * spec's current digest, so a mark clears when that spec changes again. Kept in memory too, so marks still
 * work for this view when storage is blocked.
 */
function useSeenMarks(project: string, review: DevReviewState | undefined, moved: MovedSpec[]) {
  const store = useMemo(viewerStore, []);
  const keys = useMemo(() => new Map(moved.map((m) => [m.path, seenKey(project, m.path, specDigest(review, m, serverDigestOf(review, m.path)))])), [project, review, moved]);
  const [local, setLocal] = useState<Record<string, boolean>>({});
  const isSeen = (path: string): boolean => {
    const k = keys.get(path);
    if (!k) return false;
    return k in local ? local[k] : readSeen(store, k);
  };
  const setSeen = (path: string, seen: boolean) => {
    const k = keys.get(path);
    if (!k) return;
    writeSeen(store, k, seen);
    setLocal((cur) => ({ ...cur, [k]: seen }));
  };
  const count = moved.filter((m) => isSeen(m.path)).length;
  return { isSeen, setSeen, count };
}

/** The changed specs as cards, by subsystem then component. */
function WhatChanged(props: {
  review: DevReviewState;
  moved: MovedSpec[];
  nodes: ScopeNode[];
  isSeen: (path: string) => boolean;
  setSeen: (path: string, seen: boolean) => void;
  onShow: (t: { route: string; focus?: string }) => void;
  onOpen: (kind: string, id: string) => void;
}) {
  const groups = groupChanges(props.moved, props.nodes, props.review);
  const card = (e: ChangeEntry) => {
    const target = entryTarget(e, props.nodes);
    const kind = movedKind(e.spec);
    const hasFields = e.spec.mark === '~';
    return (
      <ChangeCard
        key={e.spec.path}
        entry={e}
        seen={props.isSeen(e.spec.path)}
        onSeen={(v) => props.setSeen(e.spec.path, v)}
        onShow={target ? () => props.onShow(target) : undefined}
        onOpen={e.spec.mark !== '-' && kind ? () => props.onOpen(kind, e.spec.id) : undefined}
        changes={hasFields ? () => <FieldChanges review={props.review} spec={e.spec} /> : undefined}
      />
    );
  };
  return (
    <div className="review-groups">
      {groups.map((g) => (
        <section key={g.subsystem || '(other)'} className="review-group">
          <h5 className="review-group-head">
            <span>{g.subsystem || 'Not placed in a subsystem'}</span>
            <span className="review-count">{g.count}</span>
          </h5>
          {g.own.length > 0 && <div className="review-cards">{g.own.map(card)}</div>}
          {g.components.map((c) => (
            <div key={c.component} className="review-component">
              <div className="review-component-head">
                <span className="review-component-name">{c.component}</span>
                {g.subsystem && <CopyRef text={refComponent(g.subsystem, c.component)} />}
              </div>
              <div className="review-cards">{c.entries.map(card)}</div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/** Shown when an agent approves: what the human does instead of Approve, with the prompt to hand to a reviewer session. */
function AgentApprovesBox(props: { projectId: string }) {
  const [intent, setIntent] = useState('');
  const prompt = reviewPrompt(props.projectId, intent);
  return (
    <section className="stack-sm agent-approves">
      <p>
        <strong>Under these settings an agent approves, not you.</strong> Ask the author agent to hand the design to a reviewer, or paste this prompt into a
        fresh session in this project:
      </p>
      <label className="stack-sm">
        <span className="hint">Intent of this change</span>
        <input className="syw-input" type="text" value={intent} placeholder="One or two sentences" onChange={(e) => setIntent(e.target.value)} />
      </label>
      <pre className="cmd-output">{prompt}</pre>
      <div>
        <CopyRef text={prompt} label="Copy prompt" />
      </div>
    </section>
  );
}

function ReviewScreen(props: { onClose: () => void; initialMember?: string }) {
  const toast = useToast();
  const { approval, review: servedReview, nodes: cockpitNodes, reload, setSettingsOpen } = useCockpit();
  // The review screen shows the served project, or switches to one of its member projects.
  const [member, setMember] = useState<string | undefined>(props.initialMember);
  const memberReview = useAsync<DevReviewState | null>(
    () => (member ? get<DevReviewState>(`/web/dev/review${reviewQuery(member)}`).catch(() => null) : Promise.resolve(null)),
    [member],
    [`project:${DEV_PROJECT_ID}`, 'reviews'],
  );
  const review = member ? memberReview.data ?? undefined : servedReview;
  const memberChoices = reviewableMembers(approval);
  const nav = useNavigate();
  const [lockOpen, setLockOpen] = useState(false);
  // The member an Approve was served for in this dialog (null: the served project), before the review read shows it.
  const [approvedHere, setApprovedHere] = useState<{ member?: string } | null>(null);
  const findings = useAsync<Findings>(
    async () => devFindings(),
    [],
    [`project:${DEV_PROJECT_ID}`],
  );
  // The spec tree places the changed specs and resolves the reviewer's references. The cockpit holds it while
  // something moved; otherwise (a report on an unchanged design) the screen reads it itself.
  const ownGraph = useAsync<{ nodes: ScopeNode[] }>(
    async () => (cockpitNodes.length > 0 ? { nodes: [] } : get<{ nodes: ScopeNode[] }>(`/web/graph?tier=project&projectId=${DEV_PROJECT_ID}&level=4`).catch(() => ({ nodes: [] }))),
    [cockpitNodes.length > 0],
  );
  const nodes = cockpitNodes.length > 0 ? cockpitNodes : ownGraph.data?.nodes ?? [];
  const moved = useMemo(() => parseMoved(reviewMoved(review)), [review]);
  const seenProject = `${approval?.projectName ?? DEV_PROJECT_ID}${member ? `/${member}` : ''}`;
  const seen = useSeenMarks(seenProject, review, moved);
  const servedApproval = approvedHere !== null && approvedHere.member === member;
  const approved = designApproved(review) || servedApproval;
  const canApprove = offersApprove(review) && !servedApproval;
  // A member project's specs are not on this project's canvas: Show in canvas is the served project's only.
  const goCanvas = member
    ? undefined
    : (t: { route: string; focus?: string }) => {
        props.onClose();
        nav(canvasPath(DEV_PROJECT_ID, t));
      };
  const resolve = (f: { ref: string; spec?: string }) => findingTarget(f, nodes);
  const rule = useDevFindingRuling(review, member, member ? memberReview.reload : undefined);
  // Open findings at or above the gate in the agent review of the design as it stands block Approve.
  const blocking = blockingCount(review);
  const blockLine = approveBlockLine(review);
  const jump = (t: SpecRef) => {
    const target = canvasTarget(t.kind, t.id, nodes);
    if (target && goCanvas) goCanvas(target);
    else {
      props.onClose();
      nav(specRoute(t.kind, t.id));
    }
  };

  async function approve() {
    if (!review) return;
    let recorded: DesignReview;
    try {
      recorded = await post<DesignReview>('/web/dev/review/approve', approveBody(review.readiness.stateId, member));
    } catch (err) {
      if (!reviewStateMoved(err)) throw err;
      // The design moved under the review shown: read it again (the seen marks are kept per spec digest) and ask again.
      toast.bad(REVIEW_STATE_MOVED_LINE);
      await Promise.all([reload(), memberReview.reload()]);
      return;
    }
    // The Approve response itself says the approval is recorded: the screen shows it now, and the review
    // read that follows (which also tells what the lock still needs) refreshes in the background.
    if (recorded.verdict === 'approved') setApprovedHere({ member });
    toast.ok(member ? `Approved ${member}` : 'Approved');
    // Once the review read lands it is the truth again (a design edited since shows Approve once more).
    void Promise.all([reload(), memberReview.reload()]).finally(() => setApprovedHere(null));
  }

  return (
    <>
      <Modal
        wide
        title="Review the design"
        onClose={props.onClose}
        footer={
          <div className="review-footer">
            <Button onClick={props.onClose}>Close</Button>
            {moved.length > 0 && <SeenMeter seen={seen.count} total={moved.length} />}
            <span className="review-footer-status">
              {approved && <span className="hint">{review && designApproved(review) ? 'Approved - the agent locks it.' : 'Approved.'}</span>}
              {!approved && review && !canApprove && <span className="hint">{missingLine(review)}</span>}
              {!approved && canApprove && blockLine && <span className={blocking > 0 ? 'hint review-blocked' : 'hint'}>{blockLine}</span>}
            </span>
            {canApprove && (
              <AsyncButton variant="primary" action={approve} onError={toast.bad} disabled={blocking > 0}>
                Approve
              </AsyncButton>
            )}
            {review && (
              <Button
                variant={approved ? 'primary' : undefined}
                title="Lock the design yourself, in one step (what wairon lock does)"
                onClick={() => setLockOpen(true)}
              >
                Lock it yourself
              </Button>
            )}
          </div>
        }
      >
        <div className="stack-lg review-screen">
          {memberChoices.length > 0 && (
            <section className="stack-sm">
              <h4>Project</h4>
              <Select
                value={member ?? ''}
                onChange={(v) => setMember(v === '' ? undefined : v)}
                options={[{ value: '', label: 'This project' }, ...memberChoices.map((m) => ({ value: m, label: `Member: ${m}` }))]}
              />
            </section>
          )}
          {!review ? (
            <p className="hint">The review state is not available.</p>
          ) : (
            <>
              <ReviewSummary review={review} changed={moved.length} seen={seen.count} validator={findings.data} />
              <SeriesNotices review={review} />
              {agentApproves(review) && <AgentApprovesBox projectId={member ?? approval?.projectName ?? 'this project'} />}
              <section className="stack-sm review-section">
                <h4>What changed</h4>
                {moved.length === 0 ? (
                  <p className="hint">No spec has changed.</p>
                ) : (
                  <WhatChanged
                    review={review}
                    moved={moved}
                    nodes={nodes}
                    isSeen={seen.isSeen}
                    setSeen={seen.setSeen}
                    onShow={(t) => goCanvas?.(t)}
                    onOpen={(kind, id) => {
                      props.onClose();
                      nav(specRoute(kind, id));
                    }}
                  />
                )}
                {review.readiness.missing.length > 0 && (
                  <p className="hint">Before the agent can lock: {review.readiness.missing.join(' ')}</p>
                )}
              </section>
              <AgentReviewSection review={review} resolve={resolve} onJump={jump} rule={rule} />
              <section className="stack-sm review-section">
                <h4>Approval settings</h4>
                <p className="hint">
                  {review.readiness.settings.approver} approves; agent review {review.readiness.settings.agentReview ? 'on' : 'off'}; findings at{' '}
                  {gateOf(review.readiness.settings)} or above block approval; a review series stops after{' '}
                  {review.readiness.settings.reviewRounds ?? 5} rounds without approving.{' '}
                  {member ? `These are ${member}'s own settings.` : (
                  <button
                    type="button"
                    className="syw-button syw-button--ghost btn-sm"
                    onClick={() => {
                      props.onClose();
                      setSettingsOpen(true, true);
                    }}
                  >
                    Change in settings
                  </button>
                  )}
                </p>
              </section>
            </>
          )}
          <section className="stack-sm review-section">
            <h4>Current findings</h4>
            <FindingsList state={findings} />
          </section>
          {approval && isUnratified(approval) && <p className="hint">The lock on record was taken by an agent and is unratified.</p>}
        </div>
      </Modal>
      {lockOpen && (
        <LockModal
          initialMember={member}
          stateId={review?.readiness.stateId}
          run={async (m, stateId) => {
            const res = await post<DevCommandResult>('/web/dev/commands', lockBody(stateId, m));
            await Promise.all([reload(), memberReview.reload()]);
            return res;
          }}
          onLocked={() => {
            toast.ok('Locked');
            props.onClose();
          }}
          onClose={() => setLockOpen(false)}
        />
      )}
    </>
  );
}

// ── Settings cog ─────────────────────────────────────────────────────────────

const SETTINGS_COMMANDS: { id: 'generate' | 'doctor'; label: string; explain: string }[] = [
  { id: 'generate', label: 'Generate', explain: 'Refreshes the generated guides, skills and context files from the specs.' },
  { id: 'doctor', label: 'Doctor --fix', explain: 'Finishes unfinished transactions and repairs signatures, type spellings and stale guides.' },
];

function CommandRunner(props: { id: 'generate' | 'doctor'; label: string; explain: string; busy: string | null; setBusy: (id: string | null) => void }) {
  const toast = useToast();
  const [result, setResult] = useState<DevCommandResult | null>(null);

  async function run() {
    props.setBusy(props.id);
    setResult(null);
    try {
      const res = await post<DevCommandResult>('/web/dev/commands', { command: props.id });
      setResult(res);
      if (res.ok) toast.ok(`${props.label} finished`);
      else toast.bad(`${props.label} failed`);
    } catch (e) {
      toast.bad(e instanceof Error ? e.message : String(e));
    } finally {
      props.setBusy(null);
    }
  }

  return (
    <section className="settings-cmd">
      <div className="settings-cmd-row">
        <div className="settings-cmd-text">
          <strong>{props.label}</strong>
          <span className="hint">{props.explain}</span>
        </div>
        <Button size="sm" disabled={props.busy !== null} onClick={run}>
          {props.busy === props.id ? <Spinner inline /> : 'Run'}
        </Button>
      </div>
      {result && (
        <>
          <Badge tone={result.ok ? 'ok' : 'bad'}>{result.ok ? 'ok' : 'failed'}</Badge>
          <pre className="cmd-output">{result.output.join('\n') || '(no output)'}</pre>
        </>
      )}
    </section>
  );
}

/** The header cog: opens the settings panel (appearance; Generate and Doctor --fix in dev mode). */
export function SettingsCog() {
  const { settingsOpen: open, settingsFocusApproval, setSettingsOpen } = useCockpit();
  const setOpen = (v: boolean | ((o: boolean) => boolean)) => setSettingsOpen(typeof v === 'function' ? v(open) : v);
  const approvalRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Read when the page loads and again on each opening, so the panel renders its sections at once
  // instead of showing only Appearance until the read lands.
  const status = useAsync<DevStatus | null>(
    () => get<DevStatus>('/web/dev/status').catch(() => null),
    [open],
  );
  const dev = !!status.data?.devMode;
  const triggerRef = useRef<HTMLButtonElement>(null);

  const rootRef = useRef<HTMLDivElement>(null);

  // Opened from the header's approval chip: bring the approval section into view and focus it once it renders
  // (it renders after the dev status loads).
  useEffect(() => {
    if (!open || !settingsFocusApproval || !dev || !approvalRef.current) return;
    approvalRef.current.scrollIntoView?.({ block: 'nearest' });
    approvalRef.current.focus({ preventScroll: true });
  }, [open, settingsFocusApproval, dev]);

  // Closes on an outside press (captured, so the canvas cannot swallow it), on Escape, from the close
  // button, and from the cog (a toggle). The theme flyout is portaled to <body>: a press in it is inside,
  // and so is the header's approval chip, which opens this panel.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (rootRef.current?.contains(t) || t?.closest?.('.tmenu-panel') || t?.closest?.('.approval-toggles')) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="hmenu" ref={rootRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`syw-button syw-button--ghost hmenu-trigger settings-cog ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-label="Settings"
        aria-haspopup="true"
        aria-expanded={open}
        data-tip="Settings"
      >
        <span className="cog" aria-hidden="true">⚙</span>
      </button>
      {open && (
        <div className="syw-popover hmenu-pop settings-pop" role="group" aria-label="Settings">
          <div className="settings-pop-head">
            <strong>Settings</strong>
            <button
              type="button"
              className="syw-button syw-button--ghost btn-sm"
              aria-label="Close settings"
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
              }}
            >
              ✕
            </button>
          </div>
          <div className="settings-pop-body">
            <ThemeSections />
            {dev && (
              <div ref={approvalRef} tabIndex={-1} className="approval-focus" aria-label="Approval settings">
                <ApprovalSettingsPanel />
              </div>
            )}
            {dev && SETTINGS_COMMANDS.map((c) => <CommandRunner key={c.id} {...c} busy={busy} setBusy={setBusy} />)}
          </div>
          {status.data?.version && (
            <div
              className="settings-pop-foot"
              data-tip="The wairon version this dev server runs. A server started before an install keeps its old version: restart wairon dev to pick up the new one."
              tabIndex={0}
            >
              wairon {status.data.version}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
