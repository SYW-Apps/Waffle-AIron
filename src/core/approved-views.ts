import { files } from '../io/index.js';
import { aiDir } from '../utils/fs.js';

// ---------------------------------------------------------------------------
// Approved View Store (sdd_core)
//
// The design view of every spec as it stood when it was approved, one JSON file
// per view named by its design digest, under the bound project's
// .wai/.local/approved-views/ (kept out of git). A digest names its content, so
// a file already held is never rewritten. A review reads a view back to show
// which fields of a spec moved since the approval; a checkout without it shows
// the spec as changed as a whole.
// ---------------------------------------------------------------------------

function viewsDir(): string {
  return aiDir('.local', 'approved-views');
}

const IGNORE_LINE = '.local/';

/** Make sure .wai/.gitignore holds the `.local/` line, keeping every other line. */
function ignoreLocal(): void {
  const file = aiDir('.gitignore');
  let held: string | null = null;
  try {
    held = files.readText(file);
  } catch {
    held = null;
  }
  if (held !== null && held.split(/\r?\n/).some((l) => l.trim() === IGNORE_LINE)) return;
  const body = held === null
    ? `# Machine-local state (reviews, the dev server's address): never committed.\n${IGNORE_LINE}\n`
    : `${held}${held === '' || held.endsWith('\n') ? '' : '\n'}${IGNORE_LINE}\n`;
  files.writeText(file, body);
}

/** A digest as a file name: the part after any `<algorithm>:` prefix, hex only. */
function fileOf(digest: string): string {
  return aiDir('.local', 'approved-views', `${digest.slice(digest.lastIndexOf(':') + 1)}.json`);
}

export class ApprovedViewStore {
  /** Keep each view under its digest; one already held is left as it is. */
  keep(views: Record<string, object>): void {
    const entries = Object.entries(views);
    if (entries.length === 0) return;
    files.ensureDir(viewsDir());
    ignoreLocal();
    for (const [digest, view] of entries) {
      if (files.exists(fileOf(digest))) continue;
      files.writeText(fileOf(digest), JSON.stringify(view));
    }
  }

  /** Whether a view is kept under the digest. */
  holds(digest: string): boolean {
    return files.exists(fileOf(digest));
  }

  /** The view kept under a digest, or null (absent, unreadable or unparsable). */
  view(digest: string): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(files.readText(fileOf(digest)));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  /** Remove every kept view whose digest the set does not name. */
  prune(keep: Set<string>): void {
    let names: string[];
    try {
      names = files.list(viewsDir());
    } catch {
      return;
    }
    const keepTails = new Set([...keep].map((d) => d.slice(d.lastIndexOf(':') + 1)));
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      if (!keepTails.has(name.slice(0, -'.json'.length))) files.removeFileIfPresent(aiDir('.local', 'approved-views', name));
    }
  }
}
