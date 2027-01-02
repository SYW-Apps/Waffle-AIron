import { describe, it, expect, afterEach } from 'vitest';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, loadTypeSpecs } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { buildImportFamily, type ImportFamily } from '../helpers/reference-family.js';

// A member that names its siblings AND its parent as path externals reaches each
// sibling twice: directly, and as one of the parent's members. The scan reads a
// folder once, so a sibling's type is one type, never `shared::x` beside
// `vocab::shared::x`, nor the same key twice.

let family: ImportFamily | undefined;

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  family?.cleanup();
  family = undefined;
});

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

/** app consumes shared (importing WafflerError), ui, and its parent vocab — every one a path external. */
function appWithParent(): ImportFamily {
  const f = buildImportFamily();
  f.setAppExternals({
    shared: { source: '../shared', use: ['waffler-error'] },
    ui: { source: '../ui' },
    vocab: { source: '..' },
  });
  return f;
}

describe('a folder reached by several routes', () => {
  it('is read once: each sibling type appears once in the scan', () => {
    family = appWithParent();
    bind(family.app);
    const ids = loadTypeSpecs().map((t) => t.id);
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    expect([...counts].filter(([, n]) => n > 1)).toEqual([]);
    expect(ids).toContain('shared::waffler-error');
    expect(ids.some((id) => id.endsWith('::shared::waffler-error'))).toBe(false);
  });

  it('leaves a bare imported name unambiguous: another project\'s type is never a bare candidate', async () => {
    family = appWithParent();
    bind(family.app);
    // screen-state's field names WafflerError bare; it is imported from shared, while ui's
    // `waffler_error` carries the same name key without being imported.
    const result = await validateProject({ memberDepth: 0 } as never);
    const ambiguous = result.issues.filter((i) => i.code === 'AMBIGUOUS_TYPE_REF');
    expect(ambiguous.map((i) => i.message)).toEqual([]);
  });
});
