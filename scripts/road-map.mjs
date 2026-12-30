// Builds the road map file that `npm run compare -- <tripsheet-fixtures> --map <file>` reads (DIST-12): the roads of Overture Maps around
// the drives of the private dataset, packed as the app stores them.
//   node scripts/road-map.mjs <path to tripsheet-fixtures> <file to write>
// The file shows where the drives were: write it outside this repository. The server sees which parts of the region are read, never a drive.
import { writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decompress } from 'fzstd';
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { runnerImport } from 'vite';
import { readDataset } from './dataset.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [fixtures, out] = process.argv.slice(2);
if (!fixtures || !out || !relative(root, resolve(out)).startsWith('..')) {
  console.error('usage: node scripts/road-map.mjs <path to tripsheet-fixtures> <file to write, outside this repository>');
  process.exit(2);
}
const load = async (file) => (await runnerImport(join(root, 'src', file), { configFile: false, logLevel: 'error' })).module;
const [pipe, track, road, map, pack, overture] = await Promise.all(['core/pipeline.ts', 'core/track.ts', 'core/road.ts', 'core/roadMap.ts', 'core/roadMapPack.ts', 'services/overture.ts'].map(load));

const HOSTS = { overturecatalog: 'https://stac.overturemaps.org', overture: 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release' };
const read = async (service, path, range) => {
  const r = await fetch(HOSTS[service] + path, range ? { headers: { range: `bytes=${range[0]}-${range[1] - 1}` } } : {});
  if (!r.ok) throw new Error(`${service} answered ${r.status}`);
  return r.arrayBuffer();
};

/** At least this many drives touch a tile of the map (design 0079, section 5). */
const LEAST = 10;
const COLUMNS = ['class', 'subclass', 'geometry', 'connectors', 'access_restrictions', 'speed_limits', 'road_flags'];

const { input } = await readDataset(root, resolve(fixtures));
const { items, facts } = pipe.runPipeline({ ...input, answers: pipe.NO_ANSWERS });
const drives = items.flatMap((t, i) => {
  if (!road.roadEligible(t) || t.awaiting !== null || t.distance.source === 'track' || t.distance.source === 'track_gaps') return [];
  return [{ from: t.way?.from ?? items[i - 1].leave ?? items[i - 1].position.value, to: t.way?.to ?? items[i + 1].position.value, points: t.way ? [] : track.pointsIn(facts.points, t.start, t.end), meters: t.distance.value }];
});
const { tiles, boxes } = map.mapArea(drives, LEAST);
const near = (box) => boxes.some((b) => map.touches(b, box));

const { release, files } = await overture.roadFiles(async ({ service, path }) => ({ ok: true, bytes: await read(service, path) }));
const builder = new map.RoadMapBuilder();
let roads = 0;
for (const f of files.filter((x) => near(x.box))) {
  const file = { byteLength: f.size, slice: (start, end) => read('overture', f.path, [start, end ?? f.size]) };
  const metadata = await parquetMetadataAsync(file);
  let row = 0;
  const blocks = metadata.row_groups.flatMap((g) => {
    const rowStart = row;
    row += Number(g.num_rows);
    const stat = (name, side) => g.columns.find((c) => c.meta_data?.path_in_schema.join('.') === name)?.meta_data?.statistics?.[side];
    const box = { west: stat('bbox.xmin', 'min_value'), east: stat('bbox.xmax', 'max_value'), south: stat('bbox.ymin', 'min_value'), north: stat('bbox.ymax', 'max_value') };
    return Object.values(box).every((v) => typeof v === 'number') && !near(box) ? [] : [{ rowStart, rowEnd: row }];
  });
  for (const b of blocks) {
    const compressors = { ZSTD: (bytes, length) => decompress(bytes, new Uint8Array(length)) };
    for (const r of await parquetReadObjects({ file, metadata, compressors, ...b, columns: COLUMNS })) {
      if (r.geometry?.type !== 'LineString') continue;
      const xs = r.geometry.coordinates.map((p) => p[0]), ys = r.geometry.coordinates.map((p) => p[1]);
      if (near({ west: Math.min(...xs), east: Math.max(...xs), south: Math.min(...ys), north: Math.max(...ys) }) && builder.add(r)) roads++;
    }
  }
}
const bytes = pack.packRoadMap(builder.finish());
writeFileSync(out, JSON.stringify({ release, tiles, roads: Buffer.from(bytes).toString('base64') }));
console.log(`Release ${release}: ${tiles.length} tiles, ${roads} roads, ${(bytes.length / 1e6).toFixed(1)} MB packed`);
