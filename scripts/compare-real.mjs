// What a change does to the full real dataset: runs the whole pipeline of two versions of src/core over every
// export in the private fixtures repository and prints how many rows, miles and questions differ (docs/WORKFLOW.md).
//   npm run compare -- <path to tripsheet-fixtures> [--base <git ref>]     (default base: origin/main)
// The head is the working tree. Never a date, time, place or path. In CI, whose logs are public, counts only; miles are
// printed on a local run, where the difference can be one drive's own distance.
// No saved answers are in the dataset, so a change to what an answer does shows nothing here.
// Exit codes: 0 compared, whatever the difference; 2 an error.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { runnerImport } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

/** Child process: one version's pipeline over the dataset; writes the rows to `out`. */
async function runVersion(tree, fx, out) {
  const load = async (file) => (await runnerImport(join(tree, 'src/core', file), { configFile: false, logLevel: 'error' })).module;
  const [tl, dd, dc, sm, pipe] = await Promise.all(['timeline.ts', 'doordash.ts', 'dashcam.ts', 'sms.ts', 'pipeline.ts'].map(load));
  const input = { timeline: [], doordash: [], dashcam: [], sms: [] };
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
        if (r.ok) { input[kind].push(r.file); used = true; break; }
      }
      if (!used) skipped++; // card statements and Google Pay: golden runs carry none either
    }
  }
  const golden = readdirSync(join(fx, 'golden')).filter((d) => /^p\d+$/.test(d)).sort()[0];
  const timeZone = JSON.parse(readFileSync(join(fx, 'golden', golden, 'period.json'), 'utf8')).time_zone;
  const { items } = pipe.runPipeline({ ...input, given: { timeZone, labels: [], flexMarks: [] }, answers: pipe.NO_ANSWERS });
  writeFileSync(out, JSON.stringify({
    files: Object.fromEntries(Object.entries(input).map(([k, v]) => [k, v.length])), skipped,
    rows: items.map((i) => ({
      kind: i.kind, mode: i.mode ?? i.type.value, start: i.start, end: i.end, awaiting: i.awaiting ?? null,
      category: i.category?.value ?? null, meters: i.distance?.value ?? null, rules: i.reviews.map((r) => r.rule).sort(),
      hash: createHash('sha256').update(JSON.stringify(i)).digest('hex'),
    })),
  }));
}

const child = (tree, fx, out) => new Promise((done, fail) => {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), '--run', tree, fx, out], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', fail);
  p.on('close', (code) => (code === 0 ? done() : fail(new Error(err))));
});

function report(base, head) {
  const quiet = Boolean(process.env.CI); // a public log: with one changed drive, any miles would be that drive's own
  const miles = (rows) => rows.reduce((sum, r) => sum + (r.meters ?? 0), 0) / 1609.344;
  const drives = (rows) => rows.filter((r) => r.mode === 'drive' && r.awaiting === null); // OUT-01
  const line = (name, f, digits = 0) => {
    const [b, h] = [f(base.rows), f(head.rows)], d = h - b;
    console.log(`${name}: ${b.toFixed(digits)} -> ${h.toFixed(digits)} (${d >= 0 ? '+' : ''}${d.toFixed(digits)})`);
  };
  const byGroup = (title, groups, size, digits = 0) => {
    const total = (rows) => {
      const n = new Map();
      for (const r of rows) for (const g of groups(r)) n.set(g, (n.get(g) ?? 0) + size(r));
      return n;
    };
    const [b, h] = [total(base.rows), total(head.rows)];
    const changed = [...new Set([...b.keys(), ...h.keys()])].sort().map((k) => [k, ((h.get(k) ?? 0) - (b.get(k) ?? 0)).toFixed(digits)]).filter(([, d]) => Number(d) !== 0);
    if (changed.length > 0) console.log(`${title}: ${changed.map(([k, d]) => `${k} ${Number(d) > 0 ? '+' : ''}${d}`).join(', ')}`);
  };
  const category = (r) => (drives([r]).length > 0 ? [r.category ?? 'none'] : []);
  console.log(`Files read: ${Object.entries(head.files).map(([k, n]) => `${k} ${n}`).join(', ')}; not read: ${head.skipped}`);
  line('Counted drives', (r) => drives(r).length);
  line('Questions', (r) => r.reduce((n, x) => n + x.rules.length, 0));
  byGroup('Questions by rule', (r) => r.rules, () => 1);
  byGroup('Drives by category', category, () => 1);
  if (!quiet) {
    line('Drive miles', (r) => miles(drives(r)), 1);
    line('Miles of drives with a question', (r) => miles(drives(r).filter((x) => x.rules.length > 0)), 1);
    byGroup('Miles by category', category, (r) => miles([r]), 1);
  }

  // Rows are matched whole: a drive whose miles changed is one row gone and one row new.
  const key = ({ hash, ...shown }) => JSON.stringify(shown);
  const [inBase, inHead] = [base, head].map((v) => new Map(v.rows.map((r) => [key(r), r.hash])));
  const gone = base.rows.filter((r) => !inHead.has(key(r))), fresh = head.rows.filter((r) => !inBase.has(key(r)));
  const other = head.rows.filter((r) => inBase.has(key(r)) && inBase.get(key(r)) !== r.hash).length;
  console.log(`Rows with another time, mode, category, distance or question: ${gone.length} before, ${fresh.length} after`);
  if (!quiet && gone.length + fresh.length > 0) console.log(`Drive miles in them: ${miles(drives(gone)).toFixed(1)} -> ${miles(drives(fresh)).toFixed(1)}`);
  console.log(`Rows where only something else changed (place, orders, vehicle, confidence, evidence, a question's text): ${other}`);
}

if (args[0] === '--run') {
  await runVersion(args[1], args[2], args[3]);
} else {
  const at = args.indexOf('--base');
  const ref = at >= 0 ? args[at + 1] : 'origin/main';
  const fixtures = args.find((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1));
  if (!fixtures || !ref) {
    console.error('usage: npm run compare -- <path to tripsheet-fixtures> [--base <git ref>]');
    process.exit(2);
  }
  const temp = mkdtempSync(join(tmpdir(), 'tripsheet-compare-')); // holds rows of real data: always removed
  const clean = () => rmSync(temp, { recursive: true, force: true });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { clean(); process.exit(2); });
  try {
    const tree = join(temp, 'base');
    // An archive, not a clone or a worktree: it works in CI's shallow checkout and leaves nothing behind in the repository.
    execFileSync('git', ['-C', root, 'archive', '--output', join(temp, 'base.tar'), `${ref}^{commit}`, 'src', 'package.json', 'tsconfig.json'], { stdio: ['ignore', 'ignore', 'pipe'] });
    mkdirSync(tree);
    execFileSync('tar', ['-xf', join(temp, 'base.tar'), '-C', tree], { stdio: ['ignore', 'ignore', 'pipe'] });
    symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'));
    const fx = resolve(fixtures);
    const outs = [join(temp, 'base.json'), join(temp, 'head.json')];
    await Promise.all([child(tree, fx, outs[0]), child(root, fx, outs[1])]);
    const [base, head] = outs.map((f) => JSON.parse(readFileSync(f, 'utf8')));
    report(base, head);
  } catch (e) {
    console.error('compare: failed'); // the message can hold a path or a date
    if (!process.env.CI) console.error(String(e?.message ?? e));
    process.exitCode = 2;
  } finally {
    clean();
  }
}
