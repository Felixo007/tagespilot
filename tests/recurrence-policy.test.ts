import { describe, expect, it } from "vitest";

import {
  addDateKeyDays,
  recurrenceDateKeysInRange,
} from "@/convex/recurrenceLogic";
import {
  missingRecurrenceDateKeys,
  recurrenceCreationPlan,
} from "@/convex/recurrencePolicy";

describe("Wiederholungs-Deduplizierung", () => {
  it("dedupliziert restaurierte Alt-ID-Kinder und Tombstones unter einem neuen Root", () => {
    const existingSeries = [
      {
        clientTaskId: "new-root",
        dateKey: "2026-08-06",
        isDeleted: false,
      },
      {
        clientTaskId: "recur:old-root-id:2026-08-07",
        dateKey: "2026-08-07",
        isDeleted: false,
      },
      {
        clientTaskId: "recur:old-root-id:2026-08-08",
        dateKey: "2026-08-08",
        isDeleted: true,
      },
    ];

    expect(
      missingRecurrenceDateKeys(
        ["2026-08-06", "2026-08-07", "2026-08-08"],
        existingSeries,
      ),
    ).toEqual([]);
  });

  it("läuft nach 200 historischen Daten bis heute und zum Horizont weiter", () => {
    const oldRootDateKey = "2025-01-01";
    const existingSeries = Array.from({ length: 200 }, (_, index) => ({
      dateKey: addDateKeyDays(oldRootDateKey, index),
      isDeleted: index % 3 === 0,
    }));
    const candidateDates = recurrenceDateKeysInRange(
      oldRootDateKey,
      { frequency: "daily", interval: 1 },
      "2026-08-06",
      "2026-09-20",
      50,
    );

    const missing = missingRecurrenceDateKeys(candidateDates, existingSeries);
    expect(missing[0]).toBe("2026-08-06");
    expect(missing.at(-1)).toBe("2026-09-20");
  });

  it("stoppt bei ausgeschöpfter Kontokapazität ohne Scheduler-Kette", () => {
    expect(
      recurrenceCreationPlan(["2026-08-06"], 0, true),
    ).toEqual({
      datesToCreate: [],
      capacityAfter: 0,
      capacityReached: true,
      scheduleContinuation: false,
    });
    expect(
      recurrenceCreationPlan(
        ["2026-08-06", "2026-08-07", "2026-08-08"],
        2,
        true,
      ),
    ).toEqual({
      datesToCreate: ["2026-08-06", "2026-08-07"],
      capacityAfter: 0,
      capacityReached: true,
      scheduleContinuation: false,
    });
  });
});
