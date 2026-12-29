import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError } from "convex/values";

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

export const DEMO_USER_KEY = "demo-user";
export const DEFAULT_TIME_ZONE = "Europe/Berlin";
export const MOCK_SOURCE = "mock_untis" as const;
export const UNTIS_PLATFORM_SOURCE = "untis_platform_v3" as const;
export const DEFAULT_STALE_AFTER_MS = 45 * 60 * 1000;
export const MAX_DAY_TASKS = 200;
export const MAX_INBOX_TASKS = 200;
export const MAX_DAY_PERIODS = 80;
export const MAX_TOTAL_TASKS_PER_USER = 200;

type ReadCtx = QueryCtx | MutationCtx;

export async function remainingTaskCapacity(
  ctx: ReadCtx,
  userId: Id<"users">,
) {
  const tasks = await ctx.db
    .query("tasks")
    .withIndex("by_user_id_and_change_sequence", (q) => q.eq("userId", userId))
    .take(MAX_TOTAL_TASKS_PER_USER + 1);
  return Math.max(0, MAX_TOTAL_TASKS_PER_USER - tasks.length);
}

export function assertNonEmptyString(
  value: string,
  label: string,
  maxLength: number,
): string {
  if (value.length > maxLength) {
    throw new ConvexError(`${label} darf höchstens ${maxLength} Zeichen lang sein.`);
  }
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new ConvexError(`${label} darf nicht leer sein.`);
  }
  return normalized;
}

export function assertDateKey(dateKey: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new ConvexError("dateKey muss das Format YYYY-MM-DD haben.");
  }
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new ConvexError("dateKey ist kein gültiges Kalenderdatum.");
  }
  return dateKey;
}

export function assertTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("de-DE", { timeZone }).format(0);
  } catch {
    throw new ConvexError("Die angegebene Zeitzone ist ungültig.");
  }
  return timeZone;
}

export function assertMinute(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 1439) {
    throw new ConvexError(`${label} muss eine ganze Minute zwischen 0 und 1439 sein.`);
  }
  return value;
}

export function assertPositiveMinutes(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 24 * 60) {
    throw new ConvexError(`${label} muss zwischen 1 und 1440 Minuten liegen.`);
  }
  return value;
}

export function localMinuteToUtc(
  dateKey: string,
  minute: number,
  timeZone: string,
): number {
  assertDateKey(dateKey);
  assertMinute(minute, "Minute");
  assertTimeZone(timeZone);

  const [year, month, day] = dateKey.split("-").map(Number);
  const hour = Math.floor(minute / 60);
  const minuteOfHour = minute % 60;
  const desiredLocalAsUtc = Date.UTC(year, month - 1, day, hour, minuteOfHour);
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  let candidate = desiredLocalAsUtc;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(new Date(candidate))
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, part.value]),
    );
    const observedLocalAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const difference = observedLocalAsUtc - desiredLocalAsUtc;
    if (difference === 0) {
      return candidate;
    }
    candidate -= difference;
  }

  throw new ConvexError(
    "Diese lokale Uhrzeit existiert wegen einer Zeitumstellung nicht eindeutig.",
  );
}

export function normalizeTaskSchedule(value: {
  dateKey?: string;
  startMinute?: number;
  endMinute?: number;
  durationMinutes?: number;
  timeZone: string;
}) {
  const timeZone = assertTimeZone(value.timeZone);
  if (value.dateKey === undefined) {
    if (
      value.startMinute !== undefined ||
      value.endMinute !== undefined ||
      value.durationMinutes !== undefined
    ) {
      throw new ConvexError("Eine Inbox-Aufgabe darf noch keine Uhrzeit haben.");
    }
    return {
      dateKey: undefined,
      isInbox: true,
      startMinute: undefined,
      endMinute: undefined,
      startAt: undefined,
      endAt: undefined,
      durationMinutes: undefined,
      timeZone,
    };
  }

  const dateKey = assertDateKey(value.dateKey);
  const startMinute =
    value.startMinute === undefined
      ? undefined
      : assertMinute(value.startMinute, "startMinute");
  let endMinute =
    value.endMinute === undefined
      ? undefined
      : assertMinute(value.endMinute, "endMinute");
  let durationMinutes =
    value.durationMinutes === undefined
      ? undefined
      : assertPositiveMinutes(value.durationMinutes, "durationMinutes");

  if (startMinute === undefined && endMinute !== undefined) {
    throw new ConvexError("endMinute benötigt startMinute.");
  }
  if (
    startMinute !== undefined &&
    endMinute !== undefined &&
    endMinute <= startMinute
  ) {
    throw new ConvexError("endMinute muss nach startMinute liegen.");
  }
  if (
    startMinute !== undefined &&
    endMinute === undefined &&
    durationMinutes !== undefined
  ) {
    const computedEnd = startMinute + durationMinutes;
    if (computedEnd > 1439) {
      throw new ConvexError(
        "Die Aufgabe w\u00fcrde \u00fcber das Tagesende hinausreichen.",
      );
    }
    endMinute = computedEnd;
  }
  if (
    startMinute !== undefined &&
    endMinute !== undefined &&
    durationMinutes === undefined
  ) {
    durationMinutes = endMinute - startMinute;
  }

  return {
    dateKey,
    isInbox: false,
    startMinute,
    endMinute,
    startAt:
      startMinute === undefined
        ? undefined
        : localMinuteToUtc(dateKey, startMinute, timeZone),
    endAt:
      endMinute === undefined
        ? undefined
        : localMinuteToUtc(dateKey, endMinute, timeZone),
    durationMinutes,
    timeZone,
  };
}

export function berlinDateKey(now: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DEFAULT_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(now));
  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

export function isLocalDemoDeployment(): boolean {
  const siteUrl = process.env.CONVEX_SITE_URL;
  if (!siteUrl) return false;
  try {
    const url = new URL(siteUrl);
    return (
      url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "::1" ||
        url.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

export async function findUserByKey(ctx: ReadCtx, userKey: string) {
  const normalizedUserKey = assertNonEmptyString(userKey, "userKey", 128);
  const authUserId = await getAuthUserId(ctx);
  if (authUserId !== null) {
    const normalizedAuthUserId = ctx.db.normalizeId("users", authUserId);
    if (normalizedAuthUserId === null) {
      throw new ConvexError("Die angemeldete Benutzer-ID ist ungueltig.");
    }
    const authenticatedUser = await ctx.db.get(normalizedAuthUserId);
    if (authenticatedUser === null) {
      throw new ConvexError("Das angemeldete Benutzerkonto wurde nicht gefunden.");
    }
    if (authenticatedUser.deletionRequestedAt !== undefined) {
      throw new ConvexError("Dieses Konto wird gerade vollständig gelöscht.");
    }
    const rawSessionId = await getAuthSessionId(ctx);
    const sessionId =
      rawSessionId === null
        ? null
        : ctx.db.normalizeId("authSessions", rawSessionId);
    if (rawSessionId !== null && sessionId === null) {
      throw new ConvexError("Die angemeldete Sitzung ist ungültig.");
    }
    if (sessionId !== null) {
      const session = await ctx.db.get(sessionId);
      if (session === null || session.userId !== authenticatedUser._id) {
        throw new ConvexError("Die angemeldete Sitzung wurde beendet.");
      }
      const sessionDevices = await ctx.db
        .query("devices")
        .withIndex("by_user_id_and_auth_session_id", (q) =>
          q.eq("userId", authenticatedUser._id).eq("authSessionId", sessionId),
        )
        .take(50);
      if (sessionDevices.some((device) => device.revokedAt !== undefined)) {
        throw new ConvexError("Dieses Gerät wurde abgemeldet.");
      }
    }
    return authenticatedUser;
  }

  if (!isLocalDemoDeployment()) {
    throw new ConvexError("Anmeldung erforderlich.");
  }
  if (normalizedUserKey !== DEMO_USER_KEY) {
    throw new ConvexError(
      "Die lokale Demo ist auf den Benutzer demo-user begrenzt.",
    );
  }
  const demoUser = await ctx.db
    .query("users")
    .withIndex("by_user_key", (q) => q.eq("userKey", normalizedUserKey))
    .unique();
  if (demoUser?.deletionRequestedAt !== undefined) {
    throw new ConvexError("Dieses Konto wird gerade vollständig gelöscht.");
  }
  return demoUser;
}

export async function requireUserByKey(ctx: ReadCtx, userKey: string) {
  const user = await findUserByKey(ctx, userKey);
  if (user === null) {
    throw new ConvexError(
      `Benutzer ${userKey} fehlt. Zuerst planner.ensureDemoData aufrufen.`,
    );
  }
  return user;
}

export async function getOwnedTask(
  ctx: ReadCtx,
  userId: Id<"users">,
  taskId: Id<"tasks">,
) {
  const task = await ctx.db.get(taskId);
  if (task === null || task.userId !== userId) {
    throw new ConvexError("Aufgabe wurde nicht gefunden.");
  }
  return task;
}

export async function findMutationReceipt(
  ctx: ReadCtx,
  userId: Id<"users">,
  mutationId: string,
  operation: string,
  payloadKey: string,
) {
  const receipt = await ctx.db
    .query("mutationReceipts")
    .withIndex("by_user_id_and_mutation_id", (q) =>
      q.eq("userId", userId).eq("mutationId", mutationId),
    )
    .unique();
  if (receipt !== null) {
    if (receipt.operation !== operation || receipt.payloadKey !== payloadKey) {
      throw new ConvexError(
        "Diese mutationId wurde bereits mit anderen Daten verwendet.",
      );
    }
  }
  return receipt;
}

export async function insertMutationReceipt(
  ctx: MutationCtx,
  value: {
    userId: Id<"users">;
    mutationId: string;
    operation: string;
    payloadKey: string;
    taskId?: Id<"tasks">;
    syncRunId?: Id<"syncRuns">;
    resultingVersion?: number;
    createdAt: number;
  },
) {
  await ctx.db.insert("mutationReceipts", value);
}

export async function allocateTaskSequence(
  ctx: MutationCtx,
  userId: Id<"users">,
  now: number,
): Promise<number> {
  const user = await ctx.db.get(userId);
  if (user === null) {
    throw new ConvexError("Benutzer wurde während der Mutation entfernt.");
  }
  const nextSequence = user.taskSequence + 1;
  await ctx.db.patch(userId, { taskSequence: nextSequence, updatedAt: now });
  return nextSequence;
}

export async function insertAuditEvent(
  ctx: MutationCtx,
  value: {
    userId: Id<"users">;
    kind: string;
    entityId?: string;
    summary: string;
    createdAt: number;
  },
) {
  await ctx.db.insert("auditEvents", value);
}

export async function invalidatePendingTaskReminderDeliveries(
  ctx: MutationCtx,
  taskId: Id<"tasks">,
) {
  const pending = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_task_id_and_status", (q) =>
      q.eq("taskId", taskId).eq("status", "pending"),
    )
    .take(501);
  if (pending.length > 500) {
    throw new ConvexError(
      "Zu viele ausstehende Aufgabenerinnerungen für eine sichere Änderung.",
    );
  }
  for (const delivery of pending) {
    await ctx.db.patch(delivery._id, {
      status: "failed",
      nextAttemptAt: undefined,
      leaseId: undefined,
      leaseExpiresAt: undefined,
      lastError: "Die Aufgabe wurde nach Einreihung der Erinnerung geändert.",
      deliveredAt: undefined,
    });
  }
  if (pending.length > 0) {
    const task = await ctx.db.get(taskId);
    if (task !== null) await refreshPushWorkQueue(ctx, task.userId);
  }
}

type WorkQueueKind = "reminder" | "push";

export async function ensureUserWorkQueue(
  ctx: MutationCtx,
  userId: Id<"users">,
  kind: WorkQueueKind,
  nextAt: number,
) {
  const existing = await ctx.db
    .query("userWorkQueues")
    .withIndex("by_kind_and_user_id", (q) =>
      q.eq("kind", kind).eq("userId", userId),
    )
    .unique();
  if (existing === null) {
    await ctx.db.insert("userWorkQueues", {
      userId,
      kind,
      nextAt,
      updatedAt: Date.now(),
    });
  } else if (nextAt < existing.nextAt) {
    await ctx.db.patch(existing._id, { nextAt, updatedAt: Date.now() });
  }
}

export async function deferUserWorkQueue(
  ctx: MutationCtx,
  userId: Id<"users">,
  kind: WorkQueueKind,
  servedAt: number,
) {
  const queue = await ctx.db
    .query("userWorkQueues")
    .withIndex("by_kind_and_user_id", (q) =>
      q.eq("kind", kind).eq("userId", userId),
    )
    .unique();
  if (queue !== null && queue.nextAt <= servedAt) {
    await ctx.db.patch(queue._id, { nextAt: servedAt, updatedAt: Date.now() });
  }
}

export async function refreshReminderWorkQueue(
  ctx: MutationCtx,
  userId: Id<"users">,
) {
  const [queue, next] = await Promise.all([
    ctx.db
      .query("userWorkQueues")
      .withIndex("by_kind_and_user_id", (q) =>
        q.eq("kind", "reminder").eq("userId", userId),
      )
      .unique(),
    ctx.db
      .query("reminders")
      .withIndex("by_user_id_and_delivered_at_and_trigger_at", (q) =>
        q.eq("userId", userId).eq("deliveredAt", undefined),
      )
      .order("asc")
      .first(),
  ]);
  if (next === null) {
    if (queue !== null) await ctx.db.delete(queue._id);
    return;
  }
  if (queue === null) {
    await ctx.db.insert("userWorkQueues", {
      userId,
      kind: "reminder",
      nextAt: next.triggerAt,
      updatedAt: Date.now(),
    });
  } else {
    await ctx.db.patch(queue._id, {
      nextAt: next.triggerAt,
      updatedAt: Date.now(),
    });
  }
}

export async function refreshPushWorkQueue(
  ctx: MutationCtx,
  userId: Id<"users">,
) {
  const [queue, next] = await Promise.all([
    ctx.db
      .query("userWorkQueues")
      .withIndex("by_kind_and_user_id", (q) =>
        q.eq("kind", "push").eq("userId", userId),
      )
      .unique(),
    ctx.db
      .query("notificationDeliveries")
      .withIndex("by_user_id_and_status_and_next_attempt_at", (q) =>
        q.eq("userId", userId).eq("status", "pending"),
      )
      .order("asc")
      .first(),
  ]);
  if (next === null) {
    if (queue !== null) await ctx.db.delete(queue._id);
    return;
  }
  const nextAt = next.nextAttemptAt ?? next.createdAt;
  if (queue === null) {
    await ctx.db.insert("userWorkQueues", {
      userId,
      kind: "push",
      nextAt,
      updatedAt: Date.now(),
    });
  } else {
    await ctx.db.patch(queue._id, {
      // Preserve a short fairness deferral applied by the worker. Writers call
      // ensureUserWorkQueue when genuinely earlier work arrives.
      nextAt: Math.max(nextAt, queue.nextAt),
      updatedAt: Date.now(),
    });
  }
}

export async function enforceRateLimit(
  ctx: MutationCtx,
  userId: Id<"users">,
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
) {
  const bucket = await ctx.db
    .query("rateLimitBuckets")
    .withIndex("by_user_id_and_key", (q) =>
      q.eq("userId", userId).eq("key", key),
    )
    .unique();
  if (bucket === null) {
    await ctx.db.insert("rateLimitBuckets", {
      userId,
      key,
      windowStart: now,
      count: 1,
    });
    return;
  }
  if (now - bucket.windowStart >= windowMs) {
    await ctx.db.patch(bucket._id, { windowStart: now, count: 1 });
    return;
  }
  if (bucket.count >= limit) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((bucket.windowStart + windowMs - now) / 1000),
    );
    throw new ConvexError(
      `Zu viele Anfragen. Bitte in ${retryAfterSeconds} Sekunden erneut versuchen.`,
    );
  }
  await ctx.db.patch(bucket._id, { count: bucket.count + 1 });
}

export function toTaskOutput(
  task: Doc<"tasks">,
  options: {
    linkedPeriodExternalId?: string;
    recurrence?: {
      frequency: Doc<"recurrenceRules">["frequency"];
      interval: number;
      daysOfWeek?: number[];
      untilAt?: number;
      timeZone: string;
    };
    reminderMinutesBefore?: number;
  } = {},
) {
  return {
    _id: task._id,
    _creationTime: task._creationTime,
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
    fieldVersions: task.fieldVersions,
    linkedPeriodExternalId: options.linkedPeriodExternalId,
    recurrence: options.recurrence,
    reminderMinutesBefore: options.reminderMinutesBefore,
    completedAt: task.completedAt,
    isDeleted: task.isDeleted,
    deletedAt: task.deletedAt,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    serverVersion: task.serverVersion,
    changeSequence: task.changeSequence,
  };
}

export async function toDetailedTaskOutput(
  ctx: ReadCtx,
  userId: Id<"users">,
  task: Doc<"tasks">,
) {
  const [link, recurrence, reminders] = await Promise.all([
    ctx.db
      .query("taskUntisLinks")
      .withIndex("by_user_id_and_task_id", (q) =>
        q.eq("userId", userId).eq("taskId", task._id),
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
  const linkedPeriod =
    link === null ? null : await ctx.db.get(link.untisPeriodId);
  return toTaskOutput(task, {
    linkedPeriodExternalId:
      linkedPeriod !== null && linkedPeriod.userId === userId
        ? linkedPeriod.externalId
        : undefined,
    recurrence:
      recurrence !== null && recurrence.userId === userId
        ? {
            frequency: recurrence.frequency,
            interval: recurrence.interval,
            daysOfWeek: recurrence.daysOfWeek,
            untilAt: recurrence.untilAt,
            timeZone: recurrence.timeZone,
          }
        : undefined,
    reminderMinutesBefore:
      task.startAt !== undefined && reminders[0] !== undefined
        ? Math.max(
            0,
            Math.round((task.startAt - reminders[0].triggerAt) / 60_000),
          )
        : undefined,
  });
}

export function toUntisPeriodOutput(period: Doc<"untisPeriods">) {
  return {
    _id: period._id,
    _creationTime: period._creationTime,
    externalId: period.externalId,
    lessonExternalId: period.lessonExternalId,
    dateKey: period.dateKey,
    kind: period.kind,
    subject: period.subject,
    startMinute: period.startMinute,
    endMinute: period.endMinute,
    startAt: period.startAt,
    endAt: period.endAt,
    originalStartMinute: period.originalStartMinute,
    originalEndMinute: period.originalEndMinute,
    originalStartAt: period.originalStartAt,
    originalEndAt: period.originalEndAt,
    room: period.room,
    originalRoom: period.originalRoom,
    teacher: period.teacher,
    originalTeacher: period.originalTeacher,
    statusText: period.statusText,
    sourceVersion: period.sourceVersion,
    sourceUpdatedAt: period.sourceUpdatedAt,
    lastSyncCursor: period.lastSyncCursor,
  };
}

export function toSyncStatusOutput(
  syncCursor: Doc<"syncCursors"> | null,
  now: number,
  fallbackSource: typeof MOCK_SOURCE | typeof UNTIS_PLATFORM_SOURCE = MOCK_SOURCE,
) {
  if (syncCursor === null) {
    return {
      configured: false,
      source: fallbackSource,
      cursor: "0",
      status: "idle" as const,
      isStale: false,
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
    };
  }

  return {
    configured: true,
    source: syncCursor.source,
    cursor: syncCursor.cursor,
    status: syncCursor.status,
    lastAttemptAt: syncCursor.lastAttemptAt,
    lastSuccessAt: syncCursor.lastSuccessAt,
    lastError: syncCursor.lastError,
    isStale:
      syncCursor.lastSuccessAt === undefined ||
      now - syncCursor.lastSuccessAt > syncCursor.staleAfterMs,
    staleAfterMs: syncCursor.staleAfterMs,
  };
}

export function stablePayload(value: unknown): string {
  return JSON.stringify(value);
}
