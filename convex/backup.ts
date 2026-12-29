import { getAuthSessionId } from "@convex-dev/auth/server";
import { ConvexError, v, type Infer } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import {
  groupRecurrenceSeriesForRestore,
  isMaterializedRecurrenceTaskId,
  missingOnlyRecurrenceSeriesPlan,
  restoreReceiptOperation,
  restorePayloadKey,
  shouldRemoveRecurrenceSeries,
} from "./backupPolicy";
import {
  allocateTaskSequence,
  assertDateKey,
  assertMinute,
  assertNonEmptyString,
  assertPositiveMinutes,
  assertTimeZone,
  enforceRateLimit,
  ensureUserWorkQueue,
  findMutationReceipt,
  insertAuditEvent,
  insertMutationReceipt,
  invalidatePendingTaskReminderDeliveries,
  isLocalDemoDeployment,
  MAX_TOTAL_TASKS_PER_USER,
  normalizeTaskSchedule,
  remainingTaskCapacity,
  requireUserByKey,
} from "./shared";
import {
  MAX_ACTIVE_DAY_TEMPLATES,
  MAX_DAY_TEMPLATE_ITEMS,
  MAX_TOTAL_DAY_TEMPLATE_ITEMS,
  MAX_TOTAL_DAY_TEMPLATES,
} from "./templatePolicy";
import { taskPriorityValidator, taskStatusValidator } from "./validators";

const MAX_BACKUP_TASKS = MAX_TOTAL_TASKS_PER_USER;
const MAX_REMINDERS_PER_TASK = 8;
const RECURRENCE_DETACH_BATCH_SIZE = 50;

const recurrenceBackupValidator = v.object({
  frequency: v.union(
    v.literal("daily"),
    v.literal("weekly"),
    v.literal("monthly"),
    v.literal("yearly"),
  ),
  interval: v.number(),
  daysOfWeek: v.optional(v.array(v.number())),
  untilAt: v.optional(v.number()),
  timeZone: v.string(),
});

const recurrenceSeriesBackupValidator = v.object({
  seriesKey: v.string(),
  rootClientTaskId: v.string(),
  recurrence: recurrenceBackupValidator,
});

const reminderBackupValidator = v.object({
  triggerAt: v.number(),
  kind: v.union(v.literal("push"), v.literal("local")),
  deliveredAt: v.optional(v.number()),
});

const taskBackupValidator = v.object({
  clientTaskId: v.string(),
  title: v.string(),
  note: v.optional(v.string()),
  dateKey: v.optional(v.string()),
  isInbox: v.boolean(),
  startMinute: v.optional(v.number()),
  endMinute: v.optional(v.number()),
  startAt: v.optional(v.number()),
  endAt: v.optional(v.number()),
  durationMinutes: v.optional(v.number()),
  timeZone: v.string(),
  priority: taskPriorityValidator,
  category: v.optional(v.string()),
  color: v.optional(v.string()),
  status: taskStatusValidator,
  completedAt: v.optional(v.number()),
  isDeleted: v.boolean(),
  deletedAt: v.optional(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
  serverVersion: v.number(),
  recurrence: v.optional(recurrenceBackupValidator),
  recurrenceSeriesKey: v.optional(v.string()),
  reminders: v.array(reminderBackupValidator),
  linkedPeriodExternalId: v.optional(v.string()),
});

const templateItemBackupValidator = v.object({
  title: v.string(),
  note: v.optional(v.string()),
  startMinute: v.optional(v.number()),
  endMinute: v.optional(v.number()),
  durationMinutes: v.optional(v.number()),
  priority: taskPriorityValidator,
  category: v.optional(v.string()),
  color: v.optional(v.string()),
  reminderMinutesBefore: v.optional(v.number()),
  sortOrder: v.number(),
  createdAt: v.number(),
});

const templateBackupValidator = v.object({
  templateKey: v.string(),
  name: v.string(),
  isArchived: v.boolean(),
  createdAt: v.number(),
  updatedAt: v.number(),
  items: v.array(templateItemBackupValidator),
});

const snapshotValidator = v.object({
  format: v.literal("tagespilot-backup"),
  formatVersion: v.union(v.literal(1), v.literal(2), v.literal(3)),
  userKey: v.string(),
  timeZone: v.string(),
  createdAt: v.number(),
  tasks: v.array(taskBackupValidator),
  recurrenceSeries: v.optional(v.array(recurrenceSeriesBackupValidator)),
  templates: v.optional(v.array(templateBackupValidator)),
});

const restoreResultValidator = v.object({
  deduplicated: v.boolean(),
  inserted: v.number(),
  updated: v.number(),
  skipped: v.number(),
  remindersRestored: v.number(),
  linksRestored: v.number(),
  recurrenceCleanupScheduled: v.number(),
  templatesInserted: v.number(),
  templatesUpdated: v.number(),
  templatesSkipped: v.number(),
  templateItemsRestored: v.number(),
});

type BackupTask = Infer<typeof taskBackupValidator>;
type RecurrenceBackup = Infer<typeof recurrenceBackupValidator>;
type BackupSnapshot = Infer<typeof snapshotValidator>;

function validateTemplates(snapshot: BackupSnapshot) {
  if (snapshot.templates === undefined) {
    throw new ConvexError("Backup-Version 3 benötigt Tagesvorlagen.");
  }
  if (snapshot.templates.length > MAX_TOTAL_DAY_TEMPLATES) {
    throw new ConvexError("Das Backup enthält zu viele Tagesvorlagen.");
  }
  const keys = new Set<string>();
  let active = 0;
  let totalItems = 0;
  for (const template of snapshot.templates) {
    const key = assertNonEmptyString(template.templateKey, "templateKey", 128);
    if (keys.has(key)) {
      throw new ConvexError("Tagesvorlagen müssen eindeutige Schlüssel besitzen.");
    }
    keys.add(key);
    assertNonEmptyString(template.name, "Vorlagenname", 100);
    if (!template.isArchived) active += 1;
    if (template.items.length > MAX_DAY_TEMPLATE_ITEMS) {
      throw new ConvexError("Eine Tagesvorlage enthält zu viele Einträge.");
    }
    totalItems += template.items.length;
    const sortOrders = new Set<number>();
    for (const item of template.items) {
      assertNonEmptyString(item.title, "Vorlagentitel", 160);
      if (item.note !== undefined) {
        assertNonEmptyString(item.note, "Vorlagennotiz", 1000);
      }
      if (item.startMinute !== undefined) {
        assertMinute(item.startMinute, "startMinute");
      }
      if (item.endMinute !== undefined) assertMinute(item.endMinute, "endMinute");
      if (item.durationMinutes !== undefined) {
        assertPositiveMinutes(item.durationMinutes, "durationMinutes");
      }
      if (item.category !== undefined) {
        assertNonEmptyString(item.category, "Vorlagenkategorie", 80);
      }
      if (item.color !== undefined) {
        assertNonEmptyString(item.color, "Vorlagenfarbe", 32);
      }
      if (
        item.startMinute === undefined &&
        (item.endMinute !== undefined || item.reminderMinutesBefore !== undefined)
      ) {
        throw new ConvexError("Vorlagenende und Erinnerung benötigen eine Startzeit.");
      }
      if (
        item.startMinute !== undefined &&
        item.endMinute !== undefined &&
        item.endMinute <= item.startMinute
      ) {
        throw new ConvexError("Das Vorlagenende muss nach dem Start liegen.");
      }
      if (
        item.reminderMinutesBefore !== undefined &&
        (!Number.isInteger(item.reminderMinutesBefore) ||
          item.reminderMinutesBefore < 0 ||
          item.reminderMinutesBefore > 7 * 24 * 60)
      ) {
        throw new ConvexError("Die Vorlagenerinnerung ist ungültig.");
      }
      if (
        !Number.isInteger(item.sortOrder) ||
        item.sortOrder < 0 ||
        sortOrders.has(item.sortOrder)
      ) {
        throw new ConvexError("Vorlagensortierungen müssen eindeutig sein.");
      }
      sortOrders.add(item.sortOrder);
    }
  }
  if (active > MAX_ACTIVE_DAY_TEMPLATES) {
    throw new ConvexError("Das Backup enthält zu viele aktive Tagesvorlagen.");
  }
  if (totalItems > MAX_TOTAL_DAY_TEMPLATE_ITEMS) {
    throw new ConvexError("Das Backup enthält zu viele Vorlageneinträge.");
  }
}

function validateRecurrence(recurrence: RecurrenceBackup) {
  if (
    !Number.isInteger(recurrence.interval) ||
    recurrence.interval < 1 ||
    recurrence.interval > 365
  ) {
    throw new ConvexError("Das Wiederholungsintervall muss zwischen 1 und 365 liegen.");
  }
  assertTimeZone(recurrence.timeZone);
  if ((recurrence.daysOfWeek?.length ?? 0) > 7) {
    throw new ConvexError(
      "Eine Wiederholung darf höchstens sieben Wochentage enthalten.",
    );
  }
  const days = new Set<number>();
  for (const day of recurrence.daysOfWeek ?? []) {
    if (!Number.isInteger(day) || day < 0 || day > 6 || days.has(day)) {
      throw new ConvexError(
        "Wochentage müssen eindeutig zwischen 0 und 6 liegen.",
      );
    }
    days.add(day);
  }
}

function validateTask(task: BackupTask) {
  assertNonEmptyString(task.clientTaskId, "clientTaskId", 128);
  assertNonEmptyString(task.title, "title", 160);
  if (task.note !== undefined) assertNonEmptyString(task.note, "note", 1000);
  if (task.category !== undefined) {
    assertNonEmptyString(task.category, "category", 80);
  }
  if (task.color !== undefined) assertNonEmptyString(task.color, "color", 32);
  if (task.linkedPeriodExternalId !== undefined) {
    assertNonEmptyString(
      task.linkedPeriodExternalId,
      "linkedPeriodExternalId",
      512,
    );
  }
  if (task.dateKey !== undefined) assertDateKey(task.dateKey);
  if (task.startMinute !== undefined) assertMinute(task.startMinute, "startMinute");
  if (task.endMinute !== undefined) assertMinute(task.endMinute, "endMinute");
  if (task.durationMinutes !== undefined) {
    assertPositiveMinutes(task.durationMinutes, "durationMinutes");
  }
  assertTimeZone(task.timeZone);
  const normalizedSchedule = normalizeTaskSchedule({
    dateKey: task.dateKey,
    startMinute: task.startMinute,
    endMinute: task.endMinute,
    durationMinutes: task.durationMinutes,
    timeZone: task.timeZone,
  });
  if (
    task.isInbox !== normalizedSchedule.isInbox ||
    task.startAt !== normalizedSchedule.startAt ||
    task.endAt !== normalizedSchedule.endAt ||
    task.startMinute !== normalizedSchedule.startMinute ||
    task.endMinute !== normalizedSchedule.endMinute ||
    task.durationMinutes !== normalizedSchedule.durationMinutes
  ) {
    throw new ConvexError("Die Aufgabenplanung im Backup ist inkonsistent.");
  }
  if (task.isDeleted !== (task.deletedAt !== undefined)) {
    throw new ConvexError("Tombstone und Löschzeitpunkt im Backup widersprechen sich.");
  }
  if ((task.status === "completed") !== (task.completedAt !== undefined)) {
    throw new ConvexError("Status und Abschlusszeitpunkt im Backup widersprechen sich.");
  }
  if (!Number.isInteger(task.serverVersion) || task.serverVersion < 1) {
    throw new ConvexError("serverVersion muss eine positive Ganzzahl sein.");
  }
  if (task.reminders.length > MAX_REMINDERS_PER_TASK) {
    throw new ConvexError(
      `Pro Aufgabe sind höchstens ${MAX_REMINDERS_PER_TASK} Erinnerungen erlaubt.`,
    );
  }
  if (task.recurrence !== undefined) validateRecurrence(task.recurrence);
  if (task.recurrence !== undefined) {
    if (
      !Number.isInteger(task.recurrence.interval) ||
      task.recurrence.interval < 1 ||
      task.recurrence.interval > 365
    ) {
      throw new ConvexError("Das Wiederholungsintervall muss zwischen 1 und 365 liegen.");
    }
    assertTimeZone(task.recurrence.timeZone);
    for (const day of task.recurrence.daysOfWeek ?? []) {
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        throw new ConvexError("Wochentage müssen zwischen 0 und 6 liegen.");
      }
    }
  }
}

function validateSnapshotContract(snapshot: BackupSnapshot) {
  if (snapshot.formatVersion === 1) {
    if (
      snapshot.recurrenceSeries !== undefined ||
      snapshot.templates !== undefined ||
      snapshot.tasks.some((task) => task.recurrenceSeriesKey !== undefined)
    ) {
      throw new ConvexError(
        "Backup-Version 1 darf keine Serienreferenzen enthalten.",
      );
    }
    if (
      snapshot.tasks.some(
        (task) =>
          task.recurrence !== undefined &&
          isMaterializedRecurrenceTaskId(task.clientTaskId),
      )
    ) {
      throw new ConvexError(
        "Dieses alte Backup enthält mehrdeutige materialisierte Serien. Bitte mit Version 2 neu exportieren.",
      );
    }
    return;
  }

  if (snapshot.formatVersion === 2 && snapshot.templates !== undefined) {
    throw new ConvexError("Backup-Version 2 darf keine Tagesvorlagen enthalten.");
  }
  if (snapshot.formatVersion === 3) validateTemplates(snapshot);

  if (snapshot.recurrenceSeries === undefined) {
    throw new ConvexError("Backup-Version 2 und 3 benötigen recurrenceSeries.");
  }
  if (snapshot.recurrenceSeries.length > MAX_BACKUP_TASKS) {
    throw new ConvexError("Das Backup enthält zu viele Wiederholungsserien.");
  }
  if (snapshot.tasks.some((task) => task.recurrence !== undefined)) {
    throw new ConvexError(
      "Backup-Version 2 darf Wiederholungen nur als Serien referenzieren.",
    );
  }

  const seriesByKey = new Map<
    string,
    Infer<typeof recurrenceSeriesBackupValidator>
  >();
  const rootClientTaskIds = new Set<string>();
  for (const series of snapshot.recurrenceSeries) {
    const seriesKey = assertNonEmptyString(
      series.seriesKey,
      "recurrenceSeries.seriesKey",
      160,
    );
    const rootClientTaskId = assertNonEmptyString(
      series.rootClientTaskId,
      "recurrenceSeries.rootClientTaskId",
      128,
    );
    validateRecurrence(series.recurrence);
    if (seriesByKey.has(seriesKey) || rootClientTaskIds.has(rootClientTaskId)) {
      throw new ConvexError("Wiederholungsserien müssen eindeutig sein.");
    }
    seriesByKey.set(seriesKey, series);
    rootClientTaskIds.add(rootClientTaskId);
  }

  const memberCountBySeries = new Map<string, number>();
  for (const task of snapshot.tasks) {
    if (task.recurrenceSeriesKey === undefined) continue;
    const seriesKey = assertNonEmptyString(
      task.recurrenceSeriesKey,
      "task.recurrenceSeriesKey",
      160,
    );
    if (!seriesByKey.has(seriesKey)) {
      throw new ConvexError(
        `Aufgabe ${task.clientTaskId} verweist auf eine unbekannte Serie.`,
      );
    }
    memberCountBySeries.set(
      seriesKey,
      (memberCountBySeries.get(seriesKey) ?? 0) + 1,
    );
  }
  for (const series of snapshot.recurrenceSeries) {
    const rootMatches = snapshot.tasks.filter(
      (task) =>
        task.clientTaskId === series.rootClientTaskId &&
        task.recurrenceSeriesKey === series.seriesKey,
    ).length;
    if (
      rootMatches !== 1 ||
      (memberCountBySeries.get(series.seriesKey) ?? 0) < 1
    ) {
      throw new ConvexError(
        `Serie ${series.seriesKey} benötigt genau einen markierten Root.`,
      );
    }
  }
}

async function findRecurrenceRoot(
  db: QueryCtx["db"],
  recurrenceRuleId: Id<"recurrenceRules">,
) {
  const [firstCreatedTasks, firstDatedTasks] = await Promise.all([
    db
      .query("tasks")
      .withIndex("by_recurrence_rule_id", (q) =>
        q.eq("recurrenceRuleId", recurrenceRuleId),
      )
      .order("asc")
      .take(25),
    db
      .query("tasks")
      .withIndex("by_recurrence_rule_id_and_date_key", (q) =>
        q.eq("recurrenceRuleId", recurrenceRuleId),
      )
      .order("asc")
      .take(25),
  ]);
  return [...firstCreatedTasks, ...firstDatedTasks].find(
    (task) => !isMaterializedRecurrenceTaskId(task.clientTaskId),
  );
}

function snapshotDefinition(authenticated: boolean) {
  return {
  args: {
    userKey: v.optional(v.string()),
    userId: v.optional(v.id("users")),
    now: v.number(),
  },
  returns: snapshotValidator,
  handler: async (
    ctx: QueryCtx,
    args: { userKey?: string; userId?: Id<"users">; now: number },
  ) => {
    const user = authenticated
      ? args.userKey === undefined
        ? null
        : await requireUserByKey(ctx, args.userKey)
      : args.userId === undefined
        ? null
        : await ctx.db.get(args.userId);
    if (user === null || user.deletionRequestedAt !== undefined) {
      throw new ConvexError("Das Benutzerkonto ist für ein Backup nicht verfügbar.");
    }
    const taskRows = await ctx.db
      .query("tasks")
      .withIndex("by_user_id_and_change_sequence", (q) => q.eq("userId", user._id))
      .order("asc")
      .take(MAX_BACKUP_TASKS + 1);
    if (taskRows.length > MAX_BACKUP_TASKS) {
      throw new ConvexError(
        `Dieses Demo-Backup ist auf ${MAX_BACKUP_TASKS} Aufgaben begrenzt.`,
      );
    }

    const exportedTaskIds = new Set(taskRows.map((task) => task._id));
    const recurrenceSeriesByRuleId = new Map<
      Id<"recurrenceRules">,
      Infer<typeof recurrenceSeriesBackupValidator>
    >();
    for (const task of taskRows) {
      if (
        task.recurrenceRuleId === undefined ||
        recurrenceSeriesByRuleId.has(task.recurrenceRuleId)
      ) {
        continue;
      }
      const [recurrence, root] = await Promise.all([
        ctx.db.get(task.recurrenceRuleId),
        findRecurrenceRoot(ctx.db, task.recurrenceRuleId),
      ]);
      if (
        recurrence === null ||
        recurrence.userId !== user._id ||
        root === undefined ||
        root.userId !== user._id ||
        !exportedTaskIds.has(root._id) ||
        isMaterializedRecurrenceTaskId(root.clientTaskId)
      ) {
        throw new ConvexError(
          "Eine Wiederholungsserie besitzt keinen gültigen exportierbaren Root.",
        );
      }
      recurrenceSeriesByRuleId.set(task.recurrenceRuleId, {
        seriesKey: `root:${root.clientTaskId}`,
        rootClientTaskId: root.clientTaskId,
        recurrence: {
          frequency: recurrence.frequency,
          interval: recurrence.interval,
          daysOfWeek: recurrence.daysOfWeek,
          untilAt: recurrence.untilAt,
          timeZone: recurrence.timeZone,
        },
      });
    }

    const tasks = await Promise.all(
      taskRows.map(async (task) => {
        const reminderRows = await ctx.db
          .query("reminders")
          .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
          .take(MAX_REMINDERS_PER_TASK + 1);
        if (reminderRows.length > MAX_REMINDERS_PER_TASK) {
          throw new ConvexError(
            `Aufgabe ${task.clientTaskId} hat zu viele Erinnerungen für das Demo-Backup.`,
          );
        }
        const link = await ctx.db
          .query("taskUntisLinks")
          .withIndex("by_user_id_and_task_id", (q) =>
            q.eq("userId", user._id).eq("taskId", task._id),
          )
          .unique();
        const period = link === null ? null : await ctx.db.get(link.untisPeriodId);

        return {
          clientTaskId: task.clientTaskId,
          title: task.title,
          note: task.note,
          dateKey: task.dateKey,
          isInbox: task.isInbox,
          startMinute: task.startMinute,
          endMinute: task.endMinute,
          startAt: task.startAt,
          endAt: task.endAt,
          durationMinutes: task.durationMinutes,
          timeZone: task.timeZone,
          priority: task.priority,
          category: task.category,
          color: task.color,
          status: task.status,
          completedAt: task.completedAt,
          isDeleted: task.isDeleted,
          deletedAt: task.deletedAt,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          serverVersion: task.serverVersion,
          recurrenceSeriesKey:
            task.recurrenceRuleId === undefined
              ? undefined
              : recurrenceSeriesByRuleId.get(task.recurrenceRuleId)?.seriesKey,
          reminders: reminderRows.map((reminder) => ({
            triggerAt: reminder.triggerAt,
            kind: reminder.kind,
            deliveredAt: reminder.deliveredAt,
          })),
          linkedPeriodExternalId: period?.externalId,
        };
      }),
    );

    const templateRows = await ctx.db
      .query("dayTemplates")
      .withIndex("by_user_id", (q) => q.eq("userId", user._id))
      .order("asc")
      .take(MAX_TOTAL_DAY_TEMPLATES + 1);
    if (templateRows.length > MAX_TOTAL_DAY_TEMPLATES) {
      throw new ConvexError("Das Konto enthält zu viele Tagesvorlagen für ein Backup.");
    }
    let totalTemplateItems = 0;
    const templates = await Promise.all(
      templateRows.map(async (template) => {
        const items = await ctx.db
          .query("dayTemplateItems")
          .withIndex("by_template_id_and_sort_order", (q) =>
            q.eq("templateId", template._id),
          )
          .order("asc")
          .take(MAX_DAY_TEMPLATE_ITEMS + 1);
        if (items.length > MAX_DAY_TEMPLATE_ITEMS) {
          throw new ConvexError(
            `Tagesvorlage ${template.name} enthält zu viele Einträge.`,
          );
        }
        totalTemplateItems += items.length;
        return {
          templateKey:
            template.clientTemplateId ?? `backup:${String(template._id)}`,
          name: template.name,
          isArchived: template.isArchived,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
          items: items.map((item) => ({
            title: item.title,
            note: item.note,
            startMinute: item.startMinute,
            endMinute: item.endMinute,
            durationMinutes: item.durationMinutes,
            priority: item.priority,
            category: item.category,
            color: item.color,
            reminderMinutesBefore: item.reminderMinutesBefore,
            sortOrder: item.sortOrder,
            createdAt: item.createdAt,
          })),
        };
      }),
    );
    if (totalTemplateItems > MAX_TOTAL_DAY_TEMPLATE_ITEMS) {
      throw new ConvexError("Das Konto enthält zu viele Vorlageneinträge für ein Backup.");
    }

    return {
      format: "tagespilot-backup" as const,
      formatVersion: 3 as const,
      userKey: user.userKey,
      timeZone: user.timeZone,
      createdAt: args.now,
      tasks,
      recurrenceSeries: [...recurrenceSeriesByRuleId.values()].sort((left, right) =>
        left.seriesKey.localeCompare(right.seriesKey),
      ),
      templates,
    };
  },
  };
}

export const exportSnapshot = query(snapshotDefinition(true));

export const exportSnapshotForDailyBackup = internalQuery(
  snapshotDefinition(false),
);

export const restoreSnapshot = mutation({
  args: {
    userKey: v.string(),
    mutationId: v.string(),
    mode: v.optional(v.union(v.literal("missing_only"), v.literal("overwrite"))),
    confirmation: v.optional(v.literal("BACKUP WIEDERHERSTELLEN")),
    sourceBackupId: v.optional(v.id("dailyBackups")),
    snapshot: snapshotValidator,
  },
  returns: restoreResultValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    if (args.snapshot.userKey !== user.userKey) {
      throw new ConvexError("Das Backup gehört zu einem anderen Benutzer.");
    }
    assertTimeZone(args.snapshot.timeZone);
    if (args.snapshot.tasks.length > MAX_BACKUP_TASKS) {
      throw new ConvexError(
        `Pro Restore sind höchstens ${MAX_BACKUP_TASKS} Aufgaben erlaubt.`,
      );
    }
    const clientTaskIds = new Set<string>();
    for (const task of args.snapshot.tasks) {
      validateTask(task);
      if (clientTaskIds.has(task.clientTaskId)) {
        throw new ConvexError(
          `clientTaskId ${task.clientTaskId} kommt im Backup mehrfach vor.`,
        );
      }
      clientTaskIds.add(task.clientTaskId);
    }
    validateSnapshotContract(args.snapshot);

    const mode = args.mode ?? "missing_only";
    const mutationId = assertNonEmptyString(args.mutationId, "mutationId", 128);
    if (args.sourceBackupId !== undefined) {
      const sourceBackup = await ctx.db.get(args.sourceBackupId);
      if (sourceBackup === null || sourceBackup.userId !== user._id) {
        throw new ConvexError("Quellbackup wurde nicht gefunden.");
      }
    }
    const receiptOperation = restoreReceiptOperation(
      mode,
      args.sourceBackupId === undefined ? undefined : String(args.sourceBackupId),
    );
    const payloadKey = await restorePayloadKey(mode, args.snapshot);
    const receipt = await findMutationReceipt(
      ctx,
      user._id,
      mutationId,
      receiptOperation,
      payloadKey,
    );
    if (receipt !== null) {
      return {
        deduplicated: true,
        inserted: 0,
        updated: 0,
        skipped: args.snapshot.tasks.length,
        remindersRestored: 0,
        linksRestored: 0,
        recurrenceCleanupScheduled: 0,
        templatesInserted: 0,
        templatesUpdated: 0,
        templatesSkipped: args.snapshot.templates?.length ?? 0,
        templateItemsRestored: 0,
      };
    }

    await enforceRateLimit(
      ctx,
      user._id,
      "backup-restore",
      5,
      60 * 60 * 1000,
    );
    if (mode === "overwrite") {
      if (args.confirmation !== "BACKUP WIEDERHERSTELLEN") {
        throw new ConvexError(
          "Overwrite-Restore erfordert die Bestätigung BACKUP WIEDERHERSTELLEN.",
        );
      }
      if (!isLocalDemoDeployment()) {
        const rawSessionId = await getAuthSessionId(ctx);
        const sessionId =
          rawSessionId === null
            ? null
            : ctx.db.normalizeId("authSessions", rawSessionId);
        const session = sessionId === null ? null : await ctx.db.get(sessionId);
        if (
          session === null ||
          session.userId !== user._id ||
          Date.now() - session._creationTime > 10 * 60 * 1000
        ) {
          throw new ConvexError(
            "Overwrite-Restore erfordert eine höchstens zehn Minuten alte Passkey-Anmeldung.",
          );
        }
      }
    }

    const now = Date.now();
    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    let remindersRestored = 0;
    let linksRestored = 0;
    let recurrenceCleanupScheduled = 0;
    let templatesInserted = 0;
    let templatesUpdated = 0;
    let templatesSkipped = 0;
    let templateItemsRestored = 0;
    let earliestReminderTriggerAt: number | undefined;
    const recurrenceRulesToDelete = new Set<Id<"recurrenceRules">>();
    const recurrenceSeriesToRemove = new Set<Id<"recurrenceRules">>();
    const seriesRootTaskIdByRule = new Map<
      Id<"recurrenceRules">,
      Id<"tasks"> | undefined
    >();

    const existingTasksByClientId = new Map<
      string,
      Doc<"tasks"> | null
    >();
    for (const backupTask of args.snapshot.tasks) {
      const existing = await ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_client_task_id", (q) =>
          q
            .eq("userId", user._id)
            .eq("clientTaskId", backupTask.clientTaskId),
        )
        .unique();
      existingTasksByClientId.set(backupTask.clientTaskId, existing);
    }
    let taskCapacity = await remainingTaskCapacity(ctx, user._id);

    const recurrenceRulesBySeriesKey = new Map<
      string,
      Id<"recurrenceRules">
    >();
    const skippedRecurrenceSeriesKeys = new Set<string>();
    const seriesGroups =
      args.snapshot.formatVersion !== 1
        ? groupRecurrenceSeriesForRestore(
            args.snapshot.recurrenceSeries!,
            args.snapshot.tasks,
          )
        : [];
    for (const group of seriesGroups) {
      const shouldRestoreSeries = group.memberClientTaskIds.some((clientTaskId) => {
        const existing = existingTasksByClientId.get(clientTaskId) ?? null;
        return existing === null || mode === "overwrite";
      });
      if (!shouldRestoreSeries) continue;
      let recurrenceRuleId: Id<"recurrenceRules"> | undefined;
      if (mode === "missing_only") {
        const plan = missingOnlyRecurrenceSeriesPlan(
          group.rootClientTaskId,
          group.memberClientTaskIds,
          group.memberClientTaskIds.flatMap((clientTaskId) => {
            const task = existingTasksByClientId.get(clientTaskId) ?? null;
            return task === null
              ? []
              : [
                  {
                    clientTaskId: task.clientTaskId,
                    recurrenceRuleId: task.recurrenceRuleId,
                    isDeleted: task.isDeleted,
                  },
                ];
          }),
        );
        if (plan.kind === "skip") {
          skippedRecurrenceSeriesKeys.add(group.seriesKey);
          continue;
        }
        recurrenceRuleId = plan.recurrenceRuleId;
      } else {
        const existingRoot =
          existingTasksByClientId.get(group.rootClientTaskId) ?? null;
        recurrenceRuleId = existingRoot?.recurrenceRuleId;
        if (recurrenceRuleId === undefined) {
          for (const clientTaskId of group.memberClientTaskIds) {
            const memberRuleId =
              existingTasksByClientId.get(clientTaskId)?.recurrenceRuleId;
            if (memberRuleId !== undefined) {
              recurrenceRuleId = memberRuleId;
              break;
            }
          }
        }
      }
      if (recurrenceRuleId === undefined) {
        recurrenceRuleId = await ctx.db.insert("recurrenceRules", {
          userId: user._id,
          ...group.recurrence,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        const existingRule = await ctx.db.get(recurrenceRuleId);
        if (existingRule === null || existingRule.userId !== user._id) {
          if (mode === "missing_only") {
            skippedRecurrenceSeriesKeys.add(group.seriesKey);
            continue;
          }
          throw new ConvexError(
            `Serie ${group.seriesKey} verweist auf eine ungültige Regel.`,
          );
        }
        if (existingRule.cleanupRequestedAt !== undefined) {
          if (mode === "missing_only") {
            skippedRecurrenceSeriesKeys.add(group.seriesKey);
            continue;
          }
          throw new ConvexError(
            `Serie ${group.seriesKey} wird gerade im Hintergrund bereinigt.`,
          );
        }
        if (mode === "overwrite") {
          await ctx.db.patch(recurrenceRuleId, {
            ...group.recurrence,
            updatedAt: now,
          });
        }
      }
      recurrenceRulesBySeriesKey.set(group.seriesKey, recurrenceRuleId);
    }

    const rootClientTaskIds = new Set(
      seriesGroups.map((group) => group.rootClientTaskId),
    );
    const tasksToRestore =
      args.snapshot.formatVersion !== 1
        ? [...args.snapshot.tasks].sort(
            (left, right) =>
              Number(!rootClientTaskIds.has(left.clientTaskId)) -
              Number(!rootClientTaskIds.has(right.clientTaskId)),
          )
        : args.snapshot.tasks;

    for (const backupTask of tasksToRestore) {
      const existing =
        existingTasksByClientId.get(backupTask.clientTaskId) ?? null;
      if (
        args.snapshot.formatVersion !== 1 &&
        backupTask.recurrenceSeriesKey !== undefined &&
        skippedRecurrenceSeriesKeys.has(backupTask.recurrenceSeriesKey)
      ) {
        skipped += 1;
        continue;
      }
      if (existing !== null && mode === "missing_only") {
        skipped += 1;
        continue;
      }

      const snapshotHasRecurrence =
        args.snapshot.formatVersion === 1
          ? backupTask.recurrence !== undefined
          : backupTask.recurrenceSeriesKey !== undefined;
      let recurrenceRuleId =
        args.snapshot.formatVersion !== 1
          ? backupTask.recurrenceSeriesKey === undefined
            ? undefined
            : recurrenceRulesBySeriesKey.get(backupTask.recurrenceSeriesKey)
          : backupTask.recurrence === undefined && mode === "overwrite"
            ? undefined
            : existing?.recurrenceRuleId;
      if (
        args.snapshot.formatVersion !== 1 &&
        backupTask.recurrenceSeriesKey !== undefined &&
        recurrenceRuleId === undefined
      ) {
        throw new ConvexError(
          `Serie ${backupTask.recurrenceSeriesKey} konnte nicht wiederhergestellt werden.`,
        );
      }
      const replacedRuleId =
        existing?.recurrenceRuleId !== undefined &&
        existing.recurrenceRuleId !== recurrenceRuleId
          ? existing.recurrenceRuleId
          : undefined;
      if (replacedRuleId !== undefined) {
        recurrenceRulesToDelete.add(replacedRuleId);
        if (!seriesRootTaskIdByRule.has(replacedRuleId)) {
          const oldSeriesRoot = await findRecurrenceRoot(
            ctx.db,
            replacedRuleId,
          );
          seriesRootTaskIdByRule.set(
            replacedRuleId,
            oldSeriesRoot?._id,
          );
        }
        if (
          shouldRemoveRecurrenceSeries(
            mode,
            snapshotHasRecurrence,
            existing?._id,
            seriesRootTaskIdByRule.get(replacedRuleId),
          )
        ) {
          recurrenceSeriesToRemove.add(replacedRuleId);
        }
      }
      if (
        args.snapshot.formatVersion === 1 &&
        backupTask.recurrence !== undefined
      ) {
        if (recurrenceRuleId === undefined) {
          recurrenceRuleId = await ctx.db.insert("recurrenceRules", {
            userId: user._id,
            ...backupTask.recurrence,
            createdAt: now,
            updatedAt: now,
          });
        } else {
          await ctx.db.patch(recurrenceRuleId, {
            ...backupTask.recurrence,
            updatedAt: now,
          });
        }
      }

      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      const restoredVersion =
        existing === null
          ? Math.max(1, backupTask.serverVersion)
          : Math.max(existing.serverVersion + 1, backupTask.serverVersion + 1);
      const restoredFields = {
        title: backupTask.title,
        note: backupTask.note,
        dateKey: backupTask.dateKey,
        isInbox: backupTask.isInbox,
        startMinute: backupTask.startMinute,
        endMinute: backupTask.endMinute,
        startAt: backupTask.startAt,
        endAt: backupTask.endAt,
        durationMinutes: backupTask.durationMinutes,
        timeZone: backupTask.timeZone,
        priority: backupTask.priority,
        category: backupTask.category,
        color: backupTask.color,
        status: backupTask.status,
        recurrenceRuleId,
        completedAt: backupTask.completedAt,
        isDeleted: backupTask.isDeleted,
        deletedAt: backupTask.deletedAt,
        updatedAt: now,
        serverVersion: restoredVersion,
        fieldVersions: {
          title: restoredVersion,
          note: restoredVersion,
          priority: restoredVersion,
          category: restoredVersion,
          color: restoredVersion,
          duration: restoredVersion,
          schedule: restoredVersion,
          status: restoredVersion,
          deleted: restoredVersion,
        },
        changeSequence,
      };

      let taskId: Id<"tasks">;
      if (existing === null) {
        if (taskCapacity < 1) {
          throw new ConvexError(
            `Ein Konto kann höchstens ${MAX_TOTAL_TASKS_PER_USER} Aufgaben einschließlich Tombstones speichern.`,
          );
        }
        taskId = await ctx.db.insert("tasks", {
          userId: user._id,
          clientTaskId: backupTask.clientTaskId,
          ...restoredFields,
          createdAt: backupTask.createdAt,
        });
        taskCapacity -= 1;
        inserted += 1;
      } else {
        taskId = existing._id;
        await invalidatePendingTaskReminderDeliveries(ctx, existing._id);
        await ctx.db.patch(existing._id, restoredFields);
        updated += 1;
      }

      const existingReminders = await ctx.db
        .query("reminders")
        .withIndex("by_task_id", (q) => q.eq("taskId", taskId))
        .take(MAX_REMINDERS_PER_TASK + 1);
      if (existingReminders.length > MAX_REMINDERS_PER_TASK) {
        throw new ConvexError("Zu viele vorhandene Erinnerungen für den Restore.");
      }
      for (const reminder of existingReminders) {
        await ctx.db.delete(reminder._id);
      }
      for (const reminder of backupTask.reminders) {
        await ctx.db.insert("reminders", {
          userId: user._id,
          taskId,
          triggerAt: reminder.triggerAt,
          kind: reminder.kind,
          deliveredAt: reminder.deliveredAt,
          createdAt: now,
        });
        if (reminder.deliveredAt === undefined) {
          earliestReminderTriggerAt = Math.min(
            earliestReminderTriggerAt ?? reminder.triggerAt,
            reminder.triggerAt,
          );
        }
        remindersRestored += 1;
      }

      const existingLink = await ctx.db
        .query("taskUntisLinks")
        .withIndex("by_user_id_and_task_id", (q) =>
          q.eq("userId", user._id).eq("taskId", taskId),
        )
        .unique();
      if (backupTask.linkedPeriodExternalId === undefined) {
        if (existingLink !== null) await ctx.db.delete(existingLink._id);
      } else {
        const period = await ctx.db
          .query("untisPeriods")
          .withIndex("by_user_id_and_external_id", (q) =>
            q
              .eq("userId", user._id)
              .eq("externalId", backupTask.linkedPeriodExternalId!),
          )
          .unique();
        if (period !== null) {
          if (existingLink === null) {
            await ctx.db.insert("taskUntisLinks", {
              userId: user._id,
              taskId,
              untisPeriodId: period._id,
              createdAt: now,
            });
          } else {
            await ctx.db.patch(existingLink._id, { untisPeriodId: period._id });
          }
          linksRestored += 1;
        } else if (existingLink !== null && mode === "overwrite") {
          await ctx.db.delete(existingLink._id);
        }
      }
    }

    for (const recurrenceRuleId of recurrenceSeriesToRemove) {
      const recurrenceRule = await ctx.db.get(recurrenceRuleId);
      if (recurrenceRule === null) {
        recurrenceRulesToDelete.delete(recurrenceRuleId);
        continue;
      }
      if (recurrenceRule.userId !== user._id) {
        throw new ConvexError("Wiederholungsserie gehört zu einem anderen Benutzer.");
      }
      const remainingSeriesTask = await ctx.db
        .query("tasks")
        .withIndex("by_recurrence_rule_id", (q) =>
          q.eq("recurrenceRuleId", recurrenceRuleId),
        )
        .first();
      if (remainingSeriesTask === null) {
        await ctx.db.delete(recurrenceRuleId);
        recurrenceRulesToDelete.delete(recurrenceRuleId);
        continue;
      }
      if (remainingSeriesTask.userId !== user._id) {
        throw new ConvexError(
          "Wiederholungsserie enthält eine fremde Aufgabe.",
        );
      }
      await ctx.db.patch(recurrenceRuleId, {
        untilAt: 0,
        cleanupRequestedAt: now,
        cleanupLastScheduledAt: now,
        updatedAt: now,
      });
      await ctx.scheduler.runAfter(
        0,
        internal.backup.detachRecurrenceSeriesBatch,
        {
          userId: user._id,
          recurrenceRuleId,
          detachedCount: 0,
        },
      );
      await insertAuditEvent(ctx, {
        userId: user._id,
        kind: "backup.recurrence_cleanup_scheduled",
        entityId: recurrenceRuleId,
        summary: "Serienbereinigung wurde sicher im Hintergrund gestartet",
        createdAt: now,
      });
      recurrenceCleanupScheduled += 1;
      recurrenceRulesToDelete.delete(recurrenceRuleId);
    }

    for (const recurrenceRuleId of recurrenceRulesToDelete) {
      const remainingTask = await ctx.db
        .query("tasks")
        .withIndex("by_recurrence_rule_id", (q) =>
          q.eq("recurrenceRuleId", recurrenceRuleId),
        )
        .first();
      if (remainingTask !== null) continue;
      const recurrenceRule = await ctx.db.get(recurrenceRuleId);
      if (recurrenceRule?.userId === user._id) {
        await ctx.db.delete(recurrenceRuleId);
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

    if (args.snapshot.formatVersion === 3) {
      const backupTemplates = args.snapshot.templates!;
      const existingTemplates = await ctx.db
        .query("dayTemplates")
        .withIndex("by_user_id", (q) => q.eq("userId", user._id))
        .order("asc")
        .take(MAX_TOTAL_DAY_TEMPLATES + 1);
      if (existingTemplates.length > MAX_TOTAL_DAY_TEMPLATES) {
        throw new ConvexError("Das Konto enthält zu viele Tagesvorlagen.");
      }
      const existingByKey = new Map(
        existingTemplates.map((template) => [
          template.clientTemplateId ?? `backup:${String(template._id)}`,
          template,
        ]),
      );
      const backupKeys = new Set(
        backupTemplates.map((template) => template.templateKey),
      );
      if (mode === "missing_only") {
        const missing = backupTemplates.filter(
          (template) => !existingByKey.has(template.templateKey),
        );
        const activeAfter =
          existingTemplates.filter((template) => !template.isArchived).length +
          missing.filter((template) => !template.isArchived).length;
        if (
          existingTemplates.length + missing.length > MAX_TOTAL_DAY_TEMPLATES ||
          activeAfter > MAX_ACTIVE_DAY_TEMPLATES
        ) {
          throw new ConvexError("Der Vorlagen-Restore überschreitet das Kontolimit.");
        }
        const existingItems = await ctx.db
          .query("dayTemplateItems")
          .withIndex("by_user_id", (q) => q.eq("userId", user._id))
          .take(MAX_TOTAL_DAY_TEMPLATE_ITEMS + 1);
        const addedItems = missing.reduce(
          (count, template) => count + template.items.length,
          0,
        );
        if (
          existingItems.length > MAX_TOTAL_DAY_TEMPLATE_ITEMS ||
          existingItems.length + addedItems > MAX_TOTAL_DAY_TEMPLATE_ITEMS
        ) {
          throw new ConvexError(
            "Der Vorlagen-Restore überschreitet das Eintragslimit.",
          );
        }
      }

      if (mode === "overwrite") {
        for (const existing of existingTemplates) {
          const key =
            existing.clientTemplateId ?? `backup:${String(existing._id)}`;
          if (backupKeys.has(key)) continue;
          const items = await ctx.db
            .query("dayTemplateItems")
            .withIndex("by_template_id_and_sort_order", (q) =>
              q.eq("templateId", existing._id),
            )
            .take(MAX_DAY_TEMPLATE_ITEMS + 1);
          if (items.length > MAX_DAY_TEMPLATE_ITEMS) {
            throw new ConvexError("Eine vorhandene Tagesvorlage ist zu groß.");
          }
          for (const item of items) await ctx.db.delete(item._id);
          await ctx.db.delete(existing._id);
        }
      }

      for (const template of backupTemplates) {
        const existing = existingByKey.get(template.templateKey);
        if (existing !== undefined && mode === "missing_only") {
          templatesSkipped += 1;
          continue;
        }
        let templateId: Id<"dayTemplates">;
        if (existing === undefined) {
          templateId = await ctx.db.insert("dayTemplates", {
            userId: user._id,
            clientTemplateId: template.templateKey,
            name: template.name,
            isArchived: template.isArchived,
            createdAt: template.createdAt,
            updatedAt: template.updatedAt,
          });
          templatesInserted += 1;
        } else {
          templateId = existing._id;
          await ctx.db.patch(existing._id, {
            clientTemplateId: template.templateKey,
            name: template.name,
            isArchived: template.isArchived,
            createdAt: template.createdAt,
            updatedAt: template.updatedAt,
          });
          templatesUpdated += 1;
          const oldItems = await ctx.db
            .query("dayTemplateItems")
            .withIndex("by_template_id_and_sort_order", (q) =>
              q.eq("templateId", existing._id),
            )
            .take(MAX_DAY_TEMPLATE_ITEMS + 1);
          if (oldItems.length > MAX_DAY_TEMPLATE_ITEMS) {
            throw new ConvexError("Eine vorhandene Tagesvorlage ist zu groß.");
          }
          for (const item of oldItems) await ctx.db.delete(item._id);
        }
        for (const item of template.items) {
          await ctx.db.insert("dayTemplateItems", {
            userId: user._id,
            templateId,
            ...item,
          });
          templateItemsRestored += 1;
        }
      }
    }

    await insertMutationReceipt(ctx, {
      userId: user._id,
      mutationId,
      operation: receiptOperation,
      payloadKey,
      createdAt: now,
    });
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "backup.restored",
      summary: `${inserted} Aufgaben eingefügt, ${updated} überschrieben, ${skipped} übersprungen; ${templatesInserted} Vorlagen eingefügt, ${templatesUpdated} überschrieben, ${templatesSkipped} übersprungen${recurrenceCleanupScheduled > 0 ? `; ${recurrenceCleanupScheduled} Serienbereinigung(en) laufen im Hintergrund` : ""}`,
      createdAt: now,
    });

    return {
      deduplicated: false,
      inserted,
      updated,
      skipped,
      remindersRestored,
      linksRestored,
      recurrenceCleanupScheduled,
      templatesInserted,
      templatesUpdated,
      templatesSkipped,
      templateItemsRestored,
    };
  },
});

export const detachRecurrenceSeriesBatch = internalMutation({
  args: {
    userId: v.id("users"),
    recurrenceRuleId: v.id("recurrenceRules"),
    detachedCount: v.number(),
  },
  returns: v.object({ detached: v.number(), complete: v.boolean() }),
  handler: async (ctx, args) => {
    if (!Number.isSafeInteger(args.detachedCount) || args.detachedCount < 0) {
      throw new ConvexError("Ungültiger Serienbereinigungszähler.");
    }
    const [user, recurrenceRule] = await Promise.all([
      ctx.db.get(args.userId),
      ctx.db.get(args.recurrenceRuleId),
    ]);
    if (
      user === null ||
      user.deletionRequestedAt !== undefined ||
      recurrenceRule === null
    ) {
      return { detached: 0, complete: true };
    }
    if (
      recurrenceRule.userId !== user._id ||
      recurrenceRule.cleanupRequestedAt === undefined
    ) {
      throw new ConvexError("Serienbereinigung ist nicht mehr gültig.");
    }

    const rows = await ctx.db
      .query("tasks")
      .withIndex("by_recurrence_rule_id", (q) =>
        q.eq("recurrenceRuleId", recurrenceRule._id),
      )
      .take(RECURRENCE_DETACH_BATCH_SIZE);
    const now = Date.now();
    for (const task of rows) {
      if (task.userId !== user._id) {
        throw new ConvexError(
          "Wiederholungsserie enthält eine fremde Aufgabe.",
        );
      }
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      const nextVersion = task.serverVersion + 1;
      await ctx.db.patch(task._id, {
        recurrenceRuleId: undefined,
        updatedAt: now,
        serverVersion: nextVersion,
        fieldVersions:
          task.fieldVersions === undefined
            ? undefined
            : { ...task.fieldVersions, schedule: nextVersion },
        changeSequence,
      });
    }

    const detachedCount = args.detachedCount + rows.length;
    const remaining = await ctx.db
      .query("tasks")
      .withIndex("by_recurrence_rule_id", (q) =>
        q.eq("recurrenceRuleId", recurrenceRule._id),
      )
      .first();
    if (remaining !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.backup.detachRecurrenceSeriesBatch,
        {
          userId: user._id,
          recurrenceRuleId: recurrenceRule._id,
          detachedCount,
        },
      );
      return { detached: rows.length, complete: false };
    }

    await ctx.db.delete(recurrenceRule._id);
    await insertAuditEvent(ctx, {
      userId: user._id,
      kind: "backup.recurrence_cleanup_completed",
      entityId: recurrenceRule._id,
      summary: `${detachedCount} Serienaufgabe(n) im Hintergrund bereinigt`,
      createdAt: now,
    });
    return { detached: rows.length, complete: true };
  },
});
