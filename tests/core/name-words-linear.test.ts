import { describe, it, expect } from 'vitest';
import { nameWords } from '../../src/models/method-names.js';

describe('nameWords', () => {
  it('splits acronyms, digits and case changes', () => {
    expect(nameWords('HTTPServer')).toEqual(['HTTP', 'Server']);
    expect(nameWords('SHA256Hex')).toEqual(['SHA256', 'Hex']);
    expect(nameWords('toV7')).toEqual(['to', 'V7']);
    expect(nameWords('parse2D')).toEqual(['parse2', 'D']);
    expect(nameWords('add_parcel-now')).toEqual(['add', 'parcel', 'now']);
  });

  it('takes linear time on a long run of capitals (no backtracking)', () => {
    const name = 'A'.repeat(200_000) + 'a';
    const started = Date.now();
    const words = nameWords(name);
    expect(Date.now() - started).toBeLessThan(500);
    expect(words).toEqual(['A'.repeat(199_999), 'Aa']);
  });
});
