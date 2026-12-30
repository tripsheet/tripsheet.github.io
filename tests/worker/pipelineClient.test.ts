// STO-16 (c): a nested worker that cannot start leaves the runs in-process for good; one that fails after it spoke fails the run.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addRawSource, migrateVault, readRawSourceById } from '../../src/storage/vault';
import { snapshot } from '../../src/worker/recompute';
import { createWorkerComputer, type WorkerLike } from '../../src/worker/pipelineClient';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';
import type { Database } from '@sqlite.org/sqlite-wasm';

let vault: Database;
const preventDefault = vi.fn(); // an error not marked handled reaches the page, which then takes storage for failed
beforeEach(async () => {
  preventDefault.mockClear();
  vault = await memoryDb();
  migrateVault(vault);
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
});
const pull = async (id: number) => readRawSourceById(vault, id);
const stub = (onPost: (w: WorkerLike) => void): WorkerLike => {
  const w: WorkerLike = { postMessage: () => onPost(w), onmessage: null, onerror: null, terminate: () => {} };
  return w;
};

describe('createWorkerComputer', () => {
  it('an error before any message switches for good to the in-process computer; the same job runs there and nothing spawns again', async () => {
    let spawned = 0;
    const c = createWorkerComputer(() => { spawned++; return stub((w) => queueMicrotask(() => w.onerror?.({ message: 'no nested workers', preventDefault }))); }, pull);
    const first = await c.run(snapshot(vault, 1));
    expect(first.rows.items.length).toBeGreaterThan(0);
    await c.run(snapshot(vault, 2));
    expect(spawned).toBe(1);
    expect(preventDefault).toHaveBeenCalledOnce();
  });
  it('a spawn that throws does the same', async () => {
    let spawned = 0;
    const c = createWorkerComputer(() => { spawned++; throw new Error('Worker is not defined'); }, pull);
    await c.run(snapshot(vault, 1));
    await c.run(snapshot(vault, 2));
    expect(spawned).toBe(1);
  });
  it('an error after the worker spoke fails the run; a second run while one is pending is refused', async () => {
    const c = createWorkerComputer(() => stub((w) => queueMicrotask(() => { w.onmessage?.({ data: { type: 'ready' } } as never); w.onerror?.({ message: 'out of memory', preventDefault }); })), pull);
    const p = c.run(snapshot(vault, 1));
    await expect(c.run(snapshot(vault, 1))).rejects.toThrow('already going');
    await expect(p).rejects.toThrow('out of memory');
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});
