// The road map's worker (design 0078, section 7): unpacks the map's files, builds the map and times routes on it. It has no network: it asks the page
// for each part of a file, and the page reads it through the shared client (NET-06).
import { decompress } from 'fzstd';
import { parquetMetadataAsync, parquetReadObjects, type AsyncBuffer, type FileMetaData } from 'hyparquet';
import { createRouter, RoadMapBuilder, touches, type Box, type RoadMap, type RoadRow } from '../core/roadMap';
import { packRoadMap } from '../core/roadMapPack';
import type { FromMapWorker, ToMapWorker } from './mapMessages';

// The DOM lib stays in tsconfig, so name the members of the worker scope this file uses.
const scope = self as unknown as { postMessage(m: FromMapWorker, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ToMapWorker>) => void) | null };
const COLUMNS = ['class', 'subclass', 'geometry', 'connectors', 'access_restrictions', 'speed_limits', 'road_flags'];
/** Blocks read at once: more is faster on a good line but holds more memory. */
const AT_ONCE = 2;
const ROUTE_MS = 60_000;
/** The files of release 2026-12-16 stay under it; a broken header must not claim the phone's memory. */
const MAX_PAGE_BYTES = 128 * 1024 * 1024;

const waiting = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>();
let asked = 0, received = 0;
const ask = (file: number, start: number, end: number): Promise<ArrayBuffer> => new Promise((resolve, reject) => {
  const n = asked++;
  waiting.set(n, { resolve, reject });
  scope.postMessage({ type: 'part', n, file, start, end });
});

interface Block { file: AsyncBuffer; metadata: FileMetaData; rowStart: number; rowEnd: number; bytes: number }

/** The blocks of a file that touch the area, by the box each block records; a block without one is read, never skipped. */
function blocksOf(file: AsyncBuffer, metadata: FileMetaData, boxes: readonly Box[]): Block[] {
  let row = 0;
  return metadata.row_groups.flatMap((g) => {
    const rowStart = row;
    row += Number(g.num_rows);
    const stat = (name: string, side: 'min_value' | 'max_value'): number | null => {
      const v = g.columns.find((c) => c.meta_data?.path_in_schema.join('.') === name)?.meta_data?.statistics?.[side];
      return typeof v === 'number' ? v : null;
    };
    const west = stat('bbox.xmin', 'min_value'), east = stat('bbox.xmax', 'max_value'), south = stat('bbox.ymin', 'min_value'), north = stat('bbox.ymax', 'max_value');
    if (west !== null && east !== null && south !== null && north !== null && !boxes.some((b) => touches(b, { west, east, south, north }))) return [];
    const bytes = g.columns.reduce((n, c) => n + (COLUMNS.includes(c.meta_data?.path_in_schema[0] ?? '') ? Number(c.meta_data!.total_compressed_size) : 0), 0);
    return [{ file, metadata, rowStart, rowEnd: row, bytes }];
  });
}

function inArea(r: RoadRow, boxes: readonly Box[]): boolean {
  const line = r.geometry.coordinates as [number, number][];
  const box = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
  for (const [x, y] of line) { box.west = Math.min(box.west, x); box.east = Math.max(box.east, x); box.south = Math.min(box.south, y); box.north = Math.max(box.north, y); }
  return boxes.some((b) => touches(b, box));
}

let job: { blocks: Block[]; boxes: Box[] } | null = null;

async function plan(m: Extract<ToMapWorker, { type: 'plan' }>): Promise<void> {
  const blocks = (await Promise.all(m.sizes.map(async (byteLength, i) => {
    const file: AsyncBuffer = { byteLength, slice: (start, end) => ask(i, start, end ?? byteLength) };
    return blocksOf(file, await parquetMetadataAsync(file), m.boxes);
  }))).flat();
  job = { blocks, boxes: m.boxes };
  scope.postMessage({ type: 'planned', bytes: blocks.reduce((n, b) => n + b.bytes, 0), blocks: blocks.length });
}

/** Reads the planned blocks and builds the map. */
async function read(): Promise<{ map: RoadMap; roads: number; readMs: number; unpackMs: number; buildMs: number }> {
  if (job === null) throw new Error('The map was not planned.');
  const { blocks, boxes } = job, builder = new RoadMapBuilder(), t0 = performance.now();
  let next = 0, done = 0, roads = 0, unpackMs = 0;
  received = 0;
  const lane = async (): Promise<void> => {
    while (next < blocks.length) {
      const b = blocks[next++]!;
      const compressors = { ZSTD: (input: Uint8Array, length: number): Uint8Array => { if (!(length <= MAX_PAGE_BYTES)) throw new Error('The map file is damaged.'); const s = performance.now(), out = decompress(input, new Uint8Array(length)); unpackMs += performance.now() - s; return out; } };
      const rows = await parquetReadObjects({ file: b.file, metadata: b.metadata, compressors, rowStart: b.rowStart, rowEnd: b.rowEnd, columns: COLUMNS }) as unknown as RoadRow[];
      for (const r of rows) if (r.geometry?.type === 'LineString' && inArea(r, boxes) && builder.add(r)) roads++;
      scope.postMessage({ type: 'progress', done: ++done, of: blocks.length, bytes: received });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  const t1 = performance.now(), map = builder.finish();
  return { map, roads, readMs: t1 - t0, unpackMs, buildMs: performance.now() - t1 };
}

async function build(): Promise<void> {
  const { map, readMs, buildMs } = await read(), t = performance.now(), packed = packRoadMap(map), bytes = packed.slice().buffer as ArrayBuffer;
  scope.postMessage({ type: 'built', bytes, downloaded: received, readMs, buildMs: buildMs + performance.now() - t }, [bytes]);
}

async function run(m: Extract<ToMapWorker, { type: 'run' }>): Promise<void> {
  const { map, roads, readMs, unpackMs, buildMs } = await read(), t2 = performance.now();
  scope.postMessage({ type: 'routing' });
  const route = createRouter(map), times: number[] = [];
  let before = 0, after = 0, failed = 0;
  // Spread over the whole year whatever the time allows: every k-th drive, then the ones between.
  const step = Math.max(1, Math.floor(m.drives.length / 500));
  const order = Array.from({ length: step }, (_, s) => m.drives.filter((_, i) => i % step === s)).flat();
  for (const d of order) {
    const s = performance.now();
    if (s - t2 > ROUTE_MS) break;
    const r = route(d.from, d.to, d.points);
    times.push(performance.now() - s);
    if (r === null) failed++; else { before += d.meters; after += r.meters; }
  }
  times.sort((a, b) => a - b);
  scope.postMessage({ type: 'done', result: {
    bytes: received, roads, readMs, unpackMs, buildMs,
    mapBytes: Object.values(map).reduce((n: number, v) => n + (ArrayBuffer.isView(v) ? v.byteLength : 0), 0),
    routed: times.length, failed, routeMs: times.reduce((a, b) => a + b, 0), slowMs: times[Math.floor(times.length * 0.95)] ?? 0,
    change: before > 0 ? after / before - 1 : null,
  } });
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'bytes') {
    const w = waiting.get(m.n);
    waiting.delete(m.n);
    if (m.bytes === null) w?.reject(new Error(m.error)); else { received += m.bytes.byteLength; w?.resolve(m.bytes); }
    return;
  }
  (m.type === 'plan' ? plan(m) : m.type === 'build' ? build() : run(m)).catch((err: unknown) => scope.postMessage({ type: 'failed', error: err instanceof Error ? err.message : String(err) }));
};
