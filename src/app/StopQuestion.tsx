// "What was this stop?" (CAN-07 d) with its candidate places (VEN-06, design 0063): a tap on a place only marks it, and the answer tapped next
// is saved with it (D-85). The map is asked only by the button. Names from files and the map are React text only (CLAUDE.md rule 7).
import { useState } from 'react';
import { MAP_RADIUS_METERS, rankCandidates, type MapPlace } from '../core/candidates';
import { distanceText } from '../core/geo';
import { services } from '../services';
import { placesPath, readPlaces } from '../services/overpass';
import type { Offer, StopPlaces } from '../worker/protocol';
import { OsmCredit } from './OsmCredit';
import type { PickedVenue } from '../core/items';

const FIRST = 8; // VEN-06 (e)

/** The answer to save: the tapped one, with the marked place when there is one. */
export const withVenue = (o: Offer, venue: PickedVenue | null): Offer => (venue === null ? o : { ...o, value: { ...(o.value as object), venue } });

/** Give it a `key` that names the stop: the mark belongs to one stop. */
export function StopQuestion({ places, offers, busy, onOffer }: { places: StopPlaces; offers: readonly Offer[]; busy: boolean; onOffer: (o: Offer) => void }) {
  const [picked, setPicked] = useState<PickedVenue | null>(null);
  const [map, setMap] = useState<{ places: MapPlace[]; full: boolean } | null>(null);
  const [asking, setAsking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const list = rankCandidates(places.stores, map?.places ?? [], places.at);
  const same = (c: PickedVenue): boolean => picked !== null && picked.name === c.name && picked.id === c.id;
  const shown = all ? list : list.filter((c, i) => i < FIRST || same(c)); // a marked place never leaves the screen
  const look = async (): Promise<void> => {
    setAsking(true);
    setFailure(null);
    const res = await services.request({ service: 'overpass', path: placesPath(places.at), valid: (t) => readPlaces(t) !== null });
    if (res.ok) setMap(readPlaces(res.text)); else setFailure(res.failure.message);
    setAsking(false);
  };
  return (
    <div className="stopquestion">
      {list.length === 0 ? <p>No known places near this stop.</p> : (
        <>
          <p>Places near this stop. Tap one to add its name to your answer (optional).</p>
          <ul className="places">
            {shown.map((c) => (
              <li key={c.id ?? `store:${c.name}`}>
                <button type="button" aria-pressed={same(c)} disabled={busy} onClick={() => setPicked(same(c) ? null : { name: c.name, id: c.id })}>
                  {same(c) ? '✓ ' : ''}{c.name} · {distanceText(c.meters)} · {c.kind ?? `${c.pickups} ${c.pickups === 1 ? 'pickup' : 'pickups'}`} · {Math.round(c.confidence * 100)}%
                </button>
              </li>
            ))}
          </ul>
          {shown.length < list.length ? <p><button type="button" onClick={() => setAll(true)}>Show all {list.length}</button></p> : null}
        </>
      )}
      {map === null ? (
        <p className="note">
          <button type="button" disabled={asking} onClick={() => void look()}>{asking ? 'Looking up places...' : failure === null ? 'Look up places on the map' : 'Try again'}</button>{' '}
          {failure !== null ? <span role="alert">{failure}</span> : `Sends the stop's area, rounded to about ${distanceText(100)}, to OpenStreetMap.`}
        </p>
      ) : (
        <>
          <p className="note" role="status">
            {!list.some((c) => c.id !== null) ? `The map has no other named places within ${distanceText(MAP_RADIUS_METERS)}.` : 'Places from the map are in the list.'}
            {map.full ? ' Many places here; some may be missing.' : ''}
          </p>
          <OsmCredit what="Places" />
        </>
      )}
      {picked !== null ? <p role="status">"{picked.name}" will be saved with your answer. Now tap what this stop was:</p> : null}
      <div className="bar">{offers.map((o) => <button key={o.label} type="button" disabled={busy} onClick={() => onOffer(withVenue(o, picked))}>{o.label}</button>)}</div>
    </div>
  );
}
