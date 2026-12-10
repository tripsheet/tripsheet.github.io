import { beforeEach, describe, expect, it, vi } from 'vitest';
import { migrateVault, putAnswer, readExportState } from '../../src/storage/vault';
import { exportVault } from '../../src/storage/vaultFile';
import { memoryDb, sqlite } from '../helpers/memoryDb';

// STO-07: a recompute that fails after the commit keeps the imported vault and reports it.
const state = vi.hoisted(() => ({ fail: false }));
vi.mock('../../src/worker/recompute', async (orig) => {
  const real = await orig<typeof import('../../src/worker/recompute')>();
  return { ...real, recompute: (...a: Parameters<typeof real.recompute>) => { if (state.fail) throw new Error('boom'); return real.recompute(...a); } };
});
const { importFile, RecomputeAfterImportError } = await import('../../src/worker/transfer');

beforeEach(() => { state.fail = false; });

describe('import then recompute fails (STO-03, STO-07)', () => {
  it('the vault keeps the imported data and the error carries the status', async () => {
    const s3 = await sqlite();
    const src = await memoryDb(); migrateVault(src);
    putAnswer(src, 'notHome', { lat: 1, lng: 2 });
    const bytes = new TextEncoder().encode(exportVault(src, 7));
    const vault = await memoryDb(); migrateVault(vault);
    const work = await memoryDb();
    state.fail = true;
    const err = await importFile(vault, work, s3, bytes, 9).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RecomputeAfterImportError);
    expect((err as Error).message).toBe('The file was imported, but recomputing failed: boom');
    expect((err as InstanceType<typeof RecomputeAfterImportError>).status.changedSinceExport).toBe(false);
    expect(vault.selectValue('SELECT count(*) FROM answer')).toBe(1);
    expect(readExportState(vault)).toEqual({ changed: false, exportedAt: 9 });
  });
});
