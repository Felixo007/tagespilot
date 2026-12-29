import { describe, expect, it } from "vitest";

import {
  recurrenceDateKeys,
  recurrenceDateKeysInRange,
} from "@/convex/recurrenceLogic";

describe("Wiederholungen", () => {
  it("behält den Ankertag über kurze Monate hinweg", () => {
    expect(
      recurrenceDateKeys(
        "2026-01-31",
        { frequency: "monthly", interval: 1 },
        "2026-04-30",
      ),
    ).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  });

  it("behandelt den Schalttag bei jährlicher Wiederholung deterministisch", () => {
    expect(
      recurrenceDateKeys(
        "2024-02-29",
        { frequency: "yearly", interval: 1 },
        "2028-03-01",
      ),
    ).toEqual([
      "2024-02-29",
      "2025-02-28",
      "2026-02-28",
      "2027-02-28",
      "2028-02-29",
    ]);
  });

  it("unterstützt mehrere Wochentage ohne Duplikate", () => {
    expect(
      recurrenceDateKeys(
        "2026-08-03",
        { frequency: "weekly", interval: 1, daysOfWeek: [1, 4] },
        "2026-08-16",
      ),
    ).toEqual(["2026-08-03", "2026-08-06", "2026-08-10", "2026-08-13"]);
  });

  it("materialisiert ein rollierendes Fenster auch bei einem alten Root", () => {
    const dates = recurrenceDateKeysInRange(
      "2025-01-01",
      { frequency: "daily", interval: 1 },
      "2026-08-06",
      "2027-08-07",
      367,
    );
    expect(dates).toHaveLength(367);
    expect(dates[0]).toBe("2026-08-06");
    expect(dates.at(-1)).toBe("2027-08-07");
  });
});
