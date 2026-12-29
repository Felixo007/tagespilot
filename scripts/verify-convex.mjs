import { ConvexHttpClient } from "convex/browser";

import { api } from "../convex/_generated/api.js";

const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL ?? "http://127.0.0.1:3210";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(convexUrl)) {
  throw new Error("Run this integration test on a disposable local Convex project only.");
}
const dateAt = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
const today = dateAt(0);
const tomorrow = dateAt(1);
const userKey = "demo-user";
const writer = new ConvexHttpClient(convexUrl);
const reader = new ConvexHttpClient(convexUrl);
const suffix = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const mutationId = `integration-create-${suffix}`;
const clientTaskId = `integration-task-${suffix}`;

await writer.mutation(api.planner.ensureDemoData, {
  userKey,
  dateKey: today,
});

let anonymousDeletionRejected = false;
try {
  await writer.mutation(api.account.requestDeletion, {
    confirmation: "KONTO LÖSCHEN",
  });
} catch {
  anonymousDeletionRejected = true;
}
if (!anonymousDeletionRejected) {
  throw new Error("Die lokale Demo durfte ohne Passkey-Identität gelöscht werden.");
}

const createArgs = {
  userKey,
  mutationId,
  clientTaskId,
  title: "Geräteübergreifender Integrationstest",
  dateKey: today,
  startMinute: 18 * 60,
  durationMinutes: 15,
  timeZone: "Europe/Berlin",
  priority: "medium",
  category: "QA",
  reminderMinutesBefore: 30,
  recurrence: {
    frequency: "weekly",
    interval: 1,
    daysOfWeek: [4],
  },
};
const created = await writer.mutation(api.tasks.create, createArgs);
const repeated = await writer.mutation(api.tasks.create, createArgs);
if (created.outcome !== "applied" || repeated.outcome !== "applied") {
  throw new Error("Die Testaufgabe konnte nicht idempotent angelegt werden.");
}
if (!repeated.deduplicated || repeated.task._id !== created.task._id) {
  throw new Error("Die zweite Zustellung wurde nicht dedupliziert.");
}
let mismatchedCreateRejected = false;
try {
  await writer.mutation(api.tasks.create, {
    ...createArgs,
    mutationId: `integration-create-mismatch-${suffix}`,
    note: "Andere Nutzdaten bei gleicher clientTaskId",
  });
} catch {
  mismatchedCreateRejected = true;
}
if (!mismatchedCreateRejected) {
  throw new Error("Eine wiederverwendete clientTaskId hat andere Daten verschluckt.");
}

let missingVersionRejected = false;
try {
  await writer.mutation(api.tasks.setStatus, {
    userKey,
    mutationId: `integration-missing-version-${suffix}`,
    taskId: created.task._id,
    status: "completed",
  });
} catch {
  missingVersionRejected = true;
}
if (!missingVersionRejected) {
  throw new Error("Eine Mutation ohne erwartete Serverversion wurde akzeptiert.");
}
const futureVersionConflict = await writer.mutation(api.tasks.update, {
  userKey,
  mutationId: `integration-future-version-${suffix}`,
  taskId: created.task._id,
  note: "Darf nicht mit erfundener Zukunftsversion schreiben",
  expectedVersion: 1_000_000_000,
});
if (futureVersionConflict.outcome !== "conflict") {
  throw new Error("Eine erfundene zukünftige Serverversion umging den Konfliktschutz.");
}

const changePage = await reader.query(api.tasks.listChanges, {
  userKey,
  afterSequence: Math.max(0, created.task.changeSequence - 1),
  limit: 20,
});
if (!changePage.changes.some((task) => task._id === created.task._id)) {
  throw new Error("Der zweite Client hat die neue Aufgabe nicht gesehen.");
}
const mirrored = changePage.changes.find(
  (task) => task._id === created.task._id,
);
if (
  mirrored?.reminderMinutesBefore !== 30 ||
  mirrored.recurrence?.frequency !== "weekly"
) {
  throw new Error("Erinnerung oder Wiederholung fehlt im inkrementellen Sync.");
}

const rescheduled = await writer.mutation(api.tasks.reschedule, {
  userKey,
  mutationId: `integration-reschedule-${suffix}`,
  taskId: created.task._id,
  dateKey: tomorrow,
  startMinute: 19 * 60,
  endMinute: 19 * 60 + 15,
  durationMinutes: 15,
  timeZone: "Europe/Berlin",
  expectedVersion: created.task.serverVersion,
});
if (rescheduled.task.reminderMinutesBefore !== 30) {
  throw new Error("Die Erinnerung wurde beim Verschieben nicht mitgeführt.");
}

const renamed = await writer.mutation(api.tasks.update, {
  userKey,
  mutationId: `integration-rename-${suffix}`,
  taskId: created.task._id,
  title: "Zusammengeführter Integrationstest",
  expectedVersion: rescheduled.task.serverVersion,
});

const completed = await writer.mutation(api.tasks.setStatus, {
  userKey,
  mutationId: `integration-complete-${suffix}`,
  taskId: created.task._id,
  status: "completed",
  expectedVersion: rescheduled.task.serverVersion,
});
if (
  completed.outcome !== "applied" ||
  completed.task.title !== renamed.task.title
) {
  throw new Error(
    `Unabhängige Feldänderungen wurden nicht zusammengeführt: ${JSON.stringify({ renamed, completed })}`,
  );
}
const sameFieldConflict = await reader.mutation(api.tasks.update, {
  userKey,
  mutationId: `integration-conflict-${suffix}`,
  taskId: created.task._id,
  title: "Veraltete Paralleländerung",
  expectedVersion: rescheduled.task.serverVersion,
});
if (sameFieldConflict.outcome !== "conflict") {
  throw new Error("Eine konkurrierende Änderung desselben Feldes wurde still überschrieben.");
}
const observed = await reader.query(api.tasks.get, {
  userKey,
  taskId: created.task._id,
});
if (observed?.status !== "completed") {
  throw new Error("Der zweite Client sieht den Statuswechsel nicht.");
}

const removed = await writer.mutation(api.tasks.remove, {
  userKey,
  mutationId: `integration-remove-${suffix}`,
  taskId: created.task._id,
  expectedVersion: observed.serverVersion,
});
if (removed.outcome !== "applied" || !removed.task.isDeleted) {
  throw new Error("Der Integrationstest konnte nicht als Tombstone bereinigt werden.");
}
const editAfterDelete = await reader.mutation(api.tasks.update, {
  userKey,
  mutationId: `integration-edit-after-delete-${suffix}`,
  taskId: created.task._id,
  note: "Parallele Bearbeitung nach Löschung",
  expectedVersion: observed.serverVersion,
});
if (editAfterDelete.outcome !== "conflict") {
  throw new Error("Eine parallele Bearbeitung hat einen Tombstone überschrieben.");
}

const syncDate = dateAt(2 + (Date.now() % 86));
const notificationsBefore = await reader.query(api.notifications.listRecent, {
  userKey,
  limit: 100,
});
const firstSync = await writer.mutation(api.sync.runMock, {
  userKey,
  mutationId: `integration-sync-first-${suffix}`,
  dateKey: syncDate,
  failureMode: "none",
});
const notificationsAfterFirst = await reader.query(
  api.notifications.listRecent,
  { userKey, limit: 100 },
);
const firstDateKeys = notificationsAfterFirst.filter((notification) =>
  notification.periodExternalId?.startsWith(`mock:${syncDate}:`),
).length;
if (
  firstSync.status !== "success" ||
  firstDateKeys <=
    notificationsBefore.filter((notification) =>
      notification.periodExternalId?.startsWith(`mock:${syncDate}:`),
    ).length
) {
  throw new Error("Der Mock-Untis-Sync hat keine Änderungsereignisse erzeugt.");
}
const failedSync = await writer.mutation(api.sync.runMock, {
  userKey,
  mutationId: `integration-sync-partial-${suffix}`,
  dateKey: syncDate,
  failureMode: "deleted_periods",
});
if (
  failedSync.status !== "partial_error" ||
  failedSync.cursorAfter !== failedSync.cursorBefore
) {
  throw new Error("Der Cursor wurde trotz Teilfehler vorgezogen.");
}
await writer.mutation(api.sync.runMock, {
  userKey,
  mutationId: `integration-sync-repeat-${suffix}`,
  dateKey: syncDate,
  failureMode: "none",
});
const notificationsAfterRepeat = await reader.query(
  api.notifications.listRecent,
  { userKey, limit: 100 },
);
if (
  notificationsAfterRepeat.filter((notification) =>
    notification.periodExternalId?.startsWith(`mock:${syncDate}:`),
  ).length !== firstDateKeys
) {
  throw new Error("Eine identische Untis-Antwort hat Push-Ereignisse dupliziert.");
}

const snapshot = await reader.query(api.backup.exportSnapshot, {
  userKey,
  now: Date.now(),
});
let unconfirmedOverwriteRejected = false;
try {
  await writer.mutation(api.backup.restoreSnapshot, {
    userKey,
    mutationId: `integration-overwrite-without-confirmation-${suffix}`,
    mode: "overwrite",
    snapshot,
  });
} catch {
  unconfirmedOverwriteRejected = true;
}
if (!unconfirmedOverwriteRejected) {
  throw new Error("Overwrite-Restore war ohne Bestätigungsphrase möglich.");
}
const restoreMutationId = `integration-restore-${suffix}`;
const restored = await writer.mutation(api.backup.restoreSnapshot, {
  userKey,
  mutationId: restoreMutationId,
  mode: "missing_only",
  snapshot,
});
const repeatedRestore = await writer.mutation(api.backup.restoreSnapshot, {
  userKey,
  mutationId: restoreMutationId,
  mode: "missing_only",
  snapshot,
});
if (restored.inserted !== 0 || !repeatedRestore.deduplicated) {
  throw new Error("Backup/Restore ist nicht idempotent.");
}

console.log(
  JSON.stringify(
    {
      convexUrl,
      taskId: created.task._id,
      anonymousDeletionRejected,
      duplicateCreateSuppressed: repeated.deduplicated,
      unconfirmedOverwriteRejected,
      mismatchedCreateRejected,
      missingVersionRejected,
      futureVersionRejected: futureVersionConflict.outcome === "conflict",
      secondClientSawCreate: true,
      recurrenceAndReminderMirrored: true,
      reminderMovedWithTask: true,
      independentFieldsMerged: true,
      sameFieldConflictPreserved: true,
      secondClientSawCompletion: true,
      cleanupTombstone: removed.task.isDeleted,
      tombstoneWonParallelEdit: editAfterDelete.outcome === "conflict",
      untisPartialFailureKeptCursor: true,
      notificationDeduplication: true,
      backupRestoreIdempotent: true,
    },
    null,
    2,
  ),
);
