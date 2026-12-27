// The "Why" of one review item and its links, shared by the Review page, the day view and the assistant's panel (REV-05).
// Text from files and questions is rendered as React text only (CLAUDE.md rule 7).
import type { QueueItem } from '../worker/protocol';
import { askedBy } from './itemText';
import { itemStored, suggestedWhy } from './suggestedText';

export function ItemWhy({ item, zone, vehicles, open = false }: { item: QueueItem; zone: string; vehicles: readonly { id: string; name: string }[]; open?: boolean }) {
  return (
    <details className="why" open={open}>
      <summary>Why</summary>
      <ul><li>{askedBy(item)}</li>{item.evidence.map((e, k) => <li key={k}>{e.rule}: {e.note}</li>)}{suggestedWhy(itemStored(item), zone, vehicles).map((t) => <li key={t}>{t}</li>)}</ul>
    </details>
  );
}

/** To the item's day, and to placing its store there. */
export function ItemLinks({ item, onOpen }: { item: QueueItem; onOpen?: () => void }) {
  if (item.day === null) return null;
  const day = `#days/${encodeURIComponent(item.day)}`;
  return (
    <>
      {item.place !== null && item.seq !== null ? <a href={`${day}/${item.seq}/place`} onClick={onOpen}>Place {item.place} on the map</a> : null}
      <a href={item.seq === null ? day : `${day}/${item.seq}`} onClick={onOpen}>Open day</a>
    </>
  );
}
