// Design 0078, section 7: the drives the road map would measure, read from a real run of the pipeline.
import { expect, it } from 'vitest';
import type { Trip } from '../../src/core/segment';
import { addRawSource, migrateVault } from '../../src/storage/vault';
import { readItems } from '../../src/worker/days';
import { mapDrives } from '../../src/worker/mapTrial';
import { recompute } from '../../src/worker/recompute';
import { memoryDb } from '../helpers/memoryDb';
import day from '../fixtures/synthetic/SRC-01-valid-day.json?raw';

it('gives every counted drive with a distance, its ends and today\'s meters', async () => {
  const vault = await memoryDb(), work = await memoryDb();
  migrateVault(vault);
  expect(() => mapDrives(work)).toThrow(); // never computed: no tables yet
  addRawSource(vault, { kind: 'timeline', fileName: 'day.json', sha256: 'a'.repeat(64), importedAt: 1, bytes: new TextEncoder().encode(day) });
  await recompute(vault, work, 1000);
  const trips = readItems(work).filter((i): i is Trip => i.kind === 'trip' && i.mode === 'drive' && i.awaiting === null && i.distance !== null);
  expect(trips.length).toBeGreaterThan(0);
  expect(mapDrives(work).map((d) => d.meters)).toEqual(trips.map((t) => t.distance!.value - t.carryInMeters));
});
