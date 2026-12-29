import { describe, expect, it } from "vitest";

import { buildMockPeriods } from "@/convex/mockUntis";

describe("MockUntis contract", () => {
  it("enthält zusätzliche Stunden und einen teilweise ausfallenden Doppelblock", () => {
    const periods = buildMockPeriods(
      "2026-08-06",
      Date.UTC(2026, 7, 6, 6),
      "17",
      3,
      "Europe/Berlin",
    );

    expect(periods.some((period) => period.kind === "additional")).toBe(true);
    expect(periods.some((period) => period.kind === "moved")).toBe(true);
    expect(new Set(periods.map((period) => period.kind))).toEqual(
      new Set([
        "regular",
        "cancelled",
        "substitution",
        "room_change",
        "time_change",
        "additional",
        "moved",
        "deleted",
      ]),
    );
    const chemistryDouble = periods.filter(
      (period) => period.lessonExternalId === "mock:lesson:chemie-double",
    );
    expect(chemistryDouble).toHaveLength(2);
    expect(chemistryDouble.map((period) => period.kind)).toEqual([
      "regular",
      "cancelled",
    ]);
    expect(periods.every((period) => period.lastSyncCursor === "17")).toBe(true);
  });
});
