import { describe, it, expect, afterEach } from 'vitest';
import { ownInvocation, runAgentLock } from '../../src/mcp/agent-lock.js';

// How the MCP server calls its own CLI (sdd_lock, sdd_checkpoint, sdd_reset_dev,
// sdd_promote_stage). A packaged binary marks every child it spawns with
// PKG_EXECPATH=<itself>, which makes the child run as plain node and load its
// first argument as a script (`<root>/lock`): the self-call must clear it.

const proc = process as NodeJS.Process & { pkg?: unknown };

afterEach(() => {
  delete proc.pkg;
});

describe('the server calling its own CLI', () => {
  it('runs a node install as node with its script, in this process\'s environment', () => {
    const own = ownInvocation();
    expect(own.command).toBe(process.execPath);
    expect(own.args.at(-1)).toBe(process.argv[1]);
    expect(own.env).toBeUndefined();
  });

  it('runs a packaged binary as itself, with PKG_EXECPATH cleared so the child stays the CLI', () => {
    proc.pkg = {};
    const own = ownInvocation();
    expect(own).toMatchObject({ command: process.execPath, args: [] });
    expect(own.env?.PKG_EXECPATH).toBe('');
    // The rest of the environment is passed on.
    expect(own.env?.PATH ?? own.env?.Path).toBe(process.env.PATH ?? process.env.Path);
  });

  it('hands the invocation\'s environment to the runner', async () => {
    const seen: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    await runAgentLock('claude', 's-1', {
      root: process.cwd(),
      invocation: { command: 'wairon', args: [], env: { PKG_EXECPATH: '' } },
      run: (command, args, _cwd, env) => {
        seen.push({ command, args, env });
        throw Object.assign(new Error('refused'), { stdout: 'not approved' });
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.args.slice(0, 1)).toEqual(['lock']);
    // The invocation's environment, and the report file the run is to write its report to.
    expect(seen[0]!.env).toMatchObject({ PKG_EXECPATH: '' });
    expect(Object.keys(seen[0]!.env ?? {}).sort()).toEqual(['PKG_EXECPATH', 'WAIRON_LOCK_REPORT_FILE']);
  });
});
