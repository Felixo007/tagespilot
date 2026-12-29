import { ConvexError, v } from "convex/values";

import { internalMutation, mutation, query } from "./_generated/server";
import {
  assertNonEmptyString,
  deferUserWorkQueue,
  ensureUserWorkQueue,
  refreshReminderWorkQueue,
  refreshPushWorkQueue,
  requireUserByKey,
} from "./shared";

const notificationOutputValidator = v.object({
  _id: v.id("notificationDeliveries"),
  deduplicationKey: v.string(),
  kind: v.string(),
  status: v.union(v.literal("pending"), v.literal("sent"), v.literal("failed")),
  periodExternalId: v.optional(v.string()),
  title: v.optional(v.string()),
  body: v.optional(v.string()),
  sourceUpdatedAt: v.optional(v.number()),
  attemptCount: v.number(),
  lastError: v.optional(v.string()),
  createdAt: v.number(),
  deliveredAt: v.optional(v.number()),
});

function toOutput(row: {
  _id: import("./_generated/dataModel").Id<"notificationDeliveries">;
  deduplicationKey: string;
  kind: string;
  status: "pending" | "sent" | "failed";
  periodExternalId?: string;
  title?: string;
  body?: string;
  sourceUpdatedAt?: number;
  attemptCount?: number;
  lastError?: string;
  createdAt: number;
  deliveredAt?: number;
}) {
  return {
    _id: row._id,
    deduplicationKey: row.deduplicationKey,
    kind: row.kind,
    status: row.status,
    periodExternalId: row.periodExternalId,
    title: row.title,
    body: row.body,
    sourceUpdatedAt: row.sourceUpdatedAt,
    attemptCount: row.attemptCount ?? 0,
    lastError: row.lastError,
    createdAt: row.createdAt,
    deliveredAt: row.deliveredAt,
  };
}

export const listRecent = query({
  args: { userKey: v.string(), limit: v.optional(v.number()) },
  returns: v.array(notificationOutputValidator),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const limit = args.limit ?? 25;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ConvexError("limit muss zwischen 1 und 100 liegen.");
    }
    const rows = await ctx.db
      .query("notificationDeliveries")
      .withIndex("by_user_id_and_created_at", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(limit);
    return rows.map(toOutput);
  },
});

export const recordDeliveryResult = mutation({
  args: {
    userKey: v.string(),
    deduplicationKey: v.string(),
    result: v.union(v.literal("sent"), v.literal("failed")),
    errorMessage: v.optional(v.string()),
  },
  returns: notificationOutputValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const deduplicationKey = assertNonEmptyString(
      args.deduplicationKey,
      "deduplicationKey",
      2048,
    );
    const delivery = await ctx.db
      .query("notificationDeliveries")
      .withIndex("by_user_id_and_deduplication_key", (q) =>
        q.eq("userId", user._id).eq("deduplicationKey", deduplicationKey),
      )
      .unique();
    if (delivery === null) {
      throw new ConvexError("Benachrichtigungsereignis wurde nicht gefunden.");
    }
    const now = Date.now();
    await ctx.db.patch(delivery._id, {
      status: args.result,
      attemptCount: (delivery.attemptCount ?? 0) + 1,
      deliveredAt: args.result === "sent" ? now : delivery.deliveredAt,
      lastError:
        args.result === "failed"
          ? assertNonEmptyString(
              args.errorMessage ?? "Unbekannter Zustellfehler",
              "errorMessage",
              500,
            )
          : undefined,
    });
    await refreshPushWorkQueue(ctx, user._id);
    const updated = await ctx.db.get(delivery._id);
    if (updated === null) {
      throw new ConvexError("Benachrichtigungsereignis wurde entfernt.");
    }
    return toOutput(updated);
  },
});

export const enqueueDueReminders = internalMutation({
  args: {},
  returns: v.object({ users: v.number(), queued: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    const migrationKey = "work-queue-reminder-v1";
    const migration = await ctx.db
      .query("workerCursors")
      .withIndex("by_key", (q) => q.eq("key", migrationKey))
      .unique();
    if (migration?.completedAt === undefined) {
      const page = await ctx.db.query("reminders").paginate({
        cursor: migration?.cursor ?? null,
        numItems: 100,
      });
      for (const reminder of page.page) {
        if (reminder.deliveredAt === undefined) {
          await ensureUserWorkQueue(
            ctx,
            reminder.userId,
            "reminder",
            reminder.triggerAt,
          );
        }
      }
      const progress = {
        cursor: page.isDone ? undefined : page.continueCursor,
        completedAt: page.isDone ? now : undefined,
        updatedAt: now,
      };
      if (migration === null) {
        await ctx.db.insert("workerCursors", { key: migrationKey, ...progress });
      } else {
        await ctx.db.patch(migration._id, progress);
      }
    }
    const queueRows = await ctx.db
      .query("userWorkQueues")
      .withIndex("by_kind_and_next_at", (q) =>
        q.eq("kind", "reminder").lte("nextAt", now),
      )
      .order("asc")
      .take(20);

    let queued = 0;
    let users = 0;
    for (const queue of queueRows) {
      const user = await ctx.db.get(queue.userId);
      if (user === null || user.deletionRequestedAt !== undefined) {
        await ctx.db.delete(queue._id);
        continue;
      }
      const reminders = await ctx.db
        .query("reminders")
        .withIndex("by_user_id_and_delivered_at_and_trigger_at", (q) =>
          q
            .eq("userId", user._id)
            .eq("deliveredAt", undefined)
            .lte("triggerAt", now),
        )
        .order("asc")
        .take(10);
      if (reminders.length > 0) users += 1;
      for (const reminder of reminders) {
        const task = await ctx.db.get(reminder.taskId);
        if (task === null || task.userId !== user._id) {
          await ctx.db.delete(reminder._id);
          continue;
        }
        if (
          task.isDeleted ||
          task.status === "completed" ||
          task.status === "skipped" ||
          task.status === "cancelled"
        ) {
          await ctx.db.patch(reminder._id, { deliveredAt: now });
          continue;
        }
        const deduplicationKey =
          `task-reminder:${task._id}:${reminder._id}:v${task.serverVersion}`;
        const existing = await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_user_id_and_deduplication_key", (q) =>
            q
              .eq("userId", user._id)
              .eq("deduplicationKey", deduplicationKey),
          )
          .unique();
        if (existing === null) {
          await ctx.db.insert("notificationDeliveries", {
            userId: user._id,
            taskId: task._id,
            reminderId: reminder._id,
            reminderTriggerAt: reminder.triggerAt,
            deduplicationKey,
            kind: "task.reminder",
            status: "pending",
            title: task.title,
            body: "Deine Aufgabe ist jetzt f\u00e4llig.",
            attemptCount: 0,
            nextAttemptAt: now,
            createdAt: now,
          });
          await ensureUserWorkQueue(ctx, user._id, "push", now);
          queued += 1;
        }
        await ctx.db.patch(reminder._id, { deliveredAt: now });
      }
      await refreshReminderWorkQueue(ctx, user._id);
      await deferUserWorkQueue(ctx, user._id, "reminder", now + 1);
    }
    return { users, queued };
  },
});
