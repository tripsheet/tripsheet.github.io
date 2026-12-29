// The road map as bytes, to be stored (design 0079, section 4). Only the roads are packed; lengths, junctions and the search index follow from them, so a
// packed map gives the same routes. Pure. Numbers are varints of 7 bits a byte, coordinates the difference from the point before.
import { Grow, indexRoads, type RoadMap } from './roadMap';

const MAGIC = [0x54, 0x53, 0x52, 0x4d, 1]; // "TSRM", version 1
/** Faster than any speed the builder gives (350 mph), m/s. */
const MAX_SPEED = 160;
const LAT = 90e6, LNG = 180e6;
/** The fewest bytes a node and an edge can take: a damaged count must not claim the phone's memory. */
const NODE_BYTES = 2, EDGE_BYTES = 8;

export function packRoadMap(m: RoadMap): Uint8Array {
  const out = new Grow((n) => new Uint8Array(n));
  const uint = (v: number): void => { while (v > 127) { out.push((v & 127) | 128); v >>>= 7; } out.push(v); };
  const int = (v: number): void => uint(((v << 1) ^ (v >> 31)) >>> 0);
  MAGIC.forEach((b) => out.push(b));
  const speeds = [...new Set(m.speed)].sort((a, b) => a - b), speedAt = new Map(speeds.map((s, i) => [s, i]));
  uint(speeds.length);
  for (const b of new Uint8Array(Float32Array.from(speeds).buffer)) out.push(b); // little-endian on every device a browser runs on
  uint(m.nodes); uint(m.edges);
  for (let n = 0; n < m.nodes; n++) { int(m.nodeLat[n]! - (m.nodeLat[n - 1] ?? 0)); int(m.nodeLng[n]! - (m.nodeLng[n - 1] ?? 0)); }
  for (let e = 0; e < m.edges; e++) {
    const from = m.from[e]!, to = m.to[e]!, start = m.pointStart[e]!, last = m.pointStart[e + 1]! - 1;
    int(from - (m.to[e - 1] ?? 0)); int(to - from); uint(speedAt.get(m.speed[e]!)! * 4 + m.ways[e]!); uint(last - start - 1);
    let lat = m.nodeLat[from]!, lng = m.nodeLng[from]!;
    for (let i = start; i <= last; i++) {
      if (i === last) { lat = m.nodeLat[to]!; lng = m.nodeLng[to]!; } // the ends lie at their nodes, so they cost two bytes
      int(m.lat[i]! - lat); int(m.lng[i]! - lng);
      lat = m.lat[i]!; lng = m.lng[i]!;
    }
  }
  return out.done();
}

/** Reads a packed map. It may come from a backup file, so every number is checked; throws when one cannot be right. */
export function unpackRoadMap(bytes: Uint8Array): RoadMap {
  let at = 0;
  const check = (ok: boolean): void => { if (!ok) throw new Error('The road map is damaged.'); };
  const byte = (): number => { check(at < bytes.length); return bytes[at++]!; };
  const uint = (): number => {
    let v = 0;
    for (let unit = 1; ; unit *= 128) {
      const b = byte();
      v += (b & 127) * unit;
      check(v <= 0xffffffff && unit <= 2 ** 28);
      if (b < 128) return v;
    }
  };
  const int = (): number => { const v = uint(); return v % 2 === 0 ? v / 2 : -(v + 1) / 2; };
  /** `base` plus a difference, which must land within `min` to `max`. */
  const near = (base: number, min: number, max: number): number => { const v = base + int(); check(v >= min && v <= max); return v; };
  check(MAGIC.every((b) => byte() === b));
  const speedCount = uint();
  check(speedCount * 4 <= bytes.length - at);
  const speeds = new Float32Array(Uint8Array.from(bytes.subarray(at, at += speedCount * 4)).buffer);
  check(speeds.every((s) => s > 0 && s <= MAX_SPEED));
  const nodes = uint(), edges = uint();
  check(nodes * NODE_BYTES + edges * EDGE_BYTES <= bytes.length - at);
  const nodeLat = new Int32Array(nodes), nodeLng = new Int32Array(nodes);
  for (let n = 0, lat = 0, lng = 0; n < nodes; n++) { nodeLat[n] = lat = near(lat, -LAT, LAT); nodeLng[n] = lng = near(lng, -LNG, LNG); }
  const from = new Int32Array(edges), to = new Int32Array(edges), speed = new Float32Array(edges), ways = new Uint8Array(edges), pointStart = new Uint32Array(edges + 1);
  const lats = new Grow((n) => new Int32Array(n)), lngs = new Grow((n) => new Int32Array(n));
  for (let e = 0; e < edges; e++) {
    const a = from[e] = near(e === 0 ? 0 : to[e - 1]!, 0, nodes - 1), b = to[e] = near(a, 0, nodes - 1);
    const how = uint(), s = Math.floor(how / 4);
    check(how % 4 !== 0 && s < speedCount);
    ways[e] = how % 4; speed[e] = speeds[s]!;
    const between = uint();
    let lat = nodeLat[a]!, lng = nodeLng[a]!;
    for (let i = 0; i < between + 2; i++) {
      if (i === between + 1) { lat = nodeLat[b]!; lng = nodeLng[b]!; }
      lats.push(lat = near(lat, -LAT, LAT)); lngs.push(lng = near(lng, -LNG, LNG));
    }
    pointStart[e + 1] = lats.length;
  }
  check(at === bytes.length);
  return indexRoads({ nodeLat, nodeLng, from, to, speed, ways, pointStart, lat: lats.done(), lng: lngs.done() });
}
