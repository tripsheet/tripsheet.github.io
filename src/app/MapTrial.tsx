// The trial of the road map on the user's own phone (D-115; design 0078, section 7): how long the download, the unpacking and the routes take.
// It changes nothing: no distance, answer or file is saved. Reached by #map-trial only; removed when the map itself is built.
import { useEffect, useRef, useState } from 'react';
import { mapArea, touches, type MapDrive } from '../core/roadMap';
import { services } from '../services';
import { roadFiles } from '../services/overture';
import { getMapDrives, watchStorage, type StorageState } from '../worker/client';
import type { FromMapWorker, ToMapWorker, TrialResult } from '../worker/mapMessages';

type Phase = { kind: 'idle' } | { kind: 'working'; text: string } | { kind: 'planned'; mb: number } | { kind: 'done'; lines: string[] } | { kind: 'failed'; text: string };
/** A tile fewer drives touch is left out: 99% of the drives with about half of the download (design 0078, section 2). */
const LEAST_DRIVES = 10;

const mb = (bytes: number): number => Math.round(bytes / 1e6);
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function trialLines(r: TrialResult, release: string, drives: number): string[] {
  const each = r.routed > 0 ? r.routeMs / r.routed : 0;
  return [
    `Map version: ${release}`,
    `Downloaded: ${mb(r.bytes)} MB, ${r.roads} roads`,
    `Download and unpacking: ${seconds(r.readMs)} (unpacking alone ${seconds(r.unpackMs)})`,
    `Building the map: ${seconds(r.buildMs)}, ${mb(r.mapBytes)} MB in memory at least`,
    `Drives tried: ${r.routed} of ${drives}, no route for ${r.failed}`,
    `One drive: ${each.toFixed(1)} ms on average, the slow ones ${r.slowMs.toFixed(0)} ms`,
    `All ${drives} drives would take about ${seconds(each * drives)}`,
    ...(r.change === null ? [] : [`Miles of the tried drives against today: ${r.change >= 0 ? '+' : ''}${(r.change * 100).toFixed(1)}%`]),
  ];
}

export function MapTrial() {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const worker = useRef<Worker | null>(null);
  const ready = useRef<{ release: string; drives: MapDrive[] } | null>(null);
  const awake = useRef<Promise<WakeLockSentinel | null> | null>(null);
  const stop = (): void => {
    worker.current?.terminate(); worker.current = null;
    void awake.current?.then((l) => l?.release()); awake.current = null;
  };
  const [state, setState] = useState<StorageState>({ kind: 'starting' });
  useEffect(() => watchStorage(setState), []);
  const gone = useRef(false);
  useEffect(() => { gone.current = false; return () => { gone.current = true; stop(); }; }, []);
  const fail = (text: string): void => { stop(); setPhase({ kind: 'failed', text }); };

  const check = async (): Promise<void> => {
    setPhase({ kind: 'working', text: 'Looking up the map files...' });
    try {
      const all = await getMapDrives(), { boxes, inside } = mapArea(all, LEAST_DRIVES);
      if (inside.length === 0) { fail('No drives to try. Import your data first.'); return; }
      const { release, files } = await roadFiles((r) => (gone.current ? Promise.reject(new Error('The page was left.')) : services.part(r)));
      if (gone.current) return;
      const needed = files.filter((f) => boxes.some((b) => touches(b, f.box)));
      const w = new Worker(new URL('../worker/roadMap.worker.ts', import.meta.url), { type: 'module' });
      worker.current = w;
      ready.current = { release, drives: inside };
      const send = (m: ToMapWorker, transfer: Transferable[] = []): void => w.postMessage(m, transfer);
      w.onerror = (e) => fail(e.message || 'The map worker stopped. The phone may be out of memory.');
      w.onmessage = (e: MessageEvent<FromMapWorker>) => {
        const m = e.data;
        if (m.type === 'part') {
          void services.part({ service: 'overture', path: needed[m.file]!.path, range: { start: m.start, end: m.end } }).then((r) => {
            if (r.ok) { const b = r.bytes.buffer as ArrayBuffer; send({ type: 'bytes', n: m.n, bytes: b }, [b]); } else send({ type: 'bytes', n: m.n, bytes: null, error: r.failure.message });
          });
        } else if (m.type === 'planned') setPhase({ kind: 'planned', mb: mb(m.bytes) });
        else if (m.type === 'progress') setPhase({ kind: 'working', text: `Downloading and unpacking: part ${m.done} of ${m.of}, ${mb(m.bytes)} MB` });
        else if (m.type === 'routing') setPhase({ kind: 'working', text: 'Trying your drives (up to a minute)...' });
        else if (m.type === 'done') { stop(); setPhase({ kind: 'done', lines: trialLines(m.result, release, inside.length) }); } else fail(m.error);
      };
      send({ type: 'plan', sizes: needed.map((f) => f.size), boxes });
    } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
  };
  const run = (): void => {
    if (!worker.current || !ready.current) return;
    setPhase({ kind: 'working', text: 'Downloading...' });
    awake.current = navigator.wakeLock?.request('screen').catch(() => null) ?? null; // without it the page still works, with the screen kept on by hand
    worker.current.postMessage({ type: 'run', drives: ready.current.drives } satisfies ToMapWorker);
  };
  return (
    <main className="setup" style={{ fontFamily: 'system-ui, sans-serif', margin: '1rem auto', padding: '0 1rem', lineHeight: 1.5 }}>
      <p><a href="#">Back</a></p>
      <h1>Road map test</h1>
      <p>Measures how fast this device downloads a road map and finds routes on it. Nothing is saved and no distance changes.</p>
      <p>The map comes from Overture Maps. Your drives stay on this device; the server only sees which parts of the region are read.</p>
      {state.kind === 'failed' ? <p className="err">{state.error}</p> : null}
      {state.kind === 'busy' ? <p>Another tab is using Tripsheet's storage. Close it to continue.</p> : null}
      {state.kind === 'starting' ? <p>Opening your data...</p> : null}
      {state.kind === 'ready' && (phase.kind === 'idle' || phase.kind === 'failed') ? <p><button type="button" onClick={() => { void check(); }}>{phase.kind === 'idle' ? 'Check the size' : 'Start again'}</button></p> : null}
      {phase.kind === 'planned' ? <p><button type="button" onClick={run}>Download {phase.mb} MB and test</button> Use Wi-Fi and keep this page open.</p> : null}
      {phase.kind === 'working' ? <p role="status">{phase.text}</p> : null}
      {phase.kind === 'failed' ? <p role="alert">{phase.text}</p> : null}
      {phase.kind === 'done' ? <><h2>Result</h2><ul>{phase.lines.map((t) => <li key={t}>{t}</li>)}</ul></> : null}
      <p className="note">© <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a>, Overture Maps Foundation</p>
    </main>
  );
}
