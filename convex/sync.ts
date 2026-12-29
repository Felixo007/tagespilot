import { ConvexError, v } from "convex/values";

import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  internalAction,
  internalMutation,
  mutation,
  query,
} from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { buildMockPeriods } from "./mockUntis";
import { addDateKeyDays } from "./recurrenceLogic";
import { sha256CanonicalPayloadKey } from "./payloadDigest";
import { untisDayCapacityPlan } from "./untisCapacityPolicy";
import {
  completeFullRefreshItem,
  hasUnresolvedFullRefreshError,
} from "./fullRefreshPolicy";
import {
  fullRefreshDateKeys,
  MAX_SCHEDULED_RETRIES,
  scheduledRetryDelayMs,
} from "./syncPolicy";
import {
  DEFAULT_STALE_AFTER_MS,
  DEMO_USER_KEY,
  MOCK_SOURCE,
  UNTIS_PLATFORM_SOURCE,
  MAX_DAY_PERIODS,
  assertDateKey,
  assertNonEmptyString,
  berlinDateKey,
  enforceRateLimit,
  ensureUserWorkQueue,
  findMutationReceipt,
  findUserByKey,
  isLocalDemoDeployment,
  insertAuditEvent,
  insertMutationReceipt,
  requireUserByKey,
  stablePayload,
  toSyncStatusOutput,
} from "./shared";
import {
  syncFailureModeValidator,
  syncRunOutputValidator,
  syncStatusOutputValidator,
  untisSourceValidator,
} from "./validators";
import {
  assertUntisSyncBatch,
  cursorAfterCompleteBatch,
  effectiveUntisObservedAt,
  externalIdBelongsToUntisSource,
  isUntisObservationCurrent,
  isUntisOperationCurrent,
  nextMaterialSourceUpdatedAt,
  MAX_UNTIS_BATCH_BYTES,
  MAX_UNTIS_DATES_PER_BATCH,
  MAX_UNTIS_PERIODS_PER_BATCH,
  untisSyncBatchValidator,
  type NormalizedUntisPeriod,
  type UntisSyncBatch,
} from "./untisAdapter";
import {
  listUntisPeriodsForSourceDate,
  MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
  MAX_UNTIS_INGEST_FUTURE_DAYS,
  MAX_UNTIS_INGEST_PAST_DAYS,
} from "./untisStorage";

const SCHEDULE_INTERVAL_MS = 15 * 60 * 1000;
const STALE_SCHEDULED_RUN_MS = 2 * 60 * 60 * 1000;
const FULL_REFRESH_PAST_DAYS = 1;
const FULL_REFRESH_FUTURE_DAYS = 14;
const MAX_UNTIS_FETCH_CLOCK_SKEW_MS = 5 * 60 * 1000;

function notificationCopy(period: NormalizedUntisPeriod) {
  switch (period.kind) {
    case "cancelled":
      return {
        kind: "untis.cancelled",
        title: `${period.subject} entfällt`,
        body: period.statusText ?? "Eine Unterrichtsstunde wurde abgesagt.",
      };
    case "substitution":
      return {
        kind: "untis.substitution",
        title: `Vertretung in ${period.subject}`,
        body: period.statusText ?? "Die Lehrkraft wurde geändert.",
      };
    case "room_change":
      return {
        kind: "untis.room_change",
        title: `Raumänderung in ${period.subject}`,
        body: period.statusText ?? `Neuer Raum: ${period.room ?? "unbekannt"}`,
      };
    case "time_change":
      return {
        kind: "untis.time_change",
        title: `Zeitänderung in ${period.subject}`,
        body: period.statusText ?? "Die Unterrichtszeit wurde geändert.",
      };
    case "additional":
      return {
        kind: "untis.additional",
        title: `Zusätzliche Stunde: ${period.subject}`,
        body: period.statusText ?? "Eine zusätzliche Stunde wurde eingetragen.",
      };
    case "moved":
      return {
        kind: "untis.moved",
        title: `${period.subject} wurde verschoben`,
        body: period.statusText ?? "Eine Unterrichtsstunde wurde verschoben.",
      };
    case "deleted":
      return {
        kind: "untis.deleted",
        title: `${period.subject} wurde entfernt`,
        body: period.statusText ?? "Eine Stunde wurde aus dem Plan entfernt.",
      };
    default:
      return null;
  }
}

function periodChangeFingerprint(
  period: Pick<
    NormalizedUntisPeriod,
    | "externalId"
    | "dateKey"
    | "kind"
    | "subject"
    | "startMinute"
    | "endMinute"
    | "originalStartMinute"
    | "originalEndMinute"
    | "room"
    | "originalRoom"
    | "teacher"
    | "originalTeacher"
  >,
) {
  return stablePayload({
    externalId: period.externalId,
    dateKey: period.dateKey,
    kind: period.kind,
    subject: period.subject,
    startMinute: period.startMinute,
    endMinute: period.endMinute,
    originalStartMinute: period.originalStartMinute,
    originalEndMinute: period.originalEndMinute,
    room: period.room,
    originalRoom: period.originalRoom,
    teacher: period.teacher,
    originalTeacher: period.originalTeacher,
  });
}

function notificationDeduplicationKey(period: NormalizedUntisPeriod) {
  return `untis-change:v${period.sourceVersion}:${periodChangeFingerprint(period)}`;
}

function legacyNotificationDeduplicationKey(period: NormalizedUntisPeriod) {
  return `untis-change:${periodChangeFingerprint(period)}`;
}

function toSyncRunOutput(run: Doc<"syncRuns">, deduplicated: boolean) {
  return {
    runId: run._id,
    requestId: run.requestId,
    deduplicated,
    status: run.status,
    cursorBefore: run.cursorBefore,
    cursorAfter: run.cursorAfter,
    timetableOk: run.timetableOk,
    deletedPeriodsOk: run.deletedPeriodsOk,
    processedPeriodCount: run.processedPeriodCount,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    errorMessage: run.errorMessage,
  };
}

export const getStatus = query({
  args: {
    userKey: v.string(),
    now: v.optional(v.number()),
  },
  returns: syncStatusOutputValidator,
  handler: async (ctx, args) => {
    // Keep the query deterministic; reactive clients pass their current time.
    const now = args.now ?? 0;
    const user = await findUserByKey(ctx, args.userKey);
    if (user === null) return toSyncStatusOutput(null, now);
    const officialConnection = await ctx.db
      .query("untisConnections")
      .withIndex("by_user_id_and_provider", (q) =>
        q.eq("userId", user._id).eq("provider", UNTIS_PLATFORM_SOURCE),
      )
      .unique();
    const source =
      officialConnection === null ? MOCK_SOURCE : UNTIS_PLATFORM_SOURCE;
    const syncCursor = await ctx.db
      .query("syncCursors")
      .withIndex("by_user_id_and_source", (q) =>
        q.eq("userId", user._id).eq("source", source),
      )
      .unique();
    return toSyncStatusOutput(syncCursor, now, source);
  },
});

export const listRuns = query({
  args: {
    userKey: v.string(),
    limit: v.optional(v.number()),
  },
  returns: v.array(syncRunOutputValidator),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const limit = args.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ConvexError("limit muss zwischen 1 und 50 liegen.");
    }
    const rows = await ctx.db
      .query("syncRuns")
      .withIndex("by_user_id_and_started_at", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(limit);
    return rows.map((row) => toSyncRunOutput(row, false));
  },
});

const FULL_REFRESH_ERROR_MESSAGE =
  "Der tägliche Vollabgleich ist für mindestens einen Tag fehlgeschlagen.";

function storedFullRefreshSource(
  source: UntisSyncBatch["source"] | undefined,
) {
  return source ?? MOCK_SOURCE;
}

async function finalizeFullRefreshItem(
  ctx: MutationCtx,
  itemId: Id<"syncFullRefreshItems">,
  expectedUserId: Id<"users">,
  expectedDateKey: string,
  source: UntisSyncBatch["source"],
  succeeded: boolean,
  syncRunId: Id<"syncRuns">,
  now: number,
) {
  const item = await ctx.db.get(itemId);
  if (item === null || item.status !== "pending") return;
  if (
    item.userId !== expectedUserId ||
    item.dateKey !== expectedDateKey
  ) {
    throw new ConvexError("Der Vollabgleich-Tag gehört nicht zu diesem Lauf.");
  }
  const batch = await ctx.db.get(item.batchId);
  const batchSource =
    batch === null ? undefined : storedFullRefreshSource(batch.source);
  const itemSource = storedFullRefreshSource(item.source ?? batchSource);
  if (
    batch === null ||
    batch.userId !== item.userId ||
    batch.status !== "pending" ||
    batchSource !== source ||
    itemSource !== source
  ) {
    throw new ConvexError("Der Vollabgleich-Batch ist nicht mehr gültig.");
  }
  const progress = completeFullRefreshItem(
    {
      expectedCount: batch.expectedCount,
      completedCount: batch.completedCount,
      errorCount: batch.errorCount,
    },
    succeeded,
  );
  await ctx.db.patch(item._id, {
    status: succeeded ? "success" : "error",
    syncRunId,
    completedAt: now,
  });
  await ctx.db.patch(batch._id, {
    completedCount: progress.completedCount,
    errorCount: progress.errorCount,
    status: progress.status,
    completedAt: progress.done ? now : undefined,
    errorMessage:
      progress.status === "error" ? FULL_REFRESH_ERROR_MESSAGE : undefined,
  });
  if (!progress.done) return;
  const finalStatus = progress.errorCount === 0 ? "success" : "error";

  let cursor = await ctx.db
    .query("syncCursors")
    .withIndex("by_user_id_and_source", (q) =>
      q.eq("userId", batch.userId).eq("source", source),
    )
    .unique();
  if (cursor === null) {
    const cursorId = await ctx.db.insert("syncCursors", {
      userId: batch.userId,
      source,
      cursor: "0",
      status: finalStatus,
      lastAttemptAt: now,
      lastSuccessAt: finalStatus === "success" ? now : undefined,
      lastFullRefreshSuccessAt:
        finalStatus === "success" ? now : undefined,
      lastFullRefreshErrorAt: finalStatus === "error" ? now : undefined,
      lastError:
        finalStatus === "error" ? FULL_REFRESH_ERROR_MESSAGE : undefined,
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
      updatedAt: now,
    });
    cursor = (await ctx.db.get(cursorId))!;
  } else {
    await ctx.db.patch(cursor._id, {
      status: finalStatus,
      lastAttemptAt: now,
      lastSuccessAt:
        finalStatus === "success" ? now : cursor.lastSuccessAt,
      lastFullRefreshSuccessAt:
        finalStatus === "success" ? now : cursor.lastFullRefreshSuccessAt,
      lastFullRefreshErrorAt:
        finalStatus === "error" ? now : cursor.lastFullRefreshErrorAt,
      lastError:
        finalStatus === "error" ? FULL_REFRESH_ERROR_MESSAGE : undefined,
      updatedAt: now,
    });
  }
  await insertAuditEvent(ctx, {
    userId: batch.userId,
    kind: `sync.full_refresh_${finalStatus}`,
    entityId: batch._id,
    summary:
      finalStatus === "success"
        ? `${progress.completedCount} Vollabgleichstage erfolgreich`
        : `${progress.errorCount} von ${progress.completedCount} Vollabgleichstagen fehlgeschlagen`,
    createdAt: now,
  });
}

async function enqueuePeriodNotification(
  ctx: MutationCtx,
  userId: Id<"users">,
  period: NormalizedUntisPeriod,
  now: number,
) {
  const copy = notificationCopy(period);
  if (copy === null) return;

  const deduplicationKey = notificationDeduplicationKey(period);
  const existingDelivery = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_user_id_and_deduplication_key", (q) =>
      q.eq("userId", userId).eq("deduplicationKey", deduplicationKey),
    )
    .unique();
  if (existingDelivery !== null) return;

  const legacyDelivery = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_user_id_and_deduplication_key", (q) =>
      q
        .eq("userId", userId)
        .eq(
          "deduplicationKey",
          legacyNotificationDeduplicationKey(period),
        ),
    )
    .unique();
  if (legacyDelivery !== null) {
    await ctx.db.patch(legacyDelivery._id, {
      deduplicationKey,
      sourceUpdatedAt: period.sourceUpdatedAt,
    });
    return;
  }

  await ctx.db.insert("notificationDeliveries", {
    userId,
    deduplicationKey,
    kind: copy.kind,
    status: "pending",
    periodExternalId: period.externalId,
    title: copy.title,
    body: copy.body,
    sourceUpdatedAt: period.sourceUpdatedAt,
    attemptCount: 0,
    nextAttemptAt: now,
    createdAt: now,
  });
  await ensureUserWorkQueue(ctx, userId, "push", now);
}

async function upsertNormalizedPeriod(
  ctx: MutationCtx,
  userId: Id<"users">,
  source: UntisSyncBatch["source"],
  incoming: NormalizedUntisPeriod,
  now: number,
  fetchedAt: number,
) {
  const observationTime = fetchedAt;
  const existing = await ctx.db
    .query("untisPeriods")
    .withIndex("by_user_id_and_external_id", (q) =>
      q.eq("userId", userId).eq("externalId", incoming.externalId),
    )
    .unique();
  if (existing === null) {
    await ctx.db.insert("untisPeriods", {
      userId,
      source,
      ...incoming,
      observedAt: observationTime,
    });
    await enqueuePeriodNotification(ctx, userId, incoming, now);
    return;
  }
  if (existing.source !== undefined && existing.source !== source) {
    throw new ConvexError("Die Untis-Periode gehört zu einer anderen Quelle.");
  }

  const existingFingerprint = periodChangeFingerprint(existing);
  const incomingFingerprint = periodChangeFingerprint(incoming);
  const existingObservedAt = effectiveUntisObservedAt(
    existing.sourceUpdatedAt,
    existing.observedAt,
  );
  if (
    !isUntisObservationCurrent(
      existing.sourceUpdatedAt,
      existing.observedAt,
      observationTime,
    )
  ) {
    return;
  }
  if (
    existingFingerprint !== incomingFingerprint &&
    observationTime === existingObservedAt &&
    incoming.sourceVersion <= existing.sourceVersion
  ) {
    throw new ConvexError(
      "Untis lieferte widerspr\u00fcchliche Daten mit identischer Version.",
    );
  }

  const storedPeriod =
    existingFingerprint === incomingFingerprint
      ? {
          ...incoming,
          source,
          sourceVersion: existing.sourceVersion,
          sourceUpdatedAt: existing.sourceUpdatedAt,
          observedAt: Math.max(existingObservedAt, observationTime),
        }
      : {
          ...incoming,
          source,
          sourceVersion: Math.max(
            incoming.sourceVersion,
            existing.sourceVersion + 1,
          ),
          sourceUpdatedAt: nextMaterialSourceUpdatedAt(
            existing.sourceUpdatedAt,
            incoming.sourceUpdatedAt,
            observationTime,
          ),
          observedAt: Math.max(existingObservedAt, observationTime),
        };
  await ctx.db.patch(existing._id, storedPeriod);
  await enqueuePeriodNotification(ctx, userId, storedPeriod, now);
}

async function tombstonePeriod(
  ctx: MutationCtx,
  userId: Id<"users">,
  source: UntisSyncBatch["source"],
  externalId: string,
  cursor: string,
  sourceUpdatedAt: number,
  statusText: string,
  now: number,
  expectedDateKey?: string,
) {
  const existing = await ctx.db
    .query("untisPeriods")
    .withIndex("by_user_id_and_external_id", (q) =>
      q.eq("userId", userId).eq("externalId", externalId),
    )
    .unique();
  if (existing === null) {
    return false;
  }
  if (existing.source !== undefined && existing.source !== source) {
    throw new ConvexError("Die gelöschte Untis-Periode gehört zu einer anderen Quelle.");
  }
  if (
    expectedDateKey !== undefined &&
    existing.dateKey !== expectedDateKey
  ) {
    throw new ConvexError(
      "Eine gelöschte Untis-ID gehört nicht zum Vollabgleichstag.",
    );
  }
  const existingObservedAt = effectiveUntisObservedAt(
    existing.sourceUpdatedAt,
    existing.observedAt,
  );
  if (
    !isUntisObservationCurrent(
      existing.sourceUpdatedAt,
      existing.observedAt,
      sourceUpdatedAt,
    )
  ) {
    return false;
  }
  if (existing.kind === "deleted") {
    if (
      existing.lastSyncCursor !== cursor ||
      existing.observedAt !== Math.max(existingObservedAt, sourceUpdatedAt)
    ) {
      await ctx.db.patch(existing._id, {
        source,
        lastSyncCursor: cursor,
        observedAt: Math.max(existingObservedAt, sourceUpdatedAt),
      });
    }
    return false;
  }

  const tombstoneObservedAt = Math.max(existingObservedAt, sourceUpdatedAt);
  const tombstone: NormalizedUntisPeriod = {
    ...existing,
    kind: "deleted",
    statusText,
    sourceVersion: existing.sourceVersion + 1,
    sourceUpdatedAt: nextMaterialSourceUpdatedAt(
      existing.sourceUpdatedAt,
      sourceUpdatedAt,
      sourceUpdatedAt,
    ),
    lastSyncCursor: cursor,
  };
  await ctx.db.patch(existing._id, {
    source,
    kind: tombstone.kind,
    statusText: tombstone.statusText,
    sourceVersion: tombstone.sourceVersion,
    sourceUpdatedAt: tombstone.sourceUpdatedAt,
    observedAt: tombstoneObservedAt,
    lastSyncCursor: tombstone.lastSyncCursor,
  });
  await enqueuePeriodNotification(ctx, userId, tombstone, now);
  return true;
}

function assertUntisRowSource(
  row: Doc<"untisPeriods">,
  source: UntisSyncBatch["source"],
) {
  if (row.source !== undefined && row.source !== source) {
    throw new ConvexError("Die Untis-Periode geh\u00f6rt zu einer anderen Quelle.");
  }
}

type UntisObservationPreflight = {
  applicablePeriods: NormalizedUntisPeriod[];
  applicableDeletedExternalIds: Set<string>;
  authoritativeSnapshotApplicable: boolean;
};

async function preflightUntisObservations(
  ctx: MutationCtx,
  userId: Id<"users">,
  batch: UntisSyncBatch,
  fullRefreshDateKey?: string,
): Promise<UntisObservationPreflight> {
  const operationIds = new Set([
    ...batch.periods.map((period) => period.externalId),
    ...batch.deletedExternalIds,
  ]);
  const existingRows = await Promise.all(
    [...operationIds].map((externalId) =>
      ctx.db
        .query("untisPeriods")
        .withIndex("by_user_id_and_external_id", (q) =>
          q.eq("userId", userId).eq("externalId", externalId),
        )
        .unique(),
    ),
  );
  const rowsByExternalId = new Map<string, Doc<"untisPeriods">>();
  for (const row of existingRows) {
    if (row === null) continue;
    assertUntisRowSource(row, batch.source);
    rowsByExternalId.set(row.externalId, row);
  }

  const dateKeys = new Set(batch.periods.map((period) => period.dateKey));
  for (const row of existingRows) {
    if (row !== null) dateKeys.add(row.dateKey);
  }
  if (fullRefreshDateKey !== undefined) dateKeys.add(fullRefreshDateKey);
  if (dateKeys.size > MAX_UNTIS_DATES_PER_BATCH) {
    throw new ConvexError(
      `Ein atomarer Untis-Batch darf höchstens ${MAX_UNTIS_DATES_PER_BATCH} Kalendertage einschließlich gelöschter Perioden berühren.`,
    );
  }

  const fenceRows = await Promise.all(
    [...dateKeys].map(async (dateKey) => ({
      dateKey,
      fence: await ctx.db
        .query("untisDayObservationFences")
        .withIndex("by_user_id_and_source_and_date_key", (q) =>
          q
            .eq("userId", userId)
            .eq("source", batch.source)
            .eq("dateKey", dateKey),
        )
        .unique(),
    })),
  );
  const authoritativeObservedAtByDate = new Map(
    fenceRows.map(({ dateKey, fence }) => [
      dateKey,
      fence?.authoritativeObservedAt,
    ]),
  );
  const authoritativeObservedAtFor = (...keys: (string | undefined)[]) =>
    Math.max(
      0,
      ...keys.map(
        (dateKey) =>
          (dateKey === undefined
            ? undefined
            : authoritativeObservedAtByDate.get(dateKey)) ?? 0,
      ),
    );

  if (fullRefreshDateKey !== undefined) {
    const storedPage = await listUntisPeriodsForSourceDate(
      ctx,
      userId,
      batch.source,
      fullRefreshDateKey,
      MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
    );
    if (storedPage.overflow) {
      throw new ConvexError(
        "Der gespeicherte Untis-Tagesbestand ist zu gro\u00df f\u00fcr einen atomaren Vollabgleich.",
      );
    }
    let requiredObservedAt = authoritativeObservedAtFor(fullRefreshDateKey);
    for (const period of storedPage.rows) {
      requiredObservedAt = Math.max(
        requiredObservedAt,
        effectiveUntisObservedAt(
          period.sourceUpdatedAt,
          period.observedAt,
        ),
      );
    }
    for (const period of batch.periods) {
      const existing = rowsByExternalId.get(period.externalId);
      requiredObservedAt = Math.max(
        requiredObservedAt,
        authoritativeObservedAtFor(period.dateKey, existing?.dateKey),
        existing === undefined
          ? 0
          : effectiveUntisObservedAt(
              existing.sourceUpdatedAt,
              existing.observedAt,
            ),
      );
    }
    for (const externalId of batch.deletedExternalIds) {
      const existing = rowsByExternalId.get(externalId);
      if (existing === undefined) continue;
      requiredObservedAt = Math.max(
        requiredObservedAt,
        authoritativeObservedAtFor(existing.dateKey),
        effectiveUntisObservedAt(
          existing.sourceUpdatedAt,
          existing.observedAt,
        ),
      );
    }

    const authoritativeSnapshotApplicable = isUntisOperationCurrent(
      batch.fetchedAt,
      requiredObservedAt,
    );
    if (authoritativeSnapshotApplicable) {
      for (const externalId of batch.deletedExternalIds) {
        const existing = rowsByExternalId.get(externalId);
        if (
          existing !== undefined &&
          existing.dateKey !== fullRefreshDateKey
        ) {
          throw new ConvexError(
            "Eine gel\u00f6schte Untis-ID geh\u00f6rt nicht zum Vollabgleichstag.",
          );
        }
      }
    }
    return {
      applicablePeriods: authoritativeSnapshotApplicable
        ? batch.periods
        : [],
      applicableDeletedExternalIds: authoritativeSnapshotApplicable
        ? new Set(
            batch.deletedExternalIds.filter((externalId) =>
              rowsByExternalId.has(externalId),
            ),
          )
        : new Set<string>(),
      authoritativeSnapshotApplicable,
    };
  }

  const applicablePeriods = batch.periods.filter((period) => {
    const existing = rowsByExternalId.get(period.externalId);
    return isUntisOperationCurrent(
      batch.fetchedAt,
      authoritativeObservedAtFor(period.dateKey, existing?.dateKey),
      existing === undefined
        ? undefined
        : effectiveUntisObservedAt(
            existing.sourceUpdatedAt,
            existing.observedAt,
          ),
    );
  });
  const applicableDeletedExternalIds = new Set<string>();
  for (const externalId of batch.deletedExternalIds) {
    const existing = rowsByExternalId.get(externalId);
    if (
      existing !== undefined &&
      isUntisOperationCurrent(
        batch.fetchedAt,
        authoritativeObservedAtFor(existing.dateKey),
        effectiveUntisObservedAt(
          existing.sourceUpdatedAt,
          existing.observedAt,
        ),
      )
    ) {
      applicableDeletedExternalIds.add(externalId);
    }
  }

  return {
    applicablePeriods,
    applicableDeletedExternalIds,
    authoritativeSnapshotApplicable: false,
  };
}

async function advanceUntisDayObservationFence(
  ctx: MutationCtx,
  userId: Id<"users">,
  source: UntisSyncBatch["source"],
  dateKey: string,
  authoritativeObservedAt: number,
  now: number,
) {
  const existing = await ctx.db
    .query("untisDayObservationFences")
    .withIndex("by_user_id_and_source_and_date_key", (q) =>
      q.eq("userId", userId).eq("source", source).eq("dateKey", dateKey),
    )
    .unique();
  if (existing === null) {
    await ctx.db.insert("untisDayObservationFences", {
      userId,
      source,
      dateKey,
      authoritativeObservedAt,
      updatedAt: now,
    });
    return;
  }
  if (authoritativeObservedAt < existing.authoritativeObservedAt) {
    throw new ConvexError(
      `Der autoritative Untis-Snapshot f\u00fcr ${dateKey} ist veraltet.`,
    );
  }
  if (authoritativeObservedAt > existing.authoritativeObservedAt) {
    await ctx.db.patch(existing._id, {
      authoritativeObservedAt,
      updatedAt: now,
    });
  }
}

async function enforceUntisPeriodCapacity(
  ctx: MutationCtx,
  userId: Id<"users">,
  batch: UntisSyncBatch,
  applicableDeletedExternalIds: ReadonlySet<string>,
  fullRefreshDateKey?: string,
) {
  const deletedRows = await Promise.all(
    [...applicableDeletedExternalIds].map((externalId) =>
      ctx.db
        .query("untisPeriods")
        .withIndex("by_user_id_and_external_id", (q) =>
          q.eq("userId", userId).eq("externalId", externalId),
        )
        .unique(),
    ),
  );
  const dateKeys = new Set(batch.periods.map((period) => period.dateKey));
  for (const row of deletedRows) {
    if (row !== null) dateKeys.add(row.dateKey);
  }
  if (fullRefreshDateKey !== undefined) dateKeys.add(fullRefreshDateKey);

  for (const dateKey of dateKeys) {
    const page = await listUntisPeriodsForSourceDate(
      ctx,
      userId,
      batch.source,
      dateKey,
      MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY +
        MAX_UNTIS_PERIODS_PER_BATCH,
    );
    if (page.overflow) {
      throw new ConvexError(
        "Der gespeicherte Untis-Tagesbestand ist zu groß und muss gestuft bereinigt werden.",
      );
    }
    const rows = page.rows;
    const incomingForDate = batch.periods.filter(
      (period) => period.dateKey === dateKey,
    );
    const incomingIds = new Set(
      incomingForDate.map((period) => period.externalId),
    );
    const deletedIdsForDate = new Set(
      deletedRows
        .filter((row) => row?.dateKey === dateKey)
        .map((row) => row!.externalId),
    );

    const capacity = untisDayCapacityPlan(
      rows,
      incomingForDate,
      deletedIdsForDate,
      fullRefreshDateKey === dateKey,
      MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
    );
    if (capacity.activeCount > MAX_DAY_PERIODS) {
      throw new ConvexError(
        `Ein Untis-Tag darf höchstens ${MAX_DAY_PERIODS} aktive Perioden enthalten.`,
      );
    }

    let rowsToCompact = capacity.rowsToCompact;
    if (rowsToCompact === 0) continue;

    const candidates = rows
      .filter(
        (period) =>
          period.kind === "deleted" && !incomingIds.has(period.externalId),
      )
      .sort(
        (left, right) =>
          (left.observedAt ?? left.sourceUpdatedAt) -
            (right.observedAt ?? right.sourceUpdatedAt) ||
          left._creationTime - right._creationTime,
      );
    for (const candidate of candidates) {
      if (rowsToCompact === 0) break;
      const [linkedTask, pendingDelivery] = await Promise.all([
        ctx.db
          .query("taskUntisLinks")
          .withIndex("by_untis_period_id", (q) =>
            q.eq("untisPeriodId", candidate._id),
          )
          .first(),
        ctx.db
          .query("notificationDeliveries")
          .withIndex(
            "by_user_id_and_period_external_id_and_status",
            (q) =>
              q
                .eq("userId", userId)
                .eq("periodExternalId", candidate.externalId)
                .eq("status", "pending"),
          )
          .first(),
      ]);
      if (linkedTask !== null || pendingDelivery !== null) continue;
      await ctx.db.delete(candidate._id);
      rowsToCompact -= 1;
    }
    if (rowsToCompact > 0) {
      throw new ConvexError(
        `Der Untis-Tagesbestand erreicht das sichere Limit von ${MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY}; verknüpfte oder noch zuzustellende Löschungen werden nicht verworfen.`,
      );
    }
  }
}

function batchFailureMessage(batch: UntisSyncBatch) {
  const sourceLabel =
    batch.source === MOCK_SOURCE ? "Mock" : "Untis Platform v3";
  if (!batch.timetableSucceeded && !batch.deletedPeriodsSucceeded) {
    return `${sourceLabel}: Timetable- und Deleted-Periods-Aufruf fehlgeschlagen.`;
  }
  if (!batch.timetableSucceeded) {
    return `${sourceLabel}: Timetable-Aufruf fehlgeschlagen. Cursor bleibt unver\u00e4ndert.`;
  }
  if (!batch.deletedPeriodsSucceeded) {
    return `${sourceLabel}: Deleted-Periods-Aufruf fehlgeschlagen. Cursor bleibt unver\u00e4ndert.`;
  }
  return undefined;
}

type CommitNormalizedBatchArgs = {
  user: Doc<"users">;
  requestId: string;
  operation: string;
  payloadKey: string;
  connectionId?: Id<"untisConnections">;
  batch: UntisSyncBatch;
  fullRefreshDateKey?: string;
  fullRefreshItemId?: Id<"syncFullRefreshItems">;
  attempt: number;
  now: number;
};

/**
 * Provider-neutral atomic commit boundary. Fetching and normalization stay in
 * actions; all storage, cursor CAS, tombstones, notifications and receipts are
 * committed together in this mutation transaction.
 */
async function commitNormalizedBatch(
  ctx: MutationCtx,
  args: CommitNormalizedBatchArgs,
) {
  const requestId = assertNonEmptyString(args.requestId, "requestId", 128);
  const { cursorBefore, cursorCandidate } = assertUntisSyncBatch(args.batch);
  if (args.batch.fetchedAt > args.now + MAX_UNTIS_FETCH_CLOCK_SKEW_MS) {
    throw new ConvexError("fetchedAt liegt unzul\u00e4ssig weit in der Zukunft.");
  }
  const fullRefreshDateKey =
    args.fullRefreshDateKey === undefined
      ? undefined
      : assertDateKey(args.fullRefreshDateKey);
  const todayDateKey = berlinDateKey(args.now);
  const earliestDateKey = addDateKeyDays(
    todayDateKey,
    -MAX_UNTIS_INGEST_PAST_DAYS,
  );
  const latestDateKey = addDateKeyDays(
    todayDateKey,
    MAX_UNTIS_INGEST_FUTURE_DAYS,
  );
  const suppliedDateKeys = new Set([
    ...args.batch.periods.map((period) => period.dateKey),
    ...(fullRefreshDateKey === undefined ? [] : [fullRefreshDateKey]),
  ]);
  if (
    [...suppliedDateKeys].some(
      (dateKey) => dateKey < earliestDateKey || dateKey > latestDateKey,
    )
  ) {
    throw new ConvexError(
      `Untis-Daten d\u00fcrfen nur zwischen ${earliestDateKey} und ${latestDateKey} liegen.`,
    );
  }
  if (
    args.fullRefreshItemId !== undefined &&
    fullRefreshDateKey === undefined
  ) {
    throw new ConvexError("Ein Vollabgleich-Item ben\u00f6tigt ein dateKey.");
  }
  if (fullRefreshDateKey !== undefined) {
    if (cursorCandidate !== cursorBefore) {
      throw new ConvexError(
        "Ein Vollabgleich darf keinen neuen inkrementellen Cursor liefern.",
      );
    }
    if (
      args.batch.periods.some(
        (period) => period.dateKey !== fullRefreshDateKey,
      )
    ) {
      throw new ConvexError(
        "Ein Vollabgleich-Batch darf nur den angeforderten Tag enthalten.",
      );
    }
  }

  const periodCountByDate = new Map<string, number>();
  for (const period of args.batch.periods) {
    const count = (periodCountByDate.get(period.dateKey) ?? 0) + 1;
    if (count > MAX_DAY_PERIODS) {
      throw new ConvexError("Zu viele Perioden f\u00fcr einen Kalendertag.");
    }
    periodCountByDate.set(period.dateKey, count);
  }

  const receipt = await findMutationReceipt(
    ctx,
    args.user._id,
    requestId,
    args.operation,
    args.payloadKey,
  );
  if (receipt !== null) {
    if (receipt.syncRunId === undefined) {
      throw new ConvexError("Die gespeicherte Sync-Quittung ist unvollst\u00e4ndig.");
    }
    const existingRun = await ctx.db.get(receipt.syncRunId);
    if (existingRun === null) {
      throw new ConvexError("Der gespeicherte Sync-Lauf wurde nicht gefunden.");
    }
    return toSyncRunOutput(existingRun, true);
  }

  if (args.fullRefreshItemId !== undefined) {
    const item = await ctx.db.get(args.fullRefreshItemId);
    const batch = item === null ? null : await ctx.db.get(item.batchId);
    const batchSource =
      batch === null ? undefined : storedFullRefreshSource(batch.source);
    const itemSource =
      item === null
        ? undefined
        : storedFullRefreshSource(item.source ?? batchSource);
    if (
      item === null ||
      item.status !== "pending" ||
      item.userId !== args.user._id ||
      item.dateKey !== fullRefreshDateKey ||
      batch === null ||
      batch.status !== "pending" ||
      batch.userId !== args.user._id ||
      batchSource !== args.batch.source ||
      itemSource !== args.batch.source
    ) {
      throw new ConvexError(
        "Das Vollabgleich-Item passt nicht zu Benutzer, Datum und Untis-Quelle.",
      );
    }
  }

  const connection = await ctx.db
    .query("untisConnections")
    .withIndex("by_user_id_and_provider", (q) =>
      q.eq("userId", args.user._id).eq("provider", args.batch.source),
    )
    .unique();
  if (args.batch.source !== MOCK_SOURCE && connection === null) {
    throw new ConvexError(
      "F\u00fcr diese Untis-Quelle besteht keine serverseitige Verbindung.",
    );
  }
  if (
    args.connectionId !== undefined &&
    connection?._id !== args.connectionId
  ) {
    throw new ConvexError(
      "Die verifizierte Untis-Verbindung ist nicht mehr aktiv.",
    );
  }

  let syncCursor = await ctx.db
    .query("syncCursors")
    .withIndex("by_user_id_and_source", (q) =>
      q.eq("userId", args.user._id).eq("source", args.batch.source),
    )
    .unique();
  if (syncCursor === null) {
    if (cursorBefore !== "0") {
      throw new ConvexError(
        "Der erste Untis-Batch muss beim initialen Cursor 0 beginnen.",
      );
    }
  }
  if ((syncCursor?.cursor ?? "0") !== cursorBefore) {
    throw new ConvexError(
      "Der Untis-Batch basiert auf einem veralteten Cursor und muss neu geladen werden.",
    );
  }

  const allSourcesSucceeded =
    args.batch.timetableSucceeded && args.batch.deletedPeriodsSucceeded;
  const status = allSourcesSucceeded
    ? ("success" as const)
    : args.batch.timetableSucceeded || args.batch.deletedPeriodsSucceeded
      ? ("partial_error" as const)
      : ("error" as const);
  const errorMessage = batchFailureMessage(args.batch);
  const cursorAfter =
    fullRefreshDateKey === undefined
      ? cursorAfterCompleteBatch(args.batch)
      : cursorBefore;

  let processedPeriodCount = 0;
  if (allSourcesSucceeded) {
    const observationPreflight = await preflightUntisObservations(
      ctx,
      args.user._id,
      args.batch,
      fullRefreshDateKey,
    );
    const applicableBatch: UntisSyncBatch = {
      ...args.batch,
      periods: observationPreflight.applicablePeriods,
      deletedExternalIds: [
        ...observationPreflight.applicableDeletedExternalIds,
      ],
    };
    if (
      observationPreflight.authoritativeSnapshotApplicable ||
      applicableBatch.periods.length > 0 ||
      applicableBatch.deletedExternalIds.length > 0
    ) {
      await enforceUntisPeriodCapacity(
        ctx,
        args.user._id,
        applicableBatch,
        observationPreflight.applicableDeletedExternalIds,
        observationPreflight.authoritativeSnapshotApplicable
          ? fullRefreshDateKey
          : undefined,
      );
    }
    for (const period of observationPreflight.applicablePeriods) {
      await upsertNormalizedPeriod(
        ctx,
        args.user._id,
        args.batch.source,
        period,
        args.now,
        args.batch.fetchedAt,
      );
      processedPeriodCount += 1;
    }
    for (const externalId of observationPreflight.applicableDeletedExternalIds) {
      const tombstoned = await tombstonePeriod(
        ctx,
        args.user._id,
        args.batch.source,
        externalId,
        cursorAfter,
        args.batch.fetchedAt,
        "Von Untis als gel\u00f6scht gemeldet.",
        args.now,
        fullRefreshDateKey,
      );
      if (tombstoned) processedPeriodCount += 1;
    }

    if (
      fullRefreshDateKey !== undefined &&
      observationPreflight.authoritativeSnapshotApplicable
    ) {
      const expectedExternalIds = new Set(
        observationPreflight.applicablePeriods.map(
          (period) => period.externalId,
        ),
      );
      const storedPage = await listUntisPeriodsForSourceDate(
        ctx,
        args.user._id,
        args.batch.source,
        fullRefreshDateKey,
        MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
      );
      if (storedPage.overflow) {
        throw new ConvexError(
          "Der Untis-Tagesbestand überschreitet nach dem Preflight sein Speicherlimit.",
        );
      }
      const storedForDay = storedPage.rows;
      for (const period of storedForDay) {
        if (
          !externalIdBelongsToUntisSource(
            period.externalId,
            args.batch.source,
          ) ||
          expectedExternalIds.has(period.externalId) ||
          period.kind === "deleted"
        ) {
          continue;
        }
        const tombstoned = await tombstonePeriod(
          ctx,
          args.user._id,
          args.batch.source,
          period.externalId,
          cursorAfter,
          args.batch.fetchedAt,
          "Beim t\u00e4glichen Vollabgleich nicht mehr vorhanden.",
          args.now,
          fullRefreshDateKey,
        );
        if (tombstoned) processedPeriodCount += 1;
      }
      await advanceUntisDayObservationFence(
        ctx,
        args.user._id,
        args.batch.source,
        fullRefreshDateKey,
        args.batch.fetchedAt,
        args.now,
      );
    }
  }

  if (syncCursor === null) {
    const syncCursorId = await ctx.db.insert("syncCursors", {
      userId: args.user._id,
      source: args.batch.source,
      cursor: "0",
      status: "idle",
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
      updatedAt: args.now,
    });
    syncCursor = (await ctx.db.get(syncCursorId))!;
  }

  if (args.fullRefreshItemId !== undefined) {
    await ctx.db.patch(syncCursor._id, {
      lastAttemptAt: args.now,
      updatedAt: args.now,
    });
  } else {
    const unresolvedFullRefresh = hasUnresolvedFullRefreshError(
      syncCursor.lastFullRefreshErrorAt,
      syncCursor.lastFullRefreshSuccessAt,
    );
    await ctx.db.patch(syncCursor._id, {
      cursor: cursorAfter,
      status:
        allSourcesSucceeded && unresolvedFullRefresh ? "error" : status,
      lastAttemptAt: args.now,
      lastSuccessAt:
        allSourcesSucceeded ? args.now : syncCursor.lastSuccessAt,
      lastError:
        allSourcesSucceeded && unresolvedFullRefresh
          ? FULL_REFRESH_ERROR_MESSAGE
          : errorMessage,
      updatedAt: args.now,
    });
  }

  if (allSourcesSucceeded && connection !== null) {
    await ctx.db.patch(connection._id, {
      status: args.batch.source === MOCK_SOURCE ? "mock" : "connected",
      lastSuccessfulSyncAt: args.now,
      updatedAt: args.now,
    });
  }

  const runId = await ctx.db.insert("syncRuns", {
    userId: args.user._id,
    requestId,
    status,
    cursorBefore,
    cursorAfter,
    timetableOk: args.batch.timetableSucceeded,
    deletedPeriodsOk: args.batch.deletedPeriodsSucceeded,
    processedPeriodCount,
    startedAt: args.now,
    completedAt: args.now,
    errorMessage,
  });
  await insertMutationReceipt(ctx, {
    userId: args.user._id,
    mutationId: requestId,
    operation: args.operation,
    payloadKey: args.payloadKey,
    syncRunId: runId,
    createdAt: args.now,
  });
  await insertAuditEvent(ctx, {
    userId: args.user._id,
    kind: `sync.${status}`,
    entityId: runId,
    summary: allSourcesSucceeded
      ? `${processedPeriodCount} normalisierte Untis-Perioden verarbeitet`
      : errorMessage!,
    createdAt: args.now,
  });

  const run = await ctx.db.get(runId);
  if (run === null) {
    throw new ConvexError("Sync-Lauf konnte nicht gelesen werden.");
  }
  if (
    args.fullRefreshItemId !== undefined &&
    (allSourcesSucceeded || args.attempt >= MAX_SCHEDULED_RETRIES)
  ) {
    await finalizeFullRefreshItem(
      ctx,
      args.fullRefreshItemId,
      args.user._id,
      fullRefreshDateKey!,
      args.batch.source,
      allSourcesSucceeded,
      runId,
      args.now,
    );
  }
  return toSyncRunOutput(run, false);
}

type RunMockArgs = {
  userKey: string;
  mutationId: string;
  dateKey?: string;
  failureMode?: "none" | "timetable" | "deleted_periods" | "both";
  fullRefresh?: boolean;
  fullRefreshItemId?: Id<"syncFullRefreshItems">;
  attempt?: number;
};

function mockSyncDefinition(authenticated: boolean) {
  return {
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    dateKey: v.optional(v.string()),
    failureMode: v.optional(syncFailureModeValidator),
    fullRefresh: v.optional(v.boolean()),
    fullRefreshItemId: v.optional(v.id("syncFullRefreshItems")),
    attempt: v.optional(v.number()),
  },
  returns: syncRunOutputValidator,
  handler: async (ctx: MutationCtx, args: RunMockArgs) => {
    if (authenticated && !isLocalDemoDeployment()) {
      throw new ConvexError(
        "Der öffentliche Mock-Sync ist nur im lokalen Loopback-Demo verfügbar.",
      );
    }
    if (authenticated && args.fullRefreshItemId !== undefined) {
      throw new ConvexError("Batch-IDs sind nur für interne Sync-Läufe erlaubt.");
    }
    const user = authenticated
      ? await requireUserByKey(ctx, args.userKey)
      : await findUserByKey(ctx, args.userKey);
    if (user === null) {
      throw new ConvexError("Der geplante Mock-Benutzer wurde nicht gefunden.");
    }
    const mutationId = assertNonEmptyString(args.mutationId, "mutationId", 128);
    const now = Date.now();
    if (authenticated) {
      await enforceRateLimit(ctx, user._id, "manual-sync", 12, 60_000, now);
    }
    const attempt = args.attempt ?? 0;
    if (
      !Number.isInteger(attempt) ||
      attempt < 0 ||
      attempt > MAX_SCHEDULED_RETRIES
    ) {
      throw new ConvexError(
        `attempt muss zwischen 0 und ${MAX_SCHEDULED_RETRIES} liegen.`,
      );
    }
    const dateKey = assertDateKey(args.dateKey ?? berlinDateKey(now));
    const todayDateKey = berlinDateKey(now);
    if (
      dateKey < addDateKeyDays(todayDateKey, -31) ||
      dateKey > addDateKeyDays(todayDateKey, 90)
    ) {
      throw new ConvexError(
        "Der Mock-Sync ist auf 31 Tage Vergangenheit und 90 Tage Zukunft begrenzt.",
      );
    }
    const failureMode = args.failureMode ?? "none";
    const fullRefresh = args.fullRefresh ?? false;
    const payloadKey = stablePayload({
      dateKey,
      failureMode,
      fullRefresh,
      fullRefreshItemId: args.fullRefreshItemId,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "sync.runMock",
      payloadKey,
    );
    if (receipt !== null) {
      if (receipt.syncRunId === undefined) {
        throw new ConvexError("Die gespeicherte Sync-Quittung ist unvollständig.");
      }
      const existingRun = await ctx.db.get(receipt.syncRunId);
      if (existingRun === null) {
        throw new ConvexError("Der gespeicherte Sync-Lauf wurde nicht gefunden.");
      }
      return toSyncRunOutput(existingRun, true);
    }

    const syncCursor = await ctx.db
      .query("syncCursors")
      .withIndex("by_user_id_and_source", (q) =>
        q.eq("userId", user._id).eq("source", MOCK_SOURCE),
      )
      .unique();
    const cursorBefore = syncCursor?.cursor ?? "0";
    const timetableOk = failureMode !== "timetable" && failureMode !== "both";
    const deletedPeriodsOk =
      failureMode !== "deleted_periods" && failureMode !== "both";
    const allSourcesSucceeded = timetableOk && deletedPeriodsOk;
    const numericCursor = /^\d+$/.test(cursorBefore) ? Number(cursorBefore) : 0;
    const cursorCandidate = fullRefresh
      ? cursorBefore
      : String(numericCursor + 1);
    const periods = allSourcesSucceeded
      ? buildMockPeriods(
          dateKey,
          now,
          cursorCandidate,
          numericCursor + 1,
          user.timeZone,
        )
      : [];
    const batch: UntisSyncBatch = {
      source: MOCK_SOURCE,
      cursorBefore,
      cursorCandidate,
      timetableSucceeded: timetableOk,
      deletedPeriodsSucceeded: deletedPeriodsOk,
      periods,
      deletedExternalIds: periods
        .filter((period) => period.kind === "deleted")
        .map((period) => period.externalId),
      fetchedAt: now,
    };
    const result = await commitNormalizedBatch(ctx, {
      user,
      requestId: mutationId,
      operation: "sync.runMock",
      payloadKey,
      batch,
      fullRefreshDateKey: fullRefresh ? dateKey : undefined,
      fullRefreshItemId: args.fullRefreshItemId,
      attempt,
      now,
    });

    if (!authenticated && !allSourcesSucceeded && attempt < MAX_SCHEDULED_RETRIES) {
      const nextAttempt = attempt + 1;
      await ctx.scheduler.runAfter(
        scheduledRetryDelayMs(attempt),
        internal.sync.runScheduledMockWithRetry,
        {
          userKey: args.userKey,
          mutationId: `${mutationId}:retry:${nextAttempt}`,
          dateKey,
          failureMode,
          fullRefresh,
          fullRefreshItemId: args.fullRefreshItemId,
          attempt: nextAttempt,
        },
      );
    }
    return result;
  },
  };
}

export const runMock = mutation(mockSyncDefinition(true));

export const runScheduledMock = internalMutation(mockSyncDefinition(false));

/**
 * Commit seam for a future official Timetable-v3 action. The action is
 * responsible only for authenticated fetching and normalization; clients
 * cannot call this mutation directly.
 */
export const ingestAdapterBatch = internalMutation({
  args: {
    connectionId: v.id("untisConnections"),
    requestId: v.string(),
    batch: untisSyncBatchValidator,
    fullRefreshDateKey: v.optional(v.string()),
    fullRefreshItemId: v.optional(v.id("syncFullRefreshItems")),
    attempt: v.optional(v.number()),
  },
  returns: syncRunOutputValidator,
  handler: async (ctx, args) => {
    const connection = await ctx.db.get(args.connectionId);
    if (connection === null || connection.provider !== args.batch.source) {
      throw new ConvexError(
        "Der Untis-Batch passt nicht zur serverseitigen Verbindung.",
      );
    }
    const user = await ctx.db.get(connection.userId);
    if (user === null || user.deletionRequestedAt !== undefined) {
      throw new ConvexError("Der Benutzer f\u00fcr diesen Untis-Batch ist nicht aktiv.");
    }
    if (args.batch.source === MOCK_SOURCE && !isLocalDemoDeployment()) {
      throw new ConvexError(
        "MockUntis-Batches d\u00fcrfen nur in der lokalen Demo verarbeitet werden.",
      );
    }
    const attempt = args.attempt ?? 0;
    if (
      !Number.isInteger(attempt) ||
      attempt < 0 ||
      attempt > MAX_SCHEDULED_RETRIES
    ) {
      throw new ConvexError(
        `attempt muss zwischen 0 und ${MAX_SCHEDULED_RETRIES} liegen.`,
      );
    }
    const payloadKey = await sha256CanonicalPayloadKey(
      {
        connectionId: args.connectionId,
        batch: args.batch,
        fullRefreshDateKey: args.fullRefreshDateKey,
        fullRefreshItemId: args.fullRefreshItemId,
        attempt,
      },
      MAX_UNTIS_BATCH_BYTES + 2_048,
      "Der Untis-Idempotenz-Payload",
    );
    return await commitNormalizedBatch(ctx, {
      user,
      requestId: args.requestId,
      operation: `sync.ingestAdapterBatch:${args.batch.source}`,
      payloadKey,
      connectionId: args.connectionId,
      batch: args.batch,
      fullRefreshDateKey: args.fullRefreshDateKey,
      fullRefreshItemId: args.fullRefreshItemId,
      attempt,
      now: Date.now(),
    });
  },
});

export const recordScheduledFailure = internalMutation({
  args: {
    userKey: v.string(),
    requestId: v.string(),
    source: v.optional(untisSourceValidator),
    fullRefreshItemId: v.optional(v.id("syncFullRefreshItems")),
    dateKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await findUserByKey(ctx, args.userKey);
    if (user === null || user.deletionRequestedAt !== undefined) return null;
    const source = args.source ?? MOCK_SOURCE;
    const fullRefreshDateKey =
      args.fullRefreshItemId === undefined
        ? undefined
        : assertDateKey(
            args.dateKey ??
              (() => {
                throw new ConvexError("Vollabgleich-Fehler benötigt dateKey.");
              })(),
          );

    const now = Date.now();
    const existingRun = await ctx.db
      .query("syncRuns")
      .withIndex("by_user_id_and_request_id", (q) =>
        q.eq("userId", user._id).eq("requestId", args.requestId),
      )
      .unique();
    if (existingRun !== null) {
      if (args.fullRefreshItemId !== undefined) {
        await finalizeFullRefreshItem(
          ctx,
          args.fullRefreshItemId,
          user._id,
          fullRefreshDateKey!,
          source,
          false,
          existingRun._id,
          now,
        );
      }
      return null;
    }

    const errorMessage =
      "Der geplante Sync ist nach allen Wiederholungsversuchen fehlgeschlagen.";
    let syncCursor = await ctx.db
      .query("syncCursors")
      .withIndex("by_user_id_and_source", (q) =>
        q.eq("userId", user._id).eq("source", source),
      )
      .unique();
    if (syncCursor === null) {
      const syncCursorId = await ctx.db.insert("syncCursors", {
        userId: user._id,
        source,
        cursor: "0",
        status: args.fullRefreshItemId === undefined ? "error" : "idle",
        lastAttemptAt: now,
        lastError:
          args.fullRefreshItemId === undefined ? errorMessage : undefined,
        staleAfterMs: DEFAULT_STALE_AFTER_MS,
        updatedAt: now,
      });
      syncCursor = (await ctx.db.get(syncCursorId))!;
    } else {
      await ctx.db.patch(
        syncCursor._id,
        args.fullRefreshItemId === undefined
          ? {
              status: "error",
              lastAttemptAt: now,
              lastError: errorMessage,
              updatedAt: now,
            }
          : { lastAttemptAt: now, updatedAt: now },
      );
    }

    const runId = await ctx.db.insert("syncRuns", {
      userId: user._id,
      requestId: args.requestId,
      status: "error",
      cursorBefore: syncCursor.cursor,
      cursorAfter: syncCursor.cursor,
      timetableOk: false,
      deletedPeriodsOk: false,
      processedPeriodCount: 0,
      startedAt: now,
      completedAt: now,
      errorMessage,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "sync.exception_exhausted",
      entityId: runId,
      summary: errorMessage,
      createdAt: now,
    });
    if (args.fullRefreshItemId !== undefined) {
      await finalizeFullRefreshItem(
        ctx,
        args.fullRefreshItemId,
        user._id,
        fullRefreshDateKey!,
        source,
        false,
        runId,
        now,
      );
    }
    return null;
  },
});

export const runScheduledMockWithRetry = internalAction({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    dateKey: v.optional(v.string()),
    failureMode: v.optional(syncFailureModeValidator),
    fullRefresh: v.optional(v.boolean()),
    fullRefreshItemId: v.optional(v.id("syncFullRefreshItems")),
    attempt: v.optional(v.number()),
  },
  returns: v.object({ completed: v.boolean(), retryScheduled: v.boolean() }),
  handler: async (ctx, args) => {
    try {
      await ctx.runMutation(internal.sync.runScheduledMock, args);
      return { completed: true, retryScheduled: false };
    } catch {
      const attempt = args.attempt ?? 0;
      if (attempt >= MAX_SCHEDULED_RETRIES) {
        await ctx.runMutation(internal.sync.recordScheduledFailure, {
          userKey: args.userKey,
          requestId: args.mutationId,
          source: MOCK_SOURCE,
          fullRefreshItemId: args.fullRefreshItemId,
          dateKey: args.dateKey,
        });
        return { completed: false, retryScheduled: false };
      }
      const nextAttempt = attempt + 1;
      await ctx.scheduler.runAfter(
        scheduledRetryDelayMs(attempt),
        internal.sync.runScheduledMockWithRetry,
        {
          ...args,
          mutationId: `${args.mutationId}:exception-retry:${nextAttempt}`,
          attempt: nextAttempt,
        },
      );
      return { completed: false, retryScheduled: true };
    }
  },
});

export const enqueueScheduledPoll = internalMutation({
  args: {},
  returns: v.object({
    scheduled: v.boolean(),
    requestId: v.optional(v.string()),
  }),
  handler: async (ctx) => {
    if (!isLocalDemoDeployment()) return { scheduled: false };
    const user = await findUserByKey(ctx, DEMO_USER_KEY);
    if (user === null) return { scheduled: false };

    const now = Date.now();
    const bucket = Math.floor(now / SCHEDULE_INTERVAL_MS);
    const requestId = `cron:${user._id}:${bucket}`;
    await ctx.scheduler.runAfter(0, internal.sync.runScheduledMockWithRetry, {
      userKey: DEMO_USER_KEY,
      mutationId: requestId,
      dateKey: berlinDateKey(now),
      failureMode: "none",
      fullRefresh: false,
      attempt: 0,
    });
    return { scheduled: true, requestId };
  },
});

export const enqueueScheduledFullRefresh = internalMutation({
  args: {},
  returns: v.object({
    scheduled: v.boolean(),
    requestIds: v.array(v.string()),
  }),
  handler: async (ctx) => {
    if (!isLocalDemoDeployment()) {
      return { scheduled: false, requestIds: [] };
    }
    const user = await findUserByKey(ctx, DEMO_USER_KEY);
    if (user === null) return { scheduled: false, requestIds: [] };

    const now = Date.now();
    const today = berlinDateKey(now);
    const dateKeys = fullRefreshDateKeys(
      today,
      FULL_REFRESH_PAST_DAYS,
      FULL_REFRESH_FUTURE_DAYS,
    );
    const dailyBucket = Math.floor(now / (24 * 60 * 60 * 1000));
    const batchKey = `full:${MOCK_SOURCE}:${user._id}:${dailyBucket}`;
    const requestIds = dateKeys.map(
      (dateKey) => `${batchKey}:${dateKey}`,
    );
    const existingBatch = await ctx.db
      .query("syncFullRefreshBatches")
      .withIndex("by_user_id_and_batch_key", (q) =>
        q.eq("userId", user._id).eq("batchKey", batchKey),
      )
      .unique();
    if (existingBatch !== null) {
      return { scheduled: false, requestIds };
    }
    const batchId = await ctx.db.insert("syncFullRefreshBatches", {
      userId: user._id,
      source: MOCK_SOURCE,
      batchKey,
      expectedCount: dateKeys.length,
      completedCount: 0,
      errorCount: 0,
      status: "pending",
      startedAt: now,
    });
    for (const [index, dateKey] of dateKeys.entries()) {
      const requestId = requestIds[index]!;
      const itemId = await ctx.db.insert("syncFullRefreshItems", {
        userId: user._id,
        batchId,
        source: MOCK_SOURCE,
        dateKey,
        status: "pending",
        startedAt: now,
      });
      await ctx.scheduler.runAfter(
        index * 100,
        internal.sync.runScheduledMockWithRetry,
        {
          userKey: DEMO_USER_KEY,
          mutationId: requestId,
          dateKey,
          failureMode: "none",
          fullRefresh: true,
          fullRefreshItemId: itemId,
          attempt: 0,
        },
      );
    }
    return { scheduled: true, requestIds };
  },
});

export const reconcileStaleFullRefreshItems = internalMutation({
  args: {},
  returns: v.object({ inspected: v.number(), reconciliationsScheduled: v.number() }),
  handler: async (ctx) => {
    const staleItems = await ctx.db
      .query("syncFullRefreshItems")
      .withIndex("by_status_and_started_at", (q) =>
        q.eq("status", "pending").lt("startedAt", Date.now() - STALE_SCHEDULED_RUN_MS),
      )
      .take(25);
    let reconciliationsScheduled = 0;
    for (const item of staleItems) {
      const [batch, user] = await Promise.all([
        ctx.db.get(item.batchId),
        ctx.db.get(item.userId),
      ]);
      if (
        batch === null ||
        batch.status !== "pending" ||
        batch.userId !== item.userId ||
        user === null ||
        user.deletionRequestedAt !== undefined
      ) {
        continue;
      }
      const batchSource = storedFullRefreshSource(batch.source);
      const itemSource = storedFullRefreshSource(item.source ?? batchSource);
      if (itemSource !== batchSource) continue;
      await ctx.scheduler.runAfter(0, internal.sync.recordScheduledFailure, {
        userKey: user.userKey,
        requestId: `${batch.batchKey}:${item.dateKey}:watchdog`,
        source: batchSource,
        fullRefreshItemId: item._id,
        dateKey: item.dateKey,
      });
      reconciliationsScheduled += 1;
    }
    return { inspected: staleItems.length, reconciliationsScheduled };
  },
});
