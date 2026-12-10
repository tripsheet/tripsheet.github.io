// Map of one work day (design 0026; D-19). Builds the features, MapView draws them.
// Rule 7: the map shows no file text; the only label is our own item number.
import { lazy, Suspense, useMemo } from 'react';
import type { WorkDayDetail } from '../worker/protocol';
import type { MapData, Pos } from './MapView';

const MapView = lazy(() => import('./MapView'));

interface Props { detail: WorkDayDetail; first: number; scope: string; selected: number | null; onSelect: (seq: number) => void }

const DOT_OFFSET = 0.00008; // degrees (about 9 m): pickup and delivery dots sit around their stop

function build(detail: WorkDayDetail, first: number, selected: number | null): MapData {
  const lines: MapData['lines']['features'] = [];
  const stops: MapData['stops']['features'] = [];
  detail.items.forEach((it, i) => {
    const seq = first + i;
    const id = String(seq);
    const isSel = seq === selected;
    if (it.kind === 'stop') {
      const { lat, lng } = it.position.value;
      stops.push({ type: 'Feature', properties: { id, selected: isSel, home: it.type.value === 'home' }, geometry: { type: 'Point', coordinates: [lng, lat] } });
      it.events.forEach((e, k) => {
        const angle = (k * Math.PI) / 3;
        const p: Pos = [lng + DOT_OFFSET * Math.cos(angle), lat + DOT_OFFSET * Math.sin(angle)];
        stops.push({ type: 'Feature', properties: { id, selected: isSel, dot: e.kind }, geometry: { type: 'Point', coordinates: p } });
      });
      return;
    }
    // D-19: solid is dashcam; Timeline points and straight lines are dashed.
    for (const piece of detail.tracks[seq] ?? []) {
      lines.push({ type: 'Feature', properties: { id, selected: isSel, dashed: piece.source !== 'dashcam' }, geometry: { type: 'LineString', coordinates: piece.points.map(([lat, lng]) => [lng, lat]) } });
    }
  });
  return { lines: { type: 'FeatureCollection', features: lines }, stops: { type: 'FeatureCollection', features: stops } };
}

export default function WorkDayMap({ detail, first, scope, selected, onSelect }: Props) {
  const data = useMemo(() => build(detail, first, selected), [detail, first, selected]);
  return <Suspense fallback={<p>Loading map...</p>}><MapView data={data} scope={scope} onSelect={(id) => onSelect(Number(id))} /></Suspense>;
}
