import { useRef, useState, type ChangeEvent } from 'react';
import { importSources, type ImportOutcome, type StorageState } from '../worker/client';
import type { ImportSummary, SourceResult } from '../worker/protocol';
import { MapWayOut } from './RemoveRoadMap';

const KIND_NAME = { timeline: 'Timeline', doordash: 'DoorDash', dashcam: 'dashcam', sms: 'texts', card: 'card statement', gpay: 'Google Pay' } as const;

/** STO-10: one line per file; names and messages are rendered as text only (CLAUDE.md rule 7). */
function fileLines(r: SourceResult): string[] {
  if (r.outcome === 'refused') return [`${r.fileName}: not imported: ${r.reason}`];
  // SRC-12 (D-65, Q1): files in an archive that are not source files are counted, not listed.
  if (r.outcome === 'skipped') return [`${r.fileName}: ${r.count} other ${r.count === 1 ? 'file was' : 'files were'} not recognized and were skipped`];
  // SRC-11, STO-10 (D-54): a stored version-1 copy that gained its raw positions.
  if (r.outcome === 'updated') return [`${r.fileName}: already imported; ${r.positions} raw positions added (${KIND_NAME[r.kind]})`];
  const head = `${r.fileName}: ${r.outcome === 'added' ? 'added' : r.outcome === 'refilled' ? 'refilled (it was cut earlier)' : 'already imported'} (${KIND_NAME[r.kind]})`;
  const more = r.moreWarnings > 0 ? [`and ${r.moreWarnings} more warnings`] : [];
  return [
    head, ...r.warnings.map((w) => `Warning: ${w}`), ...more,
    ...(r.dropped > 0 && r.kind === 'sms' ? [`${r.dropped} messages from other senders were left out`] : []),
    // SRC-13, SRC-14: only fuel rows and whole-dollar payments are stored.
    ...(r.dropped > 0 && r.kind === 'card' ? [`Only fuel purchases are kept; ${r.dropped} other rows were left out`] : []),
    ...(r.dropped > 0 && r.kind === 'gpay' ? [`Only whole-dollar payments are kept; ${r.dropped} other entries were left out`] : []),
    // SRC-11: the cutoff is shown whenever something was left out.
    ...(r.dropped > 0 && r.kind === 'timeline' && r.keptFrom !== null ? [`History before ${r.keptFrom} was left out (${r.dropped} entries)`] : []),
  ];
}

/** STO-10, SRC-08, D-39, STO-01, STO-09: the summary lines; every value is ours or a file name or message shown as text. */
function summaryLines(s: ImportSummary): string[] {
  const lines = [
    `Stored files: ${s.stored.timeline} Timeline, ${s.stored.doordash} DoorDash, ${s.stored.dashcam} dashcam, ${s.stored.sms} texts, ${s.stored.card} card statements, ${s.stored.gpay} Google Pay`,
    `Dates: ${s.range === null ? 'none' : `${s.range.first} to ${s.range.last}`} (time zone ${s.timeZone})`,
    `Stops: ${s.stops}, trips: ${s.trips}, orders: ${s.orders}`,
  ];
  // STO-10 (D-57): information only.
  if (s.stored.timeline > 0 && s.positionDays !== null) {
    const days = s.positionDays.map((r) => (r.first === r.last ? r.first : `${r.first} to ${r.last}`));
    lines.push(`Timeline raw positions: ${days.length === 0 ? 'none' : days.join(', ')}`);
  }
  if (s.replaced.length > 0) lines.push(`Replaced by newer files: ${s.replaced.map((r) => `${r.fileName} (${KIND_NAME[r.kind]})`).join(', ')}`);
  if (s.trimmed.length > 0) lines.push(`Raw positions kept, the rest replaced by newer files: ${s.trimmed.map((r) => `${r.fileName} (${KIND_NAME[r.kind]})`).join(', ')}`);
  // STO-13 (f): new dashcam files cut at the history cutoff after the run.
  if (s.cutAtCutoff.cut.length > 0) lines.push(`Cut at the history cutoff: ${s.cutAtCutoff.cut.map((r) => r.fileName).join(', ')}`);
  if (s.cutAtCutoff.removed.length > 0) lines.push(`Removed as older than the history cutoff: ${s.cutAtCutoff.removed.map((r) => r.fileName).join(', ')}`);
  if (s.rejected.length > 0) lines.push(`Files that could not be read: ${s.rejected.map((r) => `${r.fileName} — ${r.reason}`).join('; ')}`);
  if (s.outsideData.orders > 0) {
    lines.push(`${s.outsideData.orders} orders on these days have no location data, so no trip carries their miles: ${s.outsideData.days.join(', ')}`);
  }
  if (s.dashcam.daysWithoutDashcam.length > 0) lines.push(`Days with Timeline drives but no dashcam file: ${s.dashcam.daysWithoutDashcam.join(', ')}`);
  if (s.dashcam.remind && s.newestDashcamDay !== null) {
    lines.push(`Your newest dashcam data is from ${s.newestDashcamDay}. The camera keeps only its two newest files: copy them to this device at least once a month.`);
  }
  return lines;
}

/** Import files (design 0025): any number of files at once, recognized by content. */
export function ImportPanel({ state, disabled, onRunning }: { state: StorageState; disabled: boolean; onRunning: (running: boolean) => void }) {
  const [progress, setProgress] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const pick = (e: ChangeEvent<HTMLInputElement>): void => {
    const files = [...(e.target.files ?? [])];
    e.target.value = '';
    if (files.length === 0) return;
    onRunning(true);
    setOutcome(null);
    setFailure(null);
    importSources(files, setProgress).then(setOutcome)
      .catch((err: unknown) => setFailure(err instanceof Error ? err.message : String(err)))
      .finally(() => { setProgress(null); onRunning(false); });
  };

  return (
    <section aria-label="Import files">
      <h2>Import files</h2>
      <p>Pick Timeline, DoorDash, dashcam, text-message, card statement and Google Pay files, any number at once, unpacked or in zip, tar, tgz or gz archives. Tripsheet recognizes each by its content.</p>
      <p>
        {/* No accept filter: .sms and GPSData….txt have no standard type, and Android pickers grey out files that do not match. */}
        <button type="button" onClick={() => fileInput.current?.click()} disabled={disabled} style={{ minHeight: 44, padding: '0 1rem' }}>
          {progress ?? 'Import files'}
        </button>
        <input ref={fileInput} type="file" multiple onChange={pick} hidden />
      </p>
      {failure !== null && <p role="alert">The import failed: {failure}</p>}
      {outcome !== null && (
        <>
          <ul>{outcome.files.flatMap(fileLines).map((l, i) => <li key={i}>{l}</li>)}</ul>
          {outcome.computeError !== null && (
            <>
              <p role="alert">Your files are stored, but computing failed: {outcome.computeError}. The earlier results are kept.</p>
              <MapWayOut state={state} />
            </>
          )}
          {outcome.summary !== null && <ul>{summaryLines(outcome.summary).map((l, i) => <li key={i}>{l}</li>)}</ul>}
        </>
      )}
    </section>
  );
}
