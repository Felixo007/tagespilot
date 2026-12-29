import { v } from "convex/values";

export const taskStatusValidator = v.union(
  v.literal("open"),
  v.literal("in_progress"),
  v.literal("completed"),
  v.literal("skipped"),
  v.literal("cancelled"),
);

export const taskPriorityValidator = v.union(
  v.literal("low"),
  v.literal("medium"),
  v.literal("high"),
);

export const recurrenceFrequencyValidator = v.union(
  v.literal("daily"),
  v.literal("weekly"),
  v.literal("monthly"),
  v.literal("yearly"),
);

export const recurrenceOutputValidator = v.object({
  frequency: recurrenceFrequencyValidator,
  interval: v.number(),
  daysOfWeek: v.optional(v.array(v.number())),
  untilAt: v.optional(v.number()),
  timeZone: v.string(),
});

export const untisPeriodKindValidator = v.union(
  v.literal("regular"),
  v.literal("cancelled"),
  v.literal("substitution"),
  v.literal("room_change"),
  v.literal("time_change"),
  v.literal("additional"),
  v.literal("moved"),
  v.literal("deleted"),
);

export const untisSourceValidator = v.union(
  v.literal("mock_untis"),
  v.literal("untis_platform_v3"),
);

export const syncStatusValidator = v.union(
  v.literal("idle"),
  v.literal("syncing"),
  v.literal("success"),
  v.literal("partial_error"),
  v.literal("error"),
);

export const syncFailureModeValidator = v.union(
  v.literal("none"),
  v.literal("timetable"),
  v.literal("deleted_periods"),
  v.literal("both"),
);

export const taskOutputValidator = v.object({
  _id: v.id("tasks"),
  _creationTime: v.number(),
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
  fieldVersions: v.optional(
    v.object({
      title: v.number(),
      note: v.number(),
      priority: v.number(),
      category: v.number(),
      color: v.number(),
      duration: v.number(),
      schedule: v.number(),
      status: v.number(),
      deleted: v.number(),
    }),
  ),
  linkedPeriodExternalId: v.optional(v.string()),
  recurrence: v.optional(recurrenceOutputValidator),
  reminderMinutesBefore: v.optional(v.number()),
  completedAt: v.optional(v.number()),
  isDeleted: v.boolean(),
  deletedAt: v.optional(v.number()),
  createdAt: v.number(),
  updatedAt: v.number(),
  serverVersion: v.number(),
  changeSequence: v.number(),
});

export const taskMutationResultValidator = v.union(
  v.object({
    outcome: v.literal("applied"),
    deduplicated: v.boolean(),
    task: taskOutputValidator,
  }),
  v.object({
    outcome: v.literal("conflict"),
    deduplicated: v.literal(false),
    task: taskOutputValidator,
  }),
);

export const untisPeriodOutputValidator = v.object({
  _id: v.id("untisPeriods"),
  _creationTime: v.number(),
  externalId: v.string(),
  lessonExternalId: v.optional(v.string()),
  dateKey: v.string(),
  kind: untisPeriodKindValidator,
  subject: v.string(),
  startMinute: v.number(),
  endMinute: v.number(),
  startAt: v.number(),
  endAt: v.number(),
  originalStartMinute: v.optional(v.number()),
  originalEndMinute: v.optional(v.number()),
  originalStartAt: v.optional(v.number()),
  originalEndAt: v.optional(v.number()),
  room: v.optional(v.string()),
  originalRoom: v.optional(v.string()),
  teacher: v.optional(v.string()),
  originalTeacher: v.optional(v.string()),
  statusText: v.optional(v.string()),
  sourceVersion: v.number(),
  sourceUpdatedAt: v.number(),
  lastSyncCursor: v.string(),
});

export const syncStatusOutputValidator = v.object({
  configured: v.boolean(),
  source: untisSourceValidator,
  cursor: v.string(),
  status: syncStatusValidator,
  lastAttemptAt: v.optional(v.number()),
  lastSuccessAt: v.optional(v.number()),
  lastError: v.optional(v.string()),
  isStale: v.boolean(),
  staleAfterMs: v.number(),
});

export const syncRunOutputValidator = v.object({
  runId: v.id("syncRuns"),
  requestId: v.string(),
  deduplicated: v.boolean(),
  status: v.union(
    v.literal("success"),
    v.literal("partial_error"),
    v.literal("error"),
  ),
  cursorBefore: v.string(),
  cursorAfter: v.string(),
  timetableOk: v.boolean(),
  deletedPeriodsOk: v.boolean(),
  processedPeriodCount: v.number(),
  startedAt: v.number(),
  completedAt: v.number(),
  errorMessage: v.optional(v.string()),
});
