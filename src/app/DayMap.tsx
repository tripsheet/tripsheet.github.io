// Map of one work day (design 0003). Loaded lazily; maplibre-gl is imported dynamically.
// Rule 7: the map shows no file text. The only label is the row id, which passed its pattern check.
import { useEffect, useRef, useState } from 'react';
import type { Map as MapLibreMap, GeoJSONSource, LngLatBoundsLike } from 'maplibre-gl';
import type { Day } from '../core/golden';

interface Props { day: Day; selectedId: string | null; onSelect: (id: string) => void }
type Pos = [number, number]; // lng, lat

function build(day: Day, selectedId: string | null) {
  const lines: object[] = [];
  const stops: object[] = [];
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

function bounds(features: { geometry: { type: string; coordinates: unknown } }[]): LngLatBoundsLike | null {
  let b: [number, number, number, number] | null = null;
  const add = (p: Pos) => { b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]]; };
  for (const f of features) {
    if (f.geometry.type === 'Point') add(f.geometry.coordinates as Pos);
    else for (const p of f.geometry.coordinates as Pos[]) add(p);
  }
  return b ? [[b[0], b[1]], [b[2], b[3]]] : null;
}

export default function DayMap({ day, selectedId, onSelect }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | null>(null);
  const ready = useRef(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0); // bumps when the map becomes ready, to push data

  useEffect(() => {
    let dead = false;
    (async () => {
      try {
        const [maplibregl, { default: workerUrl }] = await Promise.all([
          import('maplibre-gl'),
          import('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'), // bundled by Vite, served from our origin
          import('maplibre-gl/dist/maplibre-gl.css'),
        ]);
        maplibregl.setWorkerUrl(workerUrl);
        if (dead || !el.current) return;
        const m = new maplibregl.Map({ container: el.current, style: 'https://tiles.openfreemap.org/styles/liberty', center: [0, 0], zoom: 1 });
        map.current = m;
        m.on('load', () => {
          m.addSource('tracks', { type: 'geojson', data: build({ day: '', rows: [], events: [] }, null).lines as never });
          m.addSource('stops', { type: 'geojson', data: build({ day: '', rows: [], events: [] }, null).stops as never });
          const sel = ['case', ['get', 'selected'], '#e65100', '#1565c0'] as never;
          m.addLayer({ id: 'lines', type: 'line', source: 'tracks', filter: ['!', ['get', 'dashed']], paint: { 'line-color': sel, 'line-width': ['case', ['get', 'selected'], 6, 3] } });
          m.addLayer({ id: 'lines-dashed', type: 'line', source: 'tracks', filter: ['get', 'dashed'], paint: { 'line-color': sel, 'line-width': ['case', ['get', 'selected'], 6, 3], 'line-dasharray': [2, 2] } });
          m.addLayer({ id: 'stops', type: 'circle', source: 'stops', paint: { 'circle-radius': ['case', ['get', 'selected'], 10, 7], 'circle-color': sel, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' } });
          m.addLayer({ id: 'stop-ids', type: 'symbol', source: 'stops', layout: { 'text-field': ['get', 'id'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, 1.4], 'text-allow-overlap': true }, paint: { 'text-halo-color': '#fff', 'text-halo-width': 2 } });
          m.on('click', (e) => {
            const box: [[number, number], [number, number]] = [[e.point.x - 12, e.point.y - 12], [e.point.x + 12, e.point.y + 12]];
            const hit = m.queryRenderedFeatures(box, { layers: ['stops', 'lines', 'lines-dashed'] })[0];
            const id = hit?.properties?.id;
            if (typeof id === 'string') onSelectRef.current(id);
          });
          ready.current = true;
          setTick((t) => t + 1);
        });
        // Tile fetch errors after load are ignored; a failure before load means no style, so say so.
        m.on('error', (e) => {
          const ev = e as unknown as { sourceId?: string; tile?: unknown };
          if (!ready.current && ev.sourceId === undefined && ev.tile === undefined) setFailed(true);
        });
      } catch { if (!dead) setFailed(true); }
    })();
    return () => { dead = true; ready.current = false; map.current?.remove(); map.current = null; };
  }, []);

  const prevDay = useRef<string>('');
  useEffect(() => {
    const m = map.current;
    if (!m || !ready.current) return;
    const data = build(day, selectedId);
    (m.getSource('tracks') as GeoJSONSource).setData(data.lines as never);
    (m.getSource('stops') as GeoJSONSource).setData(data.stops as never);
    const sel = [...data.lines.features, ...data.stops.features].filter((f) => (f as { properties: { selected: boolean } }).properties.selected);
    const target = day.day !== prevDay.current || sel.length === 0 ? [...data.lines.features, ...data.stops.features] : sel;
    prevDay.current = day.day;
    const b = bounds(target as never);
    if (b) m.fitBounds(b, { padding: 40, maxZoom: 16, duration: 300 });
  }, [day, selectedId, tick]);

  return failed ? <p className="warn">Map could not load. The list still works.</p> : <div ref={el} />;
}
