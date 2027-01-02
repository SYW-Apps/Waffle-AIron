import { describe, it, expect } from 'vitest';
import { escapeXml, toastXml, toastScript, noticeCommand } from '../../src/io/notice.js';

// io/notice: the platform's notification program, its text never read as a command.

describe('desktop notice', () => {
  it('escapes every quote, the typographic single quotes included', () => {
    const escaped = escapeXml(`a&b <c> "d" 'e' \u2018f\u2019`);
    expect(escaped).toBe('a&amp;b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#x2018;f&#x2019;');
    expect(escaped).not.toMatch(/['"\u2018\u2019\u201A\u201B]/);
  });

  it('opens the link on click only when one is given', () => {
    expect(toastXml('T', 'M')).not.toContain('launch=');
    expect(toastXml('T', 'M', 'http://127.0.0.1:4200/?a=1&b=2')).toContain('activationType="protocol" launch="http://127.0.0.1:4200/?a=1&amp;b=2"');
  });

  it('passes the Windows script encoded, with the notice text only inside quote-free XML', () => {
    const title = "x'); Remove-Item C:\\ -Recurse; ('";
    const cmd = noticeCommand('win32', title, 'message', 'http://localhost:1/');
    expect(cmd?.command).toBe('powershell.exe');
    const encoded = cmd!.args[cmd!.args.indexOf('-EncodedCommand') + 1];
    const script = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(script).toBe(toastScript(title, 'message', 'http://localhost:1/'));
    const loadXml = script.split('\n').find((line) => line.startsWith('$x.LoadXml('))!;
    // The single-quoted string holds no quote of its own, so nothing ends it early.
    expect(loadXml.slice("$x.LoadXml('".length, -"')".length)).not.toContain("'");
    expect(loadXml).toContain('x&apos;); Remove-Item');
  });

  it('hands the text to osascript and notify-send as arguments, never as script text', () => {
    const mac = noticeCommand('darwin', 'Title "1"', 'Message');
    expect(mac?.command).toBe('osascript');
    expect(mac?.args.slice(-2)).toEqual(['Title "1"', 'Message']);
    expect(mac?.args.filter((a) => a.includes('Title'))).toHaveLength(1);
    expect(noticeCommand('linux', 'T', 'M')).toEqual({ command: 'notify-send', args: ['T', 'M'] });
  });

  it('shows nothing on a platform with no notification service', () => {
    expect(noticeCommand('aix', 'T', 'M')).toBeNull();
  });
});
