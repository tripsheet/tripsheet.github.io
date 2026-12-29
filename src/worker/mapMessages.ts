// Messages between the Road map page and the road map's worker (design 0079, section 5).
import type { Box } from '../core/roadMap';

export type ToMapWorker =
  /** Reads the files' indexes and says how much there is to download. */
  | { type: 'plan'; sizes: number[]; boxes: Box[] }
  /** Downloads the planned parts, builds the map and gives it packed. */
  | { type: 'build' }
  | { type: 'bytes'; n: number; bytes: ArrayBuffer } | { type: 'bytes'; n: number; bytes: null; error: string };
export type FromMapWorker =
  | { type: 'part'; n: number; file: number; start: number; end: number }
  | { type: 'planned'; bytes: number } | { type: 'progress'; done: number; of: number; bytes: number }
  | { type: 'built'; bytes: ArrayBuffer } | { type: 'failed'; error: string };
