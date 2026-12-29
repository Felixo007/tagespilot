import { getAuthSessionId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";

import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  query,
} from "./_generated/server";
import {
  DAILY_BACKUP_ALGORITHM,
  DAILY_BACKUP_FORMAT_VERSION,
  decryptBackup,
  encryptBackup,
  parseBackupKeyring,
  type EncryptedBackup,
} from "./backupCrypto";
import {
  DAILY_BACKUP_MAX_ATTEMPTS,
  DAILY_BACKUP_MAX_PLAINTEXT_BYTES,
  DAILY_BACKUP_PAGE_DELAY_MS,
  DAILY_BACKUP_RETENTION_COUNT,
  DAILY_BACKUP_USERS_PER_PAGE,
  dailyBackupRetryDelayMs,
} from "./dailyBackupPolicy";
import { restoreReceiptOperation } from "./backupPolicy";
import {
  assertDateKey,
  assertNonEmptyString,
  berlinDateKey,
  enforceRateLimit,
  insertAuditEvent,
  isLocalDemoDeployment,
  requireUserByKey,
} from "./shared";

const KEYRING_ENV = "TAGESPILOT_BACKUP_KEYRING";
const ACTIVE_KEY_ENV = "TAGESPILOT_BACKUP_ACTIVE_KEY";
const ENCRYPTED_BLOB_MIME = "application/vnd.tagespilot.backup+json";
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const STALE_BACKUP_RUN_MS = 2 * 60 * 60 * 1000;
const FAILURE_MESSAGE =
  "Das tägliche verschlüsselte Backup konnte nicht erstellt werden.";

const backupListItemValidator = v.object({
  backupId: v.id("dailyBackups"),
  backupDateKey: v.string(),
  formatVersion: v.number(),
  algorithm: v.literal("AES-256-GCM"),
  keyVersion: v.string(),
  encryptedByteLength: v.number(),
  plaintextByteLength: v.number(),
  createdAt: v.number(),
  verifiedAt: v.number(),
});

const backupRunStatusValidator = v.union(
  v.literal("pending"),
  v.literal("success"),
  v.literal("error"),
  v.literal("not_configured"),
);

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

function hasBackupConfiguration() {
  try {
    configuredKeyring();
    return true;
  } catch {
    return false;
  }
}

function configuredKeyring() {
  const serializedKeyring = process.env[KEYRING_ENV];
  const activeKeyVersion = process.env[ACTIVE_KEY_ENV];
  if (!serializedKeyring || !activeKeyVersion) {
    throw new Error("Backup-Verschlüsselung ist nicht konfiguriert.");
  }
  return parseBackupKeyring(serializedKeyring, activeKeyVersion);
}

function toListItem(backup: {
  _id: Id<"dailyBackups">;
  backupDateKey: string;
  formatVersion: number;
  algorithm: "AES-256-GCM";
  keyVersion: string;
  encryptedByteLength: number;
  plaintextByteLength: number;
  createdAt: number;
  verifiedAt: number;
}) {
  return {
    backupId: backup._id,
    backupDateKey: backup.backupDateKey,
    formatVersion: backup.formatVersion,
    algorithm: backup.algorithm,
    keyVersion: backup.keyVersion,
    encryptedByteLength: backup.encryptedByteLength,
    plaintextByteLength: backup.plaintextByteLength,
    createdAt: backup.createdAt,
    verifiedAt: backup.verifiedAt,
  };
}

function equalBytes(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function parseEncryptedEnvelope(value: unknown): EncryptedBackup {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Verschlüsseltes Backup besitzt kein gültiges Format.");
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.algorithm !== DAILY_BACKUP_ALGORITHM ||
    typeof candidate.keyVersion !== "string" ||
    typeof candidate.iv !== "string" ||
    typeof candidate.ciphertext !== "string"
  ) {
    throw new Error("Verschlüsseltes Backup besitzt kein gültiges Format.");
  }
  return {
    algorithm: candidate.algorithm,
    keyVersion: candidate.keyVersion,
    iv: candidate.iv,
    ciphertext: candidate.ciphertext,
  };
}

export const list = query({
  args: { userKey: v.string(), limit: v.optional(v.number()) },
  returns: v.object({
    configured: v.boolean(),
    backups: v.array(backupListItemValidator),
    lastRun: v.optional(
      v.object({
        backupDateKey: v.string(),
        status: backupRunStatusValidator,
        attempt: v.number(),
        startedAt: v.number(),
        completedAt: v.optional(v.number()),
        errorMessage: v.optional(v.string()),
        failureStage: v.optional(v.string()),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const limit = args.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) {
      throw new ConvexError("limit muss zwischen 1 und 30 liegen.");
    }
    const [backups, latestRuns] = await Promise.all([
      ctx.db
        .query("dailyBackups")
        .withIndex("by_user_id_and_created_at", (q) =>
          q.eq("userId", user._id),
        )
        .order("desc")
        .take(limit),
      ctx.db
        .query("dailyBackupRuns")
        .withIndex("by_user_id_and_started_at", (q) =>
          q.eq("userId", user._id),
        )
        .order("desc")
        .take(1),
    ]);
    const lastRun = latestRuns[0];
    return {
      configured: hasBackupConfiguration(),
      backups: backups.map(toListItem),
      lastRun:
        lastRun === undefined
          ? undefined
          : {
              backupDateKey: lastRun.backupDateKey,
              status: lastRun.status,
              attempt: lastRun.attempt,
              startedAt: lastRun.startedAt,
              completedAt: lastRun.completedAt,
              errorMessage: lastRun.errorMessage,
              failureStage: lastRun.failureStage,
            },
    };
  },
});

export const enqueueDailyBackups = internalMutation({
  args: {},
  returns: v.object({ configured: v.boolean(), scheduled: v.boolean() }),
  handler: async (ctx) => {
    const configured = hasBackupConfiguration();
    const now = Date.now();
    await ctx.scheduler.runAfter(0, internal.dailyBackups.enqueueUserPage, {
      cursor: null,
      backupDateKey: berlinDateKey(now),
      startedAt: now,
      configured,
    });
    return { configured, scheduled: true };
  },
});

export const enqueueUserPage = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    backupDateKey: v.string(),
    startedAt: v.number(),
    configured: v.boolean(),
  },
  returns: v.object({ users: v.number(), scheduled: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const backupDateKey = assertDateKey(args.backupDateKey);
    const page = await ctx.db.query("users").paginate({
      cursor: args.cursor,
      numItems: DAILY_BACKUP_USERS_PER_PAGE,
    });
    let scheduled = 0;
    for (const user of page.page) {
      if (user.deletionRequestedAt !== undefined) continue;
      const existingRun = await ctx.db
        .query("dailyBackupRuns")
        .withIndex("by_user_id_and_backup_date_key", (q) =>
          q.eq("userId", user._id).eq("backupDateKey", backupDateKey),
        )
        .unique();
      if (existingRun !== null) continue;
      if (!args.configured) {
        const runStartedAt = Date.now();
        await ctx.db.insert("dailyBackupRuns", {
          userId: user._id,
          backupDateKey,
          status: "not_configured",
          attempt: 0,
          startedAt: runStartedAt,
          completedAt: runStartedAt,
          errorMessage: "Tägliche Backup-Verschlüsselung ist nicht konfiguriert.",
          failureStage: "configuration",
        });
        await insertAuditEvent(ctx, {
          userId: user._id,
          kind: "backup.daily_not_configured",
          summary: "Tägliche Backup-Verschlüsselung ist nicht konfiguriert.",
          createdAt: runStartedAt,
        });
        const oldRuns = await ctx.db
          .query("dailyBackupRuns")
          .withIndex("by_user_id_and_started_at", (q) =>
            q.eq("userId", user._id),
          )
          .order("desc")
          .take(DAILY_BACKUP_RETENTION_COUNT + 10);
        for (const oldRun of oldRuns.slice(DAILY_BACKUP_RETENTION_COUNT)) {
          await ctx.db.delete(oldRun._id);
        }
        continue;
      }
      const runStartedAt = Date.now();
      const runId = await ctx.db.insert("dailyBackupRuns", {
        userId: user._id,
        backupDateKey,
        status: "pending",
        attempt: 0,
        startedAt: runStartedAt,
      });
      await ctx.scheduler.runAfter(
        scheduled * 1_000,
        internal.dailyBackups.createEncryptedDailyBackup,
        {
          userId: user._id,
          runId,
          backupDateKey,
          attempt: 0,
        },
      );
      scheduled += 1;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        DAILY_BACKUP_PAGE_DELAY_MS,
        internal.dailyBackups.enqueueUserPage,
        {
        cursor: page.continueCursor,
        backupDateKey,
        startedAt: args.startedAt,
        configured: args.configured,
        },
      );
    }
    return { users: page.page.length, scheduled, done: page.isDone };
  },
});

export const commitBackup = internalMutation({
  args: {
    userId: v.id("users"),
    runId: v.id("dailyBackupRuns"),
    backupDateKey: v.string(),
    attempt: v.number(),
    storageId: v.id("_storage"),
    formatVersion: v.number(),
    keyVersion: v.string(),
    iv: v.string(),
    encryptedByteLength: v.number(),
    plaintextByteLength: v.number(),
    verifiedAt: v.number(),
  },
  returns: v.object({ backupId: v.id("dailyBackups"), created: v.boolean() }),
  handler: async (ctx, args) => {
    const backupDateKey = assertDateKey(args.backupDateKey);
    const user = await ctx.db.get(args.userId);
    const run = await ctx.db.get(args.runId);
    if (
      user === null ||
      user.deletionRequestedAt !== undefined ||
      run === null ||
      run.userId !== args.userId ||
      run.backupDateKey !== backupDateKey ||
      run.status !== "pending" ||
      run.attempt !== args.attempt
    ) {
      throw new ConvexError("Backup-Lauf ist nicht mehr gültig.");
    }
    const existing = await ctx.db
      .query("dailyBackups")
      .withIndex("by_user_id_and_backup_date_key", (q) =>
        q.eq("userId", args.userId).eq("backupDateKey", backupDateKey),
      )
      .unique();
    const now = Date.now();
    if (existing !== null) {
      await ctx.storage.delete(args.storageId);
      await ctx.db.patch(run._id, {
        status: "success",
        backupId: existing._id,
        completedAt: now,
        errorMessage: undefined,
        failureStage: undefined,
      });
      return { backupId: existing._id, created: false };
    }

    const backupId = await ctx.db.insert("dailyBackups", {
      userId: args.userId,
      backupDateKey,
      storageId: args.storageId,
      formatVersion: args.formatVersion,
      algorithm: DAILY_BACKUP_ALGORITHM,
      keyVersion: assertNonEmptyString(args.keyVersion, "keyVersion", 64),
      iv: assertNonEmptyString(args.iv, "iv", 64),
      encryptedByteLength: args.encryptedByteLength,
      plaintextByteLength: args.plaintextByteLength,
      createdAt: now,
      verifiedAt: args.verifiedAt,
    });
    await ctx.db.patch(run._id, {
      status: "success",
      backupId,
      completedAt: now,
      errorMessage: undefined,
      failureStage: undefined,
    });

    const retainedBackups = await ctx.db
      .query("dailyBackups")
      .withIndex("by_user_id_and_created_at", (q) =>
        q.eq("userId", args.userId),
      )
      .order("desc")
      .take(DAILY_BACKUP_RETENTION_COUNT + 10);
    for (const expired of retainedBackups.slice(DAILY_BACKUP_RETENTION_COUNT)) {
      await ctx.storage.delete(expired.storageId);
      await ctx.db.delete(expired._id);
    }
    const retainedRuns = await ctx.db
      .query("dailyBackupRuns")
      .withIndex("by_user_id_and_started_at", (q) =>
        q.eq("userId", args.userId),
      )
      .order("desc")
      .take(DAILY_BACKUP_RETENTION_COUNT + 10);
    for (const expired of retainedRuns.slice(DAILY_BACKUP_RETENTION_COUNT)) {
      await ctx.db.delete(expired._id);
    }
    await insertAuditEvent(ctx, {
      userId: args.userId,
      kind: "backup.daily_created",
      entityId: backupId,
      summary: `Verschlüsseltes Tagesbackup ${backupDateKey} erstellt`,
      createdAt: now,
    });
    return { backupId, created: true };
  },
});

export const recordFailure = internalMutation({
  args: {
    userId: v.id("users"),
    runId: v.id("dailyBackupRuns"),
    backupDateKey: v.string(),
    attempt: v.number(),
    failureStage: v.string(),
  },
  returns: v.object({ retryScheduled: v.boolean() }),
  handler: async (ctx, args) => {
    const backupDateKey = assertDateKey(args.backupDateKey);
    const [user, run] = await Promise.all([
      ctx.db.get(args.userId),
      ctx.db.get(args.runId),
    ]);
    if (
      user === null ||
      user.deletionRequestedAt !== undefined ||
      run === null ||
      run.userId !== args.userId ||
      run.backupDateKey !== backupDateKey ||
      run.status !== "pending" ||
      run.attempt !== args.attempt
    ) {
      return { retryScheduled: false };
    }
    const nextAttempt = args.attempt + 1;
    if (nextAttempt < DAILY_BACKUP_MAX_ATTEMPTS) {
      await ctx.db.patch(run._id, {
        status: "pending",
        attempt: nextAttempt,
        errorMessage: FAILURE_MESSAGE,
        failureStage: args.failureStage,
      });
      await ctx.scheduler.runAfter(
        dailyBackupRetryDelayMs(args.attempt),
        internal.dailyBackups.createEncryptedDailyBackup,
        {
          userId: args.userId,
          runId: args.runId,
          backupDateKey,
          attempt: nextAttempt,
        },
      );
      return { retryScheduled: true };
    }
    const now = Date.now();
    await ctx.db.patch(run._id, {
      status: "error",
      attempt: args.attempt,
      completedAt: now,
      errorMessage: FAILURE_MESSAGE,
      failureStage: args.failureStage,
    });
    await insertAuditEvent(ctx, {
      userId: args.userId,
      kind: "backup.daily_failed",
      entityId: run._id,
      summary: FAILURE_MESSAGE,
      createdAt: now,
    });
    return { retryScheduled: false };
  },
});

export const reconcileStaleRuns = internalMutation({
  args: {},
  returns: v.object({ inspected: v.number(), reconciliationsScheduled: v.number() }),
  handler: async (ctx) => {
    const staleRuns = await ctx.db
      .query("dailyBackupRuns")
      .withIndex("by_status_and_started_at", (q) =>
        q.eq("status", "pending").lt("startedAt", Date.now() - STALE_BACKUP_RUN_MS),
      )
      .take(25);
    for (const run of staleRuns) {
      await ctx.scheduler.runAfter(0, internal.dailyBackups.recordFailure, {
        userId: run.userId,
        runId: run._id,
        backupDateKey: run.backupDateKey,
        attempt: run.attempt,
        failureStage: "watchdog",
      });
    }
    return {
      inspected: staleRuns.length,
      reconciliationsScheduled: staleRuns.length,
    };
  },
});

export const createEncryptedDailyBackup = internalAction({
  args: {
    userId: v.id("users"),
    runId: v.id("dailyBackupRuns"),
    backupDateKey: v.string(),
    attempt: v.number(),
  },
  returns: v.object({ created: v.boolean(), retryScheduled: v.boolean() }),
  handler: async (ctx, args): Promise<{
    created: boolean;
    retryScheduled: boolean;
  }> => {
    let storageId: Id<"_storage"> | undefined;
    let failureStage = "configuration";
    try {
      const backupDateKey = assertDateKey(args.backupDateKey);
      const keyring = configuredKeyring();
      failureStage = "snapshot";
      const snapshot = await ctx.runQuery(
        internal.backup.exportSnapshotForDailyBackup,
        { userId: args.userId, now: Date.now() },
      );
      const plaintext = new TextEncoder().encode(JSON.stringify(snapshot));
      if (plaintext.byteLength > DAILY_BACKUP_MAX_PLAINTEXT_BYTES) {
        throw new Error("Backup-Snapshot überschreitet die Größenbegrenzung.");
      }
      const context = {
        userId: String(args.userId),
        backupDateKey,
        formatVersion: DAILY_BACKUP_FORMAT_VERSION,
      };
      failureStage = "encryption";
      const encrypted = await encryptBackup(plaintext, context, keyring);
      failureStage = "verification";
      const verification = await decryptBackup(encrypted, context, keyring);
      if (!equalBytes(plaintext, verification)) {
        throw new Error("Backup-Probeentschlüsselung ist fehlgeschlagen.");
      }
      const encryptedBlob = new Blob([JSON.stringify(encrypted)], {
        type: ENCRYPTED_BLOB_MIME,
      });
      failureStage = "storage";
      storageId = await ctx.storage.store(encryptedBlob);
      failureStage = "commit";
      const committed: { backupId: Id<"dailyBackups">; created: boolean } =
        await ctx.runMutation(internal.dailyBackups.commitBackup, {
          userId: args.userId,
          runId: args.runId,
          backupDateKey,
          attempt: args.attempt,
          storageId,
          formatVersion: DAILY_BACKUP_FORMAT_VERSION,
          keyVersion: encrypted.keyVersion,
          iv: encrypted.iv,
          encryptedByteLength: encryptedBlob.size,
          plaintextByteLength: plaintext.byteLength,
          verifiedAt: Date.now(),
        });
      return { created: committed.created, retryScheduled: false };
    } catch {
      if (storageId !== undefined) {
        try {
          await ctx.storage.delete(storageId);
        } catch {
          // The orphan sweeper removes a blob if cleanup itself is interrupted.
        }
      }
      const failure: { retryScheduled: boolean } = await ctx.runMutation(
        internal.dailyBackups.recordFailure,
        {
          userId: args.userId,
          runId: args.runId,
          backupDateKey: args.backupDateKey,
          attempt: args.attempt,
          failureStage,
        },
      );
      return { created: false, retryScheduled: failure.retryScheduled };
    }
  },
});

export const enqueueOrphanSweep = internalMutation({
  args: {},
  returns: v.object({ scheduled: v.boolean() }),
  handler: async (ctx) => {
    await ctx.scheduler.runAfter(0, internal.dailyBackups.sweepOrphanedStoragePage, {
      cursor: null,
      cutoff: Date.now() - ORPHAN_GRACE_MS,
    });
    return { scheduled: true };
  },
});

export const sweepOrphanedStoragePage = internalMutation({
  args: {
    cursor: v.union(v.string(), v.null()),
    cutoff: v.number(),
  },
  returns: v.object({ scanned: v.number(), deleted: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const page = await ctx.db.system.query("_storage").paginate({
      cursor: args.cursor,
      numItems: 100,
    });
    let deleted = 0;
    for (const storedFile of page.page) {
      if (
        storedFile.contentType !== ENCRYPTED_BLOB_MIME ||
        storedFile._creationTime > args.cutoff
      ) {
        continue;
      }
      const reference = await ctx.db
        .query("dailyBackups")
        .withIndex("by_storage_id", (q) => q.eq("storageId", storedFile._id))
        .unique();
      if (reference === null) {
        await ctx.storage.delete(storedFile._id);
        deleted += 1;
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.dailyBackups.sweepOrphanedStoragePage,
        { cursor: page.continueCursor, cutoff: args.cutoff },
      );
    }
    return { scanned: page.page.length, deleted, done: page.isDone };
  },
});

export const acquireRestoreLease = internalMutation({
  args: {
    userKey: v.string(),
    backupId: v.id("dailyBackups"),
    mutationId: v.string(),
    mode: v.union(v.literal("missing_only"), v.literal("overwrite")),
  },
  returns: v.union(
    v.object({ deduplicated: v.literal(true) }),
    v.object({
      deduplicated: v.literal(false),
      userId: v.id("users"),
      storageId: v.id("_storage"),
      backupDateKey: v.string(),
      formatVersion: v.number(),
      algorithm: v.literal("AES-256-GCM"),
      keyVersion: v.string(),
      iv: v.string(),
      plaintextByteLength: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const mutationId = assertNonEmptyString(args.mutationId, "mutationId", 128);
    const receiptOperation = restoreReceiptOperation(
      args.mode,
      String(args.backupId),
    );
    const existingReceipt = await ctx.db
      .query("mutationReceipts")
      .withIndex("by_user_id_and_mutation_id", (q) =>
        q.eq("userId", user._id).eq("mutationId", mutationId),
      )
      .unique();
    if (
      existingReceipt !== null &&
      existingReceipt.operation !== receiptOperation
    ) {
      throw new ConvexError(
        "Diese mutationId wurde bereits für eine andere Operation verwendet.",
      );
    }
    if (existingReceipt !== null) {
      return { deduplicated: true as const };
    }
    if (existingReceipt === null) {
      await enforceRateLimit(
        ctx,
        user._id,
        "encrypted-backup-restore",
        3,
        60 * 60 * 1000,
      );
    }
    if (
      existingReceipt === null &&
      args.mode === "overwrite" &&
      !isLocalDemoDeployment()
    ) {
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
    const backup = await ctx.db.get(args.backupId);
    if (backup === null || backup.userId !== user._id) {
      throw new ConvexError("Backup wurde nicht gefunden.");
    }
    return {
      deduplicated: false as const,
      userId: user._id,
      storageId: backup.storageId,
      backupDateKey: backup.backupDateKey,
      formatVersion: backup.formatVersion,
      algorithm: backup.algorithm,
      keyVersion: backup.keyVersion,
      iv: backup.iv,
      plaintextByteLength: backup.plaintextByteLength,
    };
  },
});

export const restoreEncryptedBackup = action({
  args: {
    userKey: v.string(),
    backupId: v.id("dailyBackups"),
    mutationId: v.string(),
    mode: v.optional(v.union(v.literal("missing_only"), v.literal("overwrite"))),
    confirmation: v.literal("BACKUP WIEDERHERSTELLEN"),
  },
  returns: restoreResultValidator,
  handler: async (ctx, args): Promise<{
    deduplicated: boolean;
    inserted: number;
    updated: number;
    skipped: number;
    remindersRestored: number;
    linksRestored: number;
    recurrenceCleanupScheduled: number;
    templatesInserted: number;
    templatesUpdated: number;
    templatesSkipped: number;
    templateItemsRestored: number;
  }> => {
    const mode = args.mode ?? "missing_only";
    const backup = await ctx.runMutation(
      internal.dailyBackups.acquireRestoreLease,
      {
        userKey: args.userKey,
        backupId: args.backupId,
        mutationId: args.mutationId,
        mode,
      },
    );
    if (backup.deduplicated) {
      return {
        deduplicated: true,
        inserted: 0,
        updated: 0,
        skipped: 0,
        remindersRestored: 0,
        linksRestored: 0,
        recurrenceCleanupScheduled: 0,
        templatesInserted: 0,
        templatesUpdated: 0,
        templatesSkipped: 0,
        templateItemsRestored: 0,
      };
    }
    const blob = await ctx.storage.get(backup.storageId);
    if (blob === null) throw new ConvexError("Backup-Datei fehlt.");
    const encrypted = parseEncryptedEnvelope(JSON.parse(await blob.text()));
    if (
      encrypted.algorithm !== backup.algorithm ||
      encrypted.keyVersion !== backup.keyVersion ||
      encrypted.iv !== backup.iv
    ) {
      throw new ConvexError("Backup-Metadaten stimmen nicht überein.");
    }
    const plaintext = await decryptBackup(
      encrypted,
      {
        userId: String(backup.userId),
        backupDateKey: backup.backupDateKey,
        formatVersion: backup.formatVersion,
      },
      configuredKeyring(),
    );
    if (plaintext.byteLength !== backup.plaintextByteLength) {
      throw new ConvexError("Backup-Länge stimmt nicht überein.");
    }
    const snapshot = JSON.parse(new TextDecoder().decode(plaintext));
    return await ctx.runMutation(api.backup.restoreSnapshot, {
      userKey: args.userKey,
      mutationId: assertNonEmptyString(args.mutationId, "mutationId", 128),
      mode,
      confirmation: args.confirmation,
      sourceBackupId: args.backupId,
      snapshot,
    });
  },
});
