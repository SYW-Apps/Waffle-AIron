import { describe, it, expect } from 'vitest';
import { LOCK_RUN_LINE, parseLockRun, renderLockRun } from '../../src/models/lock.js';

// lock_run_report: the one spelling of the machine lines a lock run prints (cli_runner renders, sdd_lock parses).

describe('lock_run_report', () => {
  it('renders one line and parses the reports back, merged in order, the rest of the output kept', () => {
    const line = renderLockRun({ route: 'hosted', project: 'demo', url: 'https://x.test' });
    expect(line.startsWith(`${LOCK_RUN_LINE} `)).toBe(true);
    expect(line.endsWith('\n')).toBe(true);
    const text = `${line}Hosted lock: completed\n${renderLockRun({ route: 'hosted', certified: 'sha256:aa', ratified: true })}`;
    const parsed = parseLockRun(text);
    expect(parsed.report).toEqual({ route: 'hosted', project: 'demo', url: 'https://x.test', certified: 'sha256:aa', ratified: true });
    expect(parsed.output).toBe('Hosted lock: completed');
  });

  it('answers no report for a run that printed none, and keeps a line that does not parse', () => {
    expect(parseLockRun('locked\n')).toEqual({ report: null, output: 'locked' });
    expect(parseLockRun(`${LOCK_RUN_LINE} {broken\n`).output).toBe(`${LOCK_RUN_LINE} {broken`);
  });
});
