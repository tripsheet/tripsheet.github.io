// Words of the day view's DoorDash texts (design 0037; EVT-08 d, CAN-06). Pure, so Node tests run them.
// Returns plain text; the screen renders it as React text only (CLAUDE.md rule 7).
import type { DayText } from '../worker/protocol';

/** The map label of the n-th text of the day (our own text, never the file's). */
export const textLabel = (n: number): string => `T${n}`;

/** One list line, `time` already formatted in the day's time zone. */
export function textLine(t: DayText, n: number, time: string): string {
  const store = t.store ?? '';
  const stacked = t.others > 0 ? ` and ${t.others} other ${t.others === 1 ? 'store' : 'stores'}` : '';
  const line = {
    offered: `Order offered ${time}, ${store}${stacked} (text message)`, // EVT-08 d
    offer: `Order offered ${time}, ${store}${stacked} (text message), not matched to a delivered order`, // CAN-06
    cancel: `Order canceled ${time}, ${store} (text message)`,
    removed: `Order removed from the app ${time} (text message)`,
  }[t.kind];
  return `${textLabel(n)} ${line}`;
}
