import { describe, it, expect } from 'vitest';
import { practiceReferencesRule } from '../../src/core/rules/extension/practice-references.js';

// Step 9 of practice-references: a family entry no loaded pack declares is a
// notice (INHERITED_PRACTICE_UNAVAILABLE), once per id, never a warning.

interface Issue { severity: string; code: string; message: string }

function run(selection: Record<string, unknown>, declared: string[]): Issue[] {
  const issues: Issue[] = [];
  const ctx = {
    practiceSelection: selection,
    ext: { practices: declared.map((id) => ({ id, description: id, pack: 'acme', fills: [] })) },
    subsystems: [], components: [], knownRoles: [], skillTemplates: [],
    addIssue: (severity: string, code: string, message: string) => { issues.push({ severity, code, message }); },
  };
  practiceReferencesRule.check(ctx as never);
  return issues;
}

describe('INHERITED_PRACTICE_UNAVAILABLE', () => {
  it('is declared at notice severity', () => {
    expect(practiceReferencesRule.codes.find((c) => c.code === 'INHERITED_PRACTICE_UNAVAILABLE')?.defaultSeverity).toBe('notice');
  });

  it('reports a family entry no loaded pack declares, once per id, with a leading ! stripped', () => {
    const issues = run({ family: ['ghost', '!ghost', 'known', 'other'] }, ['known']);
    expect(issues.filter((i) => i.code === 'INHERITED_PRACTICE_UNAVAILABLE').map((i) => [i.severity, i.message.match(/"([^"]+)"/)?.[1]])).toEqual([
      ['notice', 'ghost'],
      ['notice', 'other'],
    ]);
    expect(issues.some((i) => i.severity === 'warning')).toBe(false);
  });

  it('says nothing when every family entry is declared, and checks no inherited entry as UNKNOWN_PRACTICE', () => {
    expect(run({ family: ['known', '!known'] }, ['known'])).toEqual([]);
    expect(run({ family: ['ghost'] }, []).map((i) => i.code)).toEqual(['INHERITED_PRACTICE_UNAVAILABLE']);
  });
});
