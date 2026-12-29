"use node";

import { createHash, randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  AuthenticationResponseJSON,
  AuthenticatorDevice,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
} from "@simplewebauthn/types";
import { ConvexError, v } from "convex/values";

import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalAction } from "./_generated/server";
import { isFreshRegistrationChallenge } from "./passkeyPolicy";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (
    email.length < 3 ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    throw new ConvexError("Bitte gib eine gueltige E-Mail-Adresse ein.");
  }
  return email;
}

function normalizeDisplayName(value: string): string {
  const displayName = value.trim();
  if (displayName.length < 2 || displayName.length > 80) {
    throw new ConvexError("Der Name muss zwischen 2 und 80 Zeichen lang sein.");
  }
  return displayName;
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

function webAuthnConfiguration() {
  let siteUrl = process.env.SITE_URL?.trim();
  if (!siteUrl) {
    const convexSiteUrl = process.env.CONVEX_SITE_URL;
    if (convexSiteUrl) {
      const convexHostname = new URL(convexSiteUrl).hostname;
      if (isLoopbackHost(convexHostname)) siteUrl = "http://localhost:3000";
    }
  }
  if (!siteUrl) {
    throw new ConvexError(
      "Passkeys sind noch nicht freigeschaltet: SITE_URL fehlt im Convex-Deployment.",
    );
  }

  const originUrl = new URL(siteUrl);
  if (
    originUrl.protocol !== "https:" &&
    !(originUrl.protocol === "http:" && isLoopbackHost(originUrl.hostname))
  ) {
    throw new ConvexError(
      "Passkeys erfordern HTTPS; nur die lokale Loopback-Demo darf HTTP verwenden.",
    );
  }
  const origin = originUrl.origin;
  const rpID = process.env.PASSKEY_RP_ID?.trim() || originUrl.hostname;
  if (rpID.includes(":") && rpID !== "::1") {
    throw new ConvexError("PASSKEY_RP_ID darf keinen Port enthalten.");
  }
  return { origin, rpID };
}

function parseRegistrationResponse(value: string): RegistrationResponseJSON {
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("id" in parsed) ||
    typeof parsed.id !== "string" ||
    !("response" in parsed) ||
    typeof parsed.response !== "object" ||
    parsed.response === null
  ) {
    throw new ConvexError("Die Passkey-Registrierungsantwort ist ungueltig.");
  }
  return parsed as RegistrationResponseJSON;
}

function parseAuthenticationResponse(value: string): AuthenticationResponseJSON {
  const parsed: unknown = JSON.parse(value);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("id" in parsed) ||
    typeof parsed.id !== "string" ||
    !("response" in parsed) ||
    typeof parsed.response !== "object" ||
    parsed.response === null
  ) {
    throw new ConvexError("Die Passkey-Anmeldeantwort ist ungueltig.");
  }
  return parsed as AuthenticationResponseJSON;
}

export const beginRegistration = action({
  args: { email: v.string(), displayName: v.string() },
  returns: v.object({ challengeId: v.string(), optionsJson: v.string() }),
  handler: async (ctx, args) => {
    const normalizedEmail = normalizeEmail(args.email);
    const displayName = normalizeDisplayName(args.displayName);
    const { rpID } = webAuthnConfiguration();
    const options = await generateRegistrationOptions({
      rpName: "TagesPilot",
      rpID,
      userID: randomBytes(32).toString("base64url"),
      userName: normalizedEmail,
      userDisplayName: displayName,
      timeout: CHALLENGE_TTL_MS,
      attestationType: "none",
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
    });
    const now = Date.now();
    const challengeId = randomBytes(24).toString("base64url");
    await ctx.runMutation(internal.passkeyStore.createChallenge, {
      challengeId,
      kind: "register",
      challenge: options.challenge,
      normalizedEmail,
      displayName,
      expiresAt: now + CHALLENGE_TTL_MS,
      now,
    });
    return { challengeId, optionsJson: JSON.stringify(options) };
  },
});

export const beginAuthentication = action({
  args: { email: v.string() },
  returns: v.object({ challengeId: v.string(), optionsJson: v.string() }),
  handler: async (ctx, args) => {
    const normalizedEmail = normalizeEmail(args.email);
    const { rpID } = webAuthnConfiguration();
    const options = await generateAuthenticationOptions({
      rpID,
      timeout: CHALLENGE_TTL_MS,
      userVerification: "required",
    });
    const now = Date.now();
    const challengeId = randomBytes(24).toString("base64url");
    await ctx.runMutation(internal.passkeyStore.createChallenge, {
      challengeId,
      kind: "authenticate",
      challenge: options.challenge,
      normalizedEmail,
      expiresAt: now + CHALLENGE_TTL_MS,
      now,
    });
    return { challengeId, optionsJson: JSON.stringify(options) };
  },
});

export const verifyRegistration = internalAction({
  args: { challengeId: v.string(), responseJson: v.string() },
  returns: v.object({
    credentialDocumentId: v.id("passkeyCredentials"),
    userId: v.id("users"),
    normalizedEmail: v.string(),
    displayName: v.string(),
    userKey: v.string(),
  }),
  handler: async (ctx, args): Promise<{
    credentialDocumentId: Id<"passkeyCredentials">;
    userId: Id<"users">;
    normalizedEmail: string;
    displayName: string;
    userKey: string;
  }> => {
    const state: {
      challengeId: string;
      challenge: string;
      normalizedEmail: string;
      displayName?: string;
      expiresAt: number;
      usedAt?: number;
    } | null = await ctx.runQuery(
      internal.passkeyStore.getRegistrationState,
      { challengeId: args.challengeId },
    );
    if (
      state === null ||
      state.normalizedEmail === undefined ||
      state.displayName === undefined ||
      !isFreshRegistrationChallenge(state, Date.now())
    ) {
      throw new ConvexError(
        "Passkey-Registrierung ist abgelaufen oder bereits benutzt.",
      );
    }

    const response = parseRegistrationResponse(args.responseJson);
    const { origin, rpID } = webAuthnConfiguration();
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: state.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!result.verified || result.registrationInfo === undefined) {
      throw new ConvexError("Der Passkey konnte nicht verifiziert werden.");
    }

    const registration = result.registrationInfo;
    const userKey: string = `auth:${createHash("sha256")
      .update(state.normalizedEmail, "utf8")
      .digest("hex")}`;
    const registrationReservation: {
      credentialDocumentId: Id<"passkeyCredentials">;
      userId: Id<"users">;
    } = await ctx.runMutation(
      internal.passkeyStore.reserveRegistration,
      {
        challengeId: args.challengeId,
        credentialId: Buffer.from(registration.credentialID).toString("base64url"),
        publicKey: Buffer.from(registration.credentialPublicKey).toString(
          "base64url",
        ),
        counter: registration.counter,
        transports: response.response.transports,
        deviceType: registration.credentialDeviceType,
        backedUp: registration.credentialBackedUp,
        userKey,
        now: Date.now(),
      },
    );
    return {
      credentialDocumentId: registrationReservation.credentialDocumentId,
      userId: registrationReservation.userId,
      normalizedEmail: state.normalizedEmail,
      displayName: state.displayName,
      userKey,
    };
  },
});

export const verifyAuthentication = internalAction({
  args: { challengeId: v.string(), responseJson: v.string() },
  returns: v.object({ userId: v.id("users") }),
  handler: async (ctx, args): Promise<{ userId: Id<"users"> }> => {
    const response = parseAuthenticationResponse(args.responseJson);
    const state: {
      challenge: string;
      expiresAt: number;
      usedAt?: number;
      credentialDocumentId: Id<"passkeyCredentials">;
      userId: Id<"users">;
      credentialId: string;
      publicKey: string;
      counter: number;
      transports?: string[];
    } | null = await ctx.runQuery(
      internal.passkeyStore.getAuthenticationState,
      { challengeId: args.challengeId, credentialId: response.id },
    );
    if (
      state === null ||
      state.expiresAt < Date.now() ||
      state.usedAt !== undefined
    ) {
      throw new ConvexError("Passkey-Anmeldung ist abgelaufen oder ungueltig.");
    }

    const authenticator: AuthenticatorDevice = {
      credentialID: Buffer.from(state.credentialId, "base64url"),
      credentialPublicKey: Buffer.from(state.publicKey, "base64url"),
      counter: state.counter,
      transports: state.transports as AuthenticatorTransportFuture[] | undefined,
    };
    const { origin, rpID } = webAuthnConfiguration();
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: state.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      authenticator,
      requireUserVerification: true,
    });
    if (!result.verified) {
      throw new ConvexError("Der Passkey konnte nicht verifiziert werden.");
    }

    await ctx.runMutation(internal.passkeyStore.completeAuthentication, {
      challengeId: args.challengeId,
      credentialDocumentId: state.credentialDocumentId,
      expectedCounter: state.counter,
      newCounter: result.authenticationInfo.newCounter,
      now: Date.now(),
    });
    return { userId: state.userId };
  },
});
