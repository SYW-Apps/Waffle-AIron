/**
 * How a hosted answer names a path: relative to the hosted project's root,
 * never by its instance path. Shared by the admin plane (an import's paths)
 * and the policy plane (a failed clone's paths).
 */
import * as path from 'path';

/** How a path outside a hosted project's root is named in an answer: never by its instance path. */
export const OUTSIDE_PROJECT = '<outside the project>';

/**
 * A path restated relative to a hosted project's root, in forward slashes:
 * the root itself is `.`, and a path outside it is named as outside the
 * project. No hosted door answers an instance path.
 */
export function pathRelativeTo(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return OUTSIDE_PROJECT;
  return rel.split(path.sep).join('/');
}

/** A character a path can hold, separators included: a spelling that follows one is inside a longer path. */
const PATH_CHAR = /[\w.\-~/\\]/;
/**
 * Prefixes that wrap an absolute path and end in a separator: a file URL
 * (`file:///C:/x`, `file:///data/x`, whose path keeps its leading `/`) and a
 * Windows long-path or device prefix before a drive (`\\?\C:\x`, `\\.\C:\x`).
 */
const PATH_PREFIXES = /file:\/\/(?=\/[A-Za-z]:[\\/])\/|file:\/\/(?=\/)|\\\\[?.]\\(?=[A-Za-z]:[\\/])/gi;
/** A character that closes a quoted, bracketed or listed path: a spelling it follows has ended. */
const CLOSES_PATH = /["'`)\]}>,;:]/;
/** The words for the root itself where `.` would run into the sentence's own full stop. */
const PROJECT_ROOT = 'the project root';

/**
 * Text with every spelling of a hosted project's root taken out: a path
 * beneath it reads relative in forward slashes, the root itself as `.` (or
 * as "the project root" where a full stop follows it); any other path on the
 * root's volume under its topmost folder (a sibling project, a backup beside
 * the root) is named as outside the project. Only whole path segments match,
 * so the root `/data/projects/p1` never rewrites `/data/projects/p10/x`;
 * both separators are matched, and case-folded where the volume folds case.
 *
 * A spelling counts as the whole folder only when what follows it cannot
 * continue the folder's name: a separator, the end of the text, a character
 * that closes a quoted, bracketed or listed path (a quote or backtick, or one
 * of `) ] } > , ; :`), or
 * a full stop that itself ends the text or is followed by whitespace or one
 * of those closers. Anything else — a letter of any script, a digit, `+`,
 * `(`, a space — may be the rest of a sibling's name (`p1 copy`, `p1+old`,
 * `p1é`), so it is never read as the root; a sibling caught that way still
 * falls to the topmost-folder pass and is named as outside the project. The
 * cost is that a root followed by a bare space is named as outside the
 * project too: the text never leaks an instance path, at worst it
 * under-claims one.
 */
export function textRelativeTo(root: string, text: string): string {
  const resolved = path.resolve(root);
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  // A path may arrive wrapped in a prefix that ends in a separator (a file URL,
  // a Windows long-path or device prefix); the prefix is dropped first so the
  // path's own boundary rule applies and the wrapped spelling never leaks.
  let out = text.replace(PATH_PREFIXES, '');
  for (const spelling of spellingsOf(resolved)) {
    out = replaceAtBoundaries(out, spelling, fold, (next) => {
      if (next.ends === 'separator') return { replacement: forwardSlashed(next.rest.slice(1)) || '.', consumed: next.rest.length };
      return { replacement: next.ends === 'fullStop' ? PROJECT_ROOT : '.', consumed: 0 };
    });
  }
  const top = topFolderOf(resolved);
  if (top === null) return out;
  for (const spelling of spellingsOf(top)) {
    out = replaceAtBoundaries(out, spelling, fold, (next) => ({ replacement: OUTSIDE_PROJECT, consumed: next.rest.length }));
  }
  return out;
}

/** A relative path written in forward slashes, as pathRelativeTo writes one. */
function forwardSlashed(relative: string): string {
  return relative.replace(/\\/g, '/');
}

/** A path's spellings with either separator, the longest first. */
function spellingsOf(resolved: string): string[] {
  return [...new Set([resolved, resolved.split(path.sep).join('/'), resolved.split(path.sep).join('\\')])]
    .sort((a, b) => b.length - a.length);
}

/** The topmost folder holding `resolved` below its volume's root (`/data` for `/data/projects/p1`), or null for a volume root. */
function topFolderOf(resolved: string): string | null {
  if (path.dirname(resolved) === resolved) return null;
  let at = resolved;
  while (path.dirname(path.dirname(at)) !== path.dirname(at)) at = path.dirname(at);
  return at;
}

/** What follows a matched spelling: how the folder's name ends, and the rest of that path (to whitespace, a quote, or trailing punctuation). */
interface AfterMatch {
  ends: 'separator' | 'closed' | 'fullStop';
  rest: string;
}

/** How the folder's name ends at `end`, or null where the next character may continue it (a sibling's longer name). */
function endingAt(text: string, end: number): AfterMatch['ends'] | null {
  const char = text[end];
  if (char === '/' || char === '\\') return 'separator';
  if (char === undefined || CLOSES_PATH.test(char)) return 'closed';
  const after = text[end + 1];
  if (char === '.' && (after === undefined || /\s/.test(after) || CLOSES_PATH.test(after))) return 'fullStop';
  return null;
}

/**
 * Whether `spelling` stands in `text` at `at`, compared code unit by code
 * unit — case-folded per unit where the volume folds case. The comparison
 * never indexes into a case-converted copy of the text: converting a whole
 * string can change its length (`İ` lowers to two units), which would put
 * every later index on the wrong character.
 */
function standsAt(text: string, at: number, spelling: string, fold: boolean): boolean {
  if (at + spelling.length > text.length) return false;
  for (let i = 0; i < spelling.length; i++) {
    const a = text[at + i];
    const b = spelling[i];
    if (a === b) continue;
    if (!fold || (a.toLowerCase() !== b.toLowerCase() && a.toUpperCase() !== b.toUpperCase())) return false;
  }
  return true;
}

/**
 * Every occurrence of a spelling that stands on path-segment boundaries —
 * not preceded by a path character, and ended as endingAt reads it —
 * replaced as `replace` decides; compared case-folded where the volume folds
 * case.
 */
function replaceAtBoundaries(
  text: string,
  spelling: string,
  fold: boolean,
  replace: (next: AfterMatch) => { replacement: string; consumed: number },
): string {
  let out = '';
  let from = 0;
  for (let at = 0; at + spelling.length <= text.length; at++) {
    if (at < from || !standsAt(text, at, spelling, fold)) continue;
    const end = at + spelling.length;
    const before = at > 0 ? text[at - 1] : undefined;
    const ends = endingAt(text, end);
    if ((before !== undefined && PATH_CHAR.test(before)) || ends === null) continue;
    let stop = end;
    while (stop < text.length && !/[\s"'`]/.test(text[stop])) stop++;
    while (stop > end && /[.,;:)\]]/.test(text[stop - 1])) stop--;
    const { replacement, consumed } = replace({ ends, rest: text.slice(end, stop) });
    out += text.slice(from, at) + replacement;
    from = end + consumed;
  }
  return out + text.slice(from);
}
