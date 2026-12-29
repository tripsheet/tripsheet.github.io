// STO-16 (design 0060): batched answers. Answers are saved at once and applied by one whole run per batch, computed by the pipeline worker
// (or in-process where none can start), so the storage worker keeps serving reads and saves meanwhile. Pure of the browser: the timer, the
// request queue and the posting of events are passed in, so Node tests drive it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { batchMark, endRun, runCutOff, startRun, writeRows } from '../storage/work';
import type { Computed, RunJob } from './compute';
import type { StorageStatus } from './protocol';
import { computerOf, isPending, keepRoutes, rawWrites, readStatus, runState, settleObsoleteRoads, snapshot } from './recompute';

/** STO-16 (b): a run starts this long after the last save (a starting value, D-83). */
export const BATCH_DELAY_MS = 3 * 60_000;

export interface BatchHooks {
  now: () => number;
  /** Puts a function on the storage worker's request queue; it runs between requests. */
  enqueue: (f: () => void) => void;
  /** Called when a run starts and when it ends. */
  onStatus: (s: StorageStatus) => void;
  delayMs?: number;
}

export class Batcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private again = false;
  private queued = false;
  private readonly st;

  constructor(private readonly vault: Database, private readonly work: Database, private readonly hooks: BatchHooks) {
    this.st = runState(vault, work);
  }

  /** STO-16 (b): an answer was saved: the timer starts again, while answers are pending. */
  saved(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!isPending(this.vault, this.work)) return;
    this.timer = setTimeout(() => { this.timer = null; void this.request(); }, this.hooks.delayMs ?? BATCH_DELAY_MS);
  }

  /**
   * STO-16 (b): ask for a run. It starts only while answers are pending; during a run, it makes one more follow if answers are still pending.
   * Resolves when the run asked for (and any that follows it) ended; the storage worker does not wait for it.
   */
  request(explicit = false): Promise<void> {
    if (this.st.inflight !== null) { this.again = true; return this.st.inflight; }
    // STO-11 (D-56): a mark of a cut-off run stops every run that starts on its own (the timer, leaving the day, a page opening, startup);
    // only a press of Apply now or Try again, or of the road map's download or removal, starts one.
    if (!explicit && runCutOff(this.work)) return Promise.resolve();
    if (this.queued) return Promise.resolve();
    if (!isPending(this.vault, this.work)) {
      // DIST-12: the map whose run failed or was cut off is removed again: the results are of these inputs, so nothing is left of that run.
      if (explicit) { if (batchMark(this.work)) endRun(this.work); this.st.applyError = null; }
      return Promise.resolve();
    }
    this.queued = true;
    this.st.applyError = null; // "Try again" and Apply now start a new attempt: the old failure is not shown meanwhile
    return new Promise<void>((resolve) => {
      this.hooks.enqueue(() => {
        this.queued = false;
        void this.begin().then(resolve, resolve);
      });
    });
  }

  /** The synchronous start, on the request queue: STO-11's mark, the snapshot, the event. Returns the end of the run and of the one that follows it. */
  private begin(): Promise<void> {
    if (this.st.inflight !== null) { this.again = true; return this.st.inflight; }
    if (!isPending(this.vault, this.work)) return Promise.resolve();
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    this.again = false;
    let job: RunJob;
    try {
      startRun(this.work, this.hooks.now(), true);
      job = snapshot(this.vault, this.hooks.now());
    } catch (e) { this.failNow(e); this.hooks.onStatus(readStatus(this.vault, this.work)); return Promise.resolve(); }
    this.st.applying = true;
    this.st.applyError = null;
    this.hooks.onStatus(readStatus(this.vault, this.work));
    const run = (async (): Promise<void> => {
      try {
        const done = await computerOf(this.vault).run(job);
        this.finish(job, done);
      } catch (e) { this.failNow(e); }
    })();
    // Cleared before anything that follows runs, so a request queued behind a waiting storage-side run never waits for it.
    const inflight = run.then(() => { this.st.inflight = null; });
    this.st.inflight = inflight;
    return inflight.then(() => {
      this.hooks.onStatus(readStatus(this.vault, this.work));
      return this.again && isPending(this.vault, this.work) ? this.request() : undefined;
    });
  }

  /**
   * STO-16 (c), one synchronous step: a raw source row written since the snapshot drops the result (and asks for a new run); else the working DB is
   * replaced, then DIST-09's obsolete road answers go and the record leaves them out.
   */
  private finish(job: RunJob, done: Computed): void {
    if (rawWrites(this.vault) !== job.counter) {
      endRun(this.work);
      this.st.applying = false;
      this.again = true;
      return;
    }
    writeRows(this.work, done.rows); // drops STO-11's mark with every other table
    this.st.applying = false;
    settleObsoleteRoads(this.vault, this.work, job, done.obsoleteRoads);
    keepRoutes(this.vault, job.map, done.routes);
  }

  /** STO-16 (d): the previous working DB stays, the mark goes, the error is shown until the next run starts. */
  private failNow(e: unknown): void {
    try { endRun(this.work); } catch { /* the mark stays: the next start runs nothing on its own (STO-11) */ }
    this.st.applying = false;
    this.again = false;
    this.st.applyError = `Your latest changes are saved, but applying them failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}
