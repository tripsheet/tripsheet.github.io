// The Road map page (DIST-12, D-115, D-116; design 0079, section 5): the first and any newer download of the road map that measures drives without the
// dashcam, and its removal. The size and what changes are said before the download. The page reads the files through the shared client (NET-06), the
// map's worker unpacks them, and the storage worker saves the finished map in one step, so a download cut off changes nothing.
import { useEffect, useRef, useState } from 'react';
import { touches } from '../core/roadMap';
import { services } from '../services';
import { roadFiles } from '../services/overture';
import { downloadBackup, getMapPage, storeRoadMap, watchStorage, type StorageState } from '../worker/client';
import type { FromMapWorker, ToMapWorker } from '../worker/mapMessages';
import type { MapPage } from '../worker/mapPage';
import { ApplyBar } from './ApplyBar';
import { RemoveRoadMap } from './RemoveRoadMap';
import { plural } from './reportText';
import './setup.css';

type Phase = { kind: 'idle' } | { kind: 'working'; text: string } | { kind: 'planned'; mb: number } | { kind: 'note'; text: string } | { kind: 'failed'; text: string };
const mb = (bytes: number): number => Math.max(1, Math.round(bytes / 1e6));
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What the stored map does now, and what it leaves out. */
export function storedLines(p: MapPage): string[] {
  const s = p.stored;
  if (s === null) return [];
  return [
    `Road map: release ${s.release}, downloaded on ${new Date(s.madeAt).toLocaleDateString()}`,
    `Measured on it: ${plural(s.measured, 'drive')} without the dashcam`,
    ...(s.outside > 0 ? [`Outside its area: ${plural(s.outside, 'drive')}. They keep the distance they had without the map.${s.covers ? '' : ' A new download would add an area you now drive in often.'}`] : []),
  ];
}

export function RoadMapPage() {
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  const [page, setPage] = useState<MapPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [saving, setSaving] = useState(false);
  const worker = useRef<Worker | null>(null);
  const gone = useRef(false);
  const stop = (): void => { worker.current?.terminate(); worker.current = null; };
  useEffect(() => watchStorage(setState), []);
  useEffect(() => { gone.current = false; return () => { gone.current = true; stop(); }; }, []);

  const status = state.kind === 'ready' ? state.status : null;
  const measuring = status !== null && status.applying && status.roadMap !== null;
  useEffect(() => {
    if (status === null) return;
    getMapPage().then((p) => { setPage(p); setError(null); }, (e: unknown) => setError(message(e)));
  }, [status === null, status?.computedAt, status?.roadMap, status?.applying]); // eslint-disable-line react-hooks/exhaustive-deps

  // The phone stays awake while the map downloads and the drives are measured; without a lock the page still works.
  const awake = phase.kind === 'working' || measuring;
  useEffect(() => {
    if (!awake) return;
    const lock = navigator.wakeLock?.request('screen').catch(() => null);
    return () => { void lock?.then((l) => l?.release()); };
  }, [awake]);

  const fail = (text: string): void => { stop(); setPhase({ kind: 'failed', text }); };
  const check = async (): Promise<void> => {
    setPhase({ kind: 'working', text: 'Looking up the map files...' });
    try {
      const { area, stored } = await getMapPage();
      if (area.inside === 0) { setPhase({ kind: 'note', text: 'There is no area yet that 10 or more of your drives without the dashcam touch. Import your data first.' }); return; }
      const { release, files } = await roadFiles((r) => (gone.current ? Promise.reject(new Error('The page was left.')) : services.part(r)));
      if (gone.current) return;
      if (stored !== null && stored.release === release && stored.covers) { setPhase({ kind: 'note', text: 'You already have the newest road map, and it covers the area you drive in.' }); return; }
      const needed = files.filter((f) => area.boxes.some((b) => touches(b, f.box)));
      if (needed.length === 0) { fail('The road map has no roads for your area. Nothing was changed.'); return; }
      const w = new Worker(new URL('../worker/roadMap.worker.ts', import.meta.url), { type: 'module' });
      worker.current = w;
      const send = (m: ToMapWorker, transfer: Transferable[] = []): void => w.postMessage(m, transfer);
      w.onerror = (e) => fail(`The download stopped. The device may be out of memory. Nothing was changed.${e.message ? ` (${e.message})` : ''}`);
      w.onmessage = (e: MessageEvent<FromMapWorker>) => {
        const m = e.data;
        if (m.type === 'part') {
          void services.part({ service: 'overture', path: needed[m.file]!.path, range: { start: m.start, end: m.end } }).then((r) => {
            if (r.ok) { const b = r.bytes.buffer as ArrayBuffer; send({ type: 'bytes', n: m.n, bytes: b }, [b]); } else send({ type: 'bytes', n: m.n, bytes: null, error: r.failure.message });
          });
        } else if (m.type === 'planned') setPhase({ kind: 'planned', mb: mb(m.bytes) });
        else if (m.type === 'progress') setPhase({ kind: 'working', text: `Downloading: part ${m.done} of ${m.of}, ${mb(m.bytes)} MB. Keep this page open.` });
        else if (m.type === 'built') {
          stop(); // its memory goes before the run starts
          setPhase({ kind: 'working', text: 'Saving the road map...' });
          storeRoadMap(release, area.tiles, m.bytes).then(() => setPhase({ kind: 'note', text: 'The road map is saved.' }), (err: unknown) => fail(message(err)));
        } else fail(m.error);
      };
      send({ type: 'plan', sizes: needed.map((f) => f.size), boxes: area.boxes });
    } catch (e) { fail(message(e)); }
  };
  const download = (): void => {
    setPhase({ kind: 'working', text: 'Downloading...' });
    worker.current?.postMessage({ type: 'build' } satisfies ToMapWorker);
  };
  const saveBackup = (): void => {
    setSaving(true); setError(null);
    downloadBackup().catch((e: unknown) => setError(message(e))).finally(() => setSaving(false));
  };

  const stored = status !== null && status.roadMap !== null;
  return (
    <main className="setup" style={{ fontFamily: 'system-ui, sans-serif', margin: '1rem auto', padding: '0 1rem', lineHeight: 1.5 }}>
      <p><a href="#">Home</a></p>
      <h1>Road map for distances</h1>
      <p>Drives without the dashcam read about 10% short on average. With a road map, Tripsheet measures them along the fastest way on real roads, near your recorded points.</p>
      <p>The map comes from Overture Maps and stays on this device. Your drives are never sent; the server only sees roughly which parts of the region are read.</p>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {state.kind === 'starting' ? <p>Opening your data...</p> : null}
      {error !== null ? <p role="alert">{error}</p> : null}
      {measuring ? <p role="status">Measuring your drives on the map, about 2 minutes the first time. Keep this page open.</p> : <ApplyBar state={state} />}
      {stored && page !== null && !status.pending && !status.applying ? <ul>{storedLines(page).map((t) => <li key={t}>{t}</li>)}</ul> : null}
      {phase.kind === 'working' ? <p role="status">{phase.text}</p> : null}
      {phase.kind === 'note' ? <p role="status">{phase.text}</p> : null}
      {phase.kind === 'failed' ? <p role="alert">{phase.text}</p> : null}
      {status !== null && !status.applying && phase.kind !== 'working' && phase.kind !== 'planned' ? (
        <p><button type="button" onClick={() => { void check(); }}>{stored ? 'Look for a newer road map' : 'Check the size of the download'}</button></p>
      ) : null}
      {phase.kind === 'planned' ? (
        <section aria-label="Before the download">
          <p>The download is {phase.mb} MB. Use Wi-Fi.</p>
          <p><strong>It changes the miles of your drives without the dashcam, in earlier years too.</strong> If you already filed a year, the app can then show other miles for it than the log you saved.</p>
          <p>Make a full backup first.{stored ? ' It also keeps the road map you have now.' : ''}</p>
          <p><button type="button" disabled={saving} onClick={saveBackup}>{saving ? 'Exporting...' : 'Download full backup'}</button></p>
          <p>
            <button type="button" disabled={saving || status === null || status.applying} onClick={download}>Download {phase.mb} MB and measure my drives</button>{' '}
            <button type="button" disabled={saving} onClick={() => { stop(); setPhase({ kind: 'idle' }); }}>Cancel</button>
          </p>
        </section>
      ) : null}
      {stored && phase.kind !== 'working' && phase.kind !== 'planned' && status.applyError === null ? <RemoveRoadMap /> : null}
      <p className="note">A map release stays online for 60 days at most, and a vault export does not hold the map. Only a full backup gives the same miles on another device later.</p>
      <p className="note">Distances of drives without the dashcam: road data © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a>, Overture Maps Foundation{stored ? `, release ${status.roadMap}` : ''}</p>
    </main>
  );
}
