// AI-04 (design 0064, 5.2 and 5.3): each suggestion beside the app's own question and evidence. One Accept for one suggestion, never for several.
// The assistant's words are untrusted: rendered as React text only (CLAUDE.md rule 7). Accept sends the app's current offer, never those words.
import type { Matched } from '../ai/reply';
import type { AnswerKind } from '../storage/vault';
import type { QueueIndex, QueueItem } from '../worker/protocol';
import { ItemLinks, ItemWhy } from './ItemWhy';
import { undoRequest } from './itemText';
import { ItemAnswers, ItemQuestion, describe } from './ItemAnswers';
import { OsmCredit, fromOsm } from './OsmCredit';
import { beforeAccept, type NoteDay } from './suggestionNotes';
import { offerRequest } from './suggestions';

type Send = (put: { kind: AnswerKind; value: unknown }[], remove: { kind: AnswerKind; key: string }[], accepted?: string) => void;
interface Props { matched: readonly Matched[]; queue: QueueIndex; dayOf: (item: QueueItem) => NoteDay | null; busy: boolean; onSend: Send; onLeave: () => void }

export function SuggestionList({ matched, queue, dayOf, busy, onSend, onLeave }: Props) {
  const { timeZone: zone, vehicles, computedAt } = queue;
  return (
    <ul className="suggestions">
      {matched.map((m, k) => {
        const item = m.item;
        if (item === undefined) return <li key={k}><p>{(m as Extract<Matched, { kind: 'refused' }>).message}</p></li>;
        const send = (o: Parameters<typeof offerRequest>[0], accepted?: string): void => { const [put, remove] = offerRequest(o, computedAt); onSend(put, remove, accepted); };
        return (
          <li key={m.id}>
            <p><ItemQuestion item={item} zone={zone} computedAt={computedAt} /></p>
            {m.kind === 'refused' ? <p>{m.message}</p> : null}
            {m.kind === 'refused' ? null : <ItemWhy item={item} zone={zone} vehicles={vehicles} open />}
            {fromOsm([item]) ? <OsmCredit /> : null}
            {m.kind === 'unsure' ? <p className="answer">The assistant is not sure.{m.reason === '' ? '' : ` Its reason: ${m.reason}`}</p> : null}
            {m.kind === 'suggestion' ? (
              <div className="answer">
                <p><strong>Assistant suggests: {m.offer.label}</strong></p>
                {m.reason === '' ? null : <p className="words">The assistant's reason: {m.reason}</p>}
                {beforeAccept(m.offer, item, dayOf(item), queue, (a) => describe(a, zone, vehicles)).map((t) => <p key={t} className="warn">{t}</p>)}
                <p><button type="button" disabled={busy} aria-label={`Accept: ${m.offer.label}`} onClick={() => send(m.offer, m.id)}>Accept</button></p>
                {item.places !== undefined ? <p className="note">To save a place's name too, mark it below and tap the answer there instead.</p> : null}
              </div>
            ) : null}
            {m.kind === 'refused' ? null : <p>Or answer it yourself:</p>}
            <ItemAnswers item={{ ...item, approve: null }} zone={zone} vehicles={vehicles} busy={busy} onOffer={(o) => send(o, m.id)} onRemove={(a) => onSend(...undoRequest(a))}
              onClock={(offsetMs) => onSend([{ kind: 'clock', value: { ...item.clock!.key, offsetMs } }], [], m.id)}>
              <ItemLinks item={item} onOpen={onLeave} />
            </ItemAnswers>
          </li>
        );
      })}
    </ul>
  );
}
