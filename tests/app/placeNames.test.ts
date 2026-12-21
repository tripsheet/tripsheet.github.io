import { describe, expect, it } from 'vitest';
import { cellPaths, lookupPlaces } from '../../src/app/placeNames';
import type { ServiceRequest, ServiceResult } from '../../src/services/client';

const hit = (name: string): ServiceResult => ({ ok: true, text: JSON.stringify({ city: name, neighborhood: null }), cached: false, fetchedAt: 0 });
const bad = (kind: 'offline' | 'bad-answer' | 'network'): ServiceResult => ({ ok: false, failure: { kind, message: kind } as never });
const rows = [{ at: { lat: 40.0001, lng: -75.0001 } }, { at: null }, { at: { lat: 40.0002, lng: -75.0002 } }, { at: { lat: 41, lng: -75 } }, { at: { lat: 42, lng: -75 } }];

describe('LOC-06 (e) (f) the lookup loop', () => {
  it('lists each distinct cell once, in row order', () => {
    expect(cellPaths(rows)).toHaveLength(3);
    expect(cellPaths(rows)[0]).toContain('lat=40.000&lon=-75.000');
  });

  it('asks oldest first, once per cell, skips known ones and goes on after offline and bad answers', async () => {
    const paths = cellPaths(rows);
    const asked: string[] = [];
    const answers = [bad('offline'), hit('Springfield')];
    const got: string[] = [];
    const known = new Map([[paths[0]!, { city: 'Known', neighborhood: null }]]);
    const failure = await lookupPlaces(paths, known, async (r: ServiceRequest) => { asked.push(r.path); return answers.shift()!; }, (p) => got.push(p), new AbortController().signal);
    expect(failure).toBeNull();
    expect(asked).toEqual([paths[1], paths[2]]);
    expect(got).toEqual([paths[2]]);
  });

  it('stops after a network failure and returns it; the rest are not asked', async () => {
    const paths = cellPaths(rows);
    const asked: string[] = [];
    const failure = await lookupPlaces(paths, new Map(), async (r) => { asked.push(r.path); return asked.length === 1 ? hit('A') : bad('network'); }, () => {}, new AbortController().signal);
    expect(failure?.kind).toBe('network');
    expect(asked).toHaveLength(2);
  });

  it('stops when cancelled', async () => {
    const paths = cellPaths(rows);
    const ctl = new AbortController();
    const asked: string[] = [];
    const failure = await lookupPlaces(paths, new Map(), async (r) => { asked.push(r.path); ctl.abort(); return hit('A'); }, () => { throw new Error('late'); }, ctl.signal);
    expect(failure).toBeNull();
    expect(asked).toHaveLength(1);
  });
});
