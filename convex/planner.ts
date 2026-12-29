import { ConvexError, v } from "convex/values";

import { mutation, query } from "./_generated/server";
import { buildMockPeriods } from "./mockUntis";
import { addDateKeyDays } from "./recurrenceLogic";
import { externalIdBelongsToUntisSource } from "./untisAdapter";
import {
  listUntisPeriodsForSourceDate,
  MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
} from "./untisStorage";
import {
  DEFAULT_STALE_AFTER_MS,
  DEFAULT_TIME_ZONE,
  DEMO_USER_KEY,
  MAX_DAY_PERIODS,
  MAX_DAY_TASKS,
  MAX_INBOX_TASKS,
  MAX_TOTAL_TASKS_PER_USER,
  MOCK_SOURCE,
  UNTIS_PLATFORM_SOURCE,
  allocateTaskSequence,
  assertDateKey,
  assertNonEmptyString,
  berlinDateKey,
  enforceRateLimit,
  findUserByKey,
  insertAuditEvent,
  localMinuteToUtc,
  remainingTaskCapacity,
  toSyncStatusOutput,
  toTaskOutput,
  toUntisPeriodOutput,
} from "./shared";
import {
  syncStatusOutputValidator,
  taskOutputValidator,
  untisPeriodOutputValidator,
} from "./validators";

const dayUserValidator = v.object({
  _id: v.id("users"),
  userKey: v.string(),
  displayName: v.string(),
  timeZone: v.string(),
  taskSequence: v.number(),
});

export const getDay = query({
  args: {
    userKey: v.string(),
    dateKey: v.string(),
    now: v.optional(v.number()),
  },
  returns: v.object({
    dateKey: v.string(),
    user: v.union(dayUserValidator, v.null()),
    tasks: v.array(taskOutputValidator),
    inboxTasks: v.array(taskOutputValidator),
    carryoverTasks: v.array(taskOutputValidator),
    periods: v.array(untisPeriodOutputValidator),
    sync: syncStatusOutputValidator,
    truncated: v.object({
      tasks: v.boolean(),
      inboxTasks: v.boolean(),
      carryoverTasks: v.boolean(),
      periods: v.boolean(),
    }),
  }),
  handler: async (ctx, args) => {
    const dateKey = assertDateKey(args.dateKey);
    // Query results must depend only on database state and arguments. Native
    // clients may omit `now`; in that compatibility case we intentionally do
    // not mark an otherwise healthy cursor as stale.
    const now = args.now ?? 0;
    const user = await findUserByKey(ctx, args.userKey);
    if (user === null) {
      return {
        dateKey,
        user: null,
        tasks: [],
        inboxTasks: [],
        carryoverTasks: [],
        periods: [],
        sync: toSyncStatusOutput(null, now),
        truncated: {
          tasks: false,
          inboxTasks: false,
          carryoverTasks: false,
          periods: false,
        },
      };
    }

    const previousDateKey = addDateKeyDays(dateKey, -1);
    const officialConnection = await ctx.db
      .query("untisConnections")
      .withIndex("by_user_id_and_provider", (q) =>
        q.eq("userId", user._id).eq("provider", UNTIS_PLATFORM_SOURCE),
      )
      .unique();
    const syncSource =
      officialConnection === null ? MOCK_SOURCE : UNTIS_PLATFORM_SOURCE;
    const [taskRows, inboxRows, carryoverRows, periodPage, syncCursor] =
      await Promise.all([
      ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_date_key_and_is_deleted", (q) =>
          q.eq("userId", user._id).eq("dateKey", dateKey).eq("isDeleted", false),
        )
        .take(MAX_DAY_TASKS + 1),
      ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_is_inbox_and_is_deleted", (q) =>
          q.eq("userId", user._id).eq("isInbox", true).eq("isDeleted", false),
        )
        .take(MAX_INBOX_TASKS + 1),
      ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_date_key_and_is_deleted", (q) =>
          q
            .eq("userId", user._id)
            .eq("dateKey", previousDateKey)
            .eq("isDeleted", false),
        )
        .take(MAX_DAY_TASKS + 1),
      listUntisPeriodsForSourceDate(
        ctx,
        user._id,
        syncSource,
        dateKey,
        MAX_STORED_UNTIS_PERIODS_PER_SOURCE_DAY,
      ),
      ctx.db
        .query("syncCursors")
        .withIndex("by_user_id_and_source", (q) =>
          q.eq("userId", user._id).eq("source", syncSource),
        )
        .unique(),
      ]);
    const periodRows = periodPage.rows;

    const orderedTaskRows = taskRows
      .slice(0, MAX_DAY_TASKS)
      .sort(
        (left, right) =>
          (left.startMinute ?? Number.MAX_SAFE_INTEGER) -
            (right.startMinute ?? Number.MAX_SAFE_INTEGER) ||
          left.createdAt - right.createdAt,
      );
    const orderedInboxRows = inboxRows
      .slice(0, MAX_INBOX_TASKS)
      .sort((left, right) => right.updatedAt - left.updatedAt);
    const eligibleCarryoverRows = carryoverRows
      .filter((task) => task.status === "open" || task.status === "in_progress")
      .sort(
        (left, right) =>
          (left.startMinute ?? Number.MAX_SAFE_INTEGER) -
            (right.startMinute ?? Number.MAX_SAFE_INTEGER) ||
          left.createdAt - right.createdAt,
      );
    const orderedCarryoverRows = eligibleCarryoverRows.slice(0, 20);
    const mapTaskWithLink = async (task: (typeof taskRows)[number]) => {
      const [link, recurrence, reminders] = await Promise.all([
        ctx.db
          .query("taskUntisLinks")
          .withIndex("by_user_id_and_task_id", (q) =>
            q.eq("userId", user._id).eq("taskId", task._id),
          )
          .first(),
        task.recurrenceRuleId === undefined
          ? Promise.resolve(null)
          : ctx.db.get(task.recurrenceRuleId),
        ctx.db
          .query("reminders")
          .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
          .take(1),
      ]);
      const linkedPeriod = link === null ? null : await ctx.db.get(link.untisPeriodId);
      return toTaskOutput(task, {
        linkedPeriodExternalId:
          linkedPeriod !== null &&
          linkedPeriod.userId === user._id &&
          externalIdBelongsToUntisSource(
            linkedPeriod.externalId,
            syncSource,
          )
            ? linkedPeriod.externalId
            : undefined,
        recurrence:
          recurrence !== null && recurrence.userId === user._id
            ? {
                frequency: recurrence.frequency,
                interval: recurrence.interval,
                daysOfWeek: recurrence.daysOfWeek,
                untilAt: recurrence.untilAt,
                timeZone: recurrence.timeZone,
              }
            : undefined,
        reminderMinutesBefore:
          task.startAt !== undefined && reminders[0]?.userId === user._id
            ? Math.max(0, Math.round((task.startAt - reminders[0].triggerAt) / 60_000))
            : undefined,
      });
    };
    const [tasks, inboxTasks, carryoverTasks] = await Promise.all([
      Promise.all(orderedTaskRows.map(mapTaskWithLink)),
      Promise.all(orderedInboxRows.map(mapTaskWithLink)),
      Promise.all(orderedCarryoverRows.map(mapTaskWithLink)),
    ]);
    const periods = periodRows
      .sort(
        (left, right) =>
          Number(left.kind === "deleted") - Number(right.kind === "deleted") ||
          left.startMinute - right.startMinute ||
          right.sourceUpdatedAt - left.sourceUpdatedAt,
      )
      .slice(0, MAX_DAY_PERIODS)
      .map(toUntisPeriodOutput);

    return {
      dateKey,
      user: {
        _id: user._id,
        userKey: user.userKey,
        displayName: user.displayName,
        timeZone: user.timeZone,
        taskSequence: user.taskSequence,
      },
      tasks,
      inboxTasks,
      carryoverTasks,
      periods,
      sync: toSyncStatusOutput(syncCursor, now, syncSource),
      truncated: {
        tasks: taskRows.length > MAX_DAY_TASKS,
        inboxTasks: inboxRows.length > MAX_INBOX_TASKS,
        carryoverTasks: eligibleCarryoverRows.length > 20,
        periods: periodPage.overflow || periodRows.length > MAX_DAY_PERIODS,
      },
    };
  },
});

export const ensureDemoData = mutation({
  args: {
    userKey: v.optional(v.string()),
    dateKey: v.optional(v.string()),
  },
  returns: v.object({
    userId: v.id("users"),
    userKey: v.string(),
    dateKey: v.string(),
    created: v.object({
      user: v.boolean(),
      tasks: v.number(),
      periods: v.number(),
      connection: v.boolean(),
      syncCursor: v.boolean(),
    }),
    totalsForDay: v.object({
      tasks: v.number(),
      periods: v.number(),
    }),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const userKey = assertNonEmptyString(
      args.userKey ?? DEMO_USER_KEY,
      "userKey",
      128,
    );
    const dateKey = assertDateKey(args.dateKey ?? berlinDateKey(now));
    const todayDateKey = berlinDateKey(now);
    if (
      dateKey < addDateKeyDays(todayDateKey, -31) ||
      dateKey > addDateKeyDays(todayDateKey, 90)
    ) {
      throw new ConvexError(
        "Mock-Daten können nur für 31 vergangene und 90 kommende Tage erzeugt werden.",
      );
    }
    let user = await findUserByKey(ctx, userKey);
    let createdUser = false;
    if (user === null) {
      const userId = await ctx.db.insert("users", {
        userKey,
        displayName: "Alex",
        timeZone: DEFAULT_TIME_ZONE,
        taskSequence: 0,
        createdAt: now,
        updatedAt: now,
      });
      user = (await ctx.db.get(userId))!;
      createdUser = true;
    }
    await enforceRateLimit(ctx, user._id, "demo-seeding", 60, 60 * 60_000, now);

    let createdConnection = false;
    const connection = await ctx.db
      .query("untisConnections")
      .withIndex("by_user_id_and_provider", (q) =>
        q.eq("userId", user._id).eq("provider", MOCK_SOURCE),
      )
      .unique();
    if (connection === null) {
      await ctx.db.insert("untisConnections", {
        userId: user._id,
        provider: MOCK_SOURCE,
        schoolHost: "school.example.org",
        status: "mock",
        lastSuccessfulSyncAt: now,
        createdAt: now,
        updatedAt: now,
      });
      createdConnection = true;
    }

    let createdSyncCursor = false;
    const syncCursor = await ctx.db
      .query("syncCursors")
      .withIndex("by_user_id_and_source", (q) =>
        q.eq("userId", user._id).eq("source", MOCK_SOURCE),
      )
      .unique();
    if (syncCursor === null) {
      await ctx.db.insert("syncCursors", {
        userId: user._id,
        source: MOCK_SOURCE,
        cursor: "0",
        status: "success",
        lastAttemptAt: now,
        lastSuccessAt: now,
        staleAfterMs: DEFAULT_STALE_AFTER_MS,
        updatedAt: now,
      });
      createdSyncCursor = true;
    }

    let createdPeriods = 0;
    const periodIds = new Map<string, string>();
    for (const template of buildMockPeriods(dateKey, now, "0")) {
      const existing = await ctx.db
        .query("untisPeriods")
        .withIndex("by_user_id_and_external_id", (q) =>
          q.eq("userId", user._id).eq("externalId", template.externalId),
        )
        .unique();
      if (existing === null) {
        const periodId = await ctx.db.insert("untisPeriods", {
          userId: user._id,
          source: MOCK_SOURCE,
          ...template,
          observedAt: template.sourceUpdatedAt,
        });
        periodIds.set(template.externalId, periodId);
        createdPeriods += 1;
      } else {
        if (existing.source === undefined || existing.observedAt === undefined) {
          await ctx.db.patch(existing._id, {
            source: MOCK_SOURCE,
            observedAt: existing.observedAt ?? existing.sourceUpdatedAt,
          });
        }
        periodIds.set(template.externalId, existing._id);
      }
    }

    const taskTemplates = [
      {
        suffix: "sports-bag",
        title: "Sportzeug packen",
        note: "Für den Sportunterricht morgen",
        startMinute: 13 * 60,
        endMinute: 13 * 60 + 15,
        priority: "medium" as const,
        category: "Persönlich",
        color: "#4C9A77",
        status: "open" as const,
      },
      {
        suffix: "math-homework",
        title: "Hausaufgaben Mathe",
        note: "Aufgaben 4 bis 8 im Arbeitsheft",
        startMinute: 15 * 60 + 30,
        endMinute: 16 * 60 + 15,
        priority: "high" as const,
        category: "Schule",
        color: "#5B7CFA",
        status: "open" as const,
      },
      {
        suffix: "library-book",
        title: "Bibliotheksbuch zurückgeben",
        note: "Ohne feste Uhrzeit",
        priority: "medium" as const,
        category: "Erledigungen",
        color: "#D99045",
        status: "open" as const,
      },
      {
        suffix: "presentation-notes",
        title: "Referat-Notizen fertigstellen",
        note: "Bleibt trotz ausgefallener Deutschstunde erhalten",
        startMinute: 17 * 60,
        endMinute: 17 * 60 + 45,
        priority: "high" as const,
        category: "Schule",
        color: "#8B6FD8",
        status: "in_progress" as const,
      },
    ];

    let createdTasks = 0;
    let taskCapacity = await remainingTaskCapacity(ctx, user._id);
    let linkedTaskId: string | undefined;
    for (const template of taskTemplates) {
      const clientTaskId = `seed:${dateKey}:${template.suffix}`;
      const existing = await ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_client_task_id", (q) =>
          q.eq("userId", user._id).eq("clientTaskId", clientTaskId),
        )
        .unique();
      if (existing !== null) {
        if (template.suffix === "presentation-notes") linkedTaskId = existing._id;
        continue;
      }
      if (taskCapacity < 1) {
        throw new ConvexError(
          `Ein Konto kann höchstens ${MAX_TOTAL_TASKS_PER_USER} Aufgaben einschließlich Tombstones speichern.`,
        );
      }
      taskCapacity -= 1;
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      const startAt =
        template.startMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, template.startMinute, user.timeZone);
      const endAt =
        template.endMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, template.endMinute, user.timeZone);
      const taskId = await ctx.db.insert("tasks", {
        userId: user._id,
        clientTaskId,
        title: template.title,
        note: template.note,
        dateKey,
        isInbox: false,
        startMinute: template.startMinute,
        endMinute: template.endMinute,
        startAt,
        endAt,
        durationMinutes:
          template.startMinute === undefined || template.endMinute === undefined
            ? undefined
            : template.endMinute - template.startMinute,
        timeZone: user.timeZone,
        priority: template.priority,
        category: template.category,
        color: template.color,
        status: template.status,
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
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
        serverVersion: 1,
        changeSequence,
      });
      if (template.suffix === "presentation-notes") linkedTaskId = taskId;
      createdTasks += 1;
    }

    const inboxClientTaskId = "seed:inbox:project-week";
    const inboxTask = await ctx.db
      .query("tasks")
      .withIndex("by_user_id_and_client_task_id", (q) =>
        q.eq("userId", user._id).eq("clientTaskId", inboxClientTaskId),
      )
      .unique();
    if (inboxTask === null) {
      if (taskCapacity < 1) {
        throw new ConvexError(
          `Ein Konto kann höchstens ${MAX_TOTAL_TASKS_PER_USER} Aufgaben einschließlich Tombstones speichern.`,
        );
      }
      taskCapacity -= 1;
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      await ctx.db.insert("tasks", {
        userId: user._id,
        clientTaskId: inboxClientTaskId,
        title: "Idee für die Projektwoche festhalten",
        note: "Noch keinem Tag zugeordnet",
        isInbox: true,
        timeZone: user.timeZone,
        priority: "low",
        category: "Inbox",
        color: "#6F7D8C",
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
        isDeleted: false,
        createdAt: now,
        updatedAt: now,
        serverVersion: 1,
        changeSequence,
      });
      createdTasks += 1;
    }

    const cancelledPeriodId = periodIds.get(`mock:${dateKey}:02`);
    if (linkedTaskId !== undefined && cancelledPeriodId !== undefined) {
      const taskId = ctx.db.normalizeId("tasks", linkedTaskId);
      const untisPeriodId = ctx.db.normalizeId("untisPeriods", cancelledPeriodId);
      if (taskId !== null && untisPeriodId !== null) {
        const existingLink = await ctx.db
          .query("taskUntisLinks")
          .withIndex("by_user_id_and_task_id", (q) =>
            q.eq("userId", user._id).eq("taskId", taskId),
          )
          .unique();
        if (existingLink === null) {
          await ctx.db.insert("taskUntisLinks", {
            userId: user._id,
            taskId,
            untisPeriodId,
            createdAt: now,
          });
        }
      }
    }

    if (
      createdUser ||
      createdTasks > 0 ||
      createdPeriods > 0 ||
      createdConnection ||
      createdSyncCursor
    ) {
      await insertAuditEvent(ctx, {
        userId: user._id,
        kind: "demo.seeded",
        summary: `Demo-Daten für ${dateKey} sichergestellt`,
        createdAt: now,
      });
    }

    const [taskCountRows, periodCountRows] = await Promise.all([
      ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_date_key_and_is_deleted", (q) =>
          q.eq("userId", user._id).eq("dateKey", dateKey).eq("isDeleted", false),
        )
        .take(MAX_DAY_TASKS + 1),
      ctx.db
        .query("untisPeriods")
        .withIndex("by_user_id_and_date_key", (q) =>
          q.eq("userId", user._id).eq("dateKey", dateKey),
        )
        .take(MAX_DAY_PERIODS + 1),
    ]);

    return {
      userId: user._id,
      userKey,
      dateKey,
      created: {
        user: createdUser,
        tasks: createdTasks,
        periods: createdPeriods,
        connection: createdConnection,
        syncCursor: createdSyncCursor,
      },
      totalsForDay: {
        tasks: taskCountRows.length,
        periods: periodCountRows.length,
      },
    };
  },
});
