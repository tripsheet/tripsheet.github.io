// A confirmation in the page (REV-09; design 0068, 5.2): each button names what it does, unlike the browser's OK and Cancel.
// Names from the user or a file are rendered as React text only (CLAUDE.md rule 7).
import type { ReactNode } from 'react';

/** Nothing happens before the `action` button is tapped; Cancel only closes the question. `children`: more buttons between the two. */
export function Confirm({ text, action, busy, onConfirm, onCancel, children }: { text: string; action: string; busy: boolean; onConfirm: () => void; onCancel: () => void; children?: ReactNode }) {
  const button = { minHeight: 44, padding: '0 1rem' };
  return (
    <div role="group" aria-label="Confirm">
      <p>{text}</p>
      <p>
        <button type="button" style={button} disabled={busy} onClick={onConfirm}>{action}</button>{' '}
        {children}{children === undefined ? null : ' '}
        <button type="button" style={button} disabled={busy} onClick={onCancel}>Cancel</button>
      </p>
    </div>
  );
}
