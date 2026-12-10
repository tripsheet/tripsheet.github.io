// Map of one golden-draft day (design 0003): builds the features, MapView draws them.
// Rule 7: the map shows no file text. The only label is the row id, which passed its pattern check.
import { lazy, Suspense, useMemo } from 'react';
import type { Day } from '../core/golden';
import type { MapData, Pos } from './MapView';

const MapView = lazy(() => import('./MapView'));

interface Props { day: Day; selectedId: string | null; onSelect: (id: string) => void }

function build(day: Day, selectedId: string | null): MapData {
  const lines: MapData['lines']['features'] = [];
  const stops: MapData['stops']['features'] = [];
  const stopPos = (i: number): Pos | null => {
    const r = day.rows[i];
    return r && r.type === 'stop' && r.lat !== null && r.lng !== null ? [r.lng, r.lat] : null;
  };
  day.rows.forEach((r, i) => {
    const selected = r.id === selectedId;
    if (r.type === 'stop') {
      const p = stopPos(i);
      if (p) stops.push({ type: 'Feature', properties: { id: r.id, selected }, geometry: { type: 'Point', coordinates: p } });
      return;
    }
    const line = (coords: Pos[], dashed: boolean) =>
      lines.push({ type: 'Feature', properties: { id: r.id, selected, dashed }, geometry: { type: 'LineString', coordinates: coords } });
    // Solid means dashcam fixes; Timeline points and straight gap fills are dashed (issue #39).
    for (const s of r.track) line(s.points.map(([lat, lng]) => [lng, lat]), s.source !== 'dashcam');
    if (r.track.length === 0) { // no track: dashed line between the two stops, when both have positions
      const a = stopPos(i - 1), b = stopPos(i + 1);
      if (a && b) line([a, b], true);
    }
  });
  return { lines: { type: 'FeatureCollection', features: lines }, stops: { type: 'FeatureCollection', features: stops } };
}

export default function DayMap({ day, selectedId, onSelect }: Props) {
  const data = useMemo(() => build(day, selectedId), [day, selectedId]);
  return <Suspense fallback={<p>Loading map...</p>}><MapView data={data} scope={day.day} onSelect={onSelect} /></Suspense>;
}
