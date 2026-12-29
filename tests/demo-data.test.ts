import { describe, expect, it } from "vitest";
import {
  formatLocalDate,
  makeDemoPeriods,
  makeDemoTasks,
  minutesToTime,
} from "@/lib/demo-data";

describe("TagesPilot-Demodaten", () => {
  it("enthält die sichtbaren Untis-Änderungsarten aus dem Design", () => {
    const periods = makeDemoPeriods("2026-08-06");
    expect(new Set(periods.map((period) => period.status))).toEqual(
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
  });

  it("trennt Aufgaben mit und ohne Uhrzeit", () => {
    const tasks = makeDemoTasks("2026-08-06");
    expect(tasks.some((task) => task.startMinutes === undefined)).toBe(true);
    expect(tasks.some((task) => task.priority === "high")).toBe(true);
  });

  it("formatiert lokale Zeit und Datum deterministisch", () => {
    expect(minutesToTime(9 * 60 + 5)).toBe("09:05");
    expect(formatLocalDate(new Date(2026, 7, 6, 12))).toBe("2026-08-06");
  });
});
