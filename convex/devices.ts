import { getAuthSessionId } from "@convex-dev/auth/server";
import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./_generated/server";
import {
  assertNonEmptyString,
  enforceRateLimit,
  requireUserByKey,
} from "./shared";

const platformValidator = v.union(
  v.literal("web"),
  v.literal("android"),
  v.literal("windows"),
);

const deviceValidator = v.object({
  _id: v.id("devices"),
  deviceKey: v.string(),
  name: v.string(),
  platform: platformValidator,
  lastSeenAt: v.number(),
  revokedAt: v.optional(v.number()),
  createdAt: v.number(),
});

function toOutput(device: {
  _id: import("./_generated/dataModel").Id<"devices">;
  deviceKey: string;
  name: string;
  platform: "web" | "android" | "windows";
  lastSeenAt: number;
  revokedAt?: number;
  createdAt: number;
}) {
  return {
    _id: device._id,
    deviceKey: device.deviceKey,
    name: device.name,
    platform: device.platform,
    lastSeenAt: device.lastSeenAt,
    revokedAt: device.revokedAt,
    createdAt: device.createdAt,
  };
}

export const list = query({
  args: { userKey: v.string() },
  returns: v.array(deviceValidator),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q) => q.eq("userId", user._id))
      .take(50);
    return devices.sort((a, b) => b.lastSeenAt - a.lastSeenAt).map(toOutput);
  },
});

export const register = mutation({
  args: {
    userKey: v.string(),
    deviceKey: v.string(),
    name: v.string(),
    platform: platformValidator,
  },
  returns: deviceValidator,
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(
      ctx,
      user._id,
      "device-management",
      30,
      60 * 60 * 1000,
    );
    const deviceKey = assertNonEmptyString(args.deviceKey, "deviceKey", 128);
    const name = assertNonEmptyString(args.name, "Gerätename", 100);
    const now = Date.now();
    const authSessionId = await getAuthSessionId(ctx);
    const existing = await ctx.db
      .query("devices")
      .withIndex("by_user_id_and_device_key", (q) =>
        q.eq("userId", user._id).eq("deviceKey", deviceKey),
      )
      .unique();
    if (existing === null) {
      const registeredDevices = await ctx.db
        .query("devices")
        .withIndex("by_user_id", (q) => q.eq("userId", user._id))
        .take(50);
      if (registeredDevices.length >= 50) {
        throw new ConvexError(
          "Es können höchstens 50 Geräte registriert werden.",
        );
      }
      const id = await ctx.db.insert("devices", {
        userId: user._id,
        authSessionId: authSessionId ?? undefined,
        deviceKey,
        name,
        platform: args.platform,
        lastSeenAt: now,
        createdAt: now,
      });
      return toOutput((await ctx.db.get(id))!);
    }
    await ctx.db.patch(existing._id, {
      name,
      platform: args.platform,
      lastSeenAt: now,
      revokedAt: undefined,
      authSessionId: authSessionId ?? undefined,
    });
    return toOutput((await ctx.db.get(existing._id))!);
  },
});

export const revoke = mutation({
  args: { userKey: v.string(), deviceKey: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    await enforceRateLimit(
      ctx,
      user._id,
      "device-management",
      30,
      60 * 60 * 1000,
    );
    const deviceKey = assertNonEmptyString(args.deviceKey, "deviceKey", 128);
    const [device, push] = await Promise.all([
      ctx.db
        .query("devices")
        .withIndex("by_user_id_and_device_key", (q) =>
          q.eq("userId", user._id).eq("deviceKey", deviceKey),
        )
        .unique(),
      ctx.db
        .query("pushSubscriptions")
        .withIndex("by_user_id_and_device_key", (q) =>
          q.eq("userId", user._id).eq("deviceKey", deviceKey),
        )
        .unique(),
    ]);
    const now = Date.now();
    if (device !== null) await ctx.db.patch(device._id, { revokedAt: now });
    if (push !== null) {
      await ctx.db.patch(push._id, { revokedAt: now, updatedAt: now });
    }
    if (device?.authSessionId !== undefined) {
      const session = await ctx.db.get(device.authSessionId);
      if (session !== null && session.userId === user._id) {
        await ctx.db.delete(session._id);
        await ctx.scheduler.runAfter(
          0,
          internal.devices.cleanupRevokedSessionTokens,
          { sessionId: device.authSessionId },
        );
      }
    }
    return null;
  },
});

export const cleanupRevokedSessionTokens = internalMutation({
  args: { sessionId: v.id("authSessions") },
  returns: v.object({ deleted: v.number(), complete: v.boolean() }),
  handler: async (ctx, args) => {
    const tokens = await ctx.db
      .query("authRefreshTokens")
      .withIndex("sessionId", (q) => q.eq("sessionId", args.sessionId))
      .take(100);
    for (const token of tokens) await ctx.db.delete(token._id);
    const complete = tokens.length < 100;
    if (!complete) {
      await ctx.scheduler.runAfter(
        0,
        internal.devices.cleanupRevokedSessionTokens,
        { sessionId: args.sessionId },
      );
    }
    return { deleted: tokens.length, complete };
  },
});
