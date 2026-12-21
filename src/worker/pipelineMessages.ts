// Messages between the storage worker and the pipeline worker (design 0060, STO-16). Plain objects only.
import type { Packed } from '../storage/gzip';
import type { Computed, RunJob } from './compute';

/** Storage worker to pipeline worker. `row` answers a `pull`: the stored bytes (transferred), or null when the row is gone. */
export type ToPipeline =
  | { type: 'run'; run: number; job: RunJob }
  | { type: 'row'; n: number; row: Packed | null }
  | { type: 'drop' };
/** Pipeline worker to storage worker. */
export type FromPipeline =
  | { type: 'pull'; n: number; id: number }
  /** Posted once when the worker's script has started, so an error before it means no worker can run here. */
  | { type: 'ready' }
  | { type: 'done'; run: number; computed: Computed }
  | { type: 'failed'; run: number; error: string };
