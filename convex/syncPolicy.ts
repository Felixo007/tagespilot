import { addDateKeyDays } from "./recurrenceLogic";

export const MAX_SCHEDULED_RETRIES = 4;

/** One, two, four and eight minutes for attempts zero through three. */
export function scheduledRetryDelayMs(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= MAX_SCHEDULED_RETRIES) {
    throw new RangeError(
      `attempt muss zwischen 0 und ${MAX_SCHEDULED_RETRIES - 1} liegen.`,
    );
  }
  return 60_000 * 2 ** attempt;
}

export function fullRefreshDateKeys(
  today: string,
  pastDays = 1,
  futureDays = 14,
): string[] {
  if (
    !Number.isInteger(pastDays) ||
    !Number.isInteger(futureDays) ||
    pastDays < 0 ||
    futureDays < 0 ||
    pastDays + futureDays > 62
  ) {
    throw new RangeError("Der Vollabgleichszeitraum ist ungültig.");
  }
  return Array.from(
    { length: pastDays + futureDays + 1 },
    (_, index) => addDateKeyDays(today, index - pastDays),
  );
}
