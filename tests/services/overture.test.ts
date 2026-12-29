import { describe, expect, it, vi } from 'vitest';
import { createServiceClient, type PartRequest } from '../../src/services/client';
import { readMapFile, roadFiles } from '../../src/services/overture';

const BASE = 'https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release';
const REL = '2026-01-01.0';
const item = (href = `${BASE}/${REL}/theme=transportation/type=segment/part-00000-c000.zstd.parquet`) => ({ bbox: [-2, -1, 2, 1], assets: { aws: { href, 'file:size': 1000 } } });
const store = { get: async () => null, put: async () => {}, reserve: async () => 'ok' as const, spend: async () => {} };
const clientOf = (fetchFn: typeof fetch) => createServiceClient({ fetch: fetchFn, clock: { now: () => 0, sleep: () => new Promise(() => {}) }, online: () => true, store });

describe('NET-06 parts of a file', () => {
  const range = { start: 10, end: 14 };
  const path = `/${REL}/theme=transportation/type=segment/a.parquet`;
  it('asks for exactly the bytes named and returns them', async () => {
    const f = vi.fn(async (..._a: Parameters<typeof fetch>) => new Response(new Uint8Array([1, 2, 3, 4]), { status: 206 }));
    expect(await clientOf(f).part({ service: 'overture', path, range })).toEqual({ ok: true, bytes: new Uint8Array([1, 2, 3, 4]) });
    expect(f.mock.calls[0]![0]).toBe(BASE + path);
    expect(f.mock.calls[0]![1]).toMatchObject({ headers: { Range: 'bytes=10-13' }, credentials: 'omit', redirect: 'error' });
  });
  it('refuses a whole file, a short part and a path outside the store', async () => {
    const whole = clientOf(vi.fn(async () => new Response(new Uint8Array(4), { status: 200 })));
    expect(await whole.part({ service: 'overture', path, range })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    const short = clientOf(vi.fn(async () => new Response(new Uint8Array(3), { status: 206 })));
    expect(await short.part({ service: 'overture', path, range })).toMatchObject({ ok: false, failure: { kind: 'bad-answer' } });
    const none = vi.fn(async () => new Response(''));
    expect(await clientOf(none).part({ service: 'overture', path: '/../other/x', range })).toMatchObject({ ok: false, failure: { kind: 'refused' } });
    expect(await clientOf(none).part({ service: 'overture', path: '/../releasefoo/x', range })).toMatchObject({ ok: false, failure: { kind: 'refused' } });
    expect(await clientOf(none).part({ service: 'osrm', path: '/x', range })).toMatchObject({ ok: false, failure: { kind: 'refused' } });
    expect(await clientOf(none).request({ service: 'overture', path, valid: () => true })).toMatchObject({ ok: false, failure: { kind: 'refused' } });
    expect(none).not.toHaveBeenCalled();
  });
  it('runs at most six at once and hands a finished slot on', async () => {
    const open: (() => void)[] = [];
    const c = clientOf(vi.fn(() => new Promise<Response>((r) => { open.push(() => r(new Response(new Uint8Array(4), { status: 206 }))); })));
    const all = Array.from({ length: 8 }, () => c.part({ service: 'overture', path, range }));
    await new Promise((r) => { setTimeout(r); });
    expect(open).toHaveLength(6);
    open[0]!(); await all[0];
    await new Promise((r) => { setTimeout(r); });
    expect(open).toHaveLength(7);
  });
});

describe('the map catalog (D-115)', () => {
  it('finds the release and its files, and refuses a file elsewhere', async () => {
    const answers: Record<string, unknown> = {
      '/catalog.json': { latest: REL },
      [`/${REL}/transportation/segment/collection.json`]: { links: [{ rel: 'self', href: './collection.json' }, { rel: 'item', href: './00000/00000.json' }] },
      [`/${REL}/transportation/segment/00000/00000.json`]: item(),
    };
    const part = async (r: PartRequest) => ({ ok: true as const, bytes: new TextEncoder().encode(JSON.stringify(answers[r.path])) });
    expect(await roadFiles(part)).toEqual({ release: REL, files: [{ path: `/${REL}/theme=transportation/type=segment/part-00000-c000.zstd.parquet`, size: 1000, box: { west: -2, south: -1, east: 2, north: 1 } }] });
    answers[`/${REL}/transportation/segment/00000/00000.json`] = item('https://example.com/x.parquet');
    await expect(roadFiles(part)).rejects.toThrow('cannot use');
    expect(readMapFile(item(`${BASE}/${REL}/theme=transportation/type=segment/../../x.parquet`), REL)).toBeNull();
  });
});
