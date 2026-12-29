import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, mutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";

const BATCH_SIZE = 40;
const LAST_STAGE = 31;

async function scheduleStage(
  ctx: MutationCtx,
  userId: Id<"users">,
  stage: number,
) {
  await ctx.scheduler.runAfter(0, internal.account.purgeAccountStage, {
    userId,
    stage,
  });
}

export const requestDeletion = mutation({
  args: { confirmation: v.literal("KONTO LÖSCHEN") },
  returns: v.object({ scheduled: v.boolean(), deduplicated: v.boolean() }),
  handler: async (ctx) => {
    const rawUserId = await getAuthUserId(ctx);
    if (rawUserId === null) {
      throw new ConvexError(
        "Die Kontolöschung erfordert eine bestätigte Passkey-Anmeldung.",
      );
    }
    const userId = ctx.db.normalizeId("users", rawUserId);
    if (userId === null) throw new ConvexError("Benutzerkonto ist ungültig.");
    const rawSessionId = await getAuthSessionId(ctx);
    const sessionId =
      rawSessionId === null
        ? null
        : ctx.db.normalizeId("authSessions", rawSessionId);
    if (sessionId === null) {
      throw new ConvexError(
        "Die Kontolöschung erfordert eine aktive Passkey-Sitzung.",
      );
    }
    const session = await ctx.db.get(sessionId);
    if (session === null || session.userId !== userId) {
      throw new ConvexError("Die angemeldete Sitzung wurde bereits beendet.");
    }
    if (Date.now() - session._creationTime > 10 * 60 * 1000) {
      throw new ConvexError(
        "Die Kontolöschung erfordert eine höchstens zehn Minuten alte Passkey-Anmeldung.",
      );
    }
    const sessionDevices = await ctx.db
      .query("devices")
      .withIndex("by_user_id_and_auth_session_id", (q) =>
        q.eq("userId", userId).eq("authSessionId", sessionId),
      )
      .take(50);
    if (sessionDevices.some((device) => device.revokedAt !== undefined)) {
      throw new ConvexError("Dieses Gerät wurde bereits abgemeldet.");
    }
    const user = await ctx.db.get(userId);
    if (user === null) return { scheduled: false, deduplicated: true };
    const existingJob = await ctx.db
      .query("accountDeletionJobs")
      .withIndex("by_user_id", (q) => q.eq("userId", userId))
      .unique();
    if (user.deletionRequestedAt !== undefined) {
      const stage = existingJob?.stage ?? 0;
      if (existingJob === null) {
        await ctx.db.insert("accountDeletionJobs", {
          userId,
          stage,
          updatedAt: Date.now(),
        });
      }
      await scheduleStage(ctx, userId, stage);
      return { scheduled: true, deduplicated: true };
    }

    const now = Date.now();
    await ctx.db.patch(userId, { deletionRequestedAt: now });
    if (existingJob === null) {
      await ctx.db.insert("accountDeletionJobs", {
        userId,
        stage: 0,
        updatedAt: now,
      });
    } else {
      await ctx.db.patch(existingJob._id, { stage: 0, updatedAt: now });
    }
    await scheduleStage(ctx, userId, 0);
    return { scheduled: true, deduplicated: false };
  },
});

export const purgeAccountStage = internalMutation({
  args: { userId: v.id("users"), stage: v.number() },
  returns: v.object({ complete: v.boolean(), stage: v.number(), deleted: v.number() }),
  handler: async (ctx, args) => {
    if (!Number.isInteger(args.stage) || args.stage < 0 || args.stage > LAST_STAGE) {
      throw new ConvexError("Ungültige Kontolöschungsphase.");
    }
    const user = await ctx.db.get(args.userId);
    if (user === null) {
      return { complete: true, stage: args.stage, deleted: 0 };
    }
    if (user.deletionRequestedAt === undefined) {
      throw new ConvexError("Kontolöschung wurde nicht bestätigt.");
    }
    let job = await ctx.db
      .query("accountDeletionJobs")
      .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
      .unique();
    if (job === null) {
      const jobId = await ctx.db.insert("accountDeletionJobs", {
        userId: args.userId,
        stage: args.stage,
        updatedAt: Date.now(),
      });
      job = (await ctx.db.get(jobId))!;
    }
    if (args.stage < job.stage) {
      return { complete: false, stage: args.stage, deleted: 0 };
    }
    if (args.stage > job.stage) {
      throw new ConvexError("Kontolöschungsphase liegt vor dem gespeicherten Fortschritt.");
    }

    let deleted = 0;
    let hasMore = false;

    switch (args.stage) {
      case 0: {
        const rows = await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_user_id_and_created_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(1);
        for (const row of rows) {
          const attempts = await ctx.db
            .query("pushAttempts")
            .withIndex("by_delivery_id_and_subscription_id", (q) =>
              q.eq("deliveryId", row._id),
            )
            .take(BATCH_SIZE);
          for (const attempt of attempts) await ctx.db.delete(attempt._id);
          deleted += attempts.length;
          if (attempts.length < BATCH_SIZE) {
            await ctx.db.delete(row._id);
            deleted += 1;
          }
        }
        hasMore = rows.length > 0;
        break;
      }
      case 1: {
        const rows = await ctx.db
          .query("reminders")
          .withIndex("by_user_id_and_trigger_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 2: {
        const rows = await ctx.db
          .query("taskUntisLinks")
          .withIndex("by_user_id_and_task_id", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 3: {
        const rows = await ctx.db
          .query("dayTemplateItems")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 4: {
        const rows = await ctx.db
          .query("pushSubscriptions")
          .withIndex("by_user_id_and_revoked_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 5: {
        const rows = await ctx.db
          .query("devices")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 6: {
        const rows = await ctx.db
          .query("tasks")
          .withIndex("by_user_id_and_change_sequence", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 7: {
        const rows = await ctx.db
          .query("recurrenceRules")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 8: {
        const rows = await ctx.db
          .query("dayTemplates")
          .withIndex("by_user_id_and_is_archived", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 9: {
        const rows = await ctx.db
          .query("untisPeriods")
          .withIndex("by_user_id_and_date_key", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 10: {
        const rows = await ctx.db
          .query("untisConnections")
          .withIndex("by_user_id_and_provider", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 11: {
        const rows = await ctx.db
          .query("syncCursors")
          .withIndex("by_user_id_and_source", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 12: {
        const rows = await ctx.db
          .query("mutationReceipts")
          .withIndex("by_user_id_and_created_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 13: {
        const rows = await ctx.db
          .query("rateLimitBuckets")
          .withIndex("by_user_id_and_key", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 14: {
        const rows = await ctx.db
          .query("syncRuns")
          .withIndex("by_user_id_and_started_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 15: {
        const rows = await ctx.db
          .query("auditEvents")
          .withIndex("by_user_id_and_created_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 16: {
        const rows = await ctx.db
          .query("passkeyCredentials")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 17:
      case 18:
      case 22:
      case 23: {
        const kind = args.stage === 17 || args.stage === 22
          ? "register"
          : "authenticate";
        const rows = user.email === undefined
          ? []
          : await ctx.db
              .query("passkeyChallenges")
              .withIndex(
                "by_kind_and_normalized_email_and_expires_at",
                (q) => q.eq("kind", kind).eq("normalizedEmail", user.email),
              )
              .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 19: {
        const rows = await ctx.db
          .query("authAccounts")
          .withIndex("userIdAndProvider", (q) =>
            q.eq("userId", args.userId),
          )
          .take(1);
        for (const row of rows) {
          const verificationCodes = await ctx.db
            .query("authVerificationCodes")
            .withIndex("accountId", (q) => q.eq("accountId", row._id))
            .take(BATCH_SIZE);
          for (const code of verificationCodes) await ctx.db.delete(code._id);
          deleted += verificationCodes.length;
          if (verificationCodes.length < BATCH_SIZE) {
            await ctx.db.delete(row._id);
            deleted += 1;
          }
        }
        hasMore = rows.length > 0;
        break;
      }
      case 20: {
        const rows = await ctx.db
          .query("authSessions")
          .withIndex("userId", (q) => q.eq("userId", args.userId))
          .take(1);
        for (const row of rows) {
          const refreshTokens = await ctx.db
            .query("authRefreshTokens")
            .withIndex("sessionId", (q) => q.eq("sessionId", row._id))
            .take(BATCH_SIZE);
          for (const token of refreshTokens) await ctx.db.delete(token._id);
          deleted += refreshTokens.length;
          if (refreshTokens.length < BATCH_SIZE) {
            await ctx.db.delete(row._id);
            deleted += 1;
          }
        }
        hasMore = rows.length > 0;
        break;
      }
      case 21: {
        const rows = user.email === undefined
          ? []
          : await ctx.db
              .query("authRateLimits")
              .withIndex("identifier", (q) => q.eq("identifier", user.email!))
              .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 24: {
        const rows = await ctx.db
          .query("syncFullRefreshItems")
          .withIndex("by_user_id_and_batch_id", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 25: {
        const rows = await ctx.db
          .query("syncFullRefreshBatches")
          .withIndex("by_user_id_and_started_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 26: {
        const rows = await ctx.db
          .query("dailyBackupRuns")
          .withIndex("by_user_id_and_started_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 27: {
        const rows = await ctx.db
          .query("dailyBackups")
          .withIndex("by_user_id_and_created_at", (q) =>
            q.eq("userId", args.userId),
          )
          .take(BATCH_SIZE);
        for (const row of rows) {
          await ctx.storage.delete(row.storageId);
          await ctx.db.delete(row._id);
        }
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 28: {
        const rows = await ctx.db
          .query("userWorkQueues")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 29: {
        const rows = await ctx.db
          .query("taskChangeWindows")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 30: {
        const rows = await ctx.db
          .query("untisDayObservationFences")
          .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
          .take(BATCH_SIZE);
        for (const row of rows) await ctx.db.delete(row._id);
        deleted = rows.length;
        hasMore = rows.length === BATCH_SIZE;
        break;
      }
      case 31:
        await ctx.db.delete(job._id);
        await ctx.db.delete(args.userId);
        return { complete: true, stage: args.stage, deleted: 1 };
    }

    const nextStage = hasMore ? args.stage : args.stage + 1;
    await ctx.db.patch(job._id, { stage: nextStage, updatedAt: Date.now() });
    await scheduleStage(ctx, args.userId, nextStage);
    return { complete: false, stage: args.stage, deleted };
  },
});

export const reconcileDeletionJobs = internalMutation({
  args: {},
  returns: v.object({ scheduled: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    const stale = await ctx.db
      .query("accountDeletionJobs")
      .withIndex("by_updated_at", (q) => q.lt("updatedAt", now - 30 * 60_000))
      .order("asc")
      .take(50);
    for (const job of stale) {
      const user = await ctx.db.get(job.userId);
      if (user === null || user.deletionRequestedAt === undefined) {
        await ctx.db.delete(job._id);
        continue;
      }
      await ctx.db.patch(job._id, { updatedAt: now });
      await scheduleStage(ctx, job.userId, job.stage);
    }
    return { scheduled: stale.length };
  },
});
