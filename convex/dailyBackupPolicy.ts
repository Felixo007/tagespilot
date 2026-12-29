export const DAILY_BACKUP_RETENTION_COUNT = 30;
export const DAILY_BACKUP_USERS_PER_PAGE = 5;
export const DAILY_BACKUP_PAGE_DELAY_MS = 15_000;
export const DAILY_BACKUP_MAX_PLAINTEXT_BYTES = 5 * 1024 * 1024;
export const DAILY_BACKUP_MAX_ATTEMPTS = 4;

const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;

export function dailyBackupRetryDelayMs(attempt: number) {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= RETRY_DELAYS_MS.length) {
    throw new RangeError("Ungültiger täglicher Backup-Versuch.");
  }
  return RETRY_DELAYS_MS[attempt];
}

export function retainedBackupIndexes(total: number) {
  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError("Die Backup-Anzahl muss eine nichtnegative Ganzzahl sein.");
  }
  return Array.from(
    { length: Math.max(0, total - DAILY_BACKUP_RETENTION_COUNT) },
    (_, index) => DAILY_BACKUP_RETENTION_COUNT + index,
  );
}
