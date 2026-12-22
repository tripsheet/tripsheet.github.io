// OpenStreetMap's credit, shown wherever a gas station (LOC-04 c) or a place (VEN-06) found in its data is named ( docs/ARCHITECTURE.md, External services).
import type { QueueItem } from '../worker/protocol';

export const fromOsm = (items: readonly Pick<QueueItem, 'evidence'>[]): boolean => items.some((i) => i.evidence.some((e) => e.rule === 'LOC-04' && e.note.startsWith('OpenStreetMap')));
export const OsmCredit = ({ what = 'Gas stations' }: { what?: string }) => <p className="note">{what} © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a></p>;
