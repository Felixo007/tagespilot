import { describe, expect, it } from "vitest";

import { localMinuteToUtc, normalizeTaskSchedule } from "@/convex/shared";

describe("Europe/Berlin Zeitumstellung", () => {
  it("bildet Sommer- und Winterzeit mit dem jeweiligen Offset ab", () => {
    expect(localMinuteToUtc("2026-07-01", 8 * 60, "Europe/Berlin")).toBe(
      Date.UTC(2026, 6, 1, 6),
    );
    expect(localMinuteToUtc("2026-12-01", 8 * 60, "Europe/Berlin")).toBe(
      Date.UTC(2026, 11, 1, 7),
    );
  });

  it("weist eine nicht existente Frühlings-Uhrzeit zurück", () => {
    expect(() =>
      localMinuteToUtc("2026-03-29", 2 * 60 + 30, "Europe/Berlin"),
    ).toThrow(/Zeitumstellung/);
  });

  it("weist startzeitbasierte Dauern über Mitternacht konsistent zurück", () => {
    expect(() =>
      normalizeTaskSchedule({
        dateKey: "2026-08-09",
        startMinute: 23 * 60,
        durationMinutes: 120,
        timeZone: "Europe/Berlin",
      }),
    ).toThrow(/Tagesende/);
  });
});
