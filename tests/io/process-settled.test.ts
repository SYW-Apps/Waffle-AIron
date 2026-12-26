import { describe, it, expect } from 'vitest';
import { processes } from '../../src/io/index.js';

// ---------------------------------------------------------------------------
// process_adapter.settled: false at once with no runAsync run in flight, true
// once the runs in flight ended, true at the bound while a run still goes on,
// and the count stays balanced when a program cannot be started.
// ---------------------------------------------------------------------------

const NODE = process.execPath;
const sleep = (ms: number): string[] => ['-e', `setTimeout(() => {}, ${ms})`];

describe('io/process settled', () => {
  it('answers false at once when no run is in flight', async () => {
    const t0 = Date.now();
    expect(await processes.settled(5_000)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('waits for a run in flight and answers true once it ended', async () => {
    let ended = 0;
    const run = processes.runAsync(NODE, sleep(600)).then(() => { ended = Date.now(); });
    expect(await processes.settled(20_000)).toBe(true);
    await run;
    expect(ended).toBeGreaterThan(0);
    expect(Date.now()).toBeGreaterThanOrEqual(ended);
    expect(await processes.settled(5_000)).toBe(false);
  });

  it('answers true at the bound while the run still goes on', async () => {
    const run = processes.runAsync(NODE, sleep(3_000));
    const t0 = Date.now();
    expect(await processes.settled(200)).toBe(true);
    const waited = Date.now() - t0;
    expect(waited).toBeGreaterThanOrEqual(150);
    expect(waited).toBeLessThan(2_500);
    await run;
    expect(await processes.settled(5_000)).toBe(false);
  });

  it('counts a run that failed, and one that could not be started, as ended', async () => {
    await expect(processes.runAsync(NODE, ['-e', 'process.exit(3)'])).rejects.toThrow();
    await expect(processes.runAsync('wairon-no-such-program-xyz', [])).rejects.toThrow();
    expect(await processes.settled(5_000)).toBe(false);
  });
});
