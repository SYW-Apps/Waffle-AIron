import { describe, it, expect, afterEach, vi } from 'vitest';
import { processes } from '../../../src/io/index.js';

// ---------------------------------------------------------------------------
// mcp_session_supervisor.exitWhenSettled: a process serving here, and a project
// thread the shared wairon ends, exits with code 0 once its CLI child runs and
// the validations its calls wait for settled — at once with none in flight, only
// after a run that a tool call starts just after the hook fired, after what a
// call does with its validation's answer, and at the bound when a run outlasts
// it. process.exit is stood in for.
// ---------------------------------------------------------------------------

/** The validations in flight, as the validator answers them: each await of settleBackground takes the next. */
const validations = vi.hoisted(() => ({ next: [] as Array<() => Promise<boolean>> }));
vi.mock('../../../src/mcp/adapters/validator.js', () => ({ settleBackground: () => (validations.next.shift() ?? (async () => false))() }));

const { McpSessionSupervisor } = await import('../../../src/mcp/shared/sessions.js');

const NODE = process.execPath;
const sleep = (ms: number): string[] => ['-e', `setTimeout(() => {}, ${ms})`];

/** A supervisor whose process.exit is recorded instead of run. */
function standIn(): { supervisor: InstanceType<typeof McpSessionSupervisor>; exits: { code: unknown; at: number }[] } {
  const exits: { code: unknown; at: number }[] = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: unknown) => { exits.push({ code, at: Date.now() }); }) as never);
  return { supervisor: new McpSessionSupervisor(), exits };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('mcp_session_supervisor.exitWhenSettled', () => {
  it('exits with code 0 at once when no run is in flight', async () => {
    const { supervisor, exits } = standIn();
    const t0 = Date.now();
    await supervisor.exitWhenSettled(60_000);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.code).toBe(0);
    expect(exits[0]!.at - t0).toBeLessThan(1_000);
  });

  it('waits for a run a tool call starts just after the hook fired', async () => {
    const { supervisor, exits } = standIn();
    let ended = 0;
    let run: Promise<void> = Promise.resolve();
    // The tool call's handler starts its run a microtask after the stdin hook fired.
    const exiting = supervisor.exitWhenSettled(60_000);
    queueMicrotask(() => { run = processes.runAsync(NODE, sleep(800)).then(() => { ended = Date.now(); }); });
    await exiting;
    await run;
    expect(exits).toHaveLength(1);
    expect(exits[0]!.code).toBe(0);
    expect(ended).toBeGreaterThan(0);
    expect(exits[0]!.at).toBeGreaterThanOrEqual(ended);
  });

  it('waits for a validation, and for what its call does with the answer', async () => {
    const { supervisor, exits } = standIn();
    let answered = (): void => {};
    const validation = new Promise<void>((resolve) => { answered = resolve; });
    let recorded = 0;
    // The call that waits for the validation writes once it has the answer, as a review does.
    void validation.then(() => undefined).then(() => undefined).then(() => { recorded = Date.now(); });
    validations.next = [() => validation.then(() => true)];
    const exiting = supervisor.exitWhenSettled(60_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exits).toHaveLength(0);
    answered();
    await exiting;
    expect(exits).toHaveLength(1);
    expect(recorded).toBeGreaterThan(0);
  });

  it('exits at the bound when a run outlasts it', async () => {
    const { supervisor, exits } = standIn();
    const run = processes.runAsync(NODE, sleep(4_000));
    const t0 = Date.now();
    await supervisor.exitWhenSettled(300);
    const waited = exits[0]!.at - t0;
    expect(exits[0]!.code).toBe(0);
    expect(waited).toBeGreaterThanOrEqual(250);
    expect(waited).toBeLessThan(3_000);
    await run;
  });
});
