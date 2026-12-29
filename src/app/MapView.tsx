// The MapLibre shell shared by the golden screen and the day view (designs 0003, 0026). Loaded lazily;
// maplibre-gl is imported dynamically. Rule 7: the map shows no file text. The only label is a row id.
import { useEffect, useRef, useState } from 'react';
import type { Map as MapLibreMap, Marker, GeoJSONSource, LngLatBoundsLike } from 'maplibre-gl';

export type Pos = [number, number]; // lng, lat
interface Feature { type: 'Feature'; properties: Record<string, unknown>; geometry: { type: string; coordinates: unknown } }
export interface Collection { type: 'FeatureCollection'; features: Feature[] }
/**
 * Lines carry `id`, `selected`, `dashed`, and `route` for DIST-09's matched road route (green, drawn under the tracks), `google` for DIST-07 h's Google route (pink, over them); stop points carry `id`, `selected`, and optionally `home` (darker circle), `grey` (the next work day's opening stop) or
 * `dot` ('pickup' | 'delivery' | 'google': a small dot that has no label), or `text` ('offered' | 'info': a DoorDash text marker, filled or hollow,
 * design 0037) with its own `label` shown in place of the id.
 */
export interface MapData { lines: Collection; stops: Collection }
/** VEN-07 (design 0055): pick mode. A draggable pin with no label at `at`; a tap on the map moves it instead of selecting a row. */
export interface PinPick { at: { lat: number; lng: number }; onMove: (p: { lat: number; lng: number }) => void; onFailed: () => void; /** The pin is on the map (Save waits for it). */ onShown: () => void }
interface Props { data: MapData; /** Said when the map cannot load, where no list shows the same. */ failedText?: string; pick?: PinPick; /** A new scope (a new day) fits the whole data; the same scope fits the selection. */ scope: string; onSelect: (id: string) => void }

const EMPTY: Collection = { type: 'FeatureCollection', features: [] };

function bounds(features: Feature[]): LngLatBoundsLike | null {
  let b: [number, number, number, number] | null = null;
  const add = (p: Pos) => { b = b ? [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])] : [p[0], p[1], p[0], p[1]]; };
  for (const f of features) {
    if (f.geometry.type === 'Point') add(f.geometry.coordinates as Pos);
    else for (const p of f.geometry.coordinates as Pos[]) add(p);
  }
  return b ? [[b[0], b[1]], [b[2], b[3]]] : null;
}

export default function MapView({ data, scope, onSelect, pick, failedText = 'The map could not load. It needs a network connection; the list still works.' }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<MapLibreMap | null>(null);
  const ready = useRef(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const lib = useRef<typeof import('maplibre-gl') | null>(null);
  const marker = useRef<Marker | null>(null);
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
        lib.current = maplibregl;
        if (dead || !el.current) return;
        const m = new maplibregl.Map({ container: el.current, style: 'https://tiles.openfreemap.org/styles/liberty', center: [0, 0], zoom: 1 });
        map.current = m;
        m.on('load', () => {
          m.addSource('tracks', { type: 'geojson', data: EMPTY as never });
          m.addSource('stops', { type: 'geojson', data: EMPTY as never });
          const sel = ['case', ['get', 'selected'], '#e65100', '#1565c0'] as never;
          const dot = ['case', ['==', ['get', 'dot'], 'google'], '#d81b60', ['get', 'selected'], '#e65100', ['==', ['get', 'dot'], 'pickup'], '#2e7d32', ['==', ['get', 'dot'], 'delivery'], '#6a1b9a', ['==', ['get', 'grey'], true], '#9e9e9e', ['==', ['get', 'home'], true], '#0d2b57', '#1565c0'] as never;
          m.addLayer({ id: 'routes', type: 'line', source: 'tracks', filter: ['==', ['get', 'route'], true], paint: { 'line-color': '#2e7d32', 'line-width': ['case', ['get', 'selected'], 8, 5], 'line-opacity': 0.8 } }); // DIST-09
          m.addLayer({ id: 'lines', type: 'line', source: 'tracks', filter: ['all', ['!', ['get', 'dashed']], ['!=', ['get', 'route'], true], ['!=', ['get', 'google'], true]], paint: { 'line-color': sel, 'line-width': ['case', ['get', 'selected'], 6, 3] } });
          m.addLayer({ id: 'lines-dashed', type: 'line', source: 'tracks', filter: ['get', 'dashed'], paint: { 'line-color': sel, 'line-width': ['case', ['get', 'selected'], 6, 3], 'line-dasharray': [2, 2] } });
          m.addLayer({ id: 'google', type: 'line', source: 'tracks', filter: ['==', ['get', 'google'], true], paint: { 'line-color': '#d81b60', 'line-width': 3 } }); // DIST-07 h
          const isText = ['has', 'text'] as never;
          m.addLayer({ id: 'stops', type: 'circle', source: 'stops', paint: {
            'circle-radius': ['case', ['has', 'dot'], 4, isText, 5, ['get', 'selected'], 10, 7], 'circle-color': ['case', isText, '#f9a825', dot] as never,
            'circle-opacity': ['case', ['==', ['get', 'text'], 'info'], 0, 1] as never,
            'circle-stroke-width': ['case', isText, 3, 2] as never, 'circle-stroke-color': ['case', isText, '#f9a825', '#fff'] as never,
          } });
          m.addLayer({ id: 'stop-ids', type: 'symbol', source: 'stops', filter: ['!', ['has', 'dot']], layout: { 'text-field': ['coalesce', ['get', 'label'], ['get', 'id']], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': ['case', ['has', 'text'], ['literal', [0, -1.4]], ['literal', [0, 1.4]]] as never, 'text-allow-overlap': true }, paint: { 'text-halo-color': '#fff', 'text-halo-width': 2 } });
          m.on('click', (e) => {
            const p = pickRef.current;
            if (p) { const at = e.lngLat.wrap(); p.onMove({ lat: at.lat, lng: at.lng }); return; } // VEN-07: a tap places the pin
            const box: [[number, number], [number, number]] = [[e.point.x - 12, e.point.y - 12], [e.point.x + 12, e.point.y + 12]];
            const hit = m.queryRenderedFeatures(box, { layers: ['stops', 'lines', 'lines-dashed', 'routes'] })[0];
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

  // VEN-07 (design 0055): the pin lives while pick mode does; no label, so no file text reaches the map (rule 7).
  const picking = pick !== undefined;
  useEffect(() => {
    const m = map.current, at = pickRef.current?.at;
    if (!picking || !m || !ready.current || !lib.current || !at) return;
    const pin = new lib.current.Marker({ draggable: true }).setLngLat([at.lng, at.lat]).addTo(m);
    pin.on('dragend', () => { const p = pin.getLngLat().wrap(); pickRef.current?.onMove({ lat: p.lat, lng: p.lng }); });
    marker.current = pin;
    pickRef.current?.onShown();
    return () => { pin.remove(); marker.current = null; };
  }, [picking, tick]);
  useEffect(() => { if (pick) marker.current?.setLngLat([pick.at.lng, pick.at.lat]); }, [pick?.at.lat, pick?.at.lng]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (failed) pickRef.current?.onFailed(); }, [failed, picking]);

  const prevScope = useRef<string>('');
  const fitted = useRef<string>('');
  useEffect(() => {
    const m = map.current;
    if (!m || !ready.current) return;
    (m.getSource('tracks') as GeoJSONSource).setData(data.lines as never);
    (m.getSource('stops') as GeoJSONSource).setData(data.stops as never);
    const all = [...data.lines.features, ...data.stops.features];
    const sel = all.filter((f) => f.properties.selected === true);
    const at = pickRef.current?.at; // pick mode: the map fits the selected row and the pin
    const pin: Feature[] = at ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [at.lng, at.lat] } }] : [];
    const target = at ? [...sel, ...pin] : scope !== prevScope.current || sel.length === 0 ? all : sel;
    prevScope.current = scope;
    const b = bounds(target);
    // The same day and selection again (a Google route shown or hidden, issue #518): the map stays where the user moved it.
    const now = JSON.stringify([scope, tick, picking, bounds(sel.length > 0 || at ? [...sel, ...pin] : all)]);
    if (b && now !== fitted.current) m.fitBounds(b, { padding: 40, maxZoom: 16, duration: 300 });
    fitted.current = now;
  }, [data, scope, tick, picking]);

  return failed ? <p className="warn">{failedText}</p> : <div ref={el} />;
}
