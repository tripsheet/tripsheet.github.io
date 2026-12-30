import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); });

it("gives the page the worker's cleanup menu, check and result (STO-15)", async () => {
  const menu = { current: true, files: [] };
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(req: { id: number; type: string }): void {
      this.onmessage!({ data: { id: req.id, ok: true, status: {}, ...(req.type === 'cleanupMenu' ? { menu } : { cleanup: { ok: true, did: req.type } }) } });
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  const { checkAdvancedCleanup, getCleanupMenu, runAdvancedCleanup, watchStorage } = await import('../../src/worker/client');
  watchStorage(() => {});
  expect(await getCleanupMenu()).toEqual(menu);
  expect(await checkAdvancedCleanup({ facts: true })).toEqual({ ok: true, did: 'checkCleanup' });
  expect(await runAdvancedCleanup({ facts: true }, {} as never)).toEqual({ ok: true, did: 'runCleanup' });
});
