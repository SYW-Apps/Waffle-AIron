import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  runWithProjectRoot, runWithProjectBinding, getRequestProjectRoot, getRequestSessionFolder,
  getRequestSessionId, currentFolder, getProjectRoot,
} from '../../src/utils/fs.js';
import { parseYaml } from '../../src/utils/yaml.js';
import { waironCommand } from '../../src/commands/lock.js';

// mcp_session_impl: the request scope carries the session's folder and id
// beside its root, and every reader takes them from the scope first.
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-scope-'));

describe('session scope (src/utils/fs.ts)', () => {
  it('carries the session folder and id beside the root, and none outside a session', () => {
    expect(getRequestSessionId()).toBeNull();
    expect(getRequestSessionFolder()).toBeNull();
    const root = tmp();
    const folder = path.join(root, 'sub');
    runWithProjectRoot(root, () => {
      expect(getRequestProjectRoot()).toBe(path.resolve(root));
      expect(getRequestSessionFolder()).toBe(path.resolve(folder));
      expect(getRequestSessionId()).toBe('s-1');
      expect(currentFolder()).toBe(path.resolve(folder));
    }, { folder, id: 's-1' });
    // A plain binding is no session.
    runWithProjectRoot(root, () => {
      expect(getRequestSessionId()).toBeNull();
      expect(currentFolder()).toBe(process.cwd());
    });
  });

  it('keeps the session through a nested rebinding, a hosted-style binding included', async () => {
    const a = tmp();
    const b = tmp();
    await runWithProjectRoot(a, async () => {
      await Promise.resolve();
      runWithProjectRoot(b, () => {
        expect(getProjectRoot()).toBe(path.resolve(b));
        expect(getRequestSessionId()).toBe('s-2');
        expect(getRequestSessionFolder()).toBe(path.resolve(a));
      });
      runWithProjectBinding(b, { topRoot: b, parentReach: true }, () => {
        expect(getRequestSessionId()).toBe('s-2');
        expect(getRequestSessionFolder()).toBe(path.resolve(a));
      });
      // A nested session names its own.
      runWithProjectRoot(b, () => expect(getRequestSessionId()).toBe('s-3'), { id: 's-3' });
    }, { folder: a, id: 's-2' });
  });

  it('keeps sessions apart when their messages interleave', async () => {
    const a = tmp();
    const b = tmp();
    const seen: string[] = [];
    const step = (id: string, root: string): Promise<void> => runWithProjectRoot(root, async () => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(`${getRequestSessionId()}@${path.basename(getProjectRoot())}`);
    }, { folder: root, id });
    await Promise.all([step('A', a), step('B', b), step('A', a)]);
    expect(seen.sort()).toEqual([`A@${path.basename(a)}`, `A@${path.basename(a)}`, `B@${path.basename(b)}`].sort());
  });

  it('shows a path relative to the session folder, not the process working folder', () => {
    const folder = tmp();
    const file = path.join(folder, 'specs', 'bad.yaml');
    const shownIn = (fn: () => void): string => {
      try {
        fn();
      } catch (e) {
        return (e as Error).message;
      }
      return '';
    };
    const inSession = shownIn(() => runWithProjectRoot(folder, () => parseYaml('a: [', file), { folder, id: 's-4' }));
    expect(inSession).toContain('specs/bad.yaml');
    expect(inSession).not.toContain(folder);
  });

  it('names the wairon command from the scope\'s bound root', () => {
    const root = tmp();
    const script = path.join(root, 'node_modules', '.bin', 'wairon');
    expect(runWithProjectRoot(root, () => waironCommand(undefined, script), { folder: root, id: 's-5' })).toBe('npx wairon');
    // Outside any scope the working folder is the project, which does not hold this script.
    expect(waironCommand(undefined, script)).toBe('wairon');
  });
});
