import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCodeModel } from '../../src/core/source-analysis.js';
import type { ImplementationSpec } from '../../src/models/specs.js';

// ---------------------------------------------------------------------------
// A string anchor is a literal the code holds. A quoted word inside a comment
// (or an apostrophe in prose, or a Rust lifetime) is not one; and a Rust block
// comment nests, so the text after an inner `*/` is still comment.
// ---------------------------------------------------------------------------

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

function facts(file: string, text: string): { anchored: string[]; declared: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-anchors-'));
  temps.push(root);
  fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
  const impls = [{ id: 'impl-a', contract: 'ia', sourcePath: file, methods: [] }] as unknown as ImplementationSpec[];
  const found = buildCodeModel(impls, [], root).files.find((f) => f.path === file);
  return { anchored: found?.anchoredNames ?? [], declared: found?.declaredNames ?? [] };
}

describe('string anchors come from literals, not comments', () => {
  it('TypeScript: a code quoted only in a comment does not anchor, a real literal does', () => {
    const { anchored } = facts('src/a.ts', [
      '// failure code "SAVE_FAILED" is documented elsewhere',
      "/** @throws 'DOC_ONLY' when it fails; don't retry */",
      'export function save() {',
      "  return 'REAL_CODE';",
      '}',
      '',
    ].join('\n'));
    expect(anchored).toContain('REAL_CODE');
    expect(anchored).not.toContain('SAVE_FAILED');
    expect(anchored).not.toContain('DOC_ONLY');
    expect(anchored).not.toContain('t retry */\nexport function save() {\n  return ');
  });

  it('Python: a code quoted in a # comment or a docstring does not anchor, a real literal does', () => {
    const { anchored } = facts('src/a.py', [
      '# raises "SAVE_FAILED" when the disk is full',
      'def save():',
      '    """Raises "DOC_ONLY" on failure."""',
      '    return "REAL_CODE"',
      '',
    ].join('\n'));
    expect(anchored).toContain('REAL_CODE');
    expect(anchored).not.toContain('SAVE_FAILED');
    expect(anchored).not.toContain('DOC_ONLY');
  });

  it('Rust: a code in a comment does not anchor, a lifetime opens no string, a real literal anchors', () => {
    const { anchored } = facts('src/a.rs', [
      '// returns "SAVE_FAILED" on error',
      "pub fn pick<'a, 'b>(x: &'a str, y: &'b str) -> &'a str {",
      '    let _ = "REAL_CODE";',
      '    x',
      '}',
      '',
    ].join('\n'));
    expect(anchored).toContain('REAL_CODE');
    expect(anchored).not.toContain('SAVE_FAILED');
    expect(anchored.filter((a) => a.includes(', ') || a.includes('&'))).toEqual([]);
  });
});

describe('Rust block comments nest', () => {
  it('a declaration after a nested comment is seen, one inside it is not', () => {
    const { declared } = facts('src/n.rs', [
      '/* outer /* inner */ fn hidden() {} */',
      'pub fn visible() {}',
      '',
    ].join('\n'));
    expect(declared).toContain('visible');
    expect(declared).not.toContain('hidden');
  });

  it('other languages keep the first close', () => {
    const { declared } = facts('src/n.ts', [
      '/* outer /* inner */ function shown() {} */',
      'export function after() {}',
      '',
    ].join('\n'));
    expect(declared).toContain('shown');
    expect(declared).toContain('after');
  });
});
