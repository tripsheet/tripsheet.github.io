// Messages between the trial page and the road map's worker (design 0078, section 7).
import type { Box, MapDrive } from '../core/roadMap';

export type ToMapWorker =
  /** Reads the files' indexes and says how much there is to download. */
  | { type: 'plan'; sizes: number[]; boxes: Box[] }
  | { type: 'run'; drives: MapDrive[] }
  /** Downloads and builds the map, as the app will, and gives it packed. */
  | { type: 'build' }
  | { type: 'bytes'; n: number; bytes: ArrayBuffer } | { type: 'bytes'; n: number; bytes: null; error: string };
export interface TrialResult {
  bytes: number; roads: number; /** Download and unpacking together, as they overlap. */ readMs: number; unpackMs: number; buildMs: number; mapBytes: number;
  routed: number; failed: number; routeMs: number; slowMs: number; /** Map miles over today's, less one; null when nothing was routed. */ change: number | null;
}
export type FromMapWorker =
  | { type: 'part'; n: number; file: number; start: number; end: number }
  | { type: 'planned'; bytes: number; blocks: number } | { type: 'progress'; done: number; of: number; bytes: number } | { type: 'routing' }
  | { type: 'built'; bytes: ArrayBuffer; downloaded: number; readMs: number; buildMs: number }
  | { type: 'done'; result: TrialResult } | { type: 'failed'; error: string };
