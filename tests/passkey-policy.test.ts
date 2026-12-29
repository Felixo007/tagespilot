import { describe, expect, it } from "vitest";

import {
  isFreshRegistrationChallenge,
  resumablePasskeyAccountProfile,
} from "@/convex/passkeyPolicy";

const user = {
  userId: "user-1",
  userKey: "auth:abc",
  displayName: "Alex",
  email: "alex@example.test",
};

describe("Passkey-Registrierungs-Resume", () => {
  it("setzt das Konto nur nach Besitz eines passenden gespeicherten Passkeys fort", () => {
    expect(
      resumablePasskeyAccountProfile(user, {
        normalizedEmail: "alex@example.test",
      }),
    ).toEqual({
      userId: "user-1",
      userKey: "auth:abc",
      displayName: "Alex",
      normalizedEmail: "alex@example.test",
    });
    expect(
      resumablePasskeyAccountProfile(user, {
        normalizedEmail: "other@example.test",
      }),
    ).toBeNull();
    expect(resumablePasskeyAccountProfile(user, null)).toBeNull();
  });

  it("reaktiviert kein zur Löschung markiertes Konto", () => {
    expect(
      resumablePasskeyAccountProfile(
        { ...user, deletionRequestedAt: Date.now() },
        { normalizedEmail: "alex@example.test" },
      ),
    ).toBeNull();
  });

  it("lehnt benutzte Registrierungs-Challenges strikt als Replay ab", () => {
    const now = 1_754_400_000_000;
    expect(
      isFreshRegistrationChallenge({ expiresAt: now + 60_000 }, now),
    ).toBe(true);
    expect(
      isFreshRegistrationChallenge(
        { expiresAt: now + 60_000, usedAt: now - 1 },
        now,
      ),
    ).toBe(false);
    expect(
      isFreshRegistrationChallenge({ expiresAt: now - 1 }, now),
    ).toBe(false);
  });

});
