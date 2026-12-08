// Rows of one work day and the inline row editor (design 0003).
// Text from the file is rendered as React text only (CLAUDE.md rule 7).
import {
  CATEGORIES, STOP_KINDS, canMergeNext, canNotAStop, eventsByRow, rowAnswer,
  type AnswerState, type Correction, type Day, type MilesSource, type Row, type Status,
} from '../core/golden';

const MILES_FROM: Record<MilesSource, string> = { dashcam: 'camera', 'dashcam+timeline': 'camera + Google', timeline: 'Google' };

interface Props {
  day: Day;
  answers: AnswerState;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onStatus: (row: Row, status: Status) => void;
  onCorrect: (row: Row, c: Correction) => void;
}

/** "HH:MM", with "(+1 day)" / "(-1 day)" when the date differs from the day, and the offset when it differs from the first row. */
function fmtTime(t: string, day: string, firstOffset: string): string {
  const date = t.slice(0, 10), dayDate = day.slice(0, 10);
  const offset = t.slice(19);
  return `${t.slice(11, 16)}${date > dayDate ? ' (+1 day)' : date < dayDate ? ' (−1 day)' : ''}${offset !== firstOffset ? ` (${offset})` : ''}`;
}

export function DayList({ day, answers, selectedId, onSelect, onStatus, onCorrect }: Props) {
  const firstOffset = (day.rows[0]?.start ?? '').slice(19);
  const events = eventsByRow(day);
  return (
    <ul className="rows">
      {day.rows.map((row, i) => {
        const a = rowAnswer(answers, day, row);
        const selected = row.id === selectedId;
        const category = row.type === 'trip' ? (a.category ?? row.category) : null;
        const prefilled = row.type === 'trip' && row.category !== null && a.category === undefined && a.status !== 'ok';
        return (
          <li key={row.id} className={`row${selected ? ' selected' : ''}`}
            ref={selected ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}>
            <button type="button" className="rowbtn" onClick={() => onSelect(row.id)}>
              <strong>{row.id}</strong> {fmtTime(row.start, day.day, firstOffset)} – {fmtTime(row.end, day.day, firstOffset)}{' '}
              {row.type === 'stop' ? `${a.kind ?? row.kind}: ${row.label}` : row.kind}
              {row.type === 'stop' && row.lat === null ? ' (no position)' : ''}
              {row.type === 'trip' && row.miles !== null ? ` ${row.miles.toFixed(1)} mi` : ''}
              {row.type === 'trip' && row.miles_source !== null ? ` (${MILES_FROM[row.miles_source]})` : ''}
              {category ? ` ${category}` : ''}
              {prefilled ? <span className="tag">prefilled</span> : null}
              {' '}<span className={`st-${a.status}`}>{a.status}</span>
              {a.merge_next ? ' [merge next]' : ''}{a.not_a_stop ? ' [not a stop]' : ''}
              {row.note ? ` (${row.note})` : ''}
            </button>
            {events.has(row.id) ? (
              <ul className="events" aria-label={`Order events in ${row.id}`}>
                {events.get(row.id)!.map((e, k) => (
                  <li key={k}>
                    {fmtTime(e.time, day.day, firstOffset)} {e.type} #{e.order}{e.store !== null ? ` ${e.store}` : ''}
                  </li>
                ))}
              </ul>
            ) : null}
            {selected ? (
              <div className="editor">
                <button type="button" onClick={() => onStatus(row, 'ok')}>Ok</button>
                <button type="button" onClick={() => onStatus(row, 'unsure')}>Unsure</button>
                <button type="button" onClick={() => onStatus(row, 'unchecked')}>Clear</button>
                {row.type === 'trip' && row.kind === 'drive' ? (
                  <select aria-label="Category" value={a.category ?? ''} onChange={(e) => onCorrect(row, { category: e.target.value === '' ? undefined : e.target.value })}>
                    <option value="">{row.category === null ? 'category' : `draft: ${row.category}`}</option>
                    {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                ) : null}
                {row.type === 'stop' ? (
                  <select aria-label="Stop kind" value={a.kind ?? row.kind} onChange={(e) => onCorrect(row, { kind: e.target.value })}>
                    {STOP_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                  </select>
                ) : null}
                {canMergeNext(day, i) ? (
                  <button type="button" onClick={() => onCorrect(row, { merge_next: !a.merge_next })}>
                    {a.merge_next ? 'Undo merge with next stop' : 'Merge with next stop'}
                  </button>
                ) : null}
                {canNotAStop(day, i) ? (
                  <button type="button" onClick={() => onCorrect(row, { not_a_stop: !a.not_a_stop })}>
                    {a.not_a_stop ? 'Undo not a stop' : 'Not a stop'}
                  </button>
                ) : null}
                <textarea aria-label="Note" maxLength={500} rows={2} value={a.note ?? ''} placeholder="Note"
                  onChange={(e) => onCorrect(row, { note: e.target.value })} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
