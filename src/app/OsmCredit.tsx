// OpenStreetMap's credit, shown wherever a gas station found in its data is named (LOC-04 c; docs/ARCHITECTURE.md, External services).
import type { QueueItem } from '../worker/protocol';

export const fromOsm = (items: readonly Pick<QueueItem, 'evidence'>[]): boolean => items.some((i) => i.evidence.some((e) => e.rule === 'LOC-04' && e.note.startsWith('OpenStreetMap')));
export const OsmCredit = () => <p className="note">Gas stations © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer">OpenStreetMap contributors</a></p>;
