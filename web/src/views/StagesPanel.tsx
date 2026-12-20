import { useState } from 'react';
import { mcpCall } from '../api';
import { DEMO } from '../demo/flag';
import {
  AsyncButton,
  AsyncView,
  Badge,
  Button,
  Checkbox,
  ConfirmButton,
  DataTable,
  ErrorNote,
  Field,
  Modal,
  Select,
  TextInput,
  useAsync,
  useToast,
} from '../ui';
import type { Checkpoint, CheckpointAnswer, PromotionOutcome, ResetOutcome, StageHolding } from '../types';
import {
  checkpointProjects,
  hasStages,
  impactSummary,
  notHeld,
  parseResetSource,
  promoteArgs,
  refusedForUnsaved,
  resetLines,
  resetSourceOptions,
  resetSourceText,
  stageRows,
  takeArgs,
  versionLabel,
  versionNumbers,
  type StageRow,
} from './stagesPanelLogic';

/**
 * The Stages tab of a hosted project: its stages with the version each holds and
 * its versions (promote from the stage below, revert, prune), and dev's
 * checkpoints (take, remove, reset dev to one or to a released version).
 *
 * Checkpoints are a section of this tab rather than a tab of their own: they are
 * dev's history beside the stages' history, and a reset names either a
 * checkpoint or a stage's version (`stage@number`), so the two read and act
 * together. A project without stages still has checkpoints, so the section shows
 * there too.
 *
 * Every write goes through the hosted MCP tools and every refusal (a missing
 * permission, a held version, unsaved changes) is the server's text, shown as
 * it is: nothing here repeats the permission model. The demo offers no writes.
 */

const err = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const when = (iso?: string): string => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

export function StagesPanel({ projectId }: { projectId: string }) {
  const channels = [`project:${projectId}`];
  const stages = useAsync<{ stages: StageHolding[] }>(() => mcpCall(projectId, 'sdd_stage_versions', {}), [projectId], channels);
  const checkpoints = useAsync<CheckpointAnswer>(() => mcpCall(projectId, 'sdd_checkpoint', { action: 'list' }), [projectId], channels);
  const reloadAll = () => {
    stages.reload();
    checkpoints.reload();
  };
  const [reset, setReset] = useState<string | null>(null);
  const writable = !DEMO;

  return (
    <div className="stack-lg">
      <section className="stack-sm">
        <h3>Stages</h3>
        <AsyncView state={stages}>
          {(d) =>
            hasStages(d.stages) ? (
              <div className="stack">
                <p className="hint">
                  Each stage above dev holds one released version. A promotion puts the version the stage below holds (dev's approved design, for the
                  first stage) into the stage as a new version; a revert puts back a version the stage held before.
                </p>
                {stageRows(d.stages)
                  .filter((r) => !r.dev)
                  .map((r) => (
                    <StageCard
                      key={r.stage}
                      projectId={projectId}
                      row={r}
                      writable={writable}
                      onChanged={reloadAll}
                      onReset={(source) => setReset(source)}
                    />
                  ))}
              </div>
            ) : (
              <p className="hint">
                This project declares no stages: it has only dev, so there is nothing to promote. Stages are project configuration (<code>stages</code> in
                its <code>project.yaml</code>, written with <code>sdd_configure_project</code>); once declared, each stage above dev shows here with its
                versions.
              </p>
            )
          }
        </AsyncView>
      </section>

      <section className="stack-sm">
        <div className="row-actions" style={{ justifyContent: 'space-between' }}>
          <h3>Checkpoints</h3>
          {writable && (
            <span className="row-actions">
              <TakeCheckpointButton projectId={projectId} onTaken={reloadAll} />
              <Button size="sm" onClick={() => setReset('')}>
                Reset dev…
              </Button>
            </span>
          )}
        </div>
        <p className="hint">
          A checkpoint is a named copy of dev's design (and its family's) to reset dev to. Unkept checkpoints beyond the project's cap are dropped,
          oldest first; a kept one stays until removed.
        </p>
        <AsyncView state={checkpoints}>
          {(a) => (
            <DataTable<Checkpoint>
              rows={a.checkpoints ?? []}
              rowKey={(c) => c.name}
              empty="No checkpoints yet."
              columns={[
                { key: 'name', header: 'Name', cell: (c) => <code>{c.name}</code> },
                { key: 'kept', header: 'Kept', cell: (c) => (c.kept ? <Badge tone="accent">kept</Badge> : <span className="hint">no</span>) },
                { key: 'at', header: 'Taken', cell: (c) => when(c.takenAt) },
                { key: 'by', header: 'By', cell: (c) => <>{c.takenBy}{c.via ? <span className="hint"> via {c.via}</span> : null}</> },
                { key: 'projects', header: 'Projects', cell: (c) => <span className="hint">{checkpointProjects(c)}</span> },
                ...(writable
                  ? [
                      {
                        key: 'actions',
                        header: '',
                        cell: (c: Checkpoint) => (
                          <span className="row-actions">
                            <Button size="sm" onClick={() => setReset(c.name)}>
                              Reset dev to it
                            </Button>
                            <RemoveCheckpoint projectId={projectId} name={c.name} onRemoved={reloadAll} />
                          </span>
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          )}
        </AsyncView>
      </section>

      {reset !== null && writable && (
        <ResetModal
          projectId={projectId}
          initial={reset}
          options={resetSourceOptions(checkpoints.data?.checkpoints ?? [], stages.data?.stages ?? [])}
          onClose={() => setReset(null)}
          onReset={reloadAll}
        />
      )}
    </div>
  );
}

// ── One stage ────────────────────────────────────────────────────────────────

type StageAction = { kind: 'promote' } | { kind: 'revert' } | { kind: 'prune' };

function StageCard(props: { projectId: string; row: StageRow; writable: boolean; onChanged: () => void; onReset: (source: string) => void }) {
  const { row } = props;
  const [action, setAction] = useState<StageAction | null>(null);
  const older = notHeld(row);
  return (
    <div className="syw-card stack-sm">
      <div className="row-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <span>
          <strong>{row.stage}</strong>{' '}
          {row.holds !== undefined ? <Badge tone="ok">holds {versionLabel(row.holds)}</Badge> : <Badge tone="neutral">holds nothing yet</Badge>}{' '}
          <span className="hint">promoted from {row.below}</span>
        </span>
        {props.writable && (
          <span className="row-actions">
            <Button size="sm" variant="primary" onClick={() => setAction({ kind: 'promote' })}>
              Promote from {row.below}
            </Button>
            {older.length > 0 && (
              <>
                <Button size="sm" onClick={() => setAction({ kind: 'revert' })}>
                  Revert…
                </Button>
                <Button size="sm" variant="danger" onClick={() => setAction({ kind: 'prune' })}>
                  Prune…
                </Button>
              </>
            )}
          </span>
        )}
      </div>
      {row.problems.length > 0 && (
        <ul className="finding-list">
          {row.problems.map((p, i) => (
            <li key={i}>
              <Badge tone="warn">problem</Badge> {p}
            </li>
          ))}
        </ul>
      )}
      <DataTable
        rows={row.versions}
        rowKey={(v) => v.version}
        empty="No versions yet: nothing was promoted into this stage."
        columns={[
          {
            key: 'version',
            header: 'Version',
            cell: (v) => (
              <>
                <code>{versionLabel(v.version)}</code> {v.version === row.holds && <Badge tone="ok">held</Badge>}
              </>
            ),
          },
          { key: 'at', header: 'Promoted', cell: (v) => when(v.at) },
          { key: 'by', header: 'By', cell: (v) => v.by ?? '' },
          {
            key: 'passes',
            header: '',
            cell: (v) => (v.passes ? null : <span className="hint">{v.problems.join('; ')}</span>),
          },
          ...(props.writable
            ? [
                {
                  key: 'reset',
                  header: '',
                  cell: (v: { version: string }) =>
                    /^\d+$/.test(v.version) ? (
                      <Button size="sm" variant="ghost" onClick={() => props.onReset(`${row.stage}@${v.version}`)}>
                        Reset dev to it
                      </Button>
                    ) : null,
                },
              ]
            : []),
        ]}
      />
      {action?.kind === 'promote' && <PromoteModal projectId={props.projectId} row={row} onClose={() => setAction(null)} onDone={props.onChanged} />}
      {action?.kind === 'revert' && <PromoteModal projectId={props.projectId} row={row} revert onClose={() => setAction(null)} onDone={props.onChanged} />}
      {action?.kind === 'prune' && <PruneModal projectId={props.projectId} row={row} onClose={() => setAction(null)} onDone={props.onChanged} />}
    </div>
  );
}

// ── Promote and revert ───────────────────────────────────────────────────────

/**
 * A promotion (or, with `revert`, a version put back): always a dry run first,
 * which shows the impact report; the promotion itself is offered only once the
 * dry run of exactly these inputs answered without a refusal. A promotion that
 * breaks consumers asks for a reason, which the dry run is run again with.
 */
function PromoteModal(props: { projectId: string; row: StageRow; revert?: boolean; onClose: () => void; onDone: () => void }) {
  const { row, revert } = props;
  const toast = useToast();
  const choices = notHeld(row).filter((v) => /^\d+$/.test(v.version));
  const [version, setVersion] = useState<string>(choices[0]?.version ?? '');
  const [reason, setReason] = useState('');
  // Once a dry run reports breaking consumers, the reason stays asked for until the dialog closes.
  const [reasonAsked, setReasonAsked] = useState(false);
  const [outcome, setOutcome] = useState<{ value: PromotionOutcome; dryRun: boolean } | null>(null);
  const [error, setError] = useState<string | undefined>();

  const args = (dryRun: boolean) =>
    promoteArgs(row.stage, { dryRun, ...(revert ? { version: versionNumbers([version])[0] } : {}), ...(reasonAsked ? { reason } : {}) });

  const edit = (fn: () => void) => {
    fn();
    setOutcome(null);
    setError(undefined);
  };

  async function run(dryRun: boolean) {
    setError(undefined);
    try {
      const value = await mcpCall<PromotionOutcome>(props.projectId, 'sdd_host_promote_stage', args(dryRun));
      setOutcome({ value, dryRun });
      const s = impactSummary(value);
      if (s.needsReason) setReasonAsked(true);
      if (!dryRun && s.state === 'promoted') {
        toast.ok(s.headline);
        props.onDone();
      }
    } catch (e) {
      setOutcome(null);
      setError(err(e));
    }
  }

  const summary = outcome ? impactSummary(outcome.value) : null;
  const done = outcome !== null && !outcome.dryRun && summary?.state === 'promoted';
  const reasonMissing = reasonAsked && reason.trim() === '';
  const ready = outcome !== null && outcome.dryRun && summary !== null && summary.state === 'answered' && !reasonMissing;
  const title = revert ? `Revert ${row.stage}` : `Promote ${row.below} → ${row.stage}`;

  const footer = (
    <>
      <Button onClick={props.onClose}>{done ? 'Close' : 'Cancel'}</Button>
      {!done && (
        <AsyncButton action={() => run(true)} disabled={(revert && version === '') || reasonMissing}>
          {outcome?.dryRun ? 'Dry run again' : 'Dry run'}
        </AsyncButton>
      )}
      {!done && (
        <AsyncButton variant="primary" action={() => run(false)} disabled={!ready}>
          {revert ? `Revert to #${version}` : 'Promote'}
        </AsyncButton>
      )}
    </>
  );

  return (
    <Modal title={title} onClose={props.onClose} footer={footer} wide>
      <div className="stack-sm">
        <p>
          {revert
            ? `Puts back a version ${row.stage} held before. `
            : `Puts the version ${row.below} holds${row.below === 'dev' ? " (dev's approved, locked design)" : ''} into ${row.stage} as its new version. `}
          The dry run shows what it would do and the consumers it would break, writing nothing; then confirm.
        </p>
        {revert && (
          <Field label="Version to put back">
            <Select
              value={version}
              options={choices.map((v) => ({ value: v.version, label: `${versionLabel(v.version)}${v.at ? ` · ${when(v.at)}` : ''}${v.by ? ` · ${v.by}` : ''}` }))}
              onChange={(v) => edit(() => setVersion(v))}
            />
          </Field>
        )}
        {reasonAsked && (
          <Field label="Reason (required)" hint="It breaks consumers: a reason promotes past them and is kept with the promotion. Run the dry run again with it.">
            <TextInput value={reason} placeholder="Why this goes ahead although consumers break" onChange={(v) => edit(() => setReason(v))} />
          </Field>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
        {outcome && summary && <ImpactReport outcome={outcome.value} dryRun={outcome.dryRun} />}
      </div>
    </Modal>
  );
}

/** The impact report of one promotion, dry run or written. */
function ImpactReport({ outcome, dryRun }: { outcome: PromotionOutcome; dryRun: boolean }) {
  const s = impactSummary(outcome);
  const tone = s.state === 'refused' ? 'bad' : s.state === 'promoted' ? 'ok' : s.state === 'held' ? 'neutral' : 'accent';
  return (
    <div className="stack-sm">
      <strong>
        {dryRun ? 'Dry run' : 'Result'} <Badge tone={tone}>{s.state === 'answered' ? (dryRun ? 'would promote' : 'not written') : s.state}</Badge>
      </strong>
      {s.state === 'refused' ? <ErrorNote>{s.headline}</ErrorNote> : <p>{s.headline}</p>}
      {s.breaking.length > 0 && (
        <div className="syw-card stack-sm">
          <h4>Consumers it breaks</h4>
          <ul className="finding-list">
            {s.breaking.map((b, i) => (
              <li key={i}>
                <code>{b.consumer}</code>
                {b.member && <span className="hint"> (consumer of member {b.member})</span>}
                <ul>
                  {b.uses.map((u, k) => (
                    <li key={k} className="hint">
                      {u}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
      {s.notes.length > 0 && (
        <ul className="finding-list">
          {s.notes.map((n, i) => (
            <li key={i} className="hint">
              {n}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Prune ────────────────────────────────────────────────────────────────────

function PruneModal(props: { projectId: string; row: StageRow; onClose: () => void; onDone: () => void }) {
  const { row } = props;
  const toast = useToast();
  const candidates = notHeld(row).filter((v) => /^\d+$/.test(v.version));
  const [picked, setPicked] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [removed, setRemoved] = useState<number[] | null>(null);

  async function prune() {
    setError(undefined);
    try {
      const r = await mcpCall<{ removed: number[] }>(props.projectId, 'sdd_host_stage_prune', { stage: row.stage, numbers: versionNumbers(picked) });
      setRemoved(r.removed);
      setConfirming(false);
      toast.ok(r.removed.length > 0 ? `Removed ${r.removed.map((n) => `#${n}`).join(', ')} from ${row.stage}.` : 'Nothing was removed.');
      props.onDone();
    } catch (e) {
      setConfirming(false);
      setError(err(e));
    }
  }

  const footer =
    removed !== null ? (
      <Button onClick={props.onClose}>Close</Button>
    ) : (
      <>
        <Button onClick={props.onClose}>Cancel</Button>
        {confirming ? (
          <>
            <span className="hint">Remove {picked.length} version(s)? This cannot be undone here.</span>
            <Button onClick={() => setConfirming(false)}>No</Button>
            <AsyncButton variant="danger" action={prune}>
              Yes, prune
            </AsyncButton>
          </>
        ) : (
          <Button variant="danger" disabled={picked.length === 0} onClick={() => setConfirming(true)}>
            Prune
          </Button>
        )}
      </>
    );

  return (
    <Modal title={`Prune ${row.stage}`} onClose={props.onClose} footer={footer}>
      <div className="stack-sm">
        <p>
          Removes versions {row.stage} does not hold now from its stage store. A pruned version can no longer be reverted to (unless it was exported
          first). The version held now is never offered.
        </p>
        {removed !== null ? (
          <p>{removed.length > 0 ? `Removed ${removed.map((n) => `#${n}`).join(', ')}.` : 'Nothing was removed.'}</p>
        ) : (
          candidates.map((v) => (
            <Checkbox
              key={v.version}
              checked={picked.includes(v.version)}
              label={
                <>
                  <code>{versionLabel(v.version)}</code>
                  <span className="hint">
                    {v.at ? ` · ${when(v.at)}` : ''}
                    {v.by ? ` · ${v.by}` : ''}
                  </span>
                </>
              }
              onChange={(c) => {
                setPicked((p) => (c ? [...p, v.version] : p.filter((x) => x !== v.version)));
                setConfirming(false);
              }}
            />
          ))
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
      </div>
    </Modal>
  );
}

// ── Checkpoints ──────────────────────────────────────────────────────────────

function TakeCheckpointButton(props: { projectId: string; onTaken: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [keep, setKeep] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function take() {
    setError(undefined);
    try {
      const a = await mcpCall<CheckpointAnswer>(props.projectId, 'sdd_checkpoint', takeArgs(name, keep));
      const taken = a.taken;
      toast.ok(
        taken
          ? `Checkpoint ${taken.checkpoint.name} taken${taken.dropped.length > 0 ? `; dropped ${taken.dropped.join(', ')} (over the cap)` : ''}.`
          : 'Checkpoint taken.',
      );
      setOpen(false);
      setName('');
      setKeep(false);
      props.onTaken();
    } catch (e) {
      setError(err(e));
    }
  }

  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        Take checkpoint
      </Button>
      {open && (
        <Modal
          title="Take a checkpoint"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <AsyncButton variant="primary" action={take}>
                Take
              </AsyncButton>
            </>
          }
        >
          <div className="stack-sm">
            <p>Copies dev's design as it stands (and every project member's of its family) under a name to reset to. It never changes dev.</p>
            <Field label="Name (optional)" hint="Lowercase letters, digits, '.', '_' and '-'. Empty: the UTC time.">
              <TextInput value={name} placeholder="before-refactor" onChange={setName} />
            </Field>
            <Checkbox checked={keep} label="Keep it until removed (outside the cap)" onChange={setKeep} />
            {error && <ErrorNote>{error}</ErrorNote>}
          </div>
        </Modal>
      )}
    </>
  );
}

function RemoveCheckpoint(props: { projectId: string; name: string; onRemoved: () => void }) {
  const toast = useToast();
  return (
    <ConfirmButton
      label="Remove"
      title={`Remove checkpoint ${props.name}`}
      message={<p>Removes the checkpoint {props.name}. Dev can no longer be reset to it.</p>}
      confirmLabel="Remove"
      action={async () => {
        await mcpCall<CheckpointAnswer>(props.projectId, 'sdd_checkpoint', { action: 'remove', name: props.name });
      }}
      onDone={() => {
        toast.ok(`Checkpoint ${props.name} removed.`);
        props.onRemoved();
      }}
      onError={toast.bad}
    />
  );
}

/**
 * Reset dev (and its family's) to a checkpoint or a released version: a dry run
 * first, which names what each project would be reset to; the reset is offered
 * only after a dry run of exactly these inputs. When the server refuses because
 * dev holds changes no checkpoint holds, discarding them is offered, plainly
 * marked as losing them.
 */
function ResetModal(props: { projectId: string; initial: string; options: { value: string; label: string }[]; onClose: () => void; onReset: () => void }) {
  const toast = useToast();
  const [text, setText] = useState(props.initial !== '' ? props.initial : props.options[0]?.value ?? '');
  const [discard, setDiscard] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [outcome, setOutcome] = useState<ResetOutcome | null>(null);
  const [error, setError] = useState<string | undefined>();
  const parsed = parseResetSource(text);

  const edit = (fn: () => void) => {
    fn();
    setOutcome(null);
    setError(undefined);
  };

  async function run(dryRun: boolean) {
    if (!parsed.source) return;
    setError(undefined);
    try {
      const value = await mcpCall<ResetOutcome>(props.projectId, 'sdd_reset_dev', {
        source: resetSourceText(parsed.source),
        ...(discard ? { discard: true } : {}),
        ...(dryRun ? { dryRun: true } : {}),
      });
      setOutcome(value);
      if (value.wrote) {
        toast.ok(`Dev was reset to ${value.source}.`);
        props.onReset();
      }
    } catch (e) {
      const message = err(e);
      if (refusedForUnsaved(message)) setUnsaved(true);
      setOutcome(null);
      setError(message);
    }
  }

  const done = outcome?.wrote === true;
  const ready = outcome !== null && !outcome.wrote;
  const known = props.options.some((o) => o.value === text);

  const footer = (
    <>
      <Button onClick={props.onClose}>{done ? 'Close' : 'Cancel'}</Button>
      {!done && (
        <AsyncButton action={() => run(true)} disabled={!parsed.source}>
          {outcome ? 'Dry run again' : 'Dry run'}
        </AsyncButton>
      )}
      {!done && (
        <AsyncButton variant="danger" action={() => run(false)} disabled={!ready}>
          {discard ? 'Reset dev, discarding its changes' : 'Reset dev'}
        </AsyncButton>
      )}
    </>
  );

  return (
    <Modal title="Reset dev" onClose={props.onClose} footer={footer} wide>
      <div className="stack-sm">
        <p>
          Replaces dev's design (its specs, catalogue, lock record, inputs and the policy of its configuration), and every project member's of its
          family, with the source's: all or nothing. Every other setting stays dev's. The lock comes with it, so no approval is owed.
        </p>
        {props.options.length > 0 && (
          <Field label="Reset to">
            <Select
              value={known ? text : ''}
              options={[...(known ? [] : [{ value: '', label: '(typed below)' }]), ...props.options]}
              onChange={(v) => v !== '' && edit(() => setText(v))}
            />
          </Field>
        )}
        <Field label="Source" hint="A checkpoint's name, or <stage>@<number> for a released version.">
          <TextInput value={text} placeholder="checkpoint name or staging@3" onChange={(v) => edit(() => setText(v))} />
        </Field>
        {parsed.problem && text.trim() !== '' && <p className="hint">{parsed.problem}</p>}
        {unsaved && (
          <div className="syw-alert syw-alert--warning stack-sm" role="alert">
            <span>
              Dev holds changes no checkpoint holds. Take a checkpoint first to keep them, or discard them: <strong>dev's unsaved changes are lost</strong>{' '}
              and cannot be recovered.
            </span>
            <Checkbox checked={discard} label="Discard dev's unsaved changes" onChange={(c) => edit(() => setDiscard(c))} />
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
        {outcome && (
          <div className="stack-sm">
            <strong>
              {outcome.wrote ? 'Result' : 'Dry run'} <Badge tone={outcome.wrote ? 'ok' : 'accent'}>{outcome.wrote ? 'reset' : 'would reset'}</Badge>
            </strong>
            <ul className="finding-list">
              {resetLines(outcome).map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Modal>
  );
}
