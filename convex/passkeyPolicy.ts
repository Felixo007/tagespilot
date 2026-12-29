export function resumablePasskeyAccountProfile<T>(
  user: {
    userId: T;
    userKey: string;
    displayName: string;
    email?: string;
    deletionRequestedAt?: number;
  } | null,
  credential: { normalizedEmail: string } | null,
) {
  if (
    user === null ||
    user.deletionRequestedAt !== undefined ||
    typeof user.email !== "string" ||
    credential === null ||
    credential.normalizedEmail !== user.email
  ) {
    return null;
  }
  return {
    userId: user.userId,
    normalizedEmail: user.email,
    displayName: user.displayName,
    userKey: user.userKey,
  };
}

export function isFreshRegistrationChallenge(
  challenge: { expiresAt: number; usedAt?: number },
  now: number,
) {
  return challenge.expiresAt >= now && challenge.usedAt === undefined;
}
