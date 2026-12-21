// Messages between the storage worker and the pipeline worker (design 0060, STO-16). Plain objects only.
import type { Packed } from '../storage/gzip';
import type { Computed, RunJob } from './compute';

/** Storage worker to pipeline worker. `row` answers a `pull`: the stored bytes (transferred), or null when the row is gone. */
export type ToPipeline =
  | { type: 'run'; job: RunJob }
  | { type: 'row'; n: number; row: Packed | null }
  | { type: 'drop' };
/** Pipeline worker to storage worker. */
export type FromPipeline =
  | { type: 'pull'; n: number; id: number }
  | { type: 'done'; computed: Computed }
  | { type: 'failed'; error: string };
