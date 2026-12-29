// What a change does to the full real dataset: runs the whole pipeline of two versions of src/core over every
// export in the private fixtures repository and prints how many rows, miles and questions differ (docs/WORKFLOW.md).
//   npm run compare -- <path to tripsheet-fixtures> [--base <git ref>]     (default base: origin/main)
//   ... --map <file>          the head measures drives on that road map (DIST-12; scripts/road-map.mjs makes the file); --both: the base too
// The head is the working tree. Never a date, time, place or path. In CI, whose logs are public, counts only; miles are
// printed on a local run, where the difference can be one drive's own distance.
// No saved answers are in the dataset, so a change to what an answer does shows nothing here.
// Exit codes: 0 compared, whatever the difference; 2 an error.
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';
import { readDataset } from './dataset.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

/** Child process: one version's pipeline over the dataset; writes the rows to `out`. */
async function runVersion(tree, fx, out, mapFile) {
  const load = async (file) => (await runnerImport(join(tree, 'src/core', file), { configFile: false, logLevel: 'error' })).module;
  const { input, files, skipped } = await readDataset(tree, fx);
  const pipe = await load('pipeline.ts');
  let map;
  if (mapFile !== undefined) { // DIST-12
    const { release, tiles, roads } = JSON.parse(readFileSync(mapFile, 'utf8'));
    const [m, pack] = await Promise.all(['roadMap.ts', 'roadMapPack.ts'].map(load));
    map = { release, route: m.routesInside(m.createRouter(pack.unpackRoadMap(Buffer.from(roads, 'base64'))), tiles) };
  }
  const { items } = pipe.runPipeline({ ...input, answers: pipe.NO_ANSWERS, ...(map ? { map } : {}) });
  writeFileSync(out, JSON.stringify({
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.length])), skipped,
    rows: items.map((i) => ({
      kind: i.kind, mode: i.mode ?? i.type.value, start: i.start, end: i.end, awaiting: i.awaiting ?? null,
      category: i.category?.value ?? null, meters: i.distance?.value ?? null, rules: i.reviews.map((r) => r.rule).sort(),
      hash: createHash('sha256').update(JSON.stringify(i)).digest('hex'),
    })),
  }));
}

const child = (tree, fx, out, ...map) => new Promise((done, fail) => {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), '--run', tree, fx, out, ...map], { stdio: ['ignore', 'ignore', 'pipe'] });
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
  await runVersion(args[1], args[2], args[3], args[4]);
} else {
  const option = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args.splice(at, 2)[1] ?? ''; };
  const ref = option('--base') ?? 'origin/main', map = option('--map'), baseMap = args.includes('--both');
  const fixtures = args.find((a) => !a.startsWith('--'));
  if (!fixtures || !ref || map === '') {
    console.error('usage: npm run compare -- <path to tripsheet-fixtures> [--base <git ref>] [--map <file of scripts/road-map.mjs> [--both]]');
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
    const maps = map === undefined ? [] : [resolve(map)];
    await Promise.all([child(tree, fx, outs[0], ...(baseMap ? maps : [])), child(root, fx, outs[1], ...maps)]);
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
