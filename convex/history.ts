import { ConvexError, v } from "convex/values";

import { query } from "./_generated/server";
import { requireUserByKey } from "./shared";

export const list = query({
  args: { userKey: v.string(), limit: v.optional(v.number()) },
  returns: v.array(
    v.object({
      _id: v.id("auditEvents"),
      kind: v.string(),
      entityId: v.optional(v.string()),
      summary: v.string(),
      createdAt: v.number(),
    }),
  ),
  handler: async (ctx, args) => {
    const user = await requireUserByKey(ctx, args.userKey);
    const limit = args.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ConvexError("limit muss zwischen 1 und 100 liegen.");
    }
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_user_id_and_created_at", (q) => q.eq("userId", user._id))
      .order("desc")
      .take(limit);
    return rows.map((row) => ({
      _id: row._id,
      kind: row.kind,
      entityId: row.entityId,
      summary: row.summary,
      createdAt: row.createdAt,
    }));
  },
});
