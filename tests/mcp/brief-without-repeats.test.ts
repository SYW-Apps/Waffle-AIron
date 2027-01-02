import { describe, it, expect } from 'vitest';
import { withoutRepeats } from '../../src/mcp/orchestrator.js';
import { codeReadingOf } from '../../src/core/spec-validator.js';
import type { AgentBrief } from '../../src/models/agent.js';
import type { CodeModel } from '../../src/models/code-model.js';

// Answers an agent pays for: a brief says each thing once, and the line about
// how the code was read leads with how most of it was.

describe('sdd_get_agent_brief says each thing once', () => {
  const brief = (instructions: string): AgentBrief => ({
    agentId: 'worker-implementer', name: 'Worker', template: 'implementer', ownedPaths: ['a.yaml'], instructions,
    variantGuidance: '## Variant gateway\nAuthenticate first.\n', typeMapping: ['list<T> is T[]', 'T? is T | undefined'],
  } as AgentBrief);

  it('leaves out what the instructions carry', () => {
    const answer = withoutRepeats(brief('Do it.\n\n## Variant gateway\nAuthenticate first.\n\n## Types in typescript\n- list<T> is T[]\n- T? is T | undefined\n'));
    expect(answer).not.toHaveProperty('variantGuidance');
    expect(answer).not.toHaveProperty('typeMapping');
    expect(answer.ownedPaths).toEqual(['a.yaml']);
  });

  it('keeps what they do not', () => {
    const answer = withoutRepeats(brief('Do it.\n- list<T> is T[]\n'));
    expect(answer.variantGuidance).toContain('Authenticate first.');
    expect(answer.typeMapping).toHaveLength(2);
  });
});

describe('the code-reading line', () => {
  const file = (path: string, analysisGrade: string, language: string): object => ({ path, status: 'analyzed', analysisGrade, language });
  const model = (...files: object[]): CodeModel => ({ projectRoot: process.cwd(), files } as unknown as CodeModel);

  it('leads with the grade most files were read at, and names the weaker ones', () => {
    const line = codeReadingOf(model(file('a.ts', 'exact', 'typescript'), file('b.ts', 'exact', 'typescript'), file('hub/nginx.conf', 'generic', 'unknown')));
    expect(line).toMatch(/^Code read at grade exact with TypeScript .*, but for 1 of 3 file\(s\), the weakest at grade generic: hub\/nginx\.conf\./);
  });

  it('never leads with exact for a minority', () => {
    expect(codeReadingOf(model(file('a.ts', 'exact', 'typescript'), file('b.py', 'pattern', 'python'), file('c.py', 'pattern', 'python'))))
      .toMatch(/^Code read at grade pattern \(the weakest file's: b\.py, c\.py\); its exact-grade files with TypeScript/);
  });

  it('says the weakest grade where nothing was read at exact', () => {
    expect(codeReadingOf(model(file('a.py', 'pattern', 'python')))).toMatch(/^Code read at grade pattern \(the weakest file's: a\.py\)/);
  });
});
