// The road map of D-114 and D-115 and the fastest route on it (design 0077, "Second method"; design 0078, section 7). Pure: no DOM, network,
// storage, clock or randomness. DIST-12 (core/distance.ts) measures drives with it when the vault holds a map (design 0079, section 5).
import type { LatLng } from './geo';

/** Goes up with every change that can give another route on the same map: routes kept by another version are found again (design 0079, section 4). PIPELINE_VERSION goes up with it. */
export const ROUTE_VERSION = 1;

// ---- Numbers (design 0077, settings) ----
/** D-114: a Timeline point changes the route only when it lies farther than this from it. */
export const RADIUS_M = 200;
const NEAREST = 6;
/** Seconds for using a road `d` meters from a point: 17 d² / 3200. */
const offRoadSeconds = (d: number): number => (17 * d * d) / 3200;
const JUNCTION_S = 3;
const TURN_BACK_S = 30;
const LIMIT_SHARE = 0.9;
const LINK_SHARE = 0.7;
const CLASS_KMH: Readonly<Record<string, number>> = {
  motorway: 105, trunk: 80, primary: 62, secondary: 55, tertiary: 48, unclassified: 42, residential: 36, unknown: 30, service: 20, living_street: 15,
};
const YARD_KMH = 12;
/** The highest limit the source allows, in either unit; anything above is a broken value. */
const MAX_LIMIT = 350;
/** The way kept with a drive leaves out corners that lie no farther than this from it (design 0079, section 4). */
const LINE_M = 20;
/** Entries of the search index. A real map of 33 tiles has 0.64 million; a broken one must not fill the memory. */
const MAX_INDEX = 2_000_000;
/** Cells looked at to build it, an edge's repeated ones too: a line running to and fro over a wide box must not take minutes. */
const MAX_STEPS = 20_000_000;
/** Cell of the search index, degrees (about 220 m north to south). */
const CELL = 0.002;
/** Coordinates are kept as whole millionths of a degree (about 0.1 m). */
const E6 = 1e6;
const M_PER_DEG = 111_195;
/** A route to a point in between keeps the ways to reach it that are at most this much slower than the best. */
const SLACK_S = 60;

/** One road of the source (Overture's `segment`), as far as a route needs it. */
export interface RoadRow {
  class?: string | null; subclass?: string | null;
  geometry: { type: string; coordinates: unknown };
  connectors?: readonly { connector_id: string; at: number }[] | null;
  access_restrictions?: readonly { access_type?: string | null; between?: readonly number[] | null; when?: Partial<Record<'heading' | 'during' | 'mode' | 'using' | 'recognized' | 'vehicle', unknown>> | null }[] | null;
  speed_limits?: readonly { max_speed?: { value: number; unit: string } | null; between?: readonly number[] | null }[] | null;
  road_flags?: readonly { values?: readonly string[] | null; between?: readonly number[] | null }[] | null;
}

/** The roads themselves: everything else in a map follows from these, so only these are packed (roadMapPack.ts). */
export interface Roads {
  nodeLat: Int32Array; nodeLng: Int32Array;
  from: Int32Array; to: Int32Array; /** m/s */ speed: Float32Array;
  /** 1: may be driven from `from` to `to`; 2: the other way; 3: both. */
  ways: Uint8Array;
  /** The line of edge e: points pointStart[e] to pointStart[e + 1] - 1. */
  pointStart: Uint32Array; lat: Int32Array; lng: Int32Array;
}
export interface RoadMap extends Roads {
  nodes: number; edges: number;
  /** 1 where three or more roads meet. */ junction: Uint8Array;
  /** Length of each edge's line. */ meters: Float32Array; seconds: Float32Array;
  /** Edges at a node: adjacent[adjStart[n]] to adjacent[adjStart[n + 1] - 1]. */
  adjStart: Uint32Array; adjacent: Uint32Array;
  /** The search index: the edges that pass a cell. */
  cells: Map<number, number>; cellStart: Uint32Array; cellEdges: Uint32Array;
  /** The highest speed of any edge, m/s. */
  top: number;
}

/** Local distance in meters: flat, exact enough within one drive. Arguments in degrees. */
const flat = (aLat: number, aLng: number, bLat: number, bLng: number): number => {
  const y = (bLat - aLat) * M_PER_DEG, x = (bLng - aLng) * M_PER_DEG * Math.cos(((aLat + bLat) / 2) * (Math.PI / 180));
  return Math.sqrt(x * x + y * y);
};
const cellKey = (lat: number, lng: number): number => (Math.floor(lat / CELL) + 50_000) * 200_000 + Math.floor(lng / CELL) + 100_000;
const isCar = (mode: unknown): boolean => !Array.isArray(mode) || mode.length === 0 || mode.some((m) => m === 'vehicle' || m === 'motor_vehicle' || m === 'car');
const covers = (between: readonly number[] | null | undefined, at: number): boolean => !between || between.length < 2 || (between[0]! <= at && at <= between[1]!);
const has = (v: unknown): boolean => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0);

/** Which ways a car may drive the part of a road around `at` (0 to 1): 0 none, 1 forward, 2 backward, 3 both. */
function waysAt(r: RoadRow, at: number): number {
  if ((r.road_flags ?? []).some((f) => covers(f.between, at) && (f.values ?? []).includes('is_under_construction'))) return 0;
  const rules = (r.access_restrictions ?? []).filter((a) => covers(a.between, at) && isCar(a.when?.mode) && !has(a.when?.during) && !has(a.when?.vehicle));
  let ways = 3;
  for (const a of rules) {
    if (a.access_type !== 'denied' || has(a.when?.using) || has(a.when?.recognized)) continue;
    if (a.when?.heading === 'backward') ways &= 1;
    else if (a.when?.heading === 'forward') ways &= 2;
    else if (!rules.some((b) => b.access_type !== 'denied')) ways = 0; // closed, and open to nobody (customers, visitors) by car
  }
  return ways;
}

function speedAt(r: RoadRow, at: number): number | null {
  if (!Object.hasOwn(CLASS_KMH, r.class ?? '')) return null;
  const base = CLASS_KMH[r.class!]!;
  const link = r.subclass === 'link' || (r.road_flags ?? []).some((f) => covers(f.between, at) && (f.values ?? []).includes('is_link'));
  if (link) return (base * LINK_SHARE) / 3.6;
  const s = (r.speed_limits ?? []).find((x) => covers(x.between, at) && x.max_speed && x.max_speed.value > 0 && x.max_speed.value <= MAX_LIMIT)?.max_speed;
  if (s) return (s.value * (s.unit === 'mph' ? 1.609344 : 1) * LIMIT_SHARE) / 3.6;
  return (r.subclass === 'driveway' || r.subclass === 'parking_aisle' ? YARD_KMH : base) / 3.6;
}

/** A road no wider than a degree with real coordinates; anything else is a broken row, and one could fill the search index. */
function sane(line: readonly (readonly [number, number])[]): boolean {
  const [x0, y0] = line[0]!;
  return line.every(([x, y]) => Math.abs(x) <= 180 && Math.abs(y) <= 90 && Math.abs(x - x0) <= 1 && Math.abs(y - y0) <= 1);
}

/** Growing typed array: plain arrays of millions of numbers cost a phone several times the memory. */
export class Grow<T extends Int32Array | Float32Array | Uint32Array | Uint8Array> {
  length = 0;
  private a: T;
  constructor(private readonly make: (n: number) => T) { this.a = make(1 << 16); }
  push(v: number): void {
    if (this.length === this.a.length) { const b = this.make(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.length++] = v;
  }
  done(): T { return this.a.slice(0, this.length) as T; }
}

/** 52 of a connector id's random bits: a number costs far less than the text. */
const idNumber = (id: string): number => { const h = id.replaceAll('-', ''); return parseInt(h.slice(0, 8) + h.slice(-5), 16); };

/** Collects roads one at a time, so the rows of a block can be dropped before the next one is read. */
export class RoadMapBuilder {
  private readonly nodeOf = new Map<number, number>();
  private readonly nodeLat = new Grow((n) => new Int32Array(n)); private readonly nodeLng = new Grow((n) => new Int32Array(n));
  private readonly from = new Grow((n) => new Int32Array(n)); private readonly to = new Grow((n) => new Int32Array(n));
  private readonly speed = new Grow((n) => new Float32Array(n));
  private readonly ways = new Grow((n) => new Uint8Array(n)); private readonly pointStart = new Grow((n) => new Uint32Array(n));
  private readonly lat = new Grow((n) => new Int32Array(n)); private readonly lng = new Grow((n) => new Int32Array(n));

  /** Adds one road, cut where other roads meet it; false when it is not for cars or not a usable line. */
  add(r: RoadRow): boolean {
    const line = r.geometry.type === 'LineString' ? r.geometry.coordinates as [number, number][] : null;
    if (line === null || line.length < 2 || !Object.hasOwn(CLASS_KMH, r.class ?? '') || !sane(line)) return false;
    const along = [0];
    for (let i = 1; i < line.length; i++) along.push(along[i - 1]! + flat(line[i - 1]![1], line[i - 1]![0], line[i]![1], line[i]![0]));
    const total = along[along.length - 1]!;
    if (!(total > 0)) return false;
    const cuts = [...(r.connectors ?? [])].sort((a, b) => a.at - b.at);
    let added = false;
    for (let c = 0; c + 1 < cuts.length; c++) {
      const a = cuts[c]!, b = cuts[c + 1]!, mid = (a.at + b.at) / 2, ways = waysAt(r, mid), speed = speedAt(r, mid);
      if (ways === 0 || speed === null || b.at <= a.at) continue;
      const s = a.at * total, e = b.at * total;
      const at = (m: number): [number, number] => {
        let i = 1;
        while (i < along.length - 1 && along[i]! < m) i++;
        const len = along[i]! - along[i - 1]!, f = len > 0 ? (m - along[i - 1]!) / len : 0, p = line[i - 1]!, q = line[i]!;
        return [p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f];
      };
      const pts = [at(s), ...line.filter((_, i) => along[i]! > s + 0.01 && along[i]! < e - 0.01), at(e)];
      this.pointStart.push(this.lat.length);
      for (const p of pts) { this.lat.push(Math.round(p[1] * E6)); this.lng.push(Math.round(p[0] * E6)); }
      this.from.push(this.node(a.connector_id, pts[0]!)); this.to.push(this.node(b.connector_id, pts[pts.length - 1]!));
      this.speed.push(speed); this.ways.push(ways);
      added = true;
    }
    return added;
  }

  private node(id: string, p: [number, number]): number {
    const key = idNumber(id);
    let n = this.nodeOf.get(key);
    if (n === undefined) { n = this.nodeLat.length; this.nodeOf.set(key, n); this.nodeLat.push(Math.round(p[1] * E6)); this.nodeLng.push(Math.round(p[0] * E6)); }
    return n;
  }

  finish(): RoadMap {
    this.nodeOf.clear();
    this.pointStart.push(this.lat.length);
    return indexRoads({
      nodeLat: this.nodeLat.done(), nodeLng: this.nodeLng.done(), from: this.from.done(), to: this.to.done(), speed: this.speed.done(), ways: this.ways.done(),
      pointStart: this.pointStart.done(), lat: this.lat.done(), lng: this.lng.done(),
    });
  }
}

/** The map a route is searched on: the roads with their lengths, junctions and search index. */
export function indexRoads(roads: Roads): RoadMap {
  const { from, to, speed, pointStart, lat, lng } = roads, nodes = roads.nodeLat.length, edges = from.length;
  const adjStart = new Uint32Array(nodes + 1);
  for (let e = 0; e < edges; e++) { adjStart[from[e]! + 1]!++; adjStart[to[e]! + 1]!++; }
  const junction = Uint8Array.from({ length: nodes }, (_, n) => (adjStart[n + 1]! >= 3 ? 1 : 0));
  for (let n = 0; n < nodes; n++) adjStart[n + 1]! += adjStart[n]!;
  const at = adjStart.slice(), adjacent = new Uint32Array(edges * 2);
  for (let e = 0; e < edges; e++) { adjacent[at[from[e]!]!++] = e; adjacent[at[to[e]!]!++] = e; }
  const meters = new Float32Array(edges), seconds = new Float32Array(edges);
  let top = 1;
  for (let e = 0; e < edges; e++) {
    let sum = 0;
    for (let i = pointStart[e]! + 1; i < pointStart[e + 1]!; i++) sum += flat(lat[i - 1]! / E6, lng[i - 1]! / E6, lat[i]! / E6, lng[i]! / E6);
    meters[e] = sum; seconds[e] = sum / speed[e]!;
    top = Math.max(top, speed[e]!);
  }
  // The index: twice over every line, first to count, then to fill.
  let entries = 0;
  const cells = new Map<number, number>(), count: number[] = [], last: number[] = [];
  const cellOf = (v: number): number => Math.floor(v / E6 / CELL);
  /** The cells of the box around the piece of a line from point `i` to the next. */
  const box = (i: number): [number, number, number, number] => [cellOf(Math.min(lat[i]!, lat[i + 1]!)), cellOf(Math.max(lat[i]!, lat[i + 1]!)), cellOf(Math.min(lng[i]!, lng[i + 1]!)), cellOf(Math.max(lng[i]!, lng[i + 1]!))];
  // Counted before the first step, so a damaged map is refused at once and not after millions of them.
  let steps = 0;
  for (let e = 0; e < edges; e++) for (let i = pointStart[e]!; i + 1 < pointStart[e + 1]!; i++) {
    const [y0, y1, x0, x1] = box(i);
    steps += (y1 - y0 + 1) * (x1 - x0 + 1);
    if (steps > MAX_STEPS) throw new Error('The road map is damaged.');
  }
  const visit = (use: (cell: number, e: number) => void): void => {
    for (let e = 0; e < edges; e++) for (let i = pointStart[e]!; i + 1 < pointStart[e + 1]!; i++) {
      const [y0, y1, x0, x1] = box(i);
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const key = (y + 50_000) * 200_000 + x + 100_000;
        let c = cells.get(key);
        if (c === undefined) { c = cells.size; cells.set(key, c); count.push(0); last.push(-1); }
        if (last[c] !== e) { last[c] = e; use(c, e); }
      }
    }
  };
  visit((c) => { if (++entries > MAX_INDEX) throw new Error('The road map is damaged.'); count[c]!++; });
  const cellStart = new Uint32Array(count.length + 1);
  count.forEach((n, c) => { cellStart[c + 1] = cellStart[c]! + n; });
  const fill = cellStart.slice(), cellEdges = new Uint32Array(cellStart[count.length]!);
  last.fill(-1);
  visit((c, e) => { cellEdges[fill[c]!++] = e; });
  return { ...roads, nodes, edges, junction, meters, seconds, adjStart, adjacent, cells, cellStart, cellEdges, top };
}

/** A place on an edge: `f` is the share of its length from its start, `off` the meters from the point asked about. */
interface Spot { edge: number; f: number; off: number }
/** Being at a spot, driving `dir` (1: forward, 2: backward), and how the route got there. */
interface State { spot: Spot; dir: 1 | 2; cost: number; before: State | null; pieces: Piece[] }
/** Part of an edge the route drives, from share `a` to share `b`. */
interface Piece { edge: number; a: number; b: number }
/** One way to reach a node: `by` is the edge times 2, plus 1 when driven backward. `start` is set when the leg began on that edge. */
interface Arrival { by: number; cost: number; start: { state: State; piece: Piece } | null }
/** The end of an edge a leg starts on. No route leaves a node back along the edge it came by: turning at the start itself (TURN_BACK_S) is the same
 *  turn, sooner. Here a way round the block can come back and take that edge, so the best arrival opens every other edge, and the next best opens that one.
 *  Other nodes keep one arrival only, so a loop beyond a further junction can be missed; the route then pays the turn, at most TURN_BACK_S too much. */
interface Gate { waiting: Arrival[]; used: Arrival[] }

/** Nearest place to a point on the part of a line between the shares `lo` and `hi`; `f` by length along the line. */
function nearestOnEdge(m: RoadMap, e: number, p: LatLng, lo = 0, hi = 1): { off: number; f: number } {
  const k = Math.cos(p.lat * (Math.PI / 180)) * M_PER_DEG;
  let best = Infinity, bestAt = 0, along = 0;
  for (let i = m.pointStart[e]!; i + 1 < m.pointStart[e + 1]!; i++) {
    const ax = (m.lng[i]! / E6 - p.lng) * k, ay = (m.lat[i]! / E6 - p.lat) * M_PER_DEG, bx = (m.lng[i + 1]! / E6 - p.lng) * k, by = (m.lat[i + 1]! / E6 - p.lat) * M_PER_DEG;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy, len = Math.sqrt(len2);
    const t0 = lo > 0 && len > 0 ? Math.max(0, (lo * m.meters[e]! - along) / len) : 0, t1 = hi < 1 && len > 0 ? Math.min(1, (hi * m.meters[e]! - along) / len) : 1;
    if (t0 > 1 || t1 < 0) { along += len; continue; }
    const t = len2 > 0 ? Math.max(t0, Math.min(t1, -(ax * dx + ay * dy) / len2)) : 0;
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best) { best = d; bestAt = along + len * t; }
    along += len;
  }
  return { off: best, f: along > 0 ? Math.min(1, bestAt / along) : 0 };
}

/** The points of a piece, in the order it is driven. */
function pieceLine(m: RoadMap, p: Piece): LatLng[] {
  const s = m.pointStart[p.edge]!, t = m.pointStart[p.edge + 1]!, lo = Math.min(p.a, p.b) * m.meters[p.edge]!, hi = Math.max(p.a, p.b) * m.meters[p.edge]!;
  const point = (i: number): LatLng => ({ lat: m.lat[i]! / E6, lng: m.lng[i]! / E6 }), out: LatLng[] = [];
  let along = 0;
  for (let i = s; i + 1 < t; i++) {
    const a = point(i), b = point(i + 1), len = flat(a.lat, a.lng, b.lat, b.lng), last = i + 2 === t;
    const at = (d: number): LatLng => { const f = len > 0 ? Math.max(0, Math.min(1, (d - along) / len)) : 0; return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f }; };
    if (out.length === 0 && (lo <= along + len || last)) out.push(at(lo));
    if (out.length > 0) { if (hi <= along + len || last) { out.push(at(hi)); break; } out.push(b); }
    along += len;
  }
  return p.a <= p.b ? out : out.reverse();
}

/** Douglas-Peucker: drops points that lie within `tolerance` meters of the line left without them. Keeps both ends. */
export function simplify(line: readonly LatLng[], tolerance: number): LatLng[] {
  if (line.length < 3) return [...line];
  const keep = new Uint8Array(line.length), open: [number, number][] = [[0, line.length - 1]];
  keep[0] = keep[line.length - 1] = 1;
  while (open.length > 0) {
    const [i, j] = open.pop()!, a = line[i]!, b = line[j]!, k = Math.cos(a.lat * (Math.PI / 180)) * M_PER_DEG;
    const dx = (b.lng - a.lng) * k, dy = (b.lat - a.lat) * M_PER_DEG, len2 = dx * dx + dy * dy;
    let far = tolerance, at = -1;
    for (let n = i + 1; n < j; n++) {
      const x = (line[n]!.lng - a.lng) * k, y = (line[n]!.lat - a.lat) * M_PER_DEG, t = len2 > 0 ? Math.max(0, Math.min(1, (x * dx + y * dy) / len2)) : 0;
      const d = Math.hypot(x - dx * t, y - dy * t);
      if (d > far) { far = d; at = n; }
    }
    if (at >= 0) { keep[at] = 1; open.push([i, at], [at, j]); }
  }
  return line.filter((_, i) => keep[i] === 1);
}

/** A line in whole 1e-5 degrees: the first point, then the difference to each next one. Thousands of ways are held at once, and points as objects cost a phone several times the memory. */
export type PackedLine = readonly number[];
const E5 = 1e5;
export function packLine(line: readonly LatLng[]): number[] {
  let lat = 0, lng = 0;
  return line.flatMap((p) => {
    const y = Math.round(p.lat * E5), x = Math.round(p.lng * E5), step = [y - lat, x - lng];
    lat = y; lng = x;
    return step;
  });
}
export function unpackLine(line: PackedLine): LatLng[] {
  const out: LatLng[] = [];
  let lat = 0, lng = 0;
  for (let i = 0; i + 1 < line.length; i += 2) { lat += line[i]!; lng += line[i + 1]!; out.push({ lat: lat / E5, lng: lng / E5 }); }
  return out;
}

/** DIST-07 h: the way a drive was measured along, for the day map: the two places it was measured between and the line on the roads between them. */
export interface DrawnWay { from: LatLng; to: LatLng; line: PackedLine }
export const wayPoints = (w: DrawnWay): LatLng[] => [w.from, ...unpackLine(w.line), w.to];
/** The way cut where `share` (0 to 1) of its length is driven. */
export function splitWay(w: DrawnWay, share: number): [DrawnWay, DrawnWay] {
  const pts = wayPoints(w), steps = pts.slice(1).map((p, i) => flat(pts[i]!.lat, pts[i]!.lng, p.lat, p.lng));
  let left = share * steps.reduce((a, b) => a + b, 0), i = 0;
  while (i < steps.length - 1 && steps[i]! < left) left -= steps[i++]!;
  const a = pts[i]!, b = pts[i + 1]!, f = steps[i]! > 0 ? Math.min(1, left / steps[i]!) : 0;
  const cut = { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f };
  return [{ from: w.from, to: cut, line: packLine(pts.slice(1, i + 1)) }, { from: cut, to: w.to, line: packLine(pts.slice(i + 1, -1)) }];
}

export interface RoadRoute { meters: number; /** Timeline points the route had to be led past. */ via: number; /** Points farther than the radius that no road could reach. */ ignored: number; /** The way driven, simplified to 20 m, as `packLine` keeps it. */ line: PackedLine }

/** Routes on one map; keeps its work arrays between drives. */
export function createRouter(m: RoadMap): (from: LatLng, to: LatLng, points: readonly LatLng[]) => RoadRoute | null {
  const cost = new Float64Array(m.nodes), seen = new Int32Array(m.nodes), closed = new Int32Array(m.nodes), cameBy = new Int32Array(m.nodes);
  let run = 0;

  const near = (p: LatLng): Spot[] => {
    const dLat = RADIUS_M / M_PER_DEG, dLng = dLat / Math.cos(p.lat * (Math.PI / 180)), found = new Set<number>(), out: Spot[] = [];
    for (let y = Math.floor((p.lat - dLat) / CELL); y <= Math.floor((p.lat + dLat) / CELL); y++) for (let x = Math.floor((p.lng - dLng) / CELL); x <= Math.floor((p.lng + dLng) / CELL); x++) {
      const c = m.cells.get(cellKey((y + 0.5) * CELL, (x + 0.5) * CELL));
      if (c === undefined) continue;
      for (let i = m.cellStart[c]!; i < m.cellStart[c + 1]!; i++) {
        const e = m.cellEdges[i]!;
        if (found.has(e)) continue;
        found.add(e);
        const n = nearestOnEdge(m, e, p);
        if (n.off <= RADIUS_M) out.push({ edge: e, ...n });
      }
    }
    return out.sort((a, b) => a.off - b.off || a.edge - b.edge).slice(0, NEAREST);
  };

  /** The fastest way from any of `starts` to each spot near `goal`. */
  const leg = (starts: readonly State[], spots: readonly Spot[], goal: LatLng, slack: number): State[] => {
    run++;
    const heapNode: number[] = [], heapKey: number[] = [], gates = new Map<number, Gate>();
    const push = (node: number, key: number): void => {
      let i = heapNode.length;
      heapNode.push(node); heapKey.push(key);
      while (i > 0) {
        const up = (i - 1) >> 1;
        if (heapKey[up]! <= key) break;
        heapNode[i] = heapNode[up]!; heapKey[i] = heapKey[up]!; i = up;
      }
      heapNode[i] = node; heapKey[i] = key;
    };
    const pop = (): number => {
      const top = heapNode[0]!, node = heapNode.pop()!, key = heapKey.pop()!, n = heapNode.length;
      let i = 0;
      if (n > 0) {
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && heapKey[c + 1]! < heapKey[c]!) c++;
          if (heapKey[c]! >= key) break;
          heapNode[i] = heapNode[c]!; heapKey[i] = heapKey[c]!; i = c;
        }
        heapNode[i] = node; heapKey[i] = key;
      }
      return top;
    };
    const ahead = (n: number): number => Math.max(0, flat(m.nodeLat[n]! / E6, m.nodeLng[n]! / E6, goal.lat, goal.lng) - RADIUS_M) / m.top;
    const reach = (n: number, c: number, by: number, start: Arrival['start'] = null): void => {
      const gate = gates.get(n);
      if (gate !== undefined) {
        if (gate.used.length === 2 || gate.used[0]?.by === by) return;
        gate.waiting.push({ by, cost: c, start });
      } else {
        if (closed[n] === run || (seen[n] === run && cost[n]! <= c)) return;
        seen[n] = run; cost[n] = c; cameBy[n] = by;
      }
      push(n, c + ahead(n));
    };
    let best = Infinity;
    const ends = new Map<number, State>(); // by spot and direction
    const end = (i: number, dir: 1 | 2, c: number, make: () => { before: State; pieces: Piece[] }): void => {
      const all = c + offRoadSeconds(spots[i]!.off), key = i * 4 + dir;
      if (all >= (ends.get(key)?.cost ?? Infinity)) return;
      ends.set(key, { spot: spots[i]!, dir, cost: all, ...make() });
      best = Math.min(best, all);
    };
    for (const s of starts) for (const dir of [1, 2] as const) {
      const e = s.spot.edge;
      if ((m.ways[e]! & dir) === 0) continue;
      const c = s.cost + (dir === s.dir || s.before === null ? 0 : TURN_BACK_S);
      spots.forEach((t, i) => {
        const share = dir === 1 ? t.f - s.spot.f : s.spot.f - t.f;
        if (t.edge === e && share >= 0) end(i, dir, c + share * m.seconds[e]!, () => ({ before: s, pieces: [{ edge: e, a: s.spot.f, b: t.f }] }));
      });
      const n = dir === 1 ? m.to[e]! : m.from[e]!;
      if (!gates.has(n)) gates.set(n, { waiting: [], used: [] });
      reach(n, c + (dir === 1 ? 1 - s.spot.f : s.spot.f) * m.seconds[e]!, e * 2 + dir - 1, { state: s, piece: { edge: e, a: s.spot.f, b: dir === 1 ? 1 : 0 } });
    }
    /** The pieces from the start to a node that the route leaves by `out`. */
    const back = (node: number, out: number): { before: State; pieces: Piece[] } => {
      const pieces: Piece[] = [];
      for (let n = node, next = out; ;) {
        const gate = gates.get(n), a = gate?.used.find((x) => x.by !== (next ^ 1));
        if (a?.start) { pieces.push(a.start.piece); return { before: a.start.state, pieces: pieces.reverse() }; }
        next = a?.by ?? cameBy[n]!;
        const e = next >> 1, forward = (next & 1) === 0;
        pieces.push(forward ? { edge: e, a: 0, b: 1 } : { edge: e, a: 1, b: 0 });
        n = forward ? m.from[e]! : m.to[e]!;
      }
    };
    const byNode = new Map<number, { i: number; dir: 1 | 2 }[]>();
    spots.forEach((t, i) => {
      for (const dir of [1, 2] as const) {
        if ((m.ways[t.edge]! & dir) === 0) continue;
        const n = dir === 1 ? m.from[t.edge]! : m.to[t.edge]!;
        byNode.set(n, [...(byNode.get(n) ?? []), { i, dir }]);
      }
    });
    while (heapNode.length > 0 && heapKey[0]! <= best + slack) {
      const n = pop(), gate = gates.get(n);
      let opens = (out: number): boolean => out !== (cameBy[n]! ^ 1), base: number;
      if (gate !== undefined) {
        const a = gate.waiting.reduce<Arrival | null>((x, y) => (x === null || y.cost < x.cost ? y : x), null), first = gate.used[0];
        if (a === null || gate.used.length === 2) continue;
        gate.waiting.splice(gate.waiting.indexOf(a), 1);
        if (first?.by === a.by) continue;
        gate.used.push(a);
        opens = (out) => (out === (first === undefined ? a.by ^ 1 : first.by ^ 1)) === (first !== undefined);
        base = a.cost;
      } else {
        if (closed[n] === run) continue;
        closed[n] = run; base = cost[n]!;
      }
      const c = base + (m.junction[n] === 1 ? JUNCTION_S : 0);
      for (const { i, dir } of byNode.get(n) ?? []) {
        const t = spots[i]!, out = t.edge * 2 + dir - 1;
        if (opens(out)) end(i, dir, c + (dir === 1 ? t.f : 1 - t.f) * m.seconds[t.edge]!, () => { const b = back(n, out); b.pieces.push({ edge: t.edge, a: dir === 1 ? 0 : 1, b: t.f }); return b; });
      }
      for (let i = m.adjStart[n]!; i < m.adjStart[n + 1]!; i++) {
        const e = m.adjacent[i]!;
        if (m.from[e] === n && (m.ways[e]! & 1) !== 0 && opens(e * 2)) reach(m.to[e]!, c + m.seconds[e]!, e * 2);
        if (m.to[e] === n && (m.ways[e]! & 2) !== 0 && opens(e * 2 + 1)) reach(m.from[e]!, c + m.seconds[e]!, e * 2 + 1);
      }
    }
    return [...ends.values()].filter((s) => s.cost <= best + slack);
  };

  return (from, to, points) => {
    const first = near(from), last = near(to);
    if (first.length === 0 || last.length === 0) return null;
    const spotsOf = points.map(() => undefined as Spot[] | undefined), out = new Set<number>();
    let via: number[] = [], found: { pieces: Piece[] } | null = null;
    const solve = (through: readonly number[]): { pieces: Piece[] } | null => {
      let states: State[] = first.map((spot) => ({ spot, dir: 1, cost: offRoadSeconds(spot.off), before: null, pieces: [] }));
      for (const i of through) {
        states = leg(states, spotsOf[i]!, points[i]!, SLACK_S);
        if (states.length === 0) return null;
      }
      const ends = leg(states, last, to, 0);
      if (ends.length === 0) return null;
      const pieces: Piece[] = [];
      for (let s: State | null = ends.reduce((a, b) => (b.cost < a.cost ? b : a)); s !== null; s = s.before) pieces.unshift(...s.pieces);
      return { pieces };
    };
    found = solve([]);
    if (found === null) return null;
    for (;;) {
      const pieces: Piece[] = found.pieces;
      let worst = -1, far = RADIUS_M;
      points.forEach((p, i) => {
        if (out.has(i) || via.includes(i)) return;
        let d = Infinity;
        for (const s of pieces) { d = Math.min(d, nearestOnEdge(m, s.edge, p, Math.min(s.a, s.b), Math.max(s.a, s.b)).off); if (d <= far) return; } // the part driven, not the whole road
        worst = i; far = d;
      });
      if (worst < 0) break;
      const spots = spotsOf[worst] ??= near(points[worst]!);
      const through = [...via, worst].sort((a, b) => a - b), next = spots.length === 0 ? null : solve(through);
      if (next === null) out.add(worst); // no road in reach, or no way there: the point is ignored
      else { via = through; found = next; }
    }
    const meters = found.pieces.reduce((sum, p) => sum + Math.abs(p.b - p.a) * m.meters[p.edge]!, 0);
    return { meters, via: via.length, ignored: out.size, line: packLine(simplify(found.pieces.flatMap((p) => pieceLine(m, p)), LINE_M)) };
  };
}

/** A drive the map would measure (D-114): its ends, the Timeline points between them, and its distance now. */
export interface MapDrive { from: LatLng; to: LatLng; points: LatLng[]; meters: number }
export interface Box { south: number; west: number; north: number; east: number }

const TILE = 10; // tiles of 0.1 degree
/** Wider than a tile by about 2 km, because a fastest route can leave the tiles its points are in. */
const MARGIN = 0.02;

const tileOf = (p: LatLng): string => `${Math.floor(p.lat * TILE)},${Math.floor(p.lng * TILE)}`;

/** DIST-12: the routes of a map that holds the roads of these tiles. A drive with a place or a point in another tile is `outside`: its way could leave the map, so it is not measured. */
export function routesInside<R>(route: (from: LatLng, to: LatLng, points: readonly LatLng[]) => R | null, tiles: readonly string[]): (from: LatLng, to: LatLng, points: readonly LatLng[]) => R | 'outside' | null {
  const known = new Set(tiles);
  return (from, to, points) => ([from, to, ...points].every((p) => known.has(tileOf(p))) ? route(from, to, points) : 'outside');
}

/** The 0.1 degree tiles that at least `least` drives touch, the same with a margin each; and the drives that lie wholly inside them. */
export function mapArea(drives: readonly MapDrive[], least: number): { tiles: string[]; boxes: Box[]; inside: MapDrive[] } {
  const tilesOf = drives.map((d) => new Set([d.from, ...d.points, d.to].map(tileOf)));
  const count = new Map<string, number>();
  for (const s of tilesOf) for (const t of s) count.set(t, (count.get(t) ?? 0) + 1);
  const kept = new Set([...count].filter(([, n]) => n >= least).map(([t]) => t));
  return {
    tiles: [...kept],
    boxes: [...kept].map((t) => { const [y, x] = t.split(',').map(Number) as [number, number]; return { south: y / TILE - MARGIN, west: x / TILE - MARGIN, north: (y + 1) / TILE + MARGIN, east: (x + 1) / TILE + MARGIN }; }),
    inside: drives.filter((_, i) => [...tilesOf[i]!].every((t) => kept.has(t))),
  };
}
export const touches = (a: Box, b: Box): boolean => a.south <= b.north && b.south <= a.north && a.west <= b.east && b.west <= a.east;
