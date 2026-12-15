import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import { validateProject } from '../../src/core/validation.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// ---------------------------------------------------------------------------
// Golden test for examples/service-platform — the runtime ports example
// (docs/design/service-platform.md §5). Keeps the shipped example honest: a
// spec-only tree whose only findings are the planned-file notices.
// ---------------------------------------------------------------------------

// Resolve BEFORE any cwd mocking.
const EXAMPLE_DIR = path.resolve(process.cwd(), 'examples', 'service-platform');

describe('examples/service-platform (runtime ports)', () => {
  it('validates with no error or warning, every port reached', () => {
    invalidateSpecCache();
    vi.spyOn(process, 'cwd').mockReturnValue(EXAMPLE_DIR);
    try {
      const res = validateProject();
      expect(res.issues.filter((i) => i.severity !== 'notice')).toEqual([]);
      expect(res.issues.every((i) => i.code === 'SOURCE_FILE_PLANNED')).toBe(true);
      expect(res.valid).toBe(true);
    } finally {
      invalidateSpecCache();
      vi.restoreAllMocks();
    }
  });
});
