// OpenStreetMap's credit, shown wherever a gas station (LOC-04 c) or a place (VEN-06) found in its data is named (docs/ARCHITECTURE.md, External services).
import type { QueueItem, StoredAnswer } from '../worker/protocol';
import type { Item } from '../core/items';

export const fromOsm = (items: readonly Pick<QueueItem, 'evidence' | 'around'>[]): boolean => items.some((i) => i.evidence.some((e) => e.rule === 'LOC-04' && e.note.startsWith('OpenStreetMap'))
  || (i.around !== undefined && [...i.around.before.maybe, ...i.around.after.maybe].some((m) => m.station !== null)));
/** VEN-06: a saved answer that names a place from the map. */
export const pickedOnMap = (a: Pick<StoredAnswer, 'value'>): boolean => typeof (a.value as { venue?: { id: string | null } } | null)?.venue?.id === 'string';
export const OsmCredit = ({ what = 'Gas stations' }: { what?: string }) => <p className="note">{what} © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a></p>;
/** DIST-12 (design 0079, 5): the release of the road map that measured one of these drives; null when none did. */
export const mapReleaseOf = (items: readonly Item[]): string | null => {
  for (const it of items) if (it.kind === 'trip' && it.distance?.source === 'map') return it.distance.map?.release ?? null;
  return null;
};
/** DIST-12: the road map's credit, on the report, the IRS log (printed too) and under the day's rows and map when a drive there has a distance from it. */
export const RoadMapCredit = ({ release }: { release: string | null }) => (release === null ? null
  : <p className="note">Distances of drives without the dashcam: road data © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a>, Overture Maps Foundation, release {release}</p>);
