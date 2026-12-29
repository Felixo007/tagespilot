import { describe, expect, it } from "vitest";

import {
  DAILY_BACKUP_MAX_ATTEMPTS,
  DAILY_BACKUP_PAGE_DELAY_MS,
  DAILY_BACKUP_RETENTION_COUNT,
  DAILY_BACKUP_USERS_PER_PAGE,
  dailyBackupRetryDelayMs,
  retainedBackupIndexes,
} from "@/convex/dailyBackupPolicy";

describe("tägliche Backup-Policy", () => {
  it("verwendet drei begrenzte, ansteigende Retry-Abstände", () => {
    expect(DAILY_BACKUP_MAX_ATTEMPTS).toBe(4);
    expect([0, 1, 2].map(dailyBackupRetryDelayMs)).toEqual([
      60_000,
      300_000,
      1_800_000,
    ]);
    expect(() => dailyBackupRetryDelayMs(3)).toThrow();
  });

  it("behält die neuesten 30 Snapshots", () => {
    expect(DAILY_BACKUP_RETENTION_COUNT).toBe(30);
    expect(retainedBackupIndexes(30)).toEqual([]);
    expect(retainedBackupIndexes(33)).toEqual([30, 31, 32]);
  });

  it("begrenzt und taktet den Benutzer-Fan-out", () => {
    expect(DAILY_BACKUP_USERS_PER_PAGE).toBe(5);
    expect(DAILY_BACKUP_PAGE_DELAY_MS).toBe(15_000);
  });
});
