import { describe, it, expect } from 'vitest';
import { mergeLockRun, parseLockRun } from '../../src/models/lock.js';

// lock_run_report: what a lock run writes to the report file sdd_lock names (cli_runner merges and writes, sdd_lock parses).

describe('lock_run_report', () => {
  it('merges the reports of a run in order, a later field over an earlier one', () => {
    const merged = [{ route: 'hosted' as const, project: 'demo', url: 'https://x.test' }, { route: 'hosted' as const, certified: 'sha256:aa', ratified: true }].reduce(mergeLockRun, null as never);
    expect(merged).toEqual({ route: 'hosted', project: 'demo', url: 'https://x.test', certified: 'sha256:aa', ratified: true });
    expect(parseLockRun(JSON.stringify(merged))).toEqual(merged);
  });

  it('reads back only a report: text that is no JSON, no route, or a field of the wrong kind is none', () => {
    expect(parseLockRun('locked')).toBeNull();
    expect(parseLockRun('wairon:lock-run {"route":"local"}')).toBeNull();
    expect(parseLockRun('[]')).toBeNull();
    expect(parseLockRun('{"route":"elsewhere"}')).toBeNull();
    expect(parseLockRun('{"route":"hosted","ratified":"yes"}')).toBeNull();
    expect(parseLockRun('{"route":"local","refusal":"other"}')).toBeNull();
    expect(parseLockRun('{"route":"hosted","approver":{"id":1}}')).toBeNull();
    expect(parseLockRun('{"route":"local","refusal":"not_approved"}')).toEqual({ route: 'local', refusal: 'not_approved' });
  });
});
