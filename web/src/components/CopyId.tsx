import { useState } from 'react';
import { Button } from '../ui';

/** Copy text to the clipboard: the async clipboard API where the page may use it, else a hidden textarea and execCommand. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the textarea route (an insecure context or a denied permission)
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

/** A small control that copies a subject id; the id shows only as the tooltip. */
export function CopyId(props: { id: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(props.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard unavailable: the tooltip still shows the id */
    }
  }
  return (
    <Button size="sm" variant="ghost" onClick={copy}>
      <span title={props.id} aria-label={`Copy id ${props.id}`}>
        {copied ? 'Copied' : 'Copy ID'}
      </span>
    </Button>
  );
}
