import { files } from '../io/index.js';
import { aiDir } from '../utils/fs.js';
import { parseYaml, serializeYaml } from '../utils/yaml.js';
import type { ApprovalApprover } from './approval-settings.js';
import type { DesignReview } from './reviews.js';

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
    return rest as DesignReview;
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
