import { describe, expect, it } from "vitest";

import {
  fullRefreshDateKeys,
  MAX_SCHEDULED_RETRIES,
  scheduledRetryDelayMs,
} from "@/convex/syncPolicy";

describe("scheduledRetryDelayMs", () => {
  it("verwendet eine begrenzte exponentielle Retry-Folge", () => {
    expect(
      Array.from({ length: MAX_SCHEDULED_RETRIES }, (_, attempt) =>
        scheduledRetryDelayMs(attempt),
      ),
    ).toEqual([60_000, 120_000, 240_000, 480_000]);
  });

  it("weist ungültige Versuche zurück", () => {
    expect(() => scheduledRetryDelayMs(-1)).toThrow(RangeError);
    expect(() => scheduledRetryDelayMs(MAX_SCHEDULED_RETRIES)).toThrow(
      RangeError,
    );
  });
});

describe("fullRefreshDateKeys", () => {
  it("deckt den relevanten Zeitraum auch über den Jahreswechsel lückenlos ab", () => {
    const keys = fullRefreshDateKeys("2026-12-31", 1, 2);
    expect(keys).toEqual([
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
  });
});
