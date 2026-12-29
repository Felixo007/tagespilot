import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { addDateKeyDays } from "./recurrenceLogic";
import {
  berlinDateKey,
  MOCK_SOURCE,
  UNTIS_PLATFORM_SOURCE,
} from "./shared";
import { externalIdBelongsToUntisSource } from "./untisAdapter";
import { UNTIS_OBSERVATION_FENCE_RETENTION_DAYS } from "./untisStorage";

const BATCH_SIZE = 100;
const RECEIPT_AND_NOTIFICATION_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;
const PENDING_NOTIFICATION_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const OPERATIONAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const LAST_STAGE = 10;

export const enqueueRetentionPurge = internalMutation({
  args: {},
  returns: v.object({ scheduled: v.boolean() }),
  handler: async (ctx) => {
    const now = Date.now();
    await ctx.scheduler.runAfter(0, internal.retention.purgeRetentionStage, {
      stage: 0,
      pendingCutoff: now - PENDING_NOTIFICATION_RETENTION_MS,
      shortCutoff: now - RECEIPT_AND_NOTIFICATION_RETENTION_MS,
      operationalCutoff: now - OPERATIONAL_RETENTION_MS,
    });
    await ctx.scheduler.runAfter(0, internal.retention.purgeOldUntisPeriods, {
      cutoffDateKey: addDateKeyDays(berlinDateKey(now), -90),
    });
    await ctx.scheduler.runAfter(
      0,
      internal.retention.purgeOldUntisObservationFences,
      {
        cutoffDateKey: addDateKeyDays(
          berlinDateKey(now),
          -UNTIS_OBSERVATION_FENCE_RETENTION_DAYS,
        ),
      },
    );
    await ctx.scheduler.runAfter(0, internal.retention.backfillUntisPeriodSources, {
      cursor: null,
    });
    return { scheduled: true };
  },
});

export const backfillUntisPeriodSources = internalMutation({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({ scanned: v.number(), patched: v.number(), complete: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("untisPeriods")
      .withIndex("by_source", (q) => q.eq("source", undefined))
      .paginate({ cursor: args.cursor, numItems: BATCH_SIZE });
    let patched = 0;
    for (const period of page.page) {
      const source = externalIdBelongsToUntisSource(
        period.externalId,
        MOCK_SOURCE,
      )
        ? MOCK_SOURCE
        : externalIdBelongsToUntisSource(
              period.externalId,
              UNTIS_PLATFORM_SOURCE,
            )
          ? UNTIS_PLATFORM_SOURCE
          : undefined;
      if (source === undefined) continue;
      await ctx.db.patch(period._id, { source });
      patched += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.retention.backfillUntisPeriodSources,
        { cursor: page.continueCursor },
      );
    }
    return { scanned: page.page.length, patched, complete: page.isDone };
  },
});

export const purgeOldUntisPeriods = internalMutation({
  args: {
    cutoffDateKey: v.string(),
    cursor: v.optional(v.string()),
  },
  returns: v.object({
    scanned: v.number(),
    deleted: v.number(),
    complete: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("untisPeriods")
      .withIndex("by_date_key", (q) => q.lt("dateKey", args.cutoffDateKey))
      .paginate({ cursor: args.cursor ?? null, numItems: BATCH_SIZE });
    let deleted = 0;
    for (const period of page.page) {
      const linked = await ctx.db
        .query("taskUntisLinks")
        .withIndex("by_untis_period_id", (q) =>
          q.eq("untisPeriodId", period._id),
        )
        .first();
      if (linked === null) {
        await ctx.db.delete(period._id);
        deleted += 1;
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.retention.purgeOldUntisPeriods, {
        cutoffDateKey: args.cutoffDateKey,
        cursor: page.continueCursor,
      });
    }
    return {
      scanned: page.page.length,
      deleted,
      complete: page.isDone,
    };
  },
});

export const purgeOldUntisObservationFences = internalMutation({
  args: {
    cutoffDateKey: v.string(),
    cursor: v.optional(v.string()),
  },
  returns: v.object({ deleted: v.number(), complete: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("untisDayObservationFences")
      .withIndex("by_date_key", (q) => q.lt("dateKey", args.cutoffDateKey))
      .paginate({ cursor: args.cursor ?? null, numItems: BATCH_SIZE });
    for (const fence of page.page) await ctx.db.delete(fence._id);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.retention.purgeOldUntisObservationFences,
        {
          cutoffDateKey: args.cutoffDateKey,
          cursor: page.continueCursor,
        },
      );
    }
    return { deleted: page.page.length, complete: page.isDone };
  },
});

export const purgeRetentionStage = internalMutation({
  args: {
    stage: v.number(),
    pendingCutoff: v.number(),
    shortCutoff: v.number(),
    operationalCutoff: v.number(),
  },
  returns: v.object({ stage: v.number(), deleted: v.number(), complete: v.boolean() }),
  handler: async (ctx, args) => {
    if (!Number.isInteger(args.stage) || args.stage < 0 || args.stage > LAST_STAGE) {
      throw new ConvexError("Ungültige Retention-Phase.");
    }
    let rows: Array<{ _id: string }> = [];
    switch (args.stage) {
      case 0:
        rows = await ctx.db
          .query("pushAttempts")
          .withIndex("by_attempted_at", (q) => q.lt("attemptedAt", args.shortCutoff))
          .take(BATCH_SIZE);
        break;
      case 1:
      case 2:
        rows = await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_status_and_created_at", (q) =>
            q
              .eq("status", args.stage === 1 ? "sent" : "failed")
              .lt("createdAt", args.shortCutoff),
          )
          .take(BATCH_SIZE);
        break;
      case 3:
        rows = await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_status_and_created_at", (q) =>
            q.eq("status", "pending").lt("createdAt", args.pendingCutoff),
          )
          .take(BATCH_SIZE);
        for (const row of rows) {
          await ctx.db.patch(row._id as never, {
            status: "failed",
            nextAttemptAt: undefined,
            leaseId: undefined,
            leaseExpiresAt: undefined,
            lastError: "Push-Zustellung ist nach 48 Stunden abgelaufen.",
          });
        }
        break;
      case 4:
        rows = await ctx.db
          .query("mutationReceipts")
          .withIndex("by_created_at", (q) => q.lt("createdAt", args.shortCutoff))
          .take(BATCH_SIZE);
        break;
      case 5:
      case 6:
        rows = await ctx.db
          .query("syncFullRefreshItems")
          .withIndex("by_status_and_started_at", (q) =>
            q
              .eq("status", args.stage === 5 ? "success" : "error")
              .lt("startedAt", args.operationalCutoff),
          )
          .take(BATCH_SIZE);
        break;
      case 7:
      case 8:
        rows = await ctx.db
          .query("syncFullRefreshBatches")
          .withIndex("by_status_and_started_at", (q) =>
            q
              .eq("status", args.stage === 7 ? "success" : "error")
              .lt("startedAt", args.operationalCutoff),
          )
          .take(BATCH_SIZE);
        break;
      case 9:
        rows = await ctx.db
          .query("syncRuns")
          .withIndex("by_completed_at", (q) =>
            q.lt("completedAt", args.operationalCutoff),
          )
          .take(BATCH_SIZE);
        break;
      case 10:
        rows = await ctx.db
          .query("auditEvents")
          .withIndex("by_created_at", (q) => q.lt("createdAt", args.operationalCutoff))
          .take(BATCH_SIZE);
        break;
    }
    if (args.stage !== 3) {
      for (const row of rows) {
        await ctx.db.delete(row._id as never);
      }
    }
    const hasMore = rows.length === BATCH_SIZE;
    if (hasMore || args.stage < LAST_STAGE) {
      await ctx.scheduler.runAfter(0, internal.retention.purgeRetentionStage, {
        stage: hasMore ? args.stage : args.stage + 1,
        pendingCutoff: args.pendingCutoff,
        shortCutoff: args.shortCutoff,
        operationalCutoff: args.operationalCutoff,
      });
    }
    return {
      stage: args.stage,
      deleted: rows.length,
      complete: !hasMore && args.stage === LAST_STAGE,
    };
  },
});
