// Golden comparison runner (design 0016). Plain JavaScript, I/O only: every decision lives in the typed,
// tested core (src/core/golden-compare.ts, pipeline.ts). Run it with both repositories on disk:
//   npm run golden -- <path to tripsheet-fixtures> [--period pNN] [--detail]
// Default output is counts only (safe for public CI). --detail prints one line per difference, with day
// stems, row ids and local times: local use only, never paste it into GitHub.
// Exit codes: 0 every gate passes, 1 a gate fails, 2 an error.
// CI must call node directly or `npm run --silent golden`: plain `npm run` echoes the fixtures path.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { deepStrictEqual } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { runnerImport } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let tempDir = null; // v1's temporary copy; removed on exit or on a signal
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    process.exit(2);
  });
}
const args = process.argv.slice(2);
const detail = args.includes('--detail');
const pIdx = args.indexOf('--period');
const only = pIdx >= 0 ? args[pIdx + 1] : null;
const fixtures = args.find((a, i) => !a.startsWith('--') && (pIdx < 0 || i !== pIdx + 1));
if (!fixtures) {
  console.error('usage: npm run golden -- <path to tripsheet-fixtures> [--period pNN] [--detail]');
  process.exit(2);
}
const fx = resolve(fixtures);

const load = async (file) => (await runnerImport(join(root, 'src/core', file), { configFile: false, logLevel: 'error' })).module;
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** Reads a pinned file; gunzips a .gz; checks its SHA-256 against period.json. Throws on a mismatch. */
function readPinned(path, expected) {
  let buf = readFileSync(join(fx, path));
  if (path.endsWith('.gz')) buf = gunzipSync(buf);
  if (sha(buf) !== expected.toLowerCase()) throw new Error('SHA-256 mismatch');
  return buf;
}

/** v1's legs and stops, read through a temporary copy outside both repositories that is deleted afterwards. */
function readV1(v1) {
  const dir = mkdtempSync(join(tmpdir(), 'tripsheet-golden-'));
  tempDir = dir;
  try {
    const file = join(dir, 'v1.sqlite');
    writeFileSync(file, readPinned(v1.path, v1.sha256));
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const legs = db.prepare('SELECT start_time, end_time, movement_type, classification, needs_review, distance_meters, to_stop_id FROM legs').all();
      const stops = db.prepare('SELECT id, arrival_time, departure_time, type FROM stops').all();
      // Issue #145, report only: a database without v1's store tables gives no stores, never a failed period.
      let stores = null;
      try { stores = db.prepare(gv.V1_STORES_SQL).all().map((r) => ({ ...r })); } catch { stores = null; }
      return { legs: legs.map((r) => ({ ...r })), stops: stops.map((r) => ({ ...r })), stores };
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); tempDir = null; }
}

const isSmsJson = (text) => {
  try { const j = JSON.parse(text); return typeof j === 'object' && j !== null && !Array.isArray(j) && 'listSms' in j; } catch { return false; }
};

class Stage extends Error {
  constructor(stage, cause) { super(stage); this.stage = stage; this.cause = cause; }
}
const stage = (name, f) => { try { return f(); } catch (e) { throw e instanceof Stage ? e : new Stage(name, e); } };
const failed = (r) => r && typeof r === 'object' && 'errors' in r;

let cmp, pipe, golden, tl, tc, dd, dc, sm, gv;

async function runPeriod(dir) {
  const base = join(fx, 'golden', dir);
  const period = stage('period', () => {
    const p = cmp.parsePeriod(readFileSync(join(base, 'period.json'), 'utf8'));
    if (failed(p)) throw new Error(p.errors.join('; '));
    return p;
  });
  const timeline = [], doordash = [], dashcam = [], sms = [];
  const copies = { files: 0, segments: 0 }; // counts only
  stage('inputs', () => {
    period.inputs.forEach((input, i) => {
      const id = `in${i + 1}`; // never the path: it holds a date
      const text = readPinned(input.path, input.sha256).toString('utf8');
      const ext = input.path.replace(/\.gz$/, '').split('.').pop();
      // DoorDash's texts (SRC-09): `.sms`, or a `.json` whose top-level object has a `listSms` key; never the Timeline parser.
      const texts = ext === 'sms' || (ext === 'json' && isSmsJson(text));
      if (texts) {
        const r = sm.readSmsFile(text, id);
        if (!r.ok) throw new Error(r.error);
        sms.push(r.file);
        return;
      }
      const parse = ext === 'json' ? tl.parseTimeline : ext === 'csv' ? dd.parseDoorDash : ext === 'txt' ? dc.parseDashcam : null;
      if (!parse) throw new Error('unknown input type');
      const r = parse(id, text);
      if (!r.ok) throw new Error(r.warning.text);
      if (ext === 'json') {
        // SRC-11: the compact copy without a cutoff, fed in 1 MiB pieces as the importer does, parses identically.
        const c = tc.createTimelineCompactor(-Infinity);
        for (let at = 0; at < text.length; at += 1 << 20) c.push(text.slice(at, at + (1 << 20)));
        const out = c.end();
        if (!out.ok) throw new Error('compact copy refused');
        deepStrictEqual(tl.parseTimeline(id, out.text), r);
        copies.files++; copies.segments += out.kept;
      }
      (ext === 'json' ? timeline : ext === 'csv' ? doordash : dashcam).push(r.file);
    });
  });
  const result = stage('pipeline', () => pipe.runPipeline({
    timeline, doordash, dashcam, sms,
    given: { timeZone: period.timeZone, labels: period.labels, flexMarks: period.flexMarks },
    answers: pipe.NO_ANSWERS,
  }));
  const { gold, notes, noteErrors } = stage('golden', () => {
    const d = golden.parseDraft(readFileSync(join(base, 'draft.json'), 'utf8'));
    if (failed(d)) throw new Error(d.errors.join('; '));
    const tables = d.draft.days.map((day, i) => {
      const t = cmp.parseDayTable(readFileSync(join(base, 'days', `${day.day}.md`), 'utf8'));
      if (failed(t)) throw new Stage(`${dir}/d${i + 1}`, new Error(t.errors.join('; ')));
      return t;
    });
    const g = cmp.readGolden(d.draft, tables);
    if (failed(g)) {
      const m = /^d(\d+):/.exec(g.errors[0]);
      throw new Stage(m ? `${dir}/d${m[1]}` : 'golden', new Error(g.errors.join('; ')));
    }
    const notesPath = join(base, 'notes.md');
    const n = existsSync(notesPath) ? cmp.parseNotes(readFileSync(notesPath, 'utf8')) : { notes: [], errors: [] };
    return { gold: g, notes: n.notes, noteErrors: n.errors.length };
  });
  const v2 = cmp.compare(gold, cmp.fromV2(result.items), notes);
  const sides = [v2];
  let venues = null;
  if (period.v1) {
    const v1 = stage('v1', () => readV1(period.v1));
    sides.push(stage('v1', () => cmp.compare(gold, cmp.fromV1(v1.legs, v1.stops), notes, v2)));
    // Report only (issue #145): a failure here prints one line and changes neither the gate nor the exit code.
    try { venues = v1.stores ? gv.compareVenues(v1.stores, result.timeline.registry) : 'failed'; } catch { venues = 'failed'; }
  }
  return { period: period.id, copies, timeZone: period.timeZone, stems: gold.days.map((d) => d.stem), sides, noteErrors, venues };
}

async function main() {
  cmp = await load('golden-compare.ts');
  pipe = await load('pipeline.ts');
  golden = await load('golden.ts');
  tl = await load('timeline.ts');
  tc = await load('timelineCompact.ts');
  dd = await load('doordash.ts');
  dc = await load('dashcam.ts');
  sm = await load('sms.ts');
  gv = await load('golden-venues.ts');
  const dirs = readdirSync(join(fx, 'golden'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^p\d+$/.test(e.name) && (!only || e.name === only)).map((e) => e.name).sort();
  if (dirs.length === 0) { console.error('no golden period found'); return 2; }
  let code = 0;
  for (const dir of dirs) {
    try {
      const report = await runPeriod(dir);
      console.log(cmp.formatReport(report, detail ? 'detail' : 'aggregates'));
      console.log(`${report.period}: Timeline compact copy parses identically (${report.copies.files} files, ${report.copies.segments} segments)`);
      if (report.venues === 'failed') console.log(`${report.period}: venues failed`);
      else if (report.venues) console.log(gv.formatVenueReport(report.period, report.venues, detail ? 'detail' : 'aggregates'));
      if (report.sides.some((s) => !s.gate)) code = Math.max(code, 1);
    } catch (e) {
      // Aggregates: only the stage, never a parser message, path, date or place. --detail adds the message locally.
      const name = e instanceof Stage ? e.stage : 'run';
      console.log(name.includes('/') ? `${name}: failed` : `${dir}: ${name} failed`);
      if (detail) console.error(String((e instanceof Stage ? e.cause : e)?.message ?? e));
      code = 2;
    }
  }
  return code;
}

try {
  process.exit(await main());
} catch (e) {
  // A bad fixtures path or a broken setup: no stack, no path.
  console.error('golden: setup failed');
  if (detail) console.error(String(e?.message ?? e));
  process.exit(2);
}
