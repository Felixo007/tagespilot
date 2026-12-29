import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation } from "./_generated/server";
import { addDateKeyDays, recurrenceDateKeysInRange } from "./recurrenceLogic";
import {
  isMaterializedRecurrenceTaskId,
  missingRecurrenceDateKeys,
  recurrenceCreationPlan,
} from "./recurrencePolicy";
import {
  allocateTaskSequence,
  berlinDateKey,
  enforceRateLimit,
  ensureUserWorkQueue,
  insertAuditEvent,
  localMinuteToUtc,
  MAX_TOTAL_TASKS_PER_USER,
  remainingTaskCapacity,
  requireUserByKey,
} from "./shared";

const materializeResultValidator = v.object({
  users: v.number(),
  rules: v.number(),
  createdTasks: v.number(),
});

const DEFAULT_HORIZON_DAYS = 45;
const MAX_HORIZON_DAYS = 366;
const RULES_PER_MUTATION = 1;
const USERS_PER_FAN_OUT = 25;
const MAX_CANDIDATE_DATES_PER_MUTATION = 50;

type MutationContext = Parameters<typeof allocateTaskSequence>[0];

async function auditRecurrenceCapacityReached(
  ctx: MutationContext,
  userId: Id<"users">,
  now: number,
) {
  const existing = await ctx.db
    .query("auditEvents")
    .withIndex("by_user_id_and_kind_and_created_at", (q) =>
      q
        .eq("userId", userId)
        .eq("kind", "recurrence.capacity_reached")
        .gt("createdAt", now - 24 * 60 * 60 * 1000),
    )
    .first();
  if (existing !== null) return;
  await insertAuditEvent(ctx, {
    userId,
    kind: "recurrence.capacity_reached",
    summary: `Keine weiteren Wiederholungen erstellt: Kontolimit von ${MAX_TOTAL_TASKS_PER_USER} Aufgaben erreicht`,
    createdAt: now,
  });
}

async function materializeRules(
  ctx: MutationContext,
  user: Doc<"users">,
  rules: Doc<"recurrenceRules">[],
  now: number,
  horizonDays: number,
  fromDateKey = berlinDateKey(now),
) {
  const windowStartDateKey = berlinDateKey(now);
  const throughDateKey = addDateKeyDays(windowStartDateKey, horizonDays);
  let createdTasks = 0;
  let taskCapacity = await remainingTaskCapacity(ctx, user._id);
  let capacityReached = false;
  let earliestReminderTriggerAt: number | undefined;
  const continuations: Array<{
    ruleId: Id<"recurrenceRules">;
    fromDateKey: string;
  }> = [];

  for (const rule of rules) {
    if (rule.cleanupRequestedAt !== undefined) {
      if (
        rule.cleanupLastScheduledAt === undefined ||
        rule.cleanupLastScheduledAt < now - 60 * 60 * 1000
      ) {
        await ctx.db.patch(rule._id, { cleanupLastScheduledAt: now });
        await ctx.scheduler.runAfter(
          0,
          internal.backup.detachRecurrenceSeriesBatch,
          {
            userId: user._id,
            recurrenceRuleId: rule._id,
            detachedCount: 0,
          },
        );
      }
      continue;
    }
    const [firstCreatedTasks, firstDatedTasks] = await Promise.all([
      ctx.db
        .query("tasks")
        .withIndex("by_recurrence_rule_id", (q) =>
          q.eq("recurrenceRuleId", rule._id),
        )
        .order("asc")
        .take(10),
      ctx.db
        .query("tasks")
        .withIndex("by_recurrence_rule_id_and_date_key", (q) =>
          q.eq("recurrenceRuleId", rule._id),
        )
        .order("asc")
        .take(10),
    ]);
    const root = [...firstCreatedTasks, ...firstDatedTasks].find(
      (task) => !isMaterializedRecurrenceTaskId(task.clientTaskId),
    );
    if (root?.dateKey === undefined || root.isDeleted) {
      continue;
    }
    const rootDateKey = root.dateKey;
    const rootReminders = await ctx.db
      .query("reminders")
      .withIndex("by_task_id", (q) => q.eq("taskId", root._id))
      .take(9);
    if (rootReminders.length > 8) {
      throw new ConvexError("Eine Aufgabe darf höchstens acht Erinnerungen haben.");
    }
    const candidatePage = recurrenceDateKeysInRange(
      rootDateKey,
      rule,
      fromDateKey,
      throughDateKey,
      MAX_CANDIDATE_DATES_PER_MUTATION + 1,
    );
    const candidateDates = candidatePage.slice(
      0,
      MAX_CANDIDATE_DATES_PER_MUTATION,
    );
    const nextFromDateKey =
      candidatePage.length > MAX_CANDIDATE_DATES_PER_MUTATION
        ? candidatePage[MAX_CANDIDATE_DATES_PER_MUTATION]
        : undefined;
    const existingTasksInWindow: Array<{ dateKey?: string }> = [];
    for (const dateKey of candidateDates) {
      const existing = await ctx.db
        .query("tasks")
        .withIndex("by_recurrence_rule_id_and_date_key", (q) =>
          q.eq("recurrenceRuleId", rule._id).eq("dateKey", dateKey),
        )
        .take(1);
      existingTasksInWindow.push(...existing);
    }
    const missingDates = missingRecurrenceDateKeys(
      candidateDates,
      existingTasksInWindow,
    );
    const occurrenceAt = (dateKey: string) =>
      root.startMinute === undefined
        ? localMinuteToUtc(dateKey, 0, root.timeZone)
        : localMinuteToUtc(dateKey, root.startMinute, root.timeZone);
    const materializableDates = missingDates.filter(
      (dateKey) =>
        dateKey > rootDateKey &&
        (rule.untilAt === undefined || occurrenceAt(dateKey) <= rule.untilAt),
    );
    const nextDateIsAllowed =
      nextFromDateKey !== undefined &&
      (rule.untilAt === undefined ||
        occurrenceAt(nextFromDateKey) <= rule.untilAt);
    const creationPlan = recurrenceCreationPlan(
      materializableDates,
      taskCapacity,
      nextDateIsAllowed,
    );
    taskCapacity = creationPlan.capacityAfter;
    capacityReached ||= creationPlan.capacityReached;
    if (creationPlan.scheduleContinuation && nextFromDateKey !== undefined) {
      continuations.push({ ruleId: rule._id, fromDateKey: nextFromDateKey });
    }
    for (const dateKey of creationPlan.datesToCreate) {
      const startAt =
        root.startMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, root.startMinute, root.timeZone);
      const clientTaskId = `recur:${root._id}:${dateKey}`;
      const endAt =
        root.endMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, root.endMinute, root.timeZone);
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      const taskId = await ctx.db.insert("tasks", {
        userId: user._id,
        clientTaskId,
        title: root.title,
        note: root.note,
        dateKey,
        isInbox: false,
        startMinute: root.startMinute,
        endMinute: root.endMinute,
        startAt,
        endAt,
        durationMinutes: root.durationMinutes,
        timeZone: root.timeZone,
        priority: root.priority,
        category: root.category,
        color: root.color,
        status: "open",
        fieldVersions: {
          title: 1,
          note: 1,
          priority: 1,
          category: 1,
          color: 1,
          duration: 1,
          schedule: 1,
          status: 1,
          deleted: 1,
        },
        recurrenceRuleId: rule._id,
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
        serverVersion: 1,
        changeSequence,
      });
      if (startAt !== undefined && root.startAt !== undefined) {
        for (const reminder of rootReminders) {
          const triggerAt =
            startAt - Math.max(0, root.startAt - reminder.triggerAt);
          await ctx.db.insert("reminders", {
            userId: user._id,
            taskId,
            triggerAt,
            kind: reminder.kind,
            createdAt: now,
          });
          earliestReminderTriggerAt = Math.min(
            earliestReminderTriggerAt ?? triggerAt,
            triggerAt,
          );
        }
      }
      createdTasks += 1;
    }
  }
  if (earliestReminderTriggerAt !== undefined) {
    await ensureUserWorkQueue(
      ctx,
      user._id,
      "reminder",
      earliestReminderTriggerAt,
    );
  }
  if (capacityReached) {
    await auditRecurrenceCapacityReached(ctx, user._id, now);
  }
  if (createdTasks > 0) {
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "recurrence.materialized",
      summary: `${createdTasks} wiederkehrende Aufgaben vorbereitet`,
      createdAt: now,
    });
  }
  return { rules: rules.length, createdTasks, continuations, capacityReached };
}

async function scheduleOccurrencePage(
  ctx: MutationContext,
  userId: Id<"users">,
  ruleId: Id<"recurrenceRules">,
  now: number,
  horizonDays: number,
  fromDateKey: string,
) {
  await ctx.scheduler.runAfter(
    0,
    internal.recurrence.materializeOccurrenceBatch,
    { userId, ruleId, now, horizonDays, fromDateKey },
  );
}

async function materializeRulePage(
  ctx: MutationContext,
  user: Doc<"users">,
  now: number,
  horizonDays: number,
  cursor: string | null,
) {
  const page = await ctx.db
    .query("recurrenceRules")
    .withIndex("by_user_id", (q) => q.eq("userId", user._id))
    .paginate({ cursor, numItems: RULES_PER_MUTATION });
  const result = await materializeRules(
    ctx,
    user,
    page.page,
    now,
    horizonDays,
  );
  for (const continuation of result.continuations) {
    await scheduleOccurrencePage(
      ctx,
      user._id,
      continuation.ruleId,
      now,
      horizonDays,
      continuation.fromDateKey,
    );
  }
  return {
    ...result,
    continueCursor: page.continueCursor,
    isDone: page.isDone,
  };
}

async function scheduleRulePage(
  ctx: MutationContext,
  userId: Id<"users">,
  now: number,
  horizonDays: number,
  cursor: string | null,
) {
  await ctx.scheduler.runAfter(0, internal.recurrence.materializeRuleBatch, {
    userId,
    now,
    horizonDays,
    cursor,
  });
}

export const materializeForUser = mutation({
  args: {
    userKey: v.string(),
    horizonDays: v.optional(v.number()),
  },
  returns: materializeResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const horizonDays = args.horizonDays ?? DEFAULT_HORIZON_DAYS;
    if (
      !Number.isInteger(horizonDays) ||
      horizonDays < 1 ||
      horizonDays > MAX_HORIZON_DAYS
    ) {
      throw new ConvexError("horizonDays muss zwischen 1 und 366 liegen.");
    }
    const now = Date.now();
    await enforceRateLimit(
      ctx,
      user._id,
      "recurrence-materialize",
      3,
      10 * 60 * 1000,
      now,
    );
    const result = await materializeRulePage(
      ctx,
      user,
      now,
      horizonDays,
      null,
    );
    if (!result.isDone && !result.capacityReached) {
      await scheduleRulePage(
        ctx,
        user._id,
        now,
        horizonDays,
        result.continueCursor,
      );
    }
    return {
      users: 1,
      rules: result.rules,
      createdTasks: result.createdTasks,
    };
  },
});

export const materializeRuleBatch = internalMutation({
  args: {
    userId: v.id("users"),
    now: v.number(),
    horizonDays: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: materializeResultValidator,
  handler: async (ctx, args) => {
    if (
      !Number.isInteger(args.horizonDays) ||
      args.horizonDays < 1 ||
      args.horizonDays > MAX_HORIZON_DAYS
    ) {
      throw new ConvexError("horizonDays muss zwischen 1 und 366 liegen.");
    }
    const user = await ctx.db.get(args.userId);
    if (user === null || user.deletionRequestedAt !== undefined) {
      return { users: 0, rules: 0, createdTasks: 0 };
    }
    const result = await materializeRulePage(
      ctx,
      user,
      args.now,
      args.horizonDays,
      args.cursor,
    );
    if (!result.isDone && !result.capacityReached) {
      await scheduleRulePage(
        ctx,
        user._id,
        args.now,
        args.horizonDays,
        result.continueCursor,
      );
    }
    return {
      users: 1,
      rules: result.rules,
      createdTasks: result.createdTasks,
    };
  },
});

export const materializeOccurrenceBatch = internalMutation({
  args: {
    userId: v.id("users"),
    ruleId: v.id("recurrenceRules"),
    now: v.number(),
    horizonDays: v.number(),
    fromDateKey: v.string(),
  },
  returns: materializeResultValidator,
  handler: async (ctx, args) => {
    if (
      !Number.isInteger(args.horizonDays) ||
      args.horizonDays < 1 ||
      args.horizonDays > MAX_HORIZON_DAYS
    ) {
      throw new ConvexError("horizonDays muss zwischen 1 und 366 liegen.");
    }
    const [user, rule] = await Promise.all([
      ctx.db.get(args.userId),
      ctx.db.get(args.ruleId),
    ]);
    if (
      user === null ||
      user.deletionRequestedAt !== undefined ||
      rule === null ||
      rule.userId !== user._id
    ) {
      return { users: 0, rules: 0, createdTasks: 0 };
    }
    const result = await materializeRules(
      ctx,
      user,
      [rule],
      args.now,
      args.horizonDays,
      args.fromDateKey,
    );
    for (const continuation of result.continuations) {
      await scheduleOccurrencePage(
        ctx,
        user._id,
        continuation.ruleId,
        args.now,
        args.horizonDays,
        continuation.fromDateKey,
      );
    }
    return {
      users: 1,
      rules: result.rules,
      createdTasks: result.createdTasks,
    };
  },
});

async function fanOutUserPage(
  ctx: MutationContext,
  cursor: string | null,
  now: number,
) {
  const page = await ctx.db
    .query("users")
    .paginate({ cursor, numItems: USERS_PER_FAN_OUT });
  const activeUsers = page.page.filter(
    (user) => user.deletionRequestedAt === undefined,
  );
  for (const [index, user] of activeUsers.entries()) {
    await ctx.scheduler.runAfter(
      index * 20,
      internal.recurrence.materializeRuleBatch,
      {
        userId: user._id,
        now,
        horizonDays: DEFAULT_HORIZON_DAYS,
        cursor: null,
      },
    );
  }
  if (!page.isDone) {
    await ctx.scheduler.runAfter(
      USERS_PER_FAN_OUT * 20,
      internal.recurrence.materializeScheduledPage,
      { cursor: page.continueCursor, now },
    );
  }
  return {
    users: activeUsers.length,
    rules: 0,
    createdTasks: 0,
  };
}

export const materializeScheduled = internalMutation({
  args: {},
  returns: materializeResultValidator,
  handler: async (ctx) => await fanOutUserPage(ctx, null, Date.now()),
});

export const materializeScheduledPage = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    now: v.number(),
  },
  returns: materializeResultValidator,
  handler: async (ctx, args) =>
    await fanOutUserPage(ctx, args.cursor, args.now),
});
