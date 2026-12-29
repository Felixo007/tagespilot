import { v } from "convex/values";

import { internalMutation, internalQuery } from "./_generated/server";
import {
  isFreshRegistrationChallenge,
  resumablePasskeyAccountProfile,
} from "./passkeyPolicy";

const MAX_ACTIVE_CHALLENGES = 500;
const MAX_ACTIVE_CHALLENGES_PER_EMAIL = 10;

const challengeStateValidator = v.union(
  v.object({
    challengeId: v.string(),
    challenge: v.string(),
    normalizedEmail: v.string(),
    displayName: v.optional(v.string()),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  }),
  v.null(),
);

const passkeyAccountProfileValidator = v.union(
  v.object({
    userId: v.id("users"),
    normalizedEmail: v.string(),
    displayName: v.string(),
    userKey: v.string(),
  }),
  v.null(),
);

export const createChallenge = internalMutation({
  args: {
    challengeId: v.string(),
    kind: v.union(v.literal("register"), v.literal("authenticate")),
    challenge: v.string(),
    normalizedEmail: v.string(),
    displayName: v.optional(v.string()),
    expiresAt: v.number(),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existingUser = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.normalizedEmail))
      .first();
    if (existingUser?.deletionRequestedAt !== undefined) {
      throw new Error("Dieses Konto wird gerade vollständig gelöscht.");
    }
    const expired = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_expires_at", (q) => q.lt("expiresAt", args.now))
      .take(MAX_ACTIVE_CHALLENGES);
    for (const challenge of expired) {
      await ctx.db.delete(challenge._id);
    }

    const active = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_expires_at", (q) => q.gte("expiresAt", args.now))
      .take(MAX_ACTIVE_CHALLENGES + 1);
    if (active.length >= MAX_ACTIVE_CHALLENGES) {
      throw new Error(
        "Zu viele gleichzeitige Passkey-Anfragen. Bitte spaeter erneut versuchen.",
      );
    }

    const activeForEmail = await ctx.db
      .query("passkeyChallenges")
      .withIndex(
        "by_kind_and_normalized_email_and_expires_at",
        (q) =>
          q
            .eq("kind", args.kind)
            .eq("normalizedEmail", args.normalizedEmail)
            .gte("expiresAt", args.now),
      )
      .take(MAX_ACTIVE_CHALLENGES_PER_EMAIL);
    if (activeForEmail.length >= MAX_ACTIVE_CHALLENGES_PER_EMAIL) {
      throw new Error(
        "Zu viele Passkey-Anfragen fuer dieses Konto. Bitte spaeter erneut versuchen.",
      );
    }

    const existing = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_challenge_id", (q) =>
        q.eq("challengeId", args.challengeId),
      )
      .unique();
    if (existing !== null) {
      throw new Error("Passkey-Challenge konnte nicht eindeutig angelegt werden.");
    }

    await ctx.db.insert("passkeyChallenges", {
      challengeId: args.challengeId,
      kind: args.kind,
      challenge: args.challenge,
      normalizedEmail: args.normalizedEmail,
      displayName: args.displayName,
      expiresAt: args.expiresAt,
      createdAt: args.now,
    });
    return null;
  },
});

export const getRegistrationState = internalQuery({
  args: { challengeId: v.string() },
  returns: challengeStateValidator,
  handler: async (ctx, args) => {
    const challenge = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_challenge_id", (q) =>
        q.eq("challengeId", args.challengeId),
      )
      .unique();
    if (
      challenge === null ||
      challenge.kind !== "register" ||
      challenge.normalizedEmail === undefined
    ) {
      return null;
    }
    return {
      challengeId: challenge.challengeId,
      challenge: challenge.challenge,
      normalizedEmail: challenge.normalizedEmail,
      displayName: challenge.displayName,
      expiresAt: challenge.expiresAt,
      usedAt: challenge.usedAt,
    };
  },
});

export const getPasskeyAccountProfile = internalQuery({
  args: { userId: v.id("users") },
  returns: passkeyAccountProfileValidator,
  handler: async (ctx, args) => {
    const [user, credential] = await Promise.all([
      ctx.db.get(args.userId),
      ctx.db
        .query("passkeyCredentials")
        .withIndex("by_user_id", (q) => q.eq("userId", args.userId))
        .first(),
    ]);
    return resumablePasskeyAccountProfile(
      user === null
        ? null
        : {
            userId: user._id,
            userKey: user.userKey,
            displayName: user.displayName,
            email: user.email,
            deletionRequestedAt: user.deletionRequestedAt,
          },
      credential,
    );
  },
});

export const reserveRegistration = internalMutation({
  args: {
    challengeId: v.string(),
    credentialId: v.string(),
    publicKey: v.string(),
    counter: v.number(),
    transports: v.optional(v.array(v.string())),
    deviceType: v.union(
      v.literal("singleDevice"),
      v.literal("multiDevice"),
    ),
    backedUp: v.boolean(),
    userKey: v.string(),
    now: v.number(),
  },
  returns: v.object({
    credentialDocumentId: v.id("passkeyCredentials"),
    userId: v.id("users"),
  }),
  handler: async (ctx, args) => {
    const challenge = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_challenge_id", (q) =>
        q.eq("challengeId", args.challengeId),
      )
      .unique();
    if (
      challenge === null ||
      challenge.kind !== "register" ||
      challenge.normalizedEmail === undefined ||
      challenge.displayName === undefined ||
      !isFreshRegistrationChallenge(challenge, args.now)
    ) {
      throw new Error("Passkey-Registrierung ist abgelaufen oder bereits benutzt.");
    }

    const [usersWithEmail, usersWithKey, credentialsWithEmail, credentialWithId] =
      await Promise.all([
        ctx.db
          .query("users")
          .withIndex("email", (q) =>
            q.eq("email", challenge.normalizedEmail),
          )
          .take(2),
        ctx.db
          .query("users")
          .withIndex("by_user_key", (q) => q.eq("userKey", args.userKey))
          .take(2),
        ctx.db
          .query("passkeyCredentials")
          .withIndex("by_normalized_email", (q) =>
            q.eq("normalizedEmail", challenge.normalizedEmail!),
          )
          .take(2),
        ctx.db
          .query("passkeyCredentials")
          .withIndex("by_credential_id", (q) =>
            q.eq("credentialId", args.credentialId),
          )
          .take(2),
      ]);
    if (
      usersWithEmail.length > 0 ||
      usersWithKey.length > 0 ||
      credentialsWithEmail.length > 0 ||
      credentialWithId.length > 0
    ) {
      throw new Error(
        "Dieses Konto oder dieser Passkey ist bereits registriert.",
      );
    }

    const userId = await ctx.db.insert("users", {
      userKey: args.userKey,
      displayName: challenge.displayName,
      timeZone: "Europe/Berlin",
      taskSequence: 0,
      createdAt: args.now,
      updatedAt: args.now,
      name: challenge.displayName,
      email: challenge.normalizedEmail,
    });
    const credentialDocumentId = await ctx.db.insert("passkeyCredentials", {
      userId,
      normalizedEmail: challenge.normalizedEmail,
      credentialId: args.credentialId,
      publicKey: args.publicKey,
      counter: args.counter,
      transports: args.transports,
      deviceType: args.deviceType,
      backedUp: args.backedUp,
      createdAt: args.now,
      updatedAt: args.now,
    });
    await ctx.db.delete(challenge._id);
    return { credentialDocumentId, userId };
  },
});

export const getAuthenticationState = internalQuery({
  args: { challengeId: v.string(), credentialId: v.string() },
  returns: v.union(
    v.object({
      challenge: v.string(),
      expiresAt: v.number(),
      usedAt: v.optional(v.number()),
      credentialDocumentId: v.id("passkeyCredentials"),
      userId: v.id("users"),
      credentialId: v.string(),
      publicKey: v.string(),
      counter: v.number(),
      transports: v.optional(v.array(v.string())),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const [challenge, credential] = await Promise.all([
      ctx.db
        .query("passkeyChallenges")
        .withIndex("by_challenge_id", (q) =>
          q.eq("challengeId", args.challengeId),
        )
        .unique(),
      ctx.db
        .query("passkeyCredentials")
        .withIndex("by_credential_id", (q) =>
          q.eq("credentialId", args.credentialId),
        )
        .unique(),
    ]);
    if (
      challenge === null ||
      challenge.kind !== "authenticate" ||
      challenge.normalizedEmail === undefined ||
      credential === null ||
      credential.normalizedEmail !== challenge.normalizedEmail
    ) {
      return null;
    }
    return {
      challenge: challenge.challenge,
      expiresAt: challenge.expiresAt,
      usedAt: challenge.usedAt,
      credentialDocumentId: credential._id,
      userId: credential.userId,
      credentialId: credential.credentialId,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports,
    };
  },
});

export const completeAuthentication = internalMutation({
  args: {
    challengeId: v.string(),
    credentialDocumentId: v.id("passkeyCredentials"),
    expectedCounter: v.number(),
    newCounter: v.number(),
    now: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const challenge = await ctx.db
      .query("passkeyChallenges")
      .withIndex("by_challenge_id", (q) =>
        q.eq("challengeId", args.challengeId),
      )
      .unique();
    const credential = await ctx.db.get(args.credentialDocumentId);
    if (
      challenge === null ||
      challenge.kind !== "authenticate" ||
      challenge.expiresAt < args.now ||
      challenge.usedAt !== undefined ||
      credential === null ||
      credential.counter !== args.expectedCounter ||
      args.newCounter < args.expectedCounter
    ) {
      throw new Error("Passkey-Anmeldung ist abgelaufen oder wurde wiederholt.");
    }
    await Promise.all([
      ctx.db.delete(challenge._id),
      ctx.db.patch(credential._id, {
        counter: args.newCounter,
        updatedAt: args.now,
      }),
    ]);
    return null;
  },
});
