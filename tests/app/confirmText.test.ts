import { describe, expect, it } from 'vitest';
import { confirmText } from '../../src/app/StoragePanel';
import { confirmHistoryText } from '../../src/app/HistoryPanel';
import { historyNotice } from '../../src/app/reportText';
import type { ImportConfirm } from '../../src/storage/vaultFile';

type Here = ImportConfirm['here'];
const base = (o: { sources?: boolean; missingFromBackup?: number; here?: Partial<Here> } = {}): ImportConfirm => ({
  sources: o.sources ?? false, missingFromBackup: o.missingFromBackup ?? 0,
  file: { rawSources: 2, answers: 3, settings: 1, facts: 0, cutoff: null },
  here: { rawSources: 5, answers: 7, settings: 1, facts: 0, cutoff: null, changedSinceExport: false, exportedAt: null, ...o.here },
});

describe('confirmText (STO-06, STO-07)', () => {
  it('names the three change states', () => {
    expect(confirmText(base({ here: { changedSinceExport: true, exportedAt: null } }))).toContain('changes that were never exported.');
    expect(confirmText(base({ here: { changedSinceExport: true, exportedAt: 1_765_400_000_000 } }))).toContain('changed since its last export on');
    expect(confirmText(base())).toContain('no changes since its last export.');
  });
  it('mentions files only for a backup, and the files that will be removed', () => {
    expect(confirmText(base())).not.toMatch(/files/);
    expect(confirmText(base({ sources: true }))).toContain('7 answers, 1 settings, 5 files');
    expect(confirmText(base({ sources: true }))).not.toContain('will be removed');
    expect(confirmText(base({ sources: true, missingFromBackup: 3 }))).toContain('3 files here are not in the backup and will be removed.');
  });
  it('asks nothing itself: the buttons name what they do (REV-09)', () => {
    expect(confirmText(base())).not.toContain('?');
  });
  it('STO-13: names the kept history facts and the cutoff the import replaces', () => {
    const t = confirmText(base({ here: { facts: 40, cutoff: '2024-01-01' } }));
    expect(t).toContain('40 kept history facts, history cutoff 2024-01-01');
    expect(confirmText(base())).not.toContain('history');
  });
});

describe('confirmHistoryText and historyNotice (STO-13, design 0041 5.1)', () => {
  const t = confirmHistoryText({ year: 2024, date: '2024-01-01', frees: 180_000_000, cut: 3, removed: 1 });
  it('says it cannot be undone, what stays, and that imports skip the old data until the cutoff is reset', () => {
    expect(t).toContain('Remove everything before January 1, 2024 from this browser? It frees about 180.0 MB.');
    expect(t).toContain('This cannot be undone');
    expect(t).toContain('Answers, settings and odometer readings stay.');
    expect(t).toContain('Imports will not store data before January 1, 2024 until you reset that in the settings.');
    expect(t).not.toMatch(/import the old files again/);
  });
  it('writes the removal date in the vault time zone', () => {
    const h = { date: '2024-01-01', at: 0, removedAt: Date.UTC(2026, 11, 14, 2, 0) }; // 21:00 on Dec 13 in New York
    expect(historyNotice(h, 'America/New_York')).toBe('History before January 1, 2024 was removed from this browser on December 13, 2026.');
    expect(historyNotice(h, 'Europe/Berlin')).toContain('December 14, 2026');
  });
});
