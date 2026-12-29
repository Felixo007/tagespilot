import { ConvexError, v } from "convex/values";

import { mutation, query } from "./_generated/server";
import {
  allocateTaskSequence,
  assertDateKey,
  assertNonEmptyString,
  enforceRateLimit,
  ensureUserWorkQueue,
  insertAuditEvent,
  localMinuteToUtc,
  MAX_TOTAL_TASKS_PER_USER,
  remainingTaskCapacity,
  requireUserByKey,
} from "./shared";
import {
  canCreateDayTemplate,
  MAX_ACTIVE_DAY_TEMPLATES,
  MAX_DAY_TEMPLATE_ITEMS,
  MAX_TOTAL_DAY_TEMPLATE_ITEMS,
  MAX_TOTAL_DAY_TEMPLATES,
} from "./templatePolicy";

const templateItemValidator = v.object({
  _id: v.id("dayTemplateItems"),
  title: v.string(),
  note: v.optional(v.string()),
  startMinute: v.optional(v.number()),
  endMinute: v.optional(v.number()),
  durationMinutes: v.optional(v.number()),
  priority: v.union(v.literal("low"), v.literal("medium"), v.literal("high")),
  category: v.optional(v.string()),
  color: v.optional(v.string()),
  reminderMinutesBefore: v.optional(v.number()),
  sortOrder: v.number(),
});

const templateValidator = v.object({
  _id: v.id("dayTemplates"),
  name: v.string(),
  isArchived: v.boolean(),
  createdAt: v.number(),
  updatedAt: v.number(),
  items: v.array(templateItemValidator),
});

function toItem(row: {
  _id: import("./_generated/dataModel").Id<"dayTemplateItems">;
  title: string;
  note?: string;
  startMinute?: number;
  endMinute?: number;
  durationMinutes?: number;
  priority: "low" | "medium" | "high";
  category?: string;
  color?: string;
  reminderMinutesBefore?: number;
  sortOrder: number;
}) {
  return {
    _id: row._id,
    title: row.title,
    note: row.note,
    startMinute: row.startMinute,
    endMinute: row.endMinute,
    durationMinutes: row.durationMinutes,
    priority: row.priority,
    category: row.category,
    color: row.color,
    reminderMinutesBefore: row.reminderMinutesBefore,
    sortOrder: row.sortOrder,
  };
}

export const list = query({
  args: { userKey: v.string() },
  returns: v.array(templateValidator),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const templates = await ctx.db
      .query("dayTemplates")
      .withIndex("by_user_id_and_is_archived", (q) =>
        q.eq("userId", user._id).eq("isArchived", false),
      )
      .take(MAX_ACTIVE_DAY_TEMPLATES);
    return await Promise.all(
      templates.map(async (template) => {
        const items = await ctx.db
          .query("dayTemplateItems")
          .withIndex("by_template_id_and_sort_order", (q) =>
            q.eq("templateId", template._id),
          )
          .take(MAX_DAY_TEMPLATE_ITEMS + 1);
        if (items.length > MAX_DAY_TEMPLATE_ITEMS) {
          throw new ConvexError("Eine Tagesvorlage darf höchstens 100 Einträge haben.");
        }
        return {
          _id: template._id,
          name: template.name,
          isArchived: template.isArchived,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
          items: items.map(toItem),
        };
      }),
    );
  },
});

export const createFromDay = mutation({
  args: {
    userKey: v.string(),
    clientTemplateId: v.string(),
    name: v.string(),
    dateKey: v.string(),
  },
  returns: templateValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const clientTemplateId = assertNonEmptyString(
      args.clientTemplateId,
      "clientTemplateId",
      128,
    );
    const name = assertNonEmptyString(args.name, "Vorlagenname", 100);
    const dateKey = assertDateKey(args.dateKey);
    const existing = await ctx.db
      .query("dayTemplates")
      .withIndex("by_user_id_and_client_template_id", (q) =>
        q.eq("userId", user._id).eq("clientTemplateId", clientTemplateId),
      )
      .unique();
    if (existing !== null) {
      const items = await ctx.db
        .query("dayTemplateItems")
        .withIndex("by_template_id_and_sort_order", (q) =>
          q.eq("templateId", existing._id),
        )
        .take(MAX_DAY_TEMPLATE_ITEMS + 1);
      if (items.length > MAX_DAY_TEMPLATE_ITEMS) {
        throw new ConvexError("Eine Tagesvorlage darf höchstens 100 Einträge haben.");
      }
      return {
        _id: existing._id,
        name: existing.name,
        isArchived: existing.isArchived,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
        items: items.map(toItem),
      };
    }
    await enforceRateLimit(
      ctx,
      user._id,
      "template-create",
      20,
      60 * 60 * 1000,
    );
    const [activeTemplates, archivedTemplates] = await Promise.all([
      ctx.db
        .query("dayTemplates")
        .withIndex("by_user_id_and_is_archived", (q) =>
          q.eq("userId", user._id).eq("isArchived", false),
        )
        .take(MAX_ACTIVE_DAY_TEMPLATES),
      ctx.db
        .query("dayTemplates")
        .withIndex("by_user_id_and_is_archived", (q) =>
          q.eq("userId", user._id).eq("isArchived", true),
        )
        .take(MAX_TOTAL_DAY_TEMPLATES),
    ]);
    if (
      !canCreateDayTemplate(
        activeTemplates.length,
        activeTemplates.length + archivedTemplates.length,
      )
    ) {
      throw new ConvexError(
        `Es sind höchstens ${MAX_ACTIVE_DAY_TEMPLATES} aktive und ${MAX_TOTAL_DAY_TEMPLATES} Tagesvorlagen insgesamt erlaubt.`,
      );
    }
    const tasks = await ctx.db
      .query("tasks")
      .withIndex("by_user_id_and_date_key_and_is_deleted", (q) =>
        q.eq("userId", user._id).eq("dateKey", dateKey).eq("isDeleted", false),
      )
      .take(MAX_DAY_TEMPLATE_ITEMS + 1);
    if (tasks.length > MAX_DAY_TEMPLATE_ITEMS) {
      throw new ConvexError("Ein Tag darf höchstens 100 Vorlageneinträge liefern.");
    }
    const accountTemplateItems = await ctx.db
      .query("dayTemplateItems")
      .withIndex("by_user_id", (q) => q.eq("userId", user._id))
      .take(MAX_TOTAL_DAY_TEMPLATE_ITEMS + 1);
    if (
      accountTemplateItems.length > MAX_TOTAL_DAY_TEMPLATE_ITEMS ||
      accountTemplateItems.length + tasks.length > MAX_TOTAL_DAY_TEMPLATE_ITEMS
    ) {
      throw new ConvexError(
        `Ein Konto kann höchstens ${MAX_TOTAL_DAY_TEMPLATE_ITEMS} Vorlageneinträge speichern.`,
      );
    }
    const now = Date.now();
    const templateId = await ctx.db.insert("dayTemplates", {
      userId: user._id,
      clientTemplateId,
      name,
      isArchived: false,
      createdAt: now,
      updatedAt: now,
    });
    const sorted = [...tasks].sort(
      (left, right) =>
        (left.startMinute ?? 1440) - (right.startMinute ?? 1440) ||
        left.createdAt - right.createdAt,
    );
    const outputItems = [];
    for (const [sortOrder, task] of sorted.entries()) {
      const reminders = await ctx.db
        .query("reminders")
        .withIndex("by_task_id", (q) => q.eq("taskId", task._id))
        .take(1);
      const reminderMinutesBefore =
        task.startAt !== undefined && reminders[0] !== undefined
          ? Math.max(
              0,
              Math.round((task.startAt - reminders[0].triggerAt) / 60_000),
            )
          : undefined;
      const itemId = await ctx.db.insert("dayTemplateItems", {
        userId: user._id,
        templateId,
        title: task.title,
        note: task.note,
        startMinute: task.startMinute,
        endMinute: task.endMinute,
        durationMinutes: task.durationMinutes,
        priority: task.priority,
        category: task.category,
        color: task.color,
        reminderMinutesBefore,
        sortOrder,
        createdAt: now,
      });
      outputItems.push(
        toItem({
          _id: itemId,
          title: task.title,
          note: task.note,
          startMinute: task.startMinute,
          endMinute: task.endMinute,
          durationMinutes: task.durationMinutes,
          priority: task.priority,
          category: task.category,
          color: task.color,
          reminderMinutesBefore,
          sortOrder,
        }),
      );
    }
    return {
      _id: templateId,
      name,
      isArchived: false,
      createdAt: now,
      updatedAt: now,
      items: outputItems,
    };
  },
});

export const applyToDay = mutation({
  args: {
    userKey: v.string(),
    templateId: v.id("dayTemplates"),
    dateKey: v.string(),
  },
  returns: v.object({ created: v.number(), skipped: v.number() }),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const dateKey = assertDateKey(args.dateKey);
    const template = await ctx.db.get(args.templateId);
    if (template === null || template.userId !== user._id || template.isArchived) {
      throw new ConvexError("Tagesvorlage wurde nicht gefunden.");
    }
    await enforceRateLimit(
      ctx,
      user._id,
      "template-apply",
      30,
      60 * 60 * 1000,
    );
    const items = await ctx.db
      .query("dayTemplateItems")
      .withIndex("by_template_id_and_sort_order", (q) =>
        q.eq("templateId", template._id),
      )
      .take(MAX_DAY_TEMPLATE_ITEMS + 1);
    if (items.length > MAX_DAY_TEMPLATE_ITEMS) {
      throw new ConvexError("Eine Tagesvorlage darf höchstens 100 Einträge haben.");
    }
    const now = Date.now();
    let taskCapacity = await remainingTaskCapacity(ctx, user._id);
    let created = 0;
    let skipped = 0;
    let earliestReminderTriggerAt: number | undefined;
    for (const item of items) {
      const clientTaskId = `template:${template._id}:${dateKey}:${item.sortOrder}`;
      const existing = await ctx.db
        .query("tasks")
        .withIndex("by_user_id_and_client_task_id", (q) =>
          q.eq("userId", user._id).eq("clientTaskId", clientTaskId),
        )
        .unique();
      if (existing !== null) {
        skipped += 1;
        continue;
      }
      if (taskCapacity < 1) {
        throw new ConvexError(
          `Ein Konto kann höchstens ${MAX_TOTAL_TASKS_PER_USER} Aufgaben einschließlich Tombstones speichern.`,
        );
      }
      taskCapacity -= 1;
      const startAt =
        item.startMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, item.startMinute, user.timeZone);
      const endAt =
        item.endMinute === undefined
          ? undefined
          : localMinuteToUtc(dateKey, item.endMinute, user.timeZone);
      const changeSequence = await allocateTaskSequence(ctx, user._id, now);
      const taskId = await ctx.db.insert("tasks", {
        userId: user._id,
        clientTaskId,
        title: item.title,
        note: item.note,
        dateKey,
        isInbox: false,
        startMinute: item.startMinute,
        endMinute: item.endMinute,
        startAt,
        endAt,
        durationMinutes: item.durationMinutes,
        timeZone: user.timeZone,
        priority: item.priority,
        category: item.category,
        color: item.color,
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
      if (startAt !== undefined && item.reminderMinutesBefore !== undefined) {
        const triggerAt = startAt - item.reminderMinutesBefore * 60_000;
        await ctx.db.insert("reminders", {
          userId: user._id,
          taskId,
          triggerAt,
          kind: "push",
          createdAt: now,
        });
        earliestReminderTriggerAt = Math.min(
          earliestReminderTriggerAt ?? triggerAt,
          triggerAt,
        );
      }
      created += 1;
    }
    if (earliestReminderTriggerAt !== undefined) {
      await ensureUserWorkQueue(
        ctx,
        user._id,
        "reminder",
        earliestReminderTriggerAt,
      );
    }
    if (created > 0) {
      await insertAuditEvent(ctx, {
        userId: user._id,
        kind: "template.applied",
        entityId: template._id,
        summary: `Tagesvorlage „${template.name}“ angewendet`,
        createdAt: now,
      });
    }
    return { created, skipped };
  },
});

export const archive = mutation({
  args: { userKey: v.string(), templateId: v.id("dayTemplates") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const template = await ctx.db.get(args.templateId);
    if (template === null || template.userId !== user._id) {
      throw new ConvexError("Tagesvorlage wurde nicht gefunden.");
    }
    await ctx.db.patch(template._id, {
      isArchived: true,
      updatedAt: Date.now(),
    });
    return null;
  },
});
