import { ConvexCredentials } from "@convex-dev/auth/providers/ConvexCredentials";
import { convexAuth, createAccount } from "@convex-dev/auth/server";

import { internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { DEFAULT_TIME_ZONE } from "./shared";

function credentialString(
  credentials: Partial<Record<string, unknown>>,
  key: string,
): string {
  const value = credentials[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Passkey-Parameter ${key} fehlt.`);
  }
  return value;
}

const passkey = ConvexCredentials<DataModel>({
  id: "passkey",
  authorize: async (credentials, ctx) => {
    const flow = credentialString(credentials, "flow");
    const challengeId = credentialString(credentials, "challengeId");
    const responseJson = credentialString(credentials, "responseJson");

    if (flow === "authenticate") {
      const verification = await ctx.runAction(
        internal.passkeys.verifyAuthentication,
        { challengeId, responseJson },
      );
      const profile = await ctx.runQuery(
        internal.passkeyStore.getPasskeyAccountProfile,
        { userId: verification.userId },
      );
      if (profile === null) {
        throw new Error("Passkey-Konto wurde nicht gefunden.");
      }
      const now = Date.now();
      const { user } = await createAccount(ctx, {
        provider: "passkey",
        account: { id: profile.normalizedEmail },
        profile: {
          userKey: profile.userKey,
          displayName: profile.displayName,
          timeZone: DEFAULT_TIME_ZONE,
          taskSequence: 0,
          createdAt: now,
          updatedAt: now,
          name: profile.displayName,
          email: profile.normalizedEmail,
        },
      });
      if (user._id !== verification.userId) {
        throw new Error("Passkey wurde einem unerwarteten Konto zugeordnet.");
      }
      return { userId: user._id };
    }
    if (flow !== "register") {
      throw new Error("Unbekannter Passkey-Ablauf.");
    }

    const registration = await ctx.runAction(
      internal.passkeys.verifyRegistration,
      { challengeId, responseJson },
    );
    const now = Date.now();
    const { user } = await createAccount(ctx, {
      provider: "passkey",
      account: { id: registration.normalizedEmail },
      profile: {
        userKey: registration.userKey,
        displayName: registration.displayName,
        timeZone: DEFAULT_TIME_ZONE,
        taskSequence: 0,
        createdAt: now,
        updatedAt: now,
        name: registration.displayName,
        email: registration.normalizedEmail,
      },
    });
    if (user._id !== registration.userId) {
      throw new Error("Passkey wurde einem unerwarteten Konto zugeordnet.");
    }
    return { userId: user._id };
  },
});

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [passkey],
  callbacks: {
    createOrUpdateUser: async (ctx, args) => {
      const appCtx = ctx as unknown as MutationCtx;
      if (args.existingUserId !== null) {
        const existingUser = await appCtx.db.get(args.existingUserId);
        if (
          existingUser === null ||
          existingUser.deletionRequestedAt !== undefined
        ) {
          throw new Error("Dieses Konto wird gerade vollständig gelöscht.");
        }
        return existingUser._id;
      }
      const userKey = args.profile.userKey;
      if (typeof userKey !== "string") {
        throw new Error("Passkey-Profil enthaelt keinen Benutzerbezug.");
      }
      const user = await appCtx.db
        .query("users")
        .withIndex("by_user_key", (q) => q.eq("userKey", userKey))
        .unique();
      if (
        user === null ||
        typeof args.profile.email !== "string" ||
        user.email !== args.profile.email
      ) {
        throw new Error("Reserviertes Passkey-Konto wurde nicht gefunden.");
      }
      if (user.deletionRequestedAt !== undefined) {
        throw new Error("Dieses Konto wird gerade vollständig gelöscht.");
      }
      return user._id;
    },
  },
});
