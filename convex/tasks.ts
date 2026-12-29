import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  allocateTaskSequence,
  assertDateKey,
  assertNonEmptyString,
  assertPositiveMinutes,
  berlinDateKey,
  enforceRateLimit,
  ensureUserWorkQueue,
  findMutationReceipt,
  getOwnedTask,
  insertAuditEvent,
  invalidatePendingTaskReminderDeliveries,
  insertMutationReceipt,
  localMinuteToUtc,
  MAX_TOTAL_TASKS_PER_USER,
  normalizeTaskSchedule,
  refreshReminderWorkQueue,
  remainingTaskCapacity,
  requireUserByKey,
  stablePayload,
  toDetailedTaskOutput,
  toTaskOutput,
} from "./shared";
import {
  recurrenceFrequencyValidator,
  taskMutationResultValidator,
  taskOutputValidator,
  taskPriorityValidator,
  taskStatusValidator,
} from "./validators";
import {
  isMaterializedRecurrenceClientTaskId,
  shouldRetainFutureMaterializedRecurrence,
} from "./tombstonePolicy";

const nullableString = v.union(v.string(), v.null());
const nullableNumber = v.union(v.number(), v.null());
const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TOMBSTONE_PURGE_PAGE_SIZE = 10;
const TOMBSTONE_CHILD_BATCH_SIZE = 40;
type TaskFieldVersions = NonNullable<Doc<"tasks">["fieldVersions"]>;
type TaskFieldName = keyof TaskFieldVersions;

function initialFieldVersions(version: number): TaskFieldVersions {
  return {
    title: version,
    note: version,
    priority: version,
    category: version,
    color: version,
    duration: version,
    schedule: version,
    status: version,
    deleted: version,
  };
}

function canMergeFields(
  task: Doc<"tasks">,
  expectedVersion: number,
  fields: TaskFieldName[],
) {
  if (
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 1 ||
    expectedVersion > task.serverVersion
  ) {
    return false;
  }
  if (expectedVersion === task.serverVersion) {
    return true;
  }
  if (task.fieldVersions === undefined) return false;
  return fields.every((field) => task.fieldVersions![field] <= expectedVersion);
}

function withUpdatedFieldVersions(
  task: Doc<"tasks">,
  fields: TaskFieldName[],
  version: number,
) {
  const next = {
    ...(task.fieldVersions ?? initialFieldVersions(task.serverVersion)),
  };
  for (const field of fields) next[field] = version;
  return next;
}

function normalizeMutationId(mutationId: string) {
  return assertNonEmptyString(mutationId, "mutationId", 128);
}

function normalizedOptionalText(
  value: string | null | undefined,
  label: string,
  maxLength: number,
) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new ConvexError(`${label} darf höchstens ${maxLength} Zeichen lang sein.`);
  }
  return normalized.length === 0 ? null : normalized;
}

async function duplicateTaskResult(
  ctx: Parameters<typeof getOwnedTask>[0],
  userId: Parameters<typeof getOwnedTask>[1],
  taskId: Parameters<typeof getOwnedTask>[2] | undefined,
) {
  if (taskId === undefined) {
    throw new ConvexError("Die gespeicherte Mutationsquittung ist unvollständig.");
  }
  const task = await getOwnedTask(ctx, userId, taskId);
  return {
    outcome: "applied" as const,
    deduplicated: true,
    task: await toDetailedTaskOutput(ctx, userId, task),
  };
}

export const get = query({
  args: {
    userKey: v.string(),
    taskId: v.id("tasks"),
  },
  returns: v.union(taskOutputValidator, v.null()),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const task = await ctx.db.get(args.taskId);
    if (task === null || task.userId !== user._id) return null;
    return await toDetailedTaskOutput(ctx, user._id, task);
  },
});

export const listChanges = query({
  args: {
    userKey: v.string(),
    afterSequence: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.object({
    changes: v.array(taskOutputValidator),
    nextSequence: v.number(),
    serverSequence: v.number(),
    hasMore: v.boolean(),
    minimumAvailableSequence: v.number(),
    authoritativeSnapshot: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    if (!Number.isInteger(args.afterSequence) || args.afterSequence < 0) {
      throw new ConvexError("afterSequence muss eine nichtnegative ganze Zahl sein.");
    }
    const limit = args.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit muss zwischen 1 und 200 liegen.");
    }
    const changeWindow = await ctx.db
      .query("taskChangeWindows")
      .withIndex("by_user_id", (q) => q.eq("userId", user._id))
      .unique();
    const minimumAvailableSequence =
      changeWindow?.minimumAvailableSequence ?? 0;
    if (args.afterSequence < minimumAvailableSequence) {
      const snapshotRows = await ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_change_sequence", (q) =>
          q.eq("userId", user._id),
        )
        .order("asc")
        .take(MAX_TOTAL_TASKS_PER_USER + 1);
      if (snapshotRows.length > MAX_TOTAL_TASKS_PER_USER) {
        throw new ConvexError("Der vollständige Aufgabenabgleich ist zu groß.");
      }
      return {
        changes: await Promise.all(
          snapshotRows.map((task) => toDetailedTaskOutput(ctx, user._id, task)),
        ),
        nextSequence: user.taskSequence,
        serverSequence: user.taskSequence,
        hasMore: false,
        minimumAvailableSequence,
        authoritativeSnapshot: true,
      };
    }
    const rows = await ctx.db
      .query("tasks")
      .withIndex("by_user_id_and_change_sequence", (q) =>
        q.eq("userId", user._id).gt("changeSequence", args.afterSequence),
      )
      .order("asc")
      .take(limit + 1);
    const page = rows.slice(0, limit);
    const changes = await Promise.all(
      page.map((task) => toDetailedTaskOutput(ctx, user._id, task)),
    );
    return {
      changes,
      nextSequence:
        page.length === 0
          ? args.afterSequence
          : page[page.length - 1].changeSequence,
      serverSequence: user.taskSequence,
      hasMore: rows.length > limit,
      minimumAvailableSequence,
      authoritativeSnapshot: false,
    };
  },
});

export const create = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    clientTaskId: v.optional(v.string()),
    title: v.string(),
    note: v.optional(v.string()),
    dateKey: v.optional(v.string()),
    startMinute: v.optional(v.number()),
    endMinute: v.optional(v.number()),
    durationMinutes: v.optional(v.number()),
    timeZone: v.optional(v.string()),
    priority: v.optional(taskPriorityValidator),
    status: v.optional(taskStatusValidator),
    category: v.optional(v.string()),
    color: v.optional(v.string()),
    recurrence: v.optional(
      v.object({
        frequency: recurrenceFrequencyValidator,
        interval: v.optional(v.number()),
        daysOfWeek: v.optional(v.array(v.number())),
        untilAt: v.optional(v.number()),
      }),
    ),
    reminderMinutesBefore: v.optional(v.number()),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const now = Date.now();
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000, now);
    const mutationId = normalizeMutationId(args.mutationId);
    const clientTaskId = assertNonEmptyString(
      args.clientTaskId ?? mutationId,
      "clientTaskId",
      128,
    );
    const title = assertNonEmptyString(args.title, "Titel", 160);
    const note = normalizedOptionalText(args.note, "Notiz", 1000);
    const category = normalizedOptionalText(args.category, "Kategorie", 80);
    const color = normalizedOptionalText(args.color, "Farbe", 32);
    const schedule = normalizeTaskSchedule({
      dateKey: args.dateKey,
      startMinute: args.startMinute,
      endMinute: args.endMinute,
      durationMinutes: args.durationMinutes,
      timeZone: args.timeZone ?? user.timeZone,
    });
    const priority = args.priority ?? "medium";
    const status = args.status ?? "open";
    const recurrence =
      args.recurrence === undefined
        ? undefined
        : {
            frequency: args.recurrence.frequency,
            interval: args.recurrence.interval ?? 1,
            daysOfWeek: args.recurrence.daysOfWeek,
            untilAt: args.recurrence.untilAt,
            timeZone: schedule.timeZone,
          };
    if (
      recurrence !== undefined &&
      (!Number.isInteger(recurrence.interval) || recurrence.interval < 1 || recurrence.interval > 365)
    ) {
      throw new ConvexError("Das Wiederholungsintervall muss zwischen 1 und 365 liegen.");
    }
    const recurrenceDays = recurrence?.daysOfWeek ?? [];
    if (recurrenceDays.length > 7 || new Set(recurrenceDays).size !== recurrenceDays.length) {
      throw new ConvexError("Wochentage müssen eindeutig sein und dürfen höchstens sieben Einträge haben.");
    }
    for (const day of recurrenceDays) {
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        throw new ConvexError("Wochentage müssen zwischen 0 und 6 liegen.");
      }
    }
    const reminderMinutesBefore = args.reminderMinutesBefore;
    if (
      reminderMinutesBefore !== undefined &&
      (!Number.isInteger(reminderMinutesBefore) ||
        reminderMinutesBefore < 0 ||
        reminderMinutesBefore > 7 * 24 * 60)
    ) {
      throw new ConvexError("Die Erinnerung muss zwischen 0 und 10080 Minuten liegen.");
    }
    if (reminderMinutesBefore !== undefined && schedule.startAt === undefined) {
      throw new ConvexError("Eine Erinnerung benötigt eine Aufgabe mit Datum und Uhrzeit.");
    }
    const payloadKey = stablePayload({
      clientTaskId,
      title,
      note: note ?? undefined,
      schedule,
      priority,
      status,
      category: category ?? undefined,
      color: color ?? undefined,
      recurrence,
      reminderMinutesBefore,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.create",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }

    const existing = await ctx.db
      .query("tasks")
      .withIndex("by_user_id_and_client_task_id", (q) =>
        q.eq("userId", user._id).eq("clientTaskId", clientTaskId),
      )
      .unique();
    if (existing !== null) {
      const [existingRecurrence, existingReminders] = await Promise.all([
        existing.recurrenceRuleId === undefined
          ? Promise.resolve(null)
          : ctx.db.get(existing.recurrenceRuleId),
        ctx.db
          .query("reminders")
          .withIndex("by_task_id", (q) => q.eq("taskId", existing._id))
          .take(2),
      ]);
      const existingReminderMinutesBefore =
        existing.startAt !== undefined && existingReminders.length === 1
          ? Math.max(
              0,
              Math.round(
                (existing.startAt - existingReminders[0].triggerAt) / 60_000,
              ),
            )
          : undefined;
      const existingPayloadKey = stablePayload({
        clientTaskId: existing.clientTaskId,
        title: existing.title,
        note: existing.note,
        schedule: {
          dateKey: existing.dateKey,
          isInbox: existing.isInbox,
          startMinute: existing.startMinute,
          endMinute: existing.endMinute,
          startAt: existing.startAt,
          endAt: existing.endAt,
          durationMinutes: existing.durationMinutes,
          timeZone: existing.timeZone,
        },
        priority: existing.priority,
        status: existing.status,
        category: existing.category,
        color: existing.color,
        recurrence:
          existingRecurrence === null
            ? undefined
            : {
                frequency: existingRecurrence.frequency,
                interval: existingRecurrence.interval,
                daysOfWeek: existingRecurrence.daysOfWeek,
                untilAt: existingRecurrence.untilAt,
                timeZone: existingRecurrence.timeZone,
              },
        reminderMinutesBefore: existingReminderMinutesBefore,
      });
      if (
        existing.isDeleted ||
        existingReminders.length > 1 ||
        existingPayloadKey !== payloadKey
      ) {
        throw new ConvexError(
          "clientTaskId gehört bereits zu einer Aufgabe mit anderen Daten.",
        );
      }
      await insertMutationReceipt(ctx, {
        userId: user._id,
        mutationId,
        operation: "tasks.create",
        payloadKey,
        taskId: existing._id,
        resultingVersion: existing.serverVersion,
        createdAt: now,
      });
      return {
        outcome: "applied" as const,
        deduplicated: true,
        task: toTaskOutput(existing, {
          recurrence,
          reminderMinutesBefore,
        }),
      };
    }

    if ((await remainingTaskCapacity(ctx, user._id)) < 1) {
      throw new ConvexError(
        `Ein Konto kann höchstens ${MAX_TOTAL_TASKS_PER_USER} Aufgaben einschließlich Tombstones speichern.`,
      );
    }
    const recurrenceRuleId =
      recurrence === undefined
        ? undefined
        : await ctx.db.insert("recurrenceRules", {
            userId: user._id,
            ...recurrence,
            createdAt: now,
            updatedAt: now,
          });
    const changeSequence = await allocateTaskSequence(ctx, user._id, now);
    const taskId = await ctx.db.insert("tasks", {
      userId: user._id,
      clientTaskId,
      title,
      note: note ?? undefined,
      ...schedule,
      priority,
      category: category ?? undefined,
      color: color ?? undefined,
      recurrenceRuleId,
      status,
      completedAt: status === "completed" ? now : undefined,
      fieldVersions: initialFieldVersions(1),
      isDeleted: false,
      createdAt: now,
      updatedAt: now,
      serverVersion: 1,
      changeSequence,
    });
    if (reminderMinutesBefore !== undefined && schedule.startAt !== undefined) {
      const triggerAt = schedule.startAt - reminderMinutesBefore * 60_000;
      await ctx.db.insert("reminders", {
        userId: user._id,
        taskId,
        triggerAt,
        kind: "push",
        createdAt: now,
      });
      await ensureUserWorkQueue(ctx, user._id, "reminder", triggerAt);
    }
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.create",
      payloadKey,
      taskId,
      resultingVersion: 1,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.created",
      entityId: taskId,
      summary: "Aufgabe erstellt",
      createdAt: now,
    });
    const task = await ctx.db.get(taskId);
    if (task === null) throw new ConvexError("Aufgabe konnte nicht gelesen werden.");
    return {
      outcome: "applied" as const,
      deduplicated: false,
      task: toTaskOutput(task, {
        recurrence,
        reminderMinutesBefore,
      }),
    };
  },
});

export const update = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    taskId: v.id("tasks"),
    expectedVersion: v.number(),
    title: v.optional(v.string()),
    note: v.optional(nullableString),
    priority: v.optional(taskPriorityValidator),
    category: v.optional(nullableString),
    color: v.optional(nullableString),
    durationMinutes: v.optional(nullableNumber),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000);
    const mutationId = normalizeMutationId(args.mutationId);
    const title =
      args.title === undefined
        ? undefined
        : assertNonEmptyString(args.title, "Titel", 160);
    const note = normalizedOptionalText(args.note, "Notiz", 1000);
    const category = normalizedOptionalText(args.category, "Kategorie", 80);
    const color = normalizedOptionalText(args.color, "Farbe", 32);
    const durationMinutes =
      args.durationMinutes === undefined || args.durationMinutes === null
        ? args.durationMinutes
        : assertPositiveMinutes(args.durationMinutes, "durationMinutes");
    const updatedFields: TaskFieldName[] = [];
    if (title !== undefined) updatedFields.push("title");
    if (note !== undefined) updatedFields.push("note");
    if (args.priority !== undefined) updatedFields.push("priority");
    if (category !== undefined) updatedFields.push("category");
    if (color !== undefined) updatedFields.push("color");
    if (durationMinutes !== undefined) updatedFields.push("duration", "schedule");
    if (updatedFields.length === 0) {
      throw new ConvexError("Mindestens ein Aufgabenfeld muss geändert werden.");
    }
    const payloadKey = stablePayload({
      taskId: args.taskId,
      expectedVersion: args.expectedVersion,
      title,
      note,
      priority: args.priority,
      category,
      color,
      durationMinutes,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.update",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }
    const task = await getOwnedTask(ctx, user._id, args.taskId);
    if (
      task.isDeleted ||
      !canMergeFields(task, args.expectedVersion, updatedFields)
    ) {
      return {
        outcome: "conflict" as const,
        deduplicated: false as const,
        task: await toDetailedTaskOutput(ctx, user._id, task),
      };
    }

    const now = Date.now();
    const changeSequence = await allocateTaskSequence(ctx, user._id, now);
    const patch: Partial<Doc<"tasks">> = {
      updatedAt: now,
      serverVersion: task.serverVersion + 1,
      changeSequence,
      fieldVersions: withUpdatedFieldVersions(
        task,
        updatedFields,
        task.serverVersion + 1,
      ),
    };
    if (title !== undefined) patch.title = title;
    if (note !== undefined) patch.note = note ?? undefined;
    if (args.priority !== undefined) patch.priority = args.priority;
    if (category !== undefined) patch.category = category ?? undefined;
    if (color !== undefined) patch.color = color ?? undefined;
    if (durationMinutes !== undefined) {
      patch.durationMinutes = durationMinutes ?? undefined;
      if (task.startMinute !== undefined && task.dateKey !== undefined) {
        if (durationMinutes === null) {
          patch.endMinute = undefined;
          patch.endAt = undefined;
        } else {
          const endMinute = task.startMinute + durationMinutes;
          if (endMinute > 1439) {
            throw new ConvexError("Die Aufgabe würde über das Tagesende hinausreichen.");
          }
          patch.endMinute = endMinute;
          patch.endAt = localMinuteToUtc(task.dateKey, endMinute, task.timeZone);
        }
      }
    }
    await ctx.db.patch(task._id, patch);
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.update",
      payloadKey,
      taskId: task._id,
      resultingVersion: task.serverVersion + 1,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.updated",
      entityId: task._id,
      summary: "Aufgabe bearbeitet",
      createdAt: now,
    });
    return {
      outcome: "applied" as const,
      deduplicated: false,
      task: await toDetailedTaskOutput(
        ctx,
        user._id,
        (await ctx.db.get(task._id))!,
      ),
    };
  },
});

export const setStatus = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    taskId: v.id("tasks"),
    status: taskStatusValidator,
    expectedVersion: v.number(),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000);
    const mutationId = normalizeMutationId(args.mutationId);
    const payloadKey = stablePayload({
      taskId: args.taskId,
      status: args.status,
      expectedVersion: args.expectedVersion,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.setStatus",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }
    const task = await getOwnedTask(ctx, user._id, args.taskId);
    if (
      task.isDeleted ||
      !canMergeFields(task, args.expectedVersion, ["status"])
    ) {
      return {
        outcome: "conflict" as const,
        deduplicated: false as const,
        task: await toDetailedTaskOutput(ctx, user._id, task),
      };
    }

    const now = Date.now();
    if (task.status !== args.status) {
      if (
        args.status === "completed" ||
        args.status === "skipped" ||
        args.status === "cancelled"
      ) {
        await invalidatePendingTaskReminderDeliveries(ctx, task._id);
      }
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      await ctx.db.patch(task._id, {
        status: args.status,
        completedAt: args.status === "completed" ? now : undefined,
        updatedAt: now,
        serverVersion: task.serverVersion + 1,
        changeSequence,
        fieldVersions: withUpdatedFieldVersions(
          task,
          ["status"],
          task.serverVersion + 1,
        ),
      });
    }
    const updatedTask = (await ctx.db.get(task._id))!;
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.setStatus",
      payloadKey,
      taskId: task._id,
      resultingVersion: updatedTask.serverVersion,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.status_changed",
      entityId: task._id,
      summary: `Aufgabenstatus: ${args.status}`,
      createdAt: now,
    });
    return {
      outcome: "applied" as const,
      deduplicated: task.status === args.status,
      task: await toDetailedTaskOutput(ctx, user._id, updatedTask),
    };
  },
});

export const reschedule = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    taskId: v.id("tasks"),
    dateKey: v.union(v.string(), v.null()),
    startMinute: v.optional(nullableNumber),
    endMinute: v.optional(nullableNumber),
    durationMinutes: v.optional(nullableNumber),
    timeZone: v.optional(v.string()),
    expectedVersion: v.number(),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000);
    const mutationId = normalizeMutationId(args.mutationId);
    const task = await getOwnedTask(ctx, user._id, args.taskId);
    const dateKey = args.dateKey ?? undefined;
    const schedule = normalizeTaskSchedule({
      dateKey,
      startMinute:
        dateKey === undefined
          ? undefined
          : args.startMinute === undefined
            ? task.startMinute
            : (args.startMinute ?? undefined),
      endMinute:
        dateKey === undefined
          ? undefined
          : args.endMinute === undefined
            ? task.endMinute
            : (args.endMinute ?? undefined),
      durationMinutes:
        dateKey === undefined
          ? undefined
          : args.durationMinutes === undefined
            ? task.durationMinutes
            : (args.durationMinutes ?? undefined),
      timeZone: args.timeZone ?? task.timeZone,
    });
    const payloadKey = stablePayload({
      taskId: args.taskId,
      expectedVersion: args.expectedVersion,
      schedule,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.reschedule",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }
    if (
      task.isDeleted ||
      !canMergeFields(task, args.expectedVersion, ["schedule"])
    ) {
      return {
        outcome: "conflict" as const,
        deduplicated: false as const,
        task: await toDetailedTaskOutput(ctx, user._id, task),
      };
    }

    const now = Date.now();
    const reminders = await ctx.db
      .query("reminders")
      .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
      .take(9);
    if (reminders.length > 8) {
      throw new ConvexError("Eine Aufgabe darf höchstens acht Erinnerungen haben.");
    }
    const changeSequence = await allocateTaskSequence(ctx, user._id, now);
    await invalidatePendingTaskReminderDeliveries(ctx, task._id);
    await ctx.db.patch(task._id, {
      ...schedule,
      updatedAt: now,
      serverVersion: task.serverVersion + 1,
      changeSequence,
      fieldVersions: withUpdatedFieldVersions(
        task,
        ["schedule"],
        task.serverVersion + 1,
      ),
    });
    for (const reminder of reminders) {
      if (schedule.startAt === undefined) {
        await ctx.db.delete(reminder._id);
      } else {
        const offset =
          task.startAt === undefined
            ? 0
            : Math.max(0, task.startAt - reminder.triggerAt);
        await ctx.db.patch(reminder._id, {
          triggerAt: schedule.startAt - offset,
          deliveredAt: undefined,
        });
      }
    }
    await refreshReminderWorkQueue(ctx, user._id);
    const updatedTask = (await ctx.db.get(task._id))!;
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.reschedule",
      payloadKey,
      taskId: task._id,
      resultingVersion: updatedTask.serverVersion,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.rescheduled",
      entityId: task._id,
      summary: dateKey === undefined ? "Aufgabe in Inbox verschoben" : "Aufgabe verschoben",
      createdAt: now,
    });
    return {
      outcome: "applied" as const,
      deduplicated: false,
      task: await toDetailedTaskOutput(ctx, user._id, updatedTask),
    };
  },
});

export const remove = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    taskId: v.id("tasks"),
    expectedVersion: v.number(),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000);
    const mutationId = normalizeMutationId(args.mutationId);
    const payloadKey = stablePayload({
      taskId: args.taskId,
      expectedVersion: args.expectedVersion,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.remove",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }
    const task = await getOwnedTask(ctx, user._id, args.taskId);
    if (!canMergeFields(task, args.expectedVersion, ["deleted"])) {
      return {
        outcome: "conflict" as const,
        deduplicated: false as const,
        task: await toDetailedTaskOutput(ctx, user._id, task),
      };
    }

    const now = Date.now();
    if (!task.isDeleted) {
      await invalidatePendingTaskReminderDeliveries(ctx, task._id);
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      await ctx.db.patch(task._id, {
        isDeleted: true,
        deletedAt: now,
        updatedAt: now,
        serverVersion: task.serverVersion + 1,
        changeSequence,
        fieldVersions: withUpdatedFieldVersions(
          task,
          ["deleted"],
          task.serverVersion + 1,
        ),
      });
    }
    const updatedTask = (await ctx.db.get(task._id))!;
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.remove",
      payloadKey,
      taskId: task._id,
      resultingVersion: updatedTask.serverVersion,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.removed",
      entityId: task._id,
      summary: "Aufgabe gelöscht (Tombstone)",
      createdAt: now,
    });
    return {
      outcome: "applied" as const,
      deduplicated: task.isDeleted,
      task: await toDetailedTaskOutput(ctx, user._id, updatedTask),
    };
  },
});

export const restore = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    taskId: v.id("tasks"),
    expectedVersion: v.number(),
  },
  returns: taskMutationResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(ctx, user._id, "task-mutations", 120, 60_000);
    const mutationId = normalizeMutationId(args.mutationId);
    const payloadKey = stablePayload({
      taskId: args.taskId,
      expectedVersion: args.expectedVersion,
    });
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      "tasks.restore",
      payloadKey,
    );
    if (receipt !== null) {
      return await duplicateTaskResult(ctx, user._id, receipt.taskId);
    }
    const task = await getOwnedTask(ctx, user._id, args.taskId);
    if (
      task.isDeleted &&
      task.deletedAt !== undefined &&
      task.deletedAt < Date.now() - TOMBSTONE_RETENTION_MS
    ) {
      throw new ConvexError(
        "Die 30-tägige Wiederherstellungsfrist dieser Aufgabe ist abgelaufen.",
      );
    }
    if (!canMergeFields(task, args.expectedVersion, ["deleted"])) {
      return {
        outcome: "conflict" as const,
        deduplicated: false as const,
        task: await toDetailedTaskOutput(ctx, user._id, task),
      };
    }

    const now = Date.now();
    if (task.isDeleted) {
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      await ctx.db.patch(task._id, {
        isDeleted: false,
        deletedAt: undefined,
        updatedAt: now,
        serverVersion: task.serverVersion + 1,
        changeSequence,
        fieldVersions: withUpdatedFieldVersions(
          task,
          ["deleted"],
          task.serverVersion + 1,
        ),
      });
    }
    const updatedTask = (await ctx.db.get(task._id))!;
    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: "tasks.restore",
      payloadKey,
      taskId: task._id,
      resultingVersion: updatedTask.serverVersion,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "task.restored",
      entityId: task._id,
      summary: "Aufgabe wiederhergestellt",
      createdAt: now,
    });
    return {
      outcome: "applied" as const,
      deduplicated: !task.isDeleted,
      task: await toDetailedTaskOutput(ctx, user._id, updatedTask),
    };
  },
});

export const enqueueExpiredTombstonePurge = internalMutation({
  args: {},
  returns: v.object({ scheduled: v.boolean() }),
  handler: async (ctx) => {
    const now = Date.now();
    await ctx.scheduler.runAfter(0, internal.tasks.scanExpiredTombstonePage, {
      cursor: null,
      cutoff: now - TOMBSTONE_RETENTION_MS,
      todayDateKey: berlinDateKey(now),
    });
    return { scheduled: true };
  },
});

export const scanExpiredTombstonePage = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    cutoff: v.number(),
    todayDateKey: v.string(),
  },
  returns: v.object({ scanned: v.number(), scheduled: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const todayDateKey = assertDateKey(args.todayDateKey);
    const page = await ctx.db
      .query("tasks")
      .withIndex("by_is_deleted_and_deleted_at", (q) =>
        q.eq("isDeleted", true).lt("deletedAt", args.cutoff),
      )
      .paginate({ cursor: args.cursor, numItems: TOMBSTONE_PURGE_PAGE_SIZE });
    let scheduled = 0;
    for (const task of page.page) {
      if (shouldRetainFutureMaterializedRecurrence(task, todayDateKey)) continue;
      await ctx.scheduler.runAfter(
        scheduled * 50,
        internal.tasks.purgeExpiredTombstone,
        {
          taskId: task._id,
          cutoff: args.cutoff,
          todayDateKey,
        },
      );
      scheduled += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(250, internal.tasks.scanExpiredTombstonePage, {
        cursor: page.continueCursor,
        cutoff: args.cutoff,
        todayDateKey,
      });
    }
    return { scanned: page.page.length, scheduled, done: page.isDone };
  },
});

export const purgeExpiredTombstone = internalMutation({
  args: {
    taskId: v.id("tasks"),
    cutoff: v.number(),
    todayDateKey: v.string(),
  },
  returns: v.object({
    purged: v.boolean(),
    cleanupScheduled: v.boolean(),
    childRowsDeleted: v.number(),
  }),
  handler: async (ctx, args) => {
    const todayDateKey = assertDateKey(args.todayDateKey);
    const task = await ctx.db.get(args.taskId);
    if (
      task === null ||
      !task.isDeleted ||
      task.deletedAt === undefined ||
      task.deletedAt >= args.cutoff ||
      shouldRetainFutureMaterializedRecurrence(task, todayDateKey)
    ) {
      return { purged: false, cleanupScheduled: false, childRowsDeleted: 0 };
    }

    await invalidatePendingTaskReminderDeliveries(ctx, task._id);

    if (
      task.recurrenceRuleId !== undefined &&
      !isMaterializedRecurrenceClientTaskId(task.clientTaskId)
    ) {
      const recurrenceRule = await ctx.db.get(task.recurrenceRuleId);
      if (
        recurrenceRule !== null &&
        recurrenceRule.userId === task.userId
      ) {
        if (recurrenceRule.cleanupRequestedAt === undefined) {
          const now = Date.now();
          await ctx.db.patch(recurrenceRule._id, { cleanupRequestedAt: now });
          await ctx.scheduler.runAfter(
            0,
            internal.backup.detachRecurrenceSeriesBatch,
            {
              userId: task.userId,
              recurrenceRuleId: recurrenceRule._id,
              detachedCount: 0,
            },
          );
          await insertAuditEvent(ctx, {
            userId: task.userId,
            kind: "task.tombstone_recurrence_cleanup_scheduled",
            entityId: task._id,
            summary: "Abgelaufene Serienwurzel wird vor dem Hard-Purge entkoppelt",
            createdAt: now,
          });
        }
        return { purged: false, cleanupScheduled: true, childRowsDeleted: 0 };
      }
    }

    const [receipts, reminders, link] = await Promise.all([
      ctx.db
        .query("mutationReceipts")
        .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
        .take(TOMBSTONE_CHILD_BATCH_SIZE),
      ctx.db
        .query("reminders")
        .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
        .take(TOMBSTONE_CHILD_BATCH_SIZE),
      ctx.db
        .query("taskUntisLinks")
        .withIndex("by_user_id_and_task_id", (q) =>
          q.eq("userId", task.userId).eq("taskId", task._id),
        )
        .unique(),
    ]);
    for (const receipt of receipts) await ctx.db.delete(receipt._id);
    for (const reminder of reminders) await ctx.db.delete(reminder._id);
    if (link !== null) await ctx.db.delete(link._id);
    const childRowsDeleted = receipts.length + reminders.length + Number(link !== null);
    if (
      receipts.length === TOMBSTONE_CHILD_BATCH_SIZE ||
      reminders.length === TOMBSTONE_CHILD_BATCH_SIZE
    ) {
      await ctx.scheduler.runAfter(0, internal.tasks.purgeExpiredTombstone, args);
      return { purged: false, cleanupScheduled: false, childRowsDeleted };
    }

    const changeWindow = await ctx.db
      .query("taskChangeWindows")
      .withIndex("by_user_id", (q) => q.eq("userId", task.userId))
      .unique();
    if (changeWindow === null) {
      await ctx.db.insert("taskChangeWindows", {
        userId: task.userId,
        minimumAvailableSequence: task.changeSequence,
        updatedAt: Date.now(),
      });
    } else if (task.changeSequence > changeWindow.minimumAvailableSequence) {
      await ctx.db.patch(changeWindow._id, {
        minimumAvailableSequence: task.changeSequence,
        updatedAt: Date.now(),
      });
    }
    await ctx.db.delete(task._id);
    await insertAuditEvent(ctx, {
      userId: task.userId,
      kind: "task.tombstone_purged",
      entityId: task._id,
      summary: "Tombstone nach Ablauf der 30-tägigen Frist endgültig entfernt",
      createdAt: Date.now(),
    });
    return { purged: true, cleanupScheduled: false, childRowsDeleted };
  },
});
