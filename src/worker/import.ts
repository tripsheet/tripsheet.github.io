// One import action on the worker's databases (design 0025; SRC-10, STO-10). No browser APIs beyond Web Crypto
// and Intl, so Node tests run it.
import type { Database } from '@sqlite.org/sqlite-wasm';
import { checkDashcamRetention, type DashcamFacts } from '../core/dashcam';
import type { Activity } from '../core/timeline';
import { digestHex } from '../storage/backup';
import { MAX_SOURCE_BYTES, MSG_TOO_LARGE } from '../storage/importError';
import { addRawSource, readVaultInputs, type SourceKind } from '../storage/vault';
import { readWorkStatus, type RejectedSource } from '../storage/work';
import type { ImportSummary, SourceResult } from './protocol';
import { isStale, parseSource, readStatus, recomputeAfterImport, type ReplacedSource } from './recompute';
import { RecomputeAfterImportError } from './transfer';

const MAX_WARNINGS = 5;

const MSG_VAULT = 'This is a Tripsheet vault export or backup. Use "Import vault or backup" in the Storage section. Nothing was stored.';
const MSG_NOT_UTF8 = 'The file is not valid UTF-8 text. Nothing was stored.';
const MSG_UNKNOWN = 'Tripsheet does not recognize this file. It reads Google Timeline exports (JSON), DoorDash order exports (CSV), 70mai dashcam GPS files and DoorDash text-message exports (.sms). Nothing was stored.';
const MSG_UNREADABLE = 'The file could not be read. Nothing was stored.';
const KIND_NAME: Record<SourceKind, string> = { timeline: 'Timeline export', doordash: 'DoorDash export', dashcam: 'Dashcam file', sms: 'Text-message export' };

/** SRC-10: by content, never by file name; cheap substring tests only. `vault` is an export of this app. */
export function sniffKind(text: string): SourceKind | 'vault' | null {
  const nl = text.indexOf('\n');
  const first = (nl < 0 ? text : text.slice(0, nl)).replace(/\r$/, '');
  if (/^\$V\d+$/.test(first)) return 'dashcam';
  // A quoted key can match only a real key or a whole string value: inside JSON strings quotes are escaped.
  if (/^\s*\{/.test(text.slice(0, 1024))) {
    if (text.includes('"semanticSegments"')) return 'timeline';
    if (text.includes('"listSms"')) return 'sms';
    return text.includes('"tripsheet-vault"') ? 'vault' : null;
  }
  return first.includes('ACTUAL_PICKUP_TIME') ? 'doordash' : null;
}

const isZip = (b: Uint8Array): boolean => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const refused = (fileName: string, reason: string): SourceResult => ({ fileName, outcome: 'refused', reason });

/** SRC-10, STO-01, SRC-09: recognize, check with the kind's parser, and only then store. A refused file is not stored. */
export async function addSource(vault: Database, fileName: string, bytes: Uint8Array, now: number, maxBytes = MAX_SOURCE_BYTES): Promise<SourceResult> {
  if (bytes.length > maxBytes) return refused(fileName, MSG_TOO_LARGE);
  if (isZip(bytes)) return refused(fileName, MSG_VAULT); // a backup is binary: before decoding
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return refused(fileName, MSG_NOT_UTF8); }
  const kind = sniffKind(text);
  if (kind === 'vault') return refused(fileName, MSG_VAULT);
  if (kind === null) return refused(fileName, MSG_UNKNOWN);
  const sha256 = await digestHex(bytes); // SRC-05: of the original bytes
  let r: ReturnType<typeof parseSource>;
  try { r = parseSource(kind, sha256, text); } catch { return refused(fileName, MSG_UNREADABLE); } // a thrown error may quote the file
  if (!r.ok) return refused(fileName, `${KIND_NAME[kind]}: ${r.reason} Nothing was stored.`);
  // SRC-09: the copy without other senders when messages were left out.
  const stored = r.storedText === null ? bytes : new TextEncoder().encode(r.storedText);
  const name = fileName === '' ? 'unnamed file' : fileName; // STO-07: the manifest needs a non-empty name
  const added = addRawSource(vault, { kind, fileName: name, sha256, importedAt: now, bytes: stored });
  return {
    fileName: name, outcome: added ? 'added' : 'already', kind,
    warnings: r.warnings.slice(0, MAX_WARNINGS), moreWarnings: Math.max(0, r.warnings.length - MAX_WARNINGS), dropped: r.dropped,
  };
}

/** STO-10: one STO-09 run when the vault's files differ from the working DB's, then the summary. */
export function finishImport(vault: Database, work: Database, now: number): ImportSummary {
  let replaced: ReplacedSource[] = [];
  if (isStale(vault, work)) {
    try {
      replaced = recomputeAfterImport(vault, work, now).replaced;
    } catch (e) {
      throw new RecomputeAfterImportError(e instanceof Error ? e.message : String(e), readStatus(vault, work));
    }
  }
  return importSummary(vault, work, now, replaced);
}

function readOutput<T>(work: Database, name: string): T | undefined {
  const j = work.selectValue('SELECT json FROM output WHERE name = ?', [name]) as string | undefined;
  return j === undefined ? undefined : (JSON.parse(j) as T);
}

/** STO-10: read from the working DB and the vault; every number is ours, nothing is the file's text. */
export function importSummary(vault: Database, work: Database, now: number, replaced: ReplacedSource[]): ImportSummary {
  const { timeZone } = readVaultInputs(vault);
  const format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = (ms: number): string => {
    const part = (type: string): string => format.formatToParts(ms).find((x) => x.type === type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  const stored: Record<SourceKind, number> = { timeline: 0, doordash: 0, dashcam: 0, sms: 0 };
  for (const r of vault.selectObjects('SELECT kind, count(*) AS n FROM raw_source GROUP BY kind')) stored[r.kind as SourceKind] = r.n as number;
  const { stops, trips } = readWorkStatus(work);
  const span = work.selectObject('SELECT min(start_ms) AS first, max(end_ms) AS last FROM item');
  const range = span && span.first !== null ? { first: day(span.first as number), last: day(span.last as number) } : null;
  // EVT-01: every event is on a stop or unattached, so together they hold every order.
  const orders = new Set<string>();
  for (const j of work.selectValues("SELECT json FROM item WHERE kind = 'stop'")) {
    for (const e of (JSON.parse(j as string) as { events: { order: string }[] }).events) orders.add(e.order);
  }
  const unattached = readOutput<{ unattached: { time: number; order: string }[] }>(work, 'timeline')?.unattached ?? [];
  for (const e of unattached) orders.add(e.order);
  const days = [...new Set(unattached.map((e) => day(e.time)))].sort();
  const facts = readOutput<{ activities: Activity[] }>(work, 'facts');
  const dashcam = readOutput<DashcamFacts>(work, 'dashcam');
  const retention = dashcam ? checkDashcamRetention(dashcam, facts?.activities ?? [], now, timeZone) : { remind: false, newestFix: null, daysWithoutDashcam: [] };
  return {
    timeZone, stored, range, stops, trips, orders: orders.size,
    outsideData: { orders: new Set(unattached.map((e) => e.order)).size, days },
    dashcam: retention,
    newestDashcamDay: retention.newestFix === null ? null : day(retention.newestFix),
    rejected: readOutput<RejectedSource[]>(work, 'rejected') ?? [],
    replaced,
  };
}
