// Homes on a small map: the home office choice (OUT-12) and the home question (LOC-01). MapView loads maplibre-gl lazily.
import { useMemo } from 'react';
import type { LatLng } from '../core/geo';
import MapView, { type MapData } from './MapView';
import './homemap.css';

/** The homes as numbered points; the map's only labels are these numbers, or our own `label` (rule 7). */
export function HomeMap({ homes, picked, onPick, label, failedText }: { homes: readonly { position: LatLng }[]; picked: number | null; onPick: (i: number) => void; label?: string; failedText?: string }) {
  const data = useMemo((): MapData => ({
    lines: { type: 'FeatureCollection', features: [] },
    stops: {
      type: 'FeatureCollection',
      features: homes.map((h, i) => ({ type: 'Feature', properties: { id: String(i + 1), selected: picked === i, home: true, ...(label === undefined ? {} : { label }) }, geometry: { type: 'Point', coordinates: [h.position.lng, h.position.lat] } })),
    },
  }), [homes, picked, label]);
  return <div className="homemap"><MapView data={data} scope="homes" {...(failedText === undefined ? {} : { failedText })} onSelect={(id) => onPick(Number(id) - 1)} /></div>;
}

/** LOC-01: the place the question asks about. */
export function HomeQuestionMap({ lat, lng }: LatLng) {
  const homes = useMemo(() => [{ position: { lat, lng } }], [lat, lng]);
  return <HomeMap homes={homes} picked={null} onPick={() => {}} label="This place" failedText="The map could not load, so the place cannot be shown. Connect to the network before you answer." />;
}
