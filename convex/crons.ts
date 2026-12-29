import { cronJobs } from "convex/server";

import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval(
  "mock Untis inkrementell abgleichen",
  { minutes: 15 },
  internal.sync.enqueueScheduledPoll,
  {},
);

crons.daily(
  "mock Untis Vollabgleich",
  { hourUTC: 2, minuteUTC: 35 },
  internal.sync.enqueueScheduledFullRefresh,
  {},
);

crons.daily(
  "abgelaufene Aufgaben-Tombstones bereinigen",
  { hourUTC: 1, minuteUTC: 20 },
  internal.tasks.enqueueExpiredTombstonePurge,
  {},
);

crons.daily(
  "abgelaufene Betriebsdaten bereinigen",
  { hourUTC: 1, minuteUTC: 50 },
  internal.retention.enqueueRetentionPurge,
  {},
);

crons.daily(
  "wiederkehrende Aufgaben vorbereiten",
  { hourUTC: 3, minuteUTC: 10 },
  internal.recurrence.materializeScheduled,
  {},
);

crons.daily(
  "verschluesselte Kontobackups erstellen",
  { hourUTC: 4, minuteUTC: 10 },
  internal.dailyBackups.enqueueDailyBackups,
  {},
);

crons.daily(
  "verwaiste Backup-Dateien bereinigen",
  { hourUTC: 5, minuteUTC: 40 },
  internal.dailyBackups.enqueueOrphanSweep,
  {},
);

crons.interval(
  "haengende Backup-Laeufe ueberwachen",
  { minutes: 30 },
  internal.dailyBackups.reconcileStaleRuns,
  {},
);

crons.interval(
  "haengende Vollabgleiche ueberwachen",
  { minutes: 30 },
  internal.sync.reconcileStaleFullRefreshItems,
  {},
);

crons.interval(
  "haengende Kontoloeschungen ueberwachen",
  { minutes: 30 },
  internal.account.reconcileDeletionJobs,
  {},
);

crons.interval(
  "Push-Zustellungen verarbeiten",
  { minutes: 1 },
  internal.pushDelivery.deliverPending,
  {},
);

crons.interval(
  "faellige Aufgabenerinnerungen einreihen",
  { minutes: 1 },
  internal.notifications.enqueueDueReminders,
  {},
);

export default crons;
