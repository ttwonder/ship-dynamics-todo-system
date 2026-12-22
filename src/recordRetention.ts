import type { StorageSections } from './dataManagement';

// Use the server's matched history response, never the device clock. As in
// record_retention_fence_v1, keep the point live at the start of the window.
export function expiredRestorePoints(stats: NonNullable<StorageSections['history']>): number[] {
  const utc = (stamp: string) => /(?:Z|[+-]\d{2}:\d{2})$/.test(stamp) ? Date.parse(stamp) : NaN;
  const cutoff = utc(stats.generatedAt) - 72 * 60 * 60 * 1000;
  const rows = [...stats.revisions].sort((a, b) => a.revision - b.revision);
  if (stats.sourceAuthority?.source !== 'records-v1' || !stats.sourceAuthority.admitted || !Number.isFinite(cutoff)
      || !rows.length || rows.length !== stats.revisionHistoryCount || rows[rows.length - 1].revision !== stats.currentRevision
      || rows.some((row, index) => !Number.isSafeInteger(row.revision) || row.revision <= 0
        || row.current !== (row.revision === stats.currentRevision) || !Number.isFinite(utc(row.savedAt))
        || (index > 0 && rows[index - 1].revision === row.revision))) return [];
  const recent = rows.findIndex(row => utc(row.savedAt) >= cutoff);
  return rows.slice(0, Math.max(0, (recent < 0 ? rows.length : recent) - 1)).map(row => row.revision);
}
