import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  recurrenceFrequencyValidator,
  syncStatusValidator,
  taskPriorityValidator,
  taskStatusValidator,
  untisPeriodKindValidator,
  untisSourceValidator,
} from "./validators";

export default defineSchema({
  ...authTables,

  users: defineTable({
    userKey: v.string(),
    displayName: v.string(),
    timeZone: v.string(),
    taskSequence: v.number(),
    deletionRequestedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
  })
    .index("by_user_key", ["userKey"])
    .index("email", ["email"])
    .index("phone", ["phone"]),

  accountDeletionJobs: defineTable({
    userId: v.id("users"),
    stage: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id", ["userId"])
    .index("by_updated_at", ["updatedAt"]),

  passkeyChallenges: defineTable({
    challengeId: v.string(),
    kind: v.union(v.literal("register"), v.literal("authenticate")),
    challenge: v.string(),
    normalizedEmail: v.optional(v.string()),
    displayName: v.optional(v.string()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_challenge_id", ["challengeId"])
    .index("by_expires_at", ["expiresAt"])
    .index("by_kind_and_normalized_email_and_expires_at", [
      "kind",
      "normalizedEmail",
      "expiresAt",
    ]),

  passkeyCredentials: defineTable({
    userId: v.id("users"),
    normalizedEmail: v.string(),
    credentialId: v.string(),
    publicKey: v.string(),
    counter: v.number(),
    transports: v.optional(v.array(v.string())),
    deviceType: v.union(
      v.literal("singleDevice"),
      v.literal("multiDevice"),
    ),
    backedUp: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_credential_id", ["credentialId"])
    .index("by_normalized_email", ["normalizedEmail"])
    .index("by_user_id", ["userId"]),

  devices: defineTable({
    userId: v.id("users"),
    authSessionId: v.optional(v.id("authSessions")),
    deviceKey: v.string(),
    name: v.string(),
    platform: v.union(
      v.literal("web"),
      v.literal("android"),
      v.literal("windows"),
    ),
    lastSeenAt: v.number(),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_user_id", ["userId"])
    .index("by_user_id_and_device_key", ["userId", "deviceKey"])
    .index("by_user_id_and_auth_session_id", ["userId", "authSessionId"]),

  pushSubscriptions: defineTable({
    userId: v.id("users"),
    deviceKey: v.string(),
    endpoint: v.string(),
    p256dh: v.string(),
    auth: v.string(),
    privacy: v.union(
      v.literal("full"),
      v.literal("reduced"),
      v.literal("neutral"),
    ),
    quietStartMinute: v.optional(v.number()),
    quietEndMinute: v.optional(v.number()),
    failureCount: v.number(),
    lastSuccessAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_device_key", ["userId", "deviceKey"])
    .index("by_user_id_and_revoked_at", ["userId", "revokedAt"])
    .index("by_endpoint", ["endpoint"]),

  recurrenceRules: defineTable({
    userId: v.id("users"),
    frequency: recurrenceFrequencyValidator,
    interval: v.number(),
    daysOfWeek: v.optional(v.array(v.number())),
    untilAt: v.optional(v.number()),
    cleanupRequestedAt: v.optional(v.number()),
    cleanupLastScheduledAt: v.optional(v.number()),
    timeZone: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user_id", ["userId"]),

  tasks: defineTable({
    userId: v.id("users"),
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
    recurrenceRuleId: v.optional(v.id("recurrenceRules")),
    completedAt: v.optional(v.number()),
    isDeleted: v.boolean(),
    deletedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
    serverVersion: v.number(),
    changeSequence: v.number(),
  })
    .index("by_user_id_and_client_task_id", ["userId", "clientTaskId"])
    .index("by_user_id_and_date_key_and_is_deleted", [
      "userId",
      "dateKey",
      "isDeleted",
    ])
    .index("by_user_id_and_is_inbox_and_is_deleted", [
      "userId",
      "isInbox",
      "isDeleted",
    ])
    .index("by_user_id_and_change_sequence", ["userId", "changeSequence"])
    .index("by_recurrence_rule_id", ["recurrenceRuleId"])
    .index("by_recurrence_rule_id_and_date_key", [
      "recurrenceRuleId",
      "dateKey",
    ])
    .index("by_is_deleted_and_deleted_at", ["isDeleted", "deletedAt"]),

  reminders: defineTable({
    userId: v.id("users"),
    taskId: v.id("tasks"),
    triggerAt: v.number(),
    kind: v.union(v.literal("push"), v.literal("local")),
    deliveredAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_task_id", ["taskId"])
    .index("by_user_id_and_trigger_at", ["userId", "triggerAt"])
    .index("by_user_id_and_delivered_at_and_trigger_at", [
      "userId",
      "deliveredAt",
      "triggerAt",
    ])
    .index("by_delivered_at_and_trigger_at", ["deliveredAt", "triggerAt"]),

  dayTemplates: defineTable({
    userId: v.id("users"),
    clientTemplateId: v.optional(v.string()),
    name: v.string(),
    isArchived: v.boolean(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id", ["userId"])
    .index("by_user_id_and_is_archived", ["userId", "isArchived"])
    .index("by_user_id_and_client_template_id", [
      "userId",
      "clientTemplateId",
    ]),

  dayTemplateItems: defineTable({
    userId: v.id("users"),
    templateId: v.id("dayTemplates"),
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
  })
    .index("by_template_id_and_sort_order", ["templateId", "sortOrder"])
    .index("by_user_id", ["userId"]),

  untisConnections: defineTable({
    userId: v.id("users"),
    provider: untisSourceValidator,
    schoolHost: v.string(),
    status: v.union(v.literal("mock"), v.literal("connected"), v.literal("error")),
    lastSuccessfulSyncAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user_id_and_provider", ["userId", "provider"]),

  untisPeriods: defineTable({
    userId: v.id("users"),
    source: v.optional(untisSourceValidator),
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
    observedAt: v.optional(v.number()),
    lastSyncCursor: v.string(),
  })
    .index("by_user_id_and_date_key", ["userId", "dateKey"])
    .index("by_user_id_and_source_and_date_key", [
      "userId",
      "source",
      "dateKey",
    ])
    .index("by_user_id_and_external_id", ["userId", "externalId"])
    .index("by_source", ["source"])
    .index("by_date_key", ["dateKey"]),

  untisDayObservationFences: defineTable({
    userId: v.id("users"),
    source: untisSourceValidator,
    dateKey: v.string(),
    authoritativeObservedAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user_id_and_source_and_date_key", [
      "userId",
      "source",
      "dateKey",
    ])
    .index("by_user_id", ["userId"])
    .index("by_date_key", ["dateKey"]),

  taskUntisLinks: defineTable({
    userId: v.id("users"),
    taskId: v.id("tasks"),
    untisPeriodId: v.id("untisPeriods"),
    createdAt: v.number(),
  })
    .index("by_task_id", ["taskId"])
    .index("by_user_id_and_task_id", ["userId", "taskId"])
    .index("by_untis_period_id", ["untisPeriodId"]),

  syncCursors: defineTable({
    userId: v.id("users"),
    source: untisSourceValidator,
    cursor: v.string(),
    status: syncStatusValidator,
    lastAttemptAt: v.optional(v.number()),
    lastSuccessAt: v.optional(v.number()),
    lastFullRefreshSuccessAt: v.optional(v.number()),
    lastFullRefreshErrorAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    staleAfterMs: v.number(),
    updatedAt: v.number(),
  }).index("by_user_id_and_source", ["userId", "source"]),

  mutationReceipts: defineTable({
    userId: v.id("users"),
    mutationId: v.string(),
    operation: v.string(),
    payloadKey: v.string(),
    taskId: v.optional(v.id("tasks")),
    syncRunId: v.optional(v.id("syncRuns")),
    resultingVersion: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_user_id_and_mutation_id", ["userId", "mutationId"])
    .index("by_user_id_and_created_at", ["userId", "createdAt"])
    .index("by_created_at", ["createdAt"])
    .index("by_task_id", ["taskId"]),

  rateLimitBuckets: defineTable({
    userId: v.id("users"),
    key: v.string(),
    windowStart: v.number(),
    count: v.number(),
  }).index("by_user_id_and_key", ["userId", "key"]),

  taskChangeWindows: defineTable({
    userId: v.id("users"),
    minimumAvailableSequence: v.number(),
    updatedAt: v.number(),
  }).index("by_user_id", ["userId"]),

  syncRuns: defineTable({
    userId: v.id("users"),
    requestId: v.string(),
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
  })
    .index("by_user_id_and_request_id", ["userId", "requestId"])
    .index("by_user_id_and_started_at", ["userId", "startedAt"])
    .index("by_completed_at", ["completedAt"]),

  syncFullRefreshBatches: defineTable({
    userId: v.id("users"),
    source: v.optional(untisSourceValidator),
    batchKey: v.string(),
    expectedCount: v.number(),
    completedCount: v.number(),
    errorCount: v.number(),
    status: v.union(
      v.literal("pending"),
      v.literal("success"),
      v.literal("error"),
    ),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
  })
    .index("by_user_id_and_batch_key", ["userId", "batchKey"])
    .index("by_user_id_and_started_at", ["userId", "startedAt"])
    .index("by_status_and_started_at", ["status", "startedAt"]),

  syncFullRefreshItems: defineTable({
    userId: v.id("users"),
    batchId: v.id("syncFullRefreshBatches"),
    source: v.optional(untisSourceValidator),
    dateKey: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("success"),
      v.literal("error"),
    ),
    startedAt: v.number(),
    syncRunId: v.optional(v.id("syncRuns")),
    completedAt: v.optional(v.number()),
  })
    .index("by_batch_id_and_date_key", ["batchId", "dateKey"])
    .index("by_user_id_and_batch_id", ["userId", "batchId"])
    .index("by_status_and_started_at", ["status", "startedAt"]),

  dailyBackups: defineTable({
    userId: v.id("users"),
    backupDateKey: v.string(),
    storageId: v.id("_storage"),
    formatVersion: v.number(),
    algorithm: v.literal("AES-256-GCM"),
    keyVersion: v.string(),
    iv: v.string(),
    encryptedByteLength: v.number(),
    plaintextByteLength: v.number(),
    createdAt: v.number(),
    verifiedAt: v.number(),
  })
    .index("by_user_id_and_backup_date_key", ["userId", "backupDateKey"])
    .index("by_user_id_and_created_at", ["userId", "createdAt"])
    .index("by_storage_id", ["storageId"]),

  dailyBackupRuns: defineTable({
    userId: v.id("users"),
    backupDateKey: v.string(),
    status: v.union(
      v.literal("pending"),
      v.literal("success"),
      v.literal("error"),
      v.literal("not_configured"),
    ),
    attempt: v.number(),
    backupId: v.optional(v.id("dailyBackups")),
    startedAt: v.number(),
    completedAt: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
    failureStage: v.optional(v.string()),
  })
    .index("by_user_id_and_backup_date_key", ["userId", "backupDateKey"])
    .index("by_user_id_and_started_at", ["userId", "startedAt"])
    .index("by_status_and_started_at", ["status", "startedAt"]),

  notificationDeliveries: defineTable({
    userId: v.id("users"),
    taskId: v.optional(v.id("tasks")),
    reminderId: v.optional(v.id("reminders")),
    reminderTriggerAt: v.optional(v.number()),
    deduplicationKey: v.string(),
    kind: v.string(),
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("failed")),
    periodExternalId: v.optional(v.string()),
    title: v.optional(v.string()),
    body: v.optional(v.string()),
    sourceUpdatedAt: v.optional(v.number()),
    attemptCount: v.optional(v.number()),
    transportFailureCount: v.optional(v.number()),
    noDevicePollCount: v.optional(v.number()),
    nextAttemptAt: v.optional(v.number()),
    leaseId: v.optional(v.string()),
    leaseExpiresAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    createdAt: v.number(),
    deliveredAt: v.optional(v.number()),
  })
    .index("by_user_id_and_deduplication_key", ["userId", "deduplicationKey"])
    .index("by_user_id_and_created_at", ["userId", "createdAt"])
    .index("by_task_id_and_status", ["taskId", "status"])
    .index("by_status_and_created_at", ["status", "createdAt"])
    .index("by_status_and_next_attempt_at", ["status", "nextAttemptAt"])
    .index("by_user_id_and_status_and_next_attempt_at", [
      "userId",
      "status",
      "nextAttemptAt",
    ])
    .index("by_user_id_and_status_and_created_at", [
      "userId",
      "status",
      "createdAt",
    ])
    .index("by_user_id_and_period_external_id_and_status", [
      "userId",
      "periodExternalId",
      "status",
    ]),

  userWorkQueues: defineTable({
    userId: v.id("users"),
    kind: v.union(v.literal("reminder"), v.literal("push")),
    nextAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_kind_and_next_at", ["kind", "nextAt"])
    .index("by_kind_and_user_id", ["kind", "userId"])
    .index("by_user_id", ["userId"]),

  workerCursors: defineTable({
    key: v.string(),
    cursor: v.optional(v.string()),
    completedAt: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_key", ["key"]),

  pushAttempts: defineTable({
    deliveryId: v.id("notificationDeliveries"),
    subscriptionId: v.id("pushSubscriptions"),
    status: v.union(
      v.literal("sent"),
      v.literal("failed"),
      v.literal("gone"),
    ),
    statusCode: v.optional(v.number()),
    attemptedAt: v.number(),
  })
    .index("by_delivery_id_and_subscription_id", [
      "deliveryId",
      "subscriptionId",
    ])
    .index("by_attempted_at", ["attemptedAt"]),

  auditEvents: defineTable({
    userId: v.id("users"),
    kind: v.string(),
    entityId: v.optional(v.string()),
    summary: v.string(),
    createdAt: v.number(),
  })
    .index("by_user_id_and_created_at", ["userId", "createdAt"])
    .index("by_created_at", ["createdAt"])
    .index("by_user_id_and_kind_and_created_at", [
      "userId",
      "kind",
      "createdAt",
    ]),
});
