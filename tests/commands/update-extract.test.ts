import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractArchive, extractTools, findExtractedBinary, zipExtractScript } from '../../src/commands/update.js';

const PLAIN = { tar: 'tar', powershell: 'powershell' };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-extract-test-'));
  dirs.push(d);
  return d;
}

describe('findExtractedBinary', () => {
  it('finds the binary at the root', () => {
    const d = tmp();
    fs.writeFileSync(path.join(d, 'wairon.exe'), 'x');
    expect(findExtractedBinary(d, 'wairon.exe')).toBe(path.join(d, 'wairon.exe'));
  });

  it('finds it one folder down', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'wairon-1.0'));
    fs.writeFileSync(path.join(d, 'wairon-1.0', 'wairon.exe'), 'x');
    expect(findExtractedBinary(d, 'wairon.exe')).toBe(path.join(d, 'wairon-1.0', 'wairon.exe'));
  });

  it('answers undefined when it is not there', () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(d, 'a', 'b', 'wairon.exe'), 'x');
    expect(findExtractedBinary(d, 'wairon.exe')).toBeUndefined();
  });
});

describe('extractArchive', () => {
  it('uses tar first and stops when it yields the binary', () => {
    const d = tmp();
    const calls: string[] = [];
    const found = extractArchive('a.zip', d, 'wairon.exe', true, (cmd, args) => {
      calls.push(`${cmd} ${args[0]}`);
      fs.writeFileSync(path.join(d, 'wairon.exe'), 'x');
    }, PLAIN);
    expect(found).toBe(path.join(d, 'wairon.exe'));
    expect(calls).toEqual(['tar -xf']);
  });

  it('falls back to PowerShell for a zip, and names both extractors when neither works', () => {
    const d = tmp();
    const calls: string[] = [];
    let message = '';
    try {
      extractArchive('C:\\tmp\\wairon.zip', d, 'wairon.exe', true, (cmd) => {
        calls.push(cmd);
        throw Object.assign(new Error('boom'), { stderr: Buffer.from(`${cmd} failed \n`), status: 1 });
      }, PLAIN);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(calls).toEqual(['tar', 'powershell']);
    expect(message).toContain('C:\\tmp\\wairon.zip');
    expect(message).toContain('tar: exit 1: tar failed');
    expect(message).toContain('powershell: exit 1: powershell failed');
  });

  it('does not fall back for a tarball', () => {
    const d = tmp();
    const calls: string[] = [];
    expect(() => extractArchive('a.tar.gz', d, 'wairon', false, (cmd, args) => { calls.push(`${cmd} ${args[0]}`); }, PLAIN)).toThrow(/a\.tar\.gz/);
    expect(calls).toEqual(['tar -xzf']);
  });

  it('counts a clean exit that leaves no binary as failed, keeps what it printed, and starts the next clean', () => {
    const d = tmp();
    const seen: string[][] = [];
    let message = '';
    try {
      extractArchive('a.zip', d, 'wairon.exe', true, (cmd) => {
        seen.push(fs.readdirSync(d));
        if (cmd === 'tar') fs.writeFileSync(path.join(d, 'partial.txt'), 'x');
        return cmd === 'powershell' ? 'Cannot find an overload for "ExtractToDirectory"\n' : '';
      }, PLAIN);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(seen).toEqual([[], []]);
    expect(message).toContain('tar: ran, but wairon.exe was not in the output');
    expect(message).toContain('powershell: ran, but wairon.exe was not in the output: Cannot find an overload');
  });
});

describe('extractTools', () => {
  it('uses the Windows system tar and Windows PowerShell by absolute path', () => {
    const tools = extractTools('win32', 'C:\\Windows', () => true);
    expect(tools.tar).toBe('C:\\Windows\\System32\\tar.exe');
    expect(tools.powershell).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  });

  it('falls back to the bare names when the system folder lacks them, or off Windows', () => {
    expect(extractTools('win32', 'C:\\Windows', () => false)).toEqual(PLAIN);
    expect(extractTools('win32', '', () => true)).toEqual(PLAIN);
    expect(extractTools('linux', '/x', () => true)).toEqual(PLAIN);
  });

  it('unpacks a zip with .NET directly, stops on errors, and quotes the paths', () => {
    const script = zipExtractScript("C:\\it's\\a.zip", 'C:\\out');
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain("ExtractToDirectory('C:\\it''s\\a.zip', 'C:\\out')");
    expect(script).not.toContain('Expand-Archive');
  });
});
