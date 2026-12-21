import { files } from '../io/index.js';
import { aiDir } from '../utils/fs.js';
import { parseYaml, serializeYaml } from '../utils/yaml.js';
import type { ApprovalApprover } from './approval-settings.js';
import type { DesignReview, ReviewSeries } from './reviews.js';

// ---------------------------------------------------------------------------
// Review Store (sdd_core)
//
// The latest reviews of the bound project's design, held per checkout in its
// .wai/.local/ folder (kept out of git by .wai/.gitignore): the latest human
// approval (reviews/human.yaml), the latest agent review (reviews/agent.yaml),
// and the address a running `wairon dev` server announces in dev-server.json.
// Read from disk on every call, so a review written by one process (the MCP
// server) is seen at once by another (the dev server).
// ---------------------------------------------------------------------------

const IGNORE_LINE = '.local/';

function localDir(...segments: string[]): string {
  return aiDir('.local', ...segments);
}

function reviewFile(by: ApprovalApprover): string {
  return localDir('reviews', by === 'agent' ? 'agent.yaml' : 'human.yaml');
}

function seriesFile(): string {
  return localDir('reviews', 'series.yaml');
}

/** Parse the stored series; null when it is not one (a series read as none starts again at round 1). */
function parseSeries(text: string): ReviewSeries | null {
  try {
    const v = parseYaml(text) as ReviewSeries | null;
    if (!v || typeof v !== 'object' || !Array.isArray(v.rounds)) return null;
    if (v.baseline !== undefined && typeof v.baseline !== 'string') return null;
    const ok = v.rounds.every((r) => r && typeof r === 'object' && typeof r.round === 'number'
      && (r.kind === 'full' || r.kind === 'delta' || r.kind === 'sweep') && typeof r.stateId === 'string'
      && typeof r.at === 'string' && typeof r.blocking === 'number' && Array.isArray(r.findings));
    return ok ? v : null;
  } catch {
    return null;
  }
}

function announcementFile(): string {
  return localDir('dev-server.json');
}

/** Read a file's text, or null when it is absent or unreadable. */
function readOrNull(file: string): string | null {
  try {
    return files.readText(file);
  } catch {
    return null;
  }
}

/** Parse one stored review; null when it is not one. */
function parseReview(text: string): DesignReview | null {
  try {
    const v = parseYaml(text) as DesignReview | null;
    const ok = v && typeof v === 'object' && typeof v.stateId === 'string' && v.specs && typeof v.specs === 'object'
      && (v.by === 'human' || v.by === 'agent') && typeof v.verdict === 'string' && v.reviewer && typeof v.reviewer.id === 'string';
    if (!ok) return null;
    // A review written before the report existed carried string findings: read it without them.
    const { findings: _old, ...rest } = v as DesignReview & { findings?: unknown };
    const review = rest as DesignReview;
    // A ruling stored as plain text before FindingRuling existed reads as one whose reason is that
    // text, by unknown, at the time of the review that holds it.
    if (review.report && Array.isArray(review.report.findings)) {
      review.report = {
        ...review.report,
        findings: review.report.findings.map((finding) => {
          const held = (finding as { ruling?: unknown }).ruling;
          if (typeof held !== 'string') return finding;
          return { ...finding, ruling: { by: 'unknown', at: review.at, ...(held.length > 0 ? { reason: held } : {}) } };
        }),
      };
    }
    return review;
  } catch {
    return null;
  }
}

/** Whether a process is alive (a signal-0 probe; a process we may not signal still counts). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class ReviewStore {
  /** Keep one review as the latest of its kind, with the .wai/.gitignore line that keeps .local/ out of git. */
  save(review: DesignReview): void {
    files.ensureDir(localDir('reviews'));
    this.ignoreLocal();
    files.writeText(reviewFile(review.by), serializeYaml(review));
  }

  /** The latest review of one kind, or null (absent, unreadable or unparsable). */
  latest(by: ApprovalApprover): DesignReview | null {
    const text = readOrNull(reviewFile(by));
    return text === null ? null : parseReview(text);
  }

  /**
   * Replace the latest agent review with this one only while the stored agent review is still the
   * one it replaces (the same stateId and recorded time); false, writing nothing, otherwise.
   */
  swap(review: DesignReview, stateId: string, at: string): boolean {
    // Step 1: agent.yaml as it is stored now; absent, unreadable or unparsable is none.
    const text = readOrNull(reviewFile('agent'));
    const held = text === null ? null : parseReview(text);
    // Steps 2-3: no longer the expected review: answer false, writing nothing.
    if (!held || held.stateId !== stateId || held.at !== at) return false;
    // Step 4: write the review over the one just read.
    files.writeText(reviewFile('agent'), serializeYaml(review));
    // Step 5.
    return true;
  }

  /** The review series as kept, or null (absent, unreadable or unparsable). */
  series(): ReviewSeries | null {
    // Step 1.
    const text = readOrNull(seriesFile());
    // Step 2.
    return text === null ? null : parseSeries(text);
  }

  /** Keep the review series, replacing the one kept. */
  saveSeries(series: ReviewSeries): void {
    // Steps 1-2.
    files.ensureDir(localDir('reviews'));
    this.ignoreLocal();
    // Step 3.
    files.writeText(seriesFile(), serializeYaml(series));
  }

  /** Record where the dev server serves this project. */
  announceDevServer(url: string, pid: number): void {
    files.ensureDir(localDir());
    this.ignoreLocal();
    files.writeText(announcementFile(), JSON.stringify({ url, pid, at: new Date().toISOString() }, null, 2) + '\n');
  }

  /** Remove the announcement, only when it names this process. */
  withdrawDevServer(pid: number): void {
    const text = readOrNull(announcementFile());
    if (text === null) return;
    try {
      const held = JSON.parse(text) as { pid?: number };
      if (held.pid !== pid) return;
    } catch {
      /* unreadable: nothing of anyone's to protect */
    }
    files.removeFileIfPresent(announcementFile());
  }

  /** The announced dev server's URL while its process is alive, else null. */
  devServer(): string | null {
    const text = readOrNull(announcementFile());
    if (text === null) return null;
    try {
      const held = JSON.parse(text) as { url?: unknown; pid?: unknown };
      return typeof held.url === 'string' && typeof held.pid === 'number' && isAlive(held.pid) ? held.url : null;
    } catch {
      return null;
    }
  }

  /** Make sure .wai/.gitignore holds the `.local/` line, keeping every other line. */
  private ignoreLocal(): void {
    const file = aiDir('.gitignore');
    const held = readOrNull(file);
    if (held !== null && held.split(/\r?\n/).some((l) => l.trim() === IGNORE_LINE)) return;
    const body = held === null
      ? `# Machine-local state (reviews, the dev server's address): never committed.\n${IGNORE_LINE}\n`
      : `${held}${held === '' || held.endsWith('\n') ? '' : '\n'}${IGNORE_LINE}\n`;
    files.writeText(file, body);
  }
}
