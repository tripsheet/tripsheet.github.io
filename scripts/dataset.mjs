// Reads the full private dataset (the exports in tripsheet-fixtures/raw) as the pipeline's input. Used by compare-real.mjs and road-map.mjs.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { runnerImport } from 'vite';

/** `tree`: the version of the app whose readers are used; `skipped`: files no reader takes. */
export async function readDataset(tree, fx) {
  const load = async (file) => (await runnerImport(join(tree, 'src/core', file), { configFile: false, logLevel: 'error' })).module;
  const [tl, dd, dc, sm] = await Promise.all(['timeline.ts', 'doordash.ts', 'dashcam.ts', 'sms.ts'].map(load));
  const files = { timeline: [], doordash: [], dashcam: [], sms: [] };
  let skipped = 0;
  // Export folders are named by date, so this is import order (SRC-07).
  for (const dir of readdirSync(join(fx, 'raw')).sort()) {
    for (const name of readdirSync(join(fx, 'raw', dir)).sort()) {
      const ext = /\.(json|csv|txt)\.gz$/.exec(name)?.[1];
      if (ext === undefined) continue;
      const text = gunzipSync(readFileSync(join(fx, 'raw', dir, name))).toString('utf8');
      const id = `${dir}/${name}`;
      const readers = ext === 'json' ? [['sms', () => sm.readSmsFile(text, id)], ['timeline', () => tl.parseTimeline(id, text)]]
        : ext === 'csv' ? [['doordash', () => dd.parseDoorDash(id, text)]] : [['dashcam', () => dc.parseDashcam(id, text)]];
      let used = false;
      for (const [kind, read] of readers) {
        const r = read();
        if (r.ok) { files[kind].push(r.file); used = true; break; }
      }
      if (!used) skipped++; // card statements and Google Pay: golden runs carry none either
    }
  }
  const golden = readdirSync(join(fx, 'golden')).filter((d) => /^p\d+$/.test(d)).sort()[0];
  const timeZone = JSON.parse(readFileSync(join(fx, 'golden', golden, 'period.json'), 'utf8')).time_zone;
  return { input: { ...files, given: { timeZone, labels: [], flexMarks: [] } }, files, skipped };
}
