import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { ApiError, get, post } from '../api';
import { AsyncButton, AsyncView, Badge, Button, Field, MultiSelect, TextInput, useAsync, useToast, type MultiSelectOption } from '../ui';
import { useSession } from '../session';

// Review notices: the inbox bell in the hosted top bar, the `/r/<token>` review
// link route, and the notice settings (the instance's on the instance settings
// page, a project's on its review page). The server decides who may read or
// change what; this page shows what it answers.

/** What a notice tells its recipients the human now holds. */
export type ReviewNoticeKind = 'approval' | 'stopped';

/** One review notice as GET /web/inbox answers it. */
export interface ReviewNotice {
  id: string;
  projectId: string;
  stateId: string;
  kind: ReviewNoticeKind;
  reason: string;
  recipients: string[];
  raisedBy: string;
  via?: string;
  at: string;
  expiresAt: string;
  dismissedBy: string[];
}

/** Where an opened review link leads (GET /web/review-links/<token>). */
export interface ReviewLinkTarget {
  projectId: string;
  stateId: string;
  kind: ReviewNoticeKind;
  reason: string;
  moved: boolean;
}

/** The notice settings of one level (GET /web/review-notice-channels). */
export interface NoticeChannelView {
  publicUrl?: string;
  webhookUrl?: string;
  webhookSigned: boolean;
  inheritsWebhook: boolean;
  recipients?: string[];
  webhookSecretMissing: boolean;
}

/** A change to one level's notice settings (POST /web/review-notice-channels). */
export interface NoticeChannelChange {
  publicUrl?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  recipients?: string[];
}

/** The router state a review link hands the project's review page. */
export interface ReviewLinkState {
  reviewLink?: ReviewLinkTarget;
}

const INBOX_POLL_MS = 60_000;

/** The project's review page. */
function reviewPath(projectId: string): string {
  return `/projects/${encodeURIComponent(projectId)}/review`;
}

/** What a notice says the human holds, in a few words. */
function kindLabel(kind: ReviewNoticeKind): string {
  return kind === 'approval' ? 'waits for approval' : 'review stopped';
}

// ── the inbox bell ───────────────────────────────────────────────────────────

/**
 * The inbox bell in the hosted top bar: the count of the caller's review notices,
 * read on start, when the window regains focus and once a minute; its list names
 * each project, what waits, when and by whose agent, opens the review page on a
 * click and dismisses an entry.
 */
export function InboxBell() {
  const navigate = useNavigate();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inbox = useAsync<{ notices: ReviewNotice[] }>(() => get('/web/inbox'), [], ['inbox']);
  const { reload } = inbox;

  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(() => void reload(), INBOX_POLL_MS);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [reload]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // No inbox to show (a demo, an older server): no bell.
  if (inbox.error && !inbox.data) return null;
  const notices = inbox.data?.notices ?? [];

  async function dismiss(id: string) {
    await post('/web/inbox/dismiss', { noticeId: id });
    await reload();
  }

  return (
    <div className="hmenu inbox" ref={ref}>
      <button
        type="button"
        ref={triggerRef}
        className={`syw-button syw-button--ghost hmenu-trigger inbox-trigger ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-label={notices.length === 1 ? '1 design waits for you' : `${notices.length} designs wait for you`}
        aria-haspopup="true"
        aria-expanded={open}
      >
        <span className="inbox-bell" aria-hidden="true">🔔</span>
        {notices.length > 0 && <span className="inbox-count">{notices.length}</span>}
      </button>
      {open && (
        <div className="syw-popover hmenu-pop inbox-pop" role="group" aria-label="Designs waiting for you">
          <div className="hmenu-section">
            <div className="hmenu-label">Waiting for you</div>
            {notices.length === 0 && <p className="hint">No design waits for you.</p>}
            <ul className="inbox-list">
              {notices.map((n) => (
                <li key={n.id} className="inbox-item">
                  <button
                    type="button"
                    className="inbox-open"
                    onClick={() => {
                      setOpen(false);
                      navigate(reviewPath(n.projectId));
                    }}
                  >
                    <span className="inbox-head">
                      <strong>{n.projectId}</strong>
                      <Badge tone={n.kind === 'approval' ? 'accent' : 'warn'}>{kindLabel(n.kind)}</Badge>
                    </span>
                    {n.kind === 'stopped' && <span className="hint">{n.reason}</span>}
                    <span className="hint">
                      {new Date(n.at).toLocaleString()} · by {n.raisedBy}
                      {n.via ? ` (${n.via})` : ''}
                    </span>
                  </button>
                  <Button size="sm" variant="ghost" title="Dismiss" onClick={() => void dismiss(n.id).catch((e) => toast.bad(e instanceof Error ? e.message : String(e)))}>
                    Dismiss
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

// ── the review link route ────────────────────────────────────────────────────

/**
 * `/r/<token>`: a review link. The app shell only renders it signed in (signed
 * out, the sign-in screen remembers this page and comes back), then it opens
 * the project's review page, handing it whether the design moved since.
 */
export function ReviewLinkRoute() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let live = true;
    get<ReviewLinkTarget>(`/web/review-links/${encodeURIComponent(token)}`)
      .then((target) => {
        if (!live) return;
        const state: ReviewLinkState = { reviewLink: target };
        navigate(reviewPath(target.projectId), { replace: true, state });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setProblem(e instanceof ApiError && e.status === 404
          ? 'This review link is unknown or has expired, or the design was approved or locked since.'
          : e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [token, navigate]);

  if (!problem) return <div className="view-pad"><p className="hint">Opening the review…</p></div>;
  return (
    <div className="view-pad">
      <div className="syw-alert syw-alert--warning" role="alert">
        <span aria-hidden="true">⚠</span>
        <span>{problem}</span>
      </div>
    </div>
  );
}

/** On the review page a review link opened: what the notice said, and whether the design moved since. */
export function ReviewLinkNote({ projectId }: { projectId: string }) {
  const location = useLocation();
  const target = (location.state as ReviewLinkState | null)?.reviewLink;
  if (!target || target.projectId !== projectId) return null;
  return (
    <div className={`syw-alert ${target.moved ? 'syw-alert--warning' : 'syw-alert--info'}`} role="status">
      <span aria-hidden="true">{target.moved ? '⚠' : 'ℹ'}</span>
      <span>
        {target.reason}
        {target.moved ? ' The design moved since this notice: the page shows the design as it stands, which needs a review of its own.' : ''}
      </span>
    </div>
  );
}

// ── settings ─────────────────────────────────────────────────────────────────

/** The warning every reader of a level's settings sees while its webhook's signing secret is missing. */
function SecretMissingWarning({ view }: { view: NoticeChannelView }) {
  if (!view.webhookSecretMissing) return null;
  return (
    <div className="syw-alert syw-alert--warning" role="alert">
      <span aria-hidden="true">⚠</span>
      <span>
        The webhook {view.inheritsWebhook ? 'this project posts to (the instance’s)' : 'notices post to'} names a signing secret that is no longer
        stored: every delivery to it is refused until an instance administrator sets the secret again or turns signing off.
      </span>
    </div>
  );
}

/** The webhook fields an instance administrator edits at either level: the URL (shown as scheme and host) and the write-only secret. */
function WebhookFields(props: { view: NoticeChannelView; projectId?: string; onSaved: () => void }) {
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');

  async function save(change: NoticeChannelChange, done: string) {
    await post('/web/review-notice-channels', { change, ...(props.projectId ? { projectId: props.projectId } : {}) });
    setUrl('');
    setSecret('');
    toast.ok(done);
    props.onSaved();
  }

  const v = props.view;
  return (
    <div className="stack-sm">
      <p className="hint">
        Webhook:{' '}
        {v.webhookUrl ? (
          <>
            <code>{v.webhookUrl}</code> {v.webhookSigned ? <Badge tone="ok">signed</Badge> : <Badge tone="neutral">unsigned</Badge>}
          </>
        ) : v.inheritsWebhook ? (
          'none of its own: notices post to the instance’s webhook.'
        ) : (
          'none.'
        )}{' '}
        Only the scheme and host are shown: a chat tool’s webhook URL is itself a credential.
      </p>
      <Field label="Webhook URL" hint="http or https; the whole URL is kept but never shown again.">
        <TextInput value={url} onChange={setUrl} placeholder={v.webhookUrl ? 'Replace the webhook URL' : 'https://hooks.example.com/…'} />
      </Field>
      <Field label="Signing secret" hint="Write-only: the payload is signed with HMAC-SHA256 (X-Wairon-Signature). Empty and saved stops signing.">
        <TextInput type="password" value={secret} onChange={setSecret} placeholder={v.webhookSigned ? 'A secret is set' : 'No secret set'} />
      </Field>
      <div className="row-actions">
        <AsyncButton
          variant="primary"
          size="sm"
          disabled={url.trim() === '' && secret === ''}
          action={() => save({ ...(url.trim() ? { webhookUrl: url.trim() } : {}), ...(secret ? { webhookSecret: secret } : {}) }, 'Webhook saved')}
          onError={toast.bad}
        >
          Save webhook
        </AsyncButton>
        {v.webhookSigned && (
          <AsyncButton size="sm" variant="ghost" action={() => save({ webhookSecret: '' }, 'Signing turned off')} onError={toast.bad}>
            Turn signing off
          </AsyncButton>
        )}
        {v.webhookUrl && (
          <AsyncButton size="sm" variant="ghost" action={() => save({ webhookUrl: '' }, 'Webhook removed')} onError={toast.bad}>
            Remove webhook
          </AsyncButton>
        )}
      </div>
    </div>
  );
}

/** The instance's review notice settings (instance administrators): the public URL and the instance webhook. */
export function InstanceNoticeSettingsTab() {
  const toast = useToast();
  const state = useAsync<NoticeChannelView>(() => get('/web/review-notice-channels'), [], ['instance']);
  const [publicUrl, setPublicUrl] = useState<string>();

  return (
    <AsyncView state={state}>
      {(v) => (
        <div className="syw-card stack-lg">
          <p className="hint">
            When an agent’s wait reaches the point where only a human can go on, the instance raises one review notice: an inbox entry
            for the project’s recipients and, when a webhook is set, a post to it with a link to the review page.
          </p>
          <SecretMissingWarning view={v} />
          <Field label="Public URL" hint="The base URL review links are built on (http or https). Without it a webhook carries the link’s path only.">
            <TextInput value={publicUrl ?? v.publicUrl ?? ''} onChange={setPublicUrl} placeholder="https://wairon.example.com" />
          </Field>
          <div className="row-actions">
            <AsyncButton
              size="sm"
              variant="primary"
              disabled={publicUrl === undefined || publicUrl === (v.publicUrl ?? '')}
              action={async () => {
                await post('/web/review-notice-channels', { change: { publicUrl: (publicUrl ?? '').trim() } });
                setPublicUrl(undefined);
                toast.ok('Public URL saved');
                await state.reload();
              }}
              onError={toast.bad}
            >
              Save public URL
            </AsyncButton>
          </div>
          <h4>Instance webhook</h4>
          <WebhookFields view={v} onSaved={() => void state.reload()} />
        </div>
      )}
    </AsyncView>
  );
}

/**
 * A project's review notice settings (project administrators): its recipients
 * (the default named when none are set) and, for an instance administrator
 * only, its own webhook. The missing-secret warning shows to every reader.
 */
export function ProjectNoticeSettings({ projectId }: { projectId: string }) {
  const toast = useToast();
  const { adminVisible } = useSession();
  const enc = encodeURIComponent(projectId);
  const state = useAsync<NoticeChannelView>(() => get(`/web/review-notice-channels?projectId=${enc}`), [projectId], [`project:${projectId}`]);
  // The user list is an administrator's read; without it, recipients are typed as user ids.
  type UserRow = { id: string; displayName?: string; email?: string; status?: string };
  const users = useAsync<{ users: UserRow[] }>(
    () => get<{ users: UserRow[] }>('/web/admin/users').catch(() => ({ users: [] as UserRow[] })),
    [],
  );
  const [picked, setPicked] = useState<string[]>();
  const [typed, setTyped] = useState<string>();

  if (state.error && /forbidden/i.test(state.error)) {
    return <p className="hint">The review notice settings need project:admin over this project.</p>;
  }

  async function saveRecipients(list: string[]) {
    await post('/web/review-notice-channels', { projectId, change: { recipients: list } });
    setPicked(undefined);
    setTyped(undefined);
    toast.ok(list.length ? 'Recipients saved' : 'Back to the default recipients');
    await state.reload();
  }

  return (
    <AsyncView state={state}>
      {(v) => {
        const options: MultiSelectOption[] = (users.data?.users ?? [])
          .filter((u) => u.status === 'active')
          .map((u) => ({ value: u.id, label: u.displayName || u.id, ...(u.email ? { hint: u.email } : {}) }));
        const held = v.recipients ?? [];
        const current = picked ?? held;
        return (
          <section className="settings-cmd stack-sm">
            <SecretMissingWarning view={v} />
            <div className="settings-cmd-text">
              <strong>Recipients</strong>
              <span className="hint">
                {held.length
                  ? `Notices go to: ${held.join(', ')}.`
                  : 'Default: the user whose agent waited when they may approve this project, else every user who may.'}{' '}
                Only users who may read the project are ever notified.
              </span>
            </div>
            {options.length > 0 ? (
              <MultiSelect options={options} selected={current} onChange={setPicked} placeholder="Default recipients" />
            ) : (
              <Field label="Recipient user ids" hint="Comma-separated user record ids; empty returns to the default.">
                <TextInput value={typed ?? held.join(', ')} onChange={setTyped} />
              </Field>
            )}
            <div className="row-actions">
              <AsyncButton
                size="sm"
                variant="primary"
                disabled={picked === undefined && typed === undefined}
                action={() => saveRecipients(typed !== undefined
                  ? typed.split(',').map((s) => s.trim()).filter(Boolean)
                  : current)}
                onError={toast.bad}
              >
                Save recipients
              </AsyncButton>
              {held.length > 0 && (
                <AsyncButton size="sm" variant="ghost" action={() => saveRecipients([])} onError={toast.bad}>
                  Use the default
                </AsyncButton>
              )}
            </div>
            {adminVisible && (
              <>
                <strong>Project webhook</strong>
                <WebhookFields view={v} projectId={projectId} onSaved={() => void state.reload()} />
              </>
            )}
          </section>
        );
      }}
    </AsyncView>
  );
}
