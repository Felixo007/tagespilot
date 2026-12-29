import { ConvexError, v } from "convex/values";

import {
  internalMutation,
  mutation,
  query,
} from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import {
  assertMinute,
  assertNonEmptyString,
  deferUserWorkQueue,
  ensureUserWorkQueue,
  enforceRateLimit,
  refreshPushWorkQueue,
  requireUserByKey,
} from "./shared";

const privacyValidator = v.union(
  v.literal("full"),
  v.literal("reduced"),
  v.literal("neutral"),
);

const subscriptionStatusValidator = v.object({
  subscribed: v.boolean(),
  privacy: v.optional(privacyValidator),
  quietStartMinute: v.optional(v.number()),
  quietEndMinute: v.optional(v.number()),
  lastSuccessAt: v.optional(v.number()),
});

const deliveryBatchValidator = v.array(
  v.object({
    delivery: v.object({
      _id: v.id("notificationDeliveries"),
      _creationTime: v.number(),
      userId: v.id("users"),
      taskId: v.optional(v.id("tasks")),
      reminderId: v.optional(v.id("reminders")),
      reminderTriggerAt: v.optional(v.number()),
      deduplicationKey: v.string(),
      kind: v.string(),
      status: v.union(
        v.literal("pending"),
        v.literal("sent"),
        v.literal("failed"),
      ),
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
    }),
    timeZone: v.string(),
    hadSuccessfulAttempt: v.boolean(),
    exhaustedSubscriptionCount: v.number(),
    subscriptions: v.array(
      v.object({
        _id: v.id("pushSubscriptions"),
        _creationTime: v.number(),
        userId: v.id("users"),
        deviceKey: v.string(),
        endpoint: v.string(),
        p256dh: v.string(),
        auth: v.string(),
        privacy: privacyValidator,
        quietStartMinute: v.optional(v.number()),
        quietEndMinute: v.optional(v.number()),
        failureCount: v.number(),
        lastSuccessAt: v.optional(v.number()),
        revokedAt: v.optional(v.number()),
        createdAt: v.number(),
        updatedAt: v.number(),
      }),
    ),
  }),
);

async function reminderDeliveryIsCurrent(
  ctx: MutationCtx,
  delivery: Doc<"notificationDeliveries">,
) {
  if (delivery.kind !== "task.reminder") {
    if (delivery.periodExternalId === undefined) return true;
    const period = await ctx.db
      .query("untisPeriods")
      .withIndex("by_user_id_and_external_id", (q) =>
        q
          .eq("userId", delivery.userId)
          .eq("externalId", delivery.periodExternalId!),
      )
      .unique();
    const current =
      period !== null &&
      delivery.sourceUpdatedAt !== undefined &&
      period.sourceUpdatedAt === delivery.sourceUpdatedAt;
    if (current) return true;
    await ctx.db.patch(delivery._id, {
      status: "failed",
      nextAttemptAt: undefined,
      leaseId: undefined,
      leaseExpiresAt: undefined,
      lastError: "Die Stundenplanänderung wurde durch einen neueren Stand ersetzt.",
      deliveredAt: undefined,
    });
    return false;
  }
  const [task, reminder] = await Promise.all([
    delivery.taskId === undefined ? null : ctx.db.get(delivery.taskId),
    delivery.reminderId === undefined ? null : ctx.db.get(delivery.reminderId),
  ]);
  const current =
    task !== null &&
    reminder !== null &&
    task.userId === delivery.userId &&
    reminder.userId === delivery.userId &&
    reminder.taskId === task._id &&
    !task.isDeleted &&
    (task.status === "open" || task.status === "in_progress") &&
    delivery.reminderTriggerAt === reminder.triggerAt;
  if (current) {
    if (delivery.title !== task.title) {
      await ctx.db.patch(delivery._id, { title: task.title });
    }
    return true;
  }
  await ctx.db.patch(delivery._id, {
    status: "failed",
    nextAttemptAt: undefined,
    leaseId: undefined,
    leaseExpiresAt: undefined,
    lastError: "Die Aufgabenerinnerung ist nicht mehr aktuell.",
    deliveredAt: undefined,
  });
  return false;
}

export const getSubscriptionStatus = query({
  args: { userKey: v.string(), deviceKey: v.string() },
  returns: subscriptionStatusValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const deviceKey = assertNonEmptyString(args.deviceKey, "deviceKey", 128);
    const subscription = await ctx.db
      .query("pushSubscriptions")
      .withIndex("by_user_id_and_device_key", (q) =>
        q.eq("userId", user._id).eq("deviceKey", deviceKey),
      )
      .unique();
    if (subscription === null || subscription.revokedAt !== undefined) {
      return { subscribed: false };
    }
    return {
      subscribed: true,
      privacy: subscription.privacy,
      quietStartMinute: subscription.quietStartMinute,
      quietEndMinute: subscription.quietEndMinute,
      lastSuccessAt: subscription.lastSuccessAt,
    };
  },
});

export const registerSubscription = mutation({
  args: {
    userKey: v.string(),
    deviceKey: v.string(),
    endpoint: v.string(),
    p256dh: v.string(),
    auth: v.string(),
    privacy: privacyValidator,
    quietStartMinute: v.optional(v.number()),
    quietEndMinute: v.optional(v.number()),
  },
  returns: subscriptionStatusValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(
      ctx,
      user._id,
      "push-subscriptions",
      10,
      60 * 60 * 1000,
    );
    const deviceKey = assertNonEmptyString(args.deviceKey, "deviceKey", 128);
    const endpoint = assertNonEmptyString(args.endpoint, "endpoint", 2048);
    if (!endpoint.startsWith("https://")) {
      throw new ConvexError("Push-Endpunkte müssen HTTPS verwenden.");
    }
    const p256dh = assertNonEmptyString(args.p256dh, "p256dh", 512);
    const auth = assertNonEmptyString(args.auth, "auth", 512);
    const quietStartMinute =
      args.quietStartMinute === undefined
        ? undefined
        : assertMinute(args.quietStartMinute, "quietStartMinute");
    const quietEndMinute =
      args.quietEndMinute === undefined
        ? undefined
        : assertMinute(args.quietEndMinute, "quietEndMinute");
    if ((quietStartMinute === undefined) !== (quietEndMinute === undefined)) {
      throw new ConvexError("Ruhezeiten benötigen Start und Ende.");
    }
    const now = Date.now();
    const existing = await ctx.db
      .query("pushSubscriptions")
      .withIndex("by_user_id_and_device_key", (q) =>
        q.eq("userId", user._id).eq("deviceKey", deviceKey),
      )
      .unique();
    const subscriptionsForEndpoint = await ctx.db
      .query("pushSubscriptions")
      .withIndex("by_endpoint", (q) => q.eq("endpoint", endpoint))
      .take(101);
    if (subscriptionsForEndpoint.length > 100) {
      throw new ConvexError("Der Push-Endpunkt ist nicht eindeutig bereinigbar.");
    }
    for (const subscription of subscriptionsForEndpoint) {
      if (subscription._id !== existing?._id) {
        if (subscription.userId !== user._id) {
          throw new ConvexError(
            "Dieser Push-Endpunkt gehört bereits zu einem anderen Konto.",
          );
        }
        // Replacing a stale device key inside the same account is safe. A
        // cross-account move needs an explicit unsubscribe/account-switch flow.
        await ctx.db.delete(subscription._id);
      }
    }
    if (existing === null || existing.revokedAt !== undefined) {
      const activeSubscriptions = await ctx.db
        .query("pushSubscriptions")
        .withIndex("by_user_id_and_revoked_at", (q) =>
          q.eq("userId", user._id).eq("revokedAt", undefined),
        )
        .take(20);
      if (activeSubscriptions.length >= 20) {
        throw new ConvexError(
          "Es können höchstens 20 aktive Push-Geräte registriert werden.",
        );
      }
    }
    const value = {
      endpoint,
      p256dh,
      auth,
      privacy: args.privacy,
      quietStartMinute,
      quietEndMinute,
      failureCount: 0,
      revokedAt: undefined,
      updatedAt: now,
    };
    if (existing === null) {
      await ctx.db.insert("pushSubscriptions", {
        userId: user._id,
        deviceKey,
        ...value,
        createdAt: now,
      });
    } else {
      await ctx.db.patch(existing._id, value);
    }
    return {
      subscribed: true,
      privacy: args.privacy,
      quietStartMinute,
      quietEndMinute,
    };
  },
});

export const revokeSubscription = mutation({
  args: { userKey: v.string(), deviceKey: v.string() },
  returns: subscriptionStatusValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(
      ctx,
      user._id,
      "push-subscriptions",
      10,
      60 * 60 * 1000,
    );
    const deviceKey = assertNonEmptyString(args.deviceKey, "deviceKey", 128);
    const subscription = await ctx.db
      .query("pushSubscriptions")
      .withIndex("by_user_id_and_device_key", (q) =>
        q.eq("userId", user._id).eq("deviceKey", deviceKey),
      )
      .unique();
    if (subscription !== null) {
      // A revoked endpoint is no longer useful state. Deleting it also bounds
      // storage when device keys rotate and frees it for account switches.
      await ctx.db.delete(subscription._id);
    }
    return { subscribed: false };
  },
});

export const claimDeliveryBatch = internalMutation({
  args: {
    limit: v.number(),
    now: v.number(),
    leaseId: v.string(),
    leaseExpiresAt: v.number(),
  },
  returns: deliveryBatchValidator,
  handler: async (ctx, args) => {
    const limit = Math.max(1, Math.min(25, Math.trunc(args.limit)));
    const migrationKey = "work-queue-push-v1";
    const migration = await ctx.db
      .query("workerCursors")
      .withIndex("by_key", (q) => q.eq("key", migrationKey))
      .unique();
    if (migration?.completedAt === undefined) {
      const page = await ctx.db.query("notificationDeliveries").paginate({
        cursor: migration?.cursor ?? null,
        numItems: 100,
      });
      for (const delivery of page.page) {
        if (delivery.status === "pending") {
          await ensureUserWorkQueue(
            ctx,
            delivery.userId,
            "push",
            delivery.nextAttemptAt ?? delivery.createdAt,
          );
        }
      }
      const progress = {
        cursor: page.isDone ? undefined : page.continueCursor,
        completedAt: page.isDone ? args.now : undefined,
        updatedAt: args.now,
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
        q.eq("kind", "push").lte("nextAt", args.now),
      )
      .order("asc")
      .take(25);

    const candidateGroups = new Map<
      string,
      Array<Doc<"notificationDeliveries">>
    >();
    for (const queue of queueRows) {
      const user = await ctx.db.get(queue.userId);
      if (user === null || user.deletionRequestedAt !== undefined) {
        await ctx.db.delete(queue._id);
        continue;
      }
      const due = await ctx.db
        .query("notificationDeliveries")
        .withIndex("by_user_id_and_status_and_next_attempt_at", (q) =>
          q
            .eq("userId", queue.userId)
            .eq("status", "pending")
            .lte("nextAttemptAt", args.now),
        )
        .order("asc")
        .take(limit);
      const legacy = (
        await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_user_id_and_status_and_created_at", (q) =>
            q.eq("userId", queue.userId).eq("status", "pending"),
          )
          .order("asc")
          .take(limit)
      ).filter((delivery) => delivery.nextAttemptAt === undefined);
      const seen = new Set(due.map((delivery) => delivery._id as string));
      candidateGroups.set(
        queue.userId as string,
        [...due, ...legacy.filter((row) => !seen.has(row._id as string))]
          .filter(
            (delivery) =>
              delivery.leaseExpiresAt === undefined ||
              delivery.leaseExpiresAt <= args.now,
          )
          .slice(0, limit),
      );
    }

    const roundRobinCandidates: Array<Doc<"notificationDeliveries">> = [];
    for (let round = 0; round < limit && roundRobinCandidates.length < limit; round += 1) {
      for (const group of candidateGroups.values()) {
        const delivery = group[round];
        if (delivery !== undefined) roundRobinCandidates.push(delivery);
        if (roundRobinCandidates.length >= limit) break;
      }
    }
    const deliveries: Array<Doc<"notificationDeliveries">> = [];
    const selectedUsers = new Set<string>();
    for (const delivery of roundRobinCandidates) {
      if (
        delivery.leaseExpiresAt !== undefined &&
        delivery.leaseExpiresAt > args.now
      ) {
        continue;
      }
      if (!(await reminderDeliveryIsCurrent(ctx, delivery))) {
        continue;
      }
      await ctx.db.patch(delivery._id, {
        leaseId: args.leaseId,
        leaseExpiresAt: args.leaseExpiresAt,
      });
      deliveries.push((await ctx.db.get(delivery._id))!);
      selectedUsers.add(delivery.userId as string);
    }
    for (const queue of queueRows) {
      await refreshPushWorkQueue(ctx, queue.userId);
      if (selectedUsers.has(queue.userId as string)) {
        await deferUserWorkQueue(ctx, queue.userId, "push", args.now + 1);
      }
    }
    return await Promise.all(
      deliveries.map(async (delivery) => {
        const [user, activeSubscriptions] = await Promise.all([
          ctx.db.get(delivery.userId),
          ctx.db
            .query("pushSubscriptions")
            .withIndex("by_user_id_and_revoked_at", (q) =>
              q.eq("userId", delivery.userId).eq("revokedAt", undefined),
            )
            .take(20),
        ]);
        if (user === null || user.deletionRequestedAt !== undefined) {
          return {
            delivery,
            timeZone: "Europe/Berlin",
            hadSuccessfulAttempt: false,
            exhaustedSubscriptionCount: 0,
            subscriptions: [],
          };
        }
        const subscriptionsWithAttempts = await Promise.all(
          activeSubscriptions.map(async (subscription) => ({
            subscription,
            attempt: await ctx.db
              .query("pushAttempts")
              .withIndex("by_delivery_id_and_subscription_id", (q) =>
                q
                  .eq("deliveryId", delivery._id)
                  .eq("subscriptionId", subscription._id),
              )
              .unique(),
          })),
        );
        return {
          delivery,
          timeZone: user?.timeZone ?? "Europe/Berlin",
          exhaustedSubscriptionCount: 0,
          hadSuccessfulAttempt: subscriptionsWithAttempts.some(
            ({ attempt }) => attempt?.status === "sent",
          ),
          subscriptions: subscriptionsWithAttempts
            .filter(
              ({ attempt }) =>
                attempt?.status !== "sent" && attempt?.status !== "gone",
            )
            .map(({ subscription }) => subscription),
        };
      }),
    );
  },
});

export const validateDeliveryLease = internalMutation({
  args: {
    deliveryId: v.id("notificationDeliveries"),
    leaseId: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      title: v.optional(v.string()),
      body: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const now = Date.now();
    const delivery = await ctx.db.get(args.deliveryId);
    if (
      delivery === null ||
      delivery.status !== "pending" ||
      delivery.leaseId !== args.leaseId ||
      delivery.leaseExpiresAt === undefined ||
      delivery.leaseExpiresAt <= now
    ) {
      return null;
    }
    if (!(await reminderDeliveryIsCurrent(ctx, delivery))) {
      return null;
    }
    const refreshed = await ctx.db.get(delivery._id);
    return refreshed === null
      ? null
      : { title: refreshed.title, body: refreshed.body };
  },
});

export const validateSendTarget = internalMutation({
  args: {
    deliveryId: v.id("notificationDeliveries"),
    leaseId: v.string(),
    subscriptionId: v.id("pushSubscriptions"),
    expectedEndpoint: v.string(),
    expectedP256dh: v.string(),
    expectedAuth: v.string(),
  },
  returns: v.union(
    v.null(),
    v.object({
      title: v.optional(v.string()),
      body: v.optional(v.string()),
      privacy: privacyValidator,
      quietStartMinute: v.optional(v.number()),
      quietEndMinute: v.optional(v.number()),
      timeZone: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    const now = Date.now();
    const [delivery, subscription] = await Promise.all([
      ctx.db.get(args.deliveryId),
      ctx.db.get(args.subscriptionId),
    ]);
    const user = delivery === null ? null : await ctx.db.get(delivery.userId);
    if (
      delivery === null ||
      delivery.status !== "pending" ||
      delivery.leaseId !== args.leaseId ||
      delivery.leaseExpiresAt === undefined ||
      delivery.leaseExpiresAt <= now ||
      user === null ||
      user.deletionRequestedAt !== undefined ||
      subscription === null ||
      subscription.revokedAt !== undefined ||
      subscription.userId !== delivery.userId ||
      subscription.endpoint !== args.expectedEndpoint ||
      subscription.p256dh !== args.expectedP256dh ||
      subscription.auth !== args.expectedAuth ||
      !(await reminderDeliveryIsCurrent(ctx, delivery))
    ) {
      return null;
    }
    const refreshed = await ctx.db.get(delivery._id);
    return refreshed === null
      ? null
      : {
          title: refreshed.title,
          body: refreshed.body,
          privacy: subscription.privacy,
          quietStartMinute: subscription.quietStartMinute,
          quietEndMinute: subscription.quietEndMinute,
          timeZone: user.timeZone,
        };
  },
});

export const recordAttempt = internalMutation({
  args: {
    deliveryId: v.id("notificationDeliveries"),
    subscriptionId: v.id("pushSubscriptions"),
    leaseId: v.string(),
    expectedEndpoint: v.string(),
    expectedP256dh: v.string(),
    expectedAuth: v.string(),
    status: v.union(
      v.literal("sent"),
      v.literal("failed"),
      v.literal("gone"),
    ),
    statusCode: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const [delivery, subscription] = await Promise.all([
      ctx.db.get(args.deliveryId),
      ctx.db.get(args.subscriptionId),
    ]);
    const deliveryUser =
      delivery === null ? null : await ctx.db.get(delivery.userId);
    if (
      delivery === null ||
      delivery.status !== "pending" ||
      delivery.leaseId !== args.leaseId ||
      delivery.leaseExpiresAt === undefined ||
      delivery.leaseExpiresAt <= now ||
      deliveryUser === null ||
      deliveryUser.deletionRequestedAt !== undefined ||
      subscription === null ||
      subscription.userId !== delivery.userId ||
      subscription.endpoint !== args.expectedEndpoint ||
      subscription.p256dh !== args.expectedP256dh ||
      subscription.auth !== args.expectedAuth
    ) {
      return false;
    }
    const existing = await ctx.db
      .query("pushAttempts")
      .withIndex("by_delivery_id_and_subscription_id", (q) =>
        q
          .eq("deliveryId", args.deliveryId)
          .eq("subscriptionId", args.subscriptionId),
      )
      .unique();
    const attempt = {
      status: args.status,
      statusCode: args.statusCode,
      attemptedAt: now,
    };
    if (existing === null) {
      await ctx.db.insert("pushAttempts", {
        deliveryId: args.deliveryId,
        subscriptionId: args.subscriptionId,
        ...attempt,
      });
    } else {
      await ctx.db.patch(existing._id, attempt);
    }
    if (args.status === "gone") {
      await ctx.db.delete(subscription._id);
    } else {
      await ctx.db.patch(subscription._id, {
        failureCount:
          args.status === "sent" ? 0 : subscription.failureCount + 1,
        lastSuccessAt:
          args.status === "sent" ? now : subscription.lastSuccessAt,
        updatedAt: now,
      });
    }
    return true;
  },
});

export const finalizeDelivery = internalMutation({
  args: {
    deliveryId: v.id("notificationDeliveries"),
    leaseId: v.string(),
    targetCount: v.number(),
    exhaustedSubscriptionCount: v.number(),
    hadSuccessfulAttempt: v.boolean(),
    sentCount: v.number(),
    transientFailureCount: v.number(),
    goneCount: v.number(),
    skippedForQuietHours: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const delivery = await ctx.db.get(args.deliveryId);
    if (
      delivery === null ||
      delivery.status !== "pending" ||
      delivery.leaseId !== args.leaseId ||
      delivery.leaseExpiresAt === undefined ||
      delivery.leaseExpiresAt <= Date.now()
    ) {
      return null;
    }
    const now = Date.now();
    const attemptCount = (delivery.attemptCount ?? 0) + 1;
    const transportFailureCount =
      (delivery.transportFailureCount ?? 0) +
      (args.transientFailureCount > 0 ? 1 : 0);
    const deliveredSomewhere = args.hadSuccessfulAttempt || args.sentCount > 0;
    const remainingCount =
      args.transientFailureCount + args.skippedForQuietHours;
    if (remainingCount === 0 && deliveredSomewhere) {
      await ctx.db.patch(delivery._id, {
        status: "sent",
        attemptCount,
        transportFailureCount,
        deliveredAt: now,
        nextAttemptAt: undefined,
        leaseId: undefined,
        leaseExpiresAt: undefined,
        lastError: undefined,
      });
      await refreshPushWorkQueue(ctx, delivery.userId);
      return null;
    }
    if (
      remainingCount === 0 &&
      (args.goneCount > 0 || args.exhaustedSubscriptionCount > 0)
    ) {
      await ctx.db.patch(delivery._id, {
        status: "failed",
        attemptCount,
        transportFailureCount,
        nextAttemptAt: undefined,
        leaseId: undefined,
        leaseExpiresAt: undefined,
        lastError: "Alle Push-Endpunkte sind ungültig oder dauerhaft fehlgeschlagen.",
      });
      await refreshPushWorkQueue(ctx, delivery.userId);
      return null;
    }

    const hasNoDevice =
      args.targetCount === 0 &&
      args.exhaustedSubscriptionCount === 0 &&
      !deliveredSomewhere;
    const noDevicePollCount =
      hasNoDevice
        ? (delivery.noDevicePollCount ?? 0) + 1
        : 0;
    if (
      transportFailureCount >= 6 &&
      args.skippedForQuietHours === 0
    ) {
      await ctx.db.patch(delivery._id, {
        status: deliveredSomewhere ? "sent" : "failed",
        attemptCount,
        transportFailureCount,
        noDevicePollCount,
        deliveredAt: deliveredSomewhere ? now : delivery.deliveredAt,
        nextAttemptAt: undefined,
        leaseId: undefined,
        leaseExpiresAt: undefined,
        lastError: deliveredSomewhere
          ? "Mindestens ein weiteres Gerät war dauerhaft nicht erreichbar."
          : "Push-Zustellung ist nach mehreren Transportversuchen fehlgeschlagen.",
      });
      await refreshPushWorkQueue(ctx, delivery.userId);
      return null;
    }
    if (hasNoDevice && noDevicePollCount >= 96) {
      await ctx.db.patch(delivery._id, {
        status: "failed",
        attemptCount,
        transportFailureCount,
        noDevicePollCount,
        nextAttemptAt: undefined,
        leaseId: undefined,
        leaseExpiresAt: undefined,
        lastError: "Innerhalb von 24 Stunden war kein Push-Gerät verfügbar.",
      });
      await refreshPushWorkQueue(ctx, delivery.userId);
      return null;
    }

    const retryDelay = args.skippedForQuietHours > 0
      ? 5 * 60_000
      : hasNoDevice
        ? 15 * 60_000
        : Math.min(15 * 60_000, 60_000 * 2 ** Math.min(attemptCount - 1, 4));
    await ctx.db.patch(delivery._id, {
      status: "pending",
      attemptCount,
      transportFailureCount,
      noDevicePollCount,
      nextAttemptAt: now + retryDelay,
      leaseId: undefined,
      leaseExpiresAt: undefined,
      lastError: args.skippedForQuietHours > 0
        ? "Zustellung wartet bis nach der Ruhezeit."
        : hasNoDevice
          ? "Noch kein aktives Push-Gerät verfügbar."
          : "Temporärer Push-Fehler; Zustellung wird wiederholt.",
    });
    await refreshPushWorkQueue(ctx, delivery.userId);
    return null;
  },
});
