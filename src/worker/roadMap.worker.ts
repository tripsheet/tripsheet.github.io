// The road map's worker (design 0079, section 5): unpacks the map's files and builds the map. It has no network: it asks the page
// for each part of a file, and the page reads it through the shared client (NET-06).
import { decompress } from 'fzstd';
import { parquetMetadataAsync, parquetReadObjects, type AsyncBuffer, type FileMetaData } from 'hyparquet';
import { RoadMapBuilder, touches, type Box, type RoadRow } from '../core/roadMap';
import { packRoadMap } from '../core/roadMapPack';
import type { FromMapWorker, ToMapWorker } from './mapMessages';

// The DOM lib stays in tsconfig, so name the members of the worker scope this file uses.
const scope = self as unknown as { postMessage(m: FromMapWorker, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ToMapWorker>) => void) | null };
const COLUMNS = ['class', 'subclass', 'geometry', 'connectors', 'access_restrictions', 'speed_limits', 'road_flags'];
/** Blocks read at once: more is faster on a good line but holds more memory. */
const AT_ONCE = 2;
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
  scope.postMessage({ type: 'planned', bytes: blocks.reduce((n, b) => n + b.bytes, 0) });
}

/** Reads the planned blocks, builds the map and packs it. */
async function build(): Promise<void> {
  if (job === null) throw new Error('The map was not planned.');
  const { blocks, boxes } = job, builder = new RoadMapBuilder();
  let next = 0, done = 0;
  received = 0;
  const lane = async (): Promise<void> => {
    while (next < blocks.length) {
      const b = blocks[next++]!;
      const compressors = { ZSTD: (input: Uint8Array, length: number): Uint8Array => { if (!(length <= MAX_PAGE_BYTES)) throw new Error('The map file is damaged.'); return decompress(input, new Uint8Array(length)); } };
      const rows = await parquetReadObjects({ file: b.file, metadata: b.metadata, compressors, rowStart: b.rowStart, rowEnd: b.rowEnd, columns: COLUMNS }) as unknown as RoadRow[];
      for (const r of rows) if (r.geometry?.type === 'LineString' && inArea(r, boxes)) builder.add(r);
      scope.postMessage({ type: 'progress', done: ++done, of: blocks.length, bytes: received });
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  const bytes = packRoadMap(builder.finish()).slice().buffer as ArrayBuffer;
  scope.postMessage({ type: 'built', bytes }, [bytes]);
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'bytes') {
    const w = waiting.get(m.n);
    waiting.delete(m.n);
    if (m.bytes === null) w?.reject(new Error(m.error)); else { received += m.bytes.byteLength; w?.resolve(m.bytes); }
    return;
  }
  (m.type === 'plan' ? plan(m) : build()).catch((err: unknown) => scope.postMessage({ type: 'failed', error: err instanceof Error ? err.message : String(err) }));
};
