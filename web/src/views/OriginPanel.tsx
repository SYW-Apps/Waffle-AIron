import { Badge, EmptyState } from '../ui';
import { ChangeRows } from './DevCockpit';
import { fieldEntries, originEmpty, originSections, reviewEntries, sourceLines, unchangedLine } from './originLogic';
import type { OriginReport } from '../types';

/**
 * Where a cloned project came from and how the clone and its source have moved apart. Shared by the hosted
 * project page (the report comes from `sdd_origin_diff` through the MCP bridge) and the dev page (GET /web/dev/origin).
 */
export function OriginPanel({ report }: { report: OriginReport }) {
  const sections = originSections(report);
  const review = reviewEntries(report);
  const fields = fieldEntries(report);
  return (
    <div className="stack-lg">
      <div className="stack-sm">
        {sourceLines(report).map((l) => (
          <p key={l} className={l.startsWith('Source not reached') ? 'hint' : undefined}>
            {l.startsWith('Source not reached') ? <Badge tone="warn">{l}</Badge> : l}
          </p>
        ))}
      </div>
      {originEmpty(report) ? (
        <EmptyState>Nothing has moved: the clone and its source still agree.</EmptyState>
      ) : (
        sections.map((s) => (
          <div key={s.key} className="stack-sm">
            <strong>
              {s.label} <Badge>{s.items.length}</Badge>
            </strong>
            <ul>
              {s.items.map((i) => (
                <li key={i}>
                  <code>{i}</code>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      <p className="hint">{unchangedLine(report)}</p>
      {review.length > 0 && (
        <div className="stack-sm">
          <strong>
            To review <Badge tone="warn">{review.length}</Badge>
          </strong>
          <ul>
            {review.map((r) => (
              <li key={r.spec}>
                <code>{r.spec}</code> <span className="dim">{r.reasons.join('; ')}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {fields.length > 0 && (
        <div className="stack-sm">
          <strong>Field changes</strong>
          {fields.map((f) => (
            <div key={f.spec}>
              <code>{f.spec}</code>
              <ChangeRows changes={f.changes} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
