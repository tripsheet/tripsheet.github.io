import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.useRealTimers(); vi.restoreAllMocks(); });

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

it('asks about each file until it is answered; only "Yes" reaches the worker (STO-08)', async () => {
  const sent: { type: string; file?: unknown }[] = [];
  let at = 0, fail = false;
  class FakeWorker {
    onmessage: ((e: { data: unknown }) => void) | null = null;
    postMessage(req: { id: number; type: string }): void {
      sent.push(req);
      const made = req.type === 'fileSaved' ? {} : { parts: [], file: { at: ++at, sha256: 'x' } };
      this.onmessage!({ data: fail ? { id: req.id, ok: false, error: 'no' } : { id: req.id, ok: true, status: {}, ...made } });
    }
  }
  vi.useFakeTimers();
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('document', { createElement: () => ({ click: () => {} }) });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  const { answerSaved, downloadBackup, downloadVault, watchStorage, watchUnconfirmed } = await import('../../src/worker/client');
  type File = Parameters<typeof answerSaved>[0];
  watchStorage(() => {});
  let asked: File | null = null;
  const now = (): File => { if (asked === null) throw new Error('no question'); return asked; };
  watchUnconfirmed((f) => { asked = f; });
  expect(asked).toBeNull();

  await downloadVault();
  const first = now();
  expect(first.name).toMatch(/^tripsheet-vault-.*\.json$/);
  await answerSaved(first, false);
  expect(asked).toBeNull();
  expect(sent.map((r) => r.type)).toEqual(['exportVault']);

  await downloadBackup();
  const backup = now();
  expect(backup.name).toMatch(/^tripsheet-backup-.*\.zip$/);
  fail = true;
  await expect(answerSaved(backup, true)).rejects.toThrow('no');
  expect(asked).toBe(backup);
  await expect(downloadVault()).rejects.toThrow('no'); // no file was made: the question is still about the last one
  expect(asked).toBe(backup);
  fail = false;
  await answerSaved(backup, true);
  expect(asked).toBeNull();
  expect(sent.at(-1)).toMatchObject({ type: 'fileSaved', file: { at: 2, sha256: 'x' } });
});
