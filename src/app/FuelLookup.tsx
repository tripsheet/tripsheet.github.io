// LOC-04 (c), designs 0062 and 0088: looks up the gas stations of the waiting map tiles while the Review page is open, and says how many still wait.
import { useEffect, useMemo, useRef, useState } from 'react';
import { services } from '../services';
import type { ServiceFailure } from '../services/client';
import { lookupTiles } from './fuelTiles';

/** `onFound` reads the list again: called once, when the loop ends and at least one tile arrived. */
export function FuelLookup({ tiles, onFound }: { tiles: readonly string[]; onFound: () => void }) {
  const [done, setDone] = useState(0);
  const [failure, setFailure] = useState<ServiceFailure | null>(null);
  const [paused, setPaused] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // Keyed by content, so reading the list again with the same tiles does not restart the loop.
  const key = tiles.join('\n');
  const paths = useMemo(() => (key === '' ? [] : key.split('\n')), [key]);
  const halted = useRef(false); // after a failure nothing is asked again in this visit until "Try again"
  const failed = useRef(new Map<string, ServiceFailure>()); // tiles that kept failing or had a bad answer, not asked again until then
  const found = useRef(onFound);
  found.current = onFound;
  useEffect(() => {
    setDone(0);
    setPaused(false);
    if (paths.length === 0 || halted.current) return;
    const stop = new AbortController();
    let got = 0;
    setFailure(null);
    void lookupTiles(paths, (r) => services.request(r), () => { got++; setDone(got); }, stop.signal, failed.current, setPaused).then((f) => {
      if (stop.signal.aborted) return;
      halted.current = f !== null;
      setFailure(f);
      if (got > 0) found.current();
    });
    return () => stop.abort();
  }, [paths, attempt]);
  const left = paths.length - done;
  if (left <= 0) return null;
  const areas = `${left} map ${left === 1 ? 'area' : 'areas'}`;
  if (failure === null) return <p className="note" role="status">Looking up gas stations: {areas} left.{paused && ' The service is not answering right now. Tripsheet will try again in less than a minute.'}</p>;
  return (
    <p className="note" role="status">
      Gas stations: {areas} still waiting, so some stops may lack a suggestion. {failure.message}{' '}
      <button type="button" onClick={() => { halted.current = false; failed.current.clear(); setAttempt((n) => n + 1); }}>Try again</button>
    </p>
  );
}
