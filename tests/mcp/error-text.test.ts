import { describe, it, expect } from 'vitest';
import { errText, withoutErrorPrefixes } from '../../src/mcp/server-shared.js';

// A tool's error answer carries exactly one leading "Error:", however many the
// refusal arrived wrapped in.
describe('errText', () => {
  const text = (message: string): string => (errText(message).content[0] as { text: string }).text;

  it('adds the one prefix to a bare message', () => {
    expect(text('no such spec')).toBe('Error: no such spec');
  });

  it('folds every leading "Error:" into the one it adds', () => {
    expect(text('Error: no such spec')).toBe('Error: no such spec');
    expect(text('  Error:Error:   Error: no such spec')).toBe('Error: no such spec');
  });

  it('keeps an "Error:" that does not lead, and leading space before anything else', () => {
    expect(withoutErrorPrefixes('refused: Error: inner')).toBe('refused: Error: inner');
    expect(withoutErrorPrefixes('  indented')).toBe('  indented');
  });

  it('marks the answer as an error', () => {
    expect(errText('x').isError).toBe(true);
  });

  it('stays linear on a long run of prefixes', () => {
    const many = 'Error: '.repeat(20000) + 'done';
    const started = Date.now();
    expect(withoutErrorPrefixes(many)).toBe('done');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
