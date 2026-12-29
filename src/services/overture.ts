// Overture Maps' catalog (D-115, design 0078): which files hold the roads of an area. The answers only choose files of the one allowed host:
// every path is checked against a fixed form. Pure: the caller passes the shared client.
import type { Box } from '../core/roadMap';
import type { PartRequest, PartResult } from './client';
import { isObject } from './text';

export interface MapFile { path: string; size: number; box: Box }
type Part = (r: PartRequest) => Promise<PartResult>;

const FILES = 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release';
const MAX_FILE = 5_000_000_000;

/** Reads a file of the catalog; throws the client's fixed message. */
async function catalog(part: Part, path: string): Promise<Record<string, unknown>> {
  const r = await part({ service: 'overturecatalog', path });
  if (!r.ok) throw new Error(r.failure.message);
  let o: unknown;
  try { o = JSON.parse(new TextDecoder().decode(r.bytes)); } catch { o = null; }
  if (!isObject(o)) throw new Error(BAD);
  return o;
}
const BAD = 'The map catalog gave an answer Tripsheet cannot use.';

/** One file's entry: its box, size and path in the store; null when it is not one. */
export function readMapFile(o: Record<string, unknown>, release: string): MapFile | null {
  const box = o['bbox'], assets = o['assets'], aws = isObject(assets) ? assets['aws'] : null;
  if (!Array.isArray(box) || box.length !== 4 || !box.every((v) => typeof v === 'number' && Number.isFinite(v)) || !isObject(aws)) return null;
  const href = aws['href'], size = aws['file:size'];
  if (typeof href !== 'string' || !href.startsWith(`${FILES}/${release}/theme=transportation/type=segment/`) || !/^[\w.=/-]+\.parquet$/.test(href.slice(FILES.length)) || href.includes('..')) return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 12 || size > MAX_FILE) return null;
  const [west, south, east, north] = box as [number, number, number, number];
  return { path: href.slice(FILES.length), size, box: { south, west, north, east } };
}

/** The current release and all its road files, about 130 small requests. */
export async function roadFiles(part: Part): Promise<{ release: string; files: MapFile[] }> {
  const release = (await catalog(part, '/catalog.json'))['latest'];
  if (typeof release !== 'string' || !/^\d{4}-\d{2}-\d{2}\.\d{1,3}$/.test(release)) throw new Error(BAD);
  const links = (await catalog(part, `/${release}/transportation/segment/collection.json`))['links'];
  const paths = (Array.isArray(links) ? links : []).flatMap((l: unknown) => {
    const m = isObject(l) && l['rel'] === 'item' && typeof l['href'] === 'string' ? /(?:^|\/)(\d{5}\/\d{5}\.json)$/.exec(l['href']) : null;
    return m ? [`/${release}/transportation/segment/${m[1]!}`] : [];
  });
  if (paths.length === 0 || paths.length > 1000) throw new Error(BAD);
  const files = await Promise.all(paths.map(async (p) => readMapFile(await catalog(part, p), release)));
  if (files.some((f) => f === null)) throw new Error(BAD); // a file left out would be a hole in the map
  return { release, files: files as MapFile[] };
}
