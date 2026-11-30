import { useState } from 'react';
import { Button } from '../ui';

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
