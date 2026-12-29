import { describe, expect, it } from "vitest";

import {
  assertUntisSyncBatch,
  cursorAfterCompleteBatch,
  isUntisObservationCurrent,
  isUntisOperationCurrent,
  MAX_UNTIS_DATES_PER_BATCH,
  nextMaterialSourceUpdatedAt,
  requiredUntisObservationAt,
  type UntisSyncBatch,
} from "@/convex/untisAdapter";

function validBatch(): UntisSyncBatch {
  return {
    source: "mock_untis",
    cursorBefore: "41",
    cursorCandidate: "42",
    timetableSucceeded: true,
    deletedPeriodsSucceeded: true,
    periods: [
      {
        externalId: "mock:2026-08-09:01",
        dateKey: "2026-08-09",
        kind: "regular",
        subject: "Mathematik",
        startMinute: 480,
        endMinute: 525,
        startAt: 1_786_261_200_000,
        endAt: 1_786_263_900_000,
        sourceVersion: 1,
        sourceUpdatedAt: 1_786_260_000_000,
        lastSyncCursor: "42",
      },
    ],
    deletedExternalIds: [],
    fetchedAt: 1_786_260_001_000,
  };
}

describe("Untis adapter cursor gate", () => {
  it("zieht den Cursor nur nach beiden erfolgreichen Teilabrufen vor", () => {
    const base = {
      cursorBefore: "41",
      cursorCandidate: "42",
    };

    expect(
      cursorAfterCompleteBatch({
        ...base,
        timetableSucceeded: true,
        deletedPeriodsSucceeded: true,
      }),
    ).toBe("42");
    expect(
      cursorAfterCompleteBatch({
        ...base,
        timetableSucceeded: true,
        deletedPeriodsSucceeded: false,
      }),
    ).toBe("41");
    expect(
      cursorAfterCompleteBatch({
        ...base,
        timetableSucceeded: false,
        deletedPeriodsSucceeded: true,
      }),
    ).toBe("41");
  });

  it("akzeptiert einen vollständig normalisierten, quellengebundenen Batch", () => {
    expect(() => assertUntisSyncBatch(validBatch())).not.toThrow();
  });

  it("verwirft Perioden ohne Quellen-Namensraum oder Cursorbindung", () => {
    const withoutNamespace = validBatch();
    withoutNamespace.periods[0]!.externalId = "2026-08-09:01";
    expect(() => assertUntisSyncBatch(withoutNamespace)).toThrow(
      /Namensraum/,
    );

    const wrongCursor = validBatch();
    wrongCursor.periods[0]!.lastSyncCursor = "41";
    expect(() => assertUntisSyncBatch(wrongCursor)).toThrow(
      /cursorCandidate/,
    );
  });

  it("verwirft gepolsterte IDs und prüft die rohe Textlänge", () => {
    const paddedId = validBatch();
    paddedId.periods[0]!.externalId = "  mock:2026-08-09:01";
    expect(() => assertUntisSyncBatch(paddedId)).toThrow(
      /umgebenden Leerzeichen/,
    );

    const whitespaceHeavySubject = validBatch();
    whitespaceHeavySubject.periods[0]!.subject = `${" ".repeat(160)}X`;
    expect(() => assertUntisSyncBatch(whitespaceHeavySubject)).toThrow(
      /160 Zeichen/,
    );
  });

  it("verwirft widersprüchliche aktive und gelöschte IDs", () => {
    const batch = validBatch();
    batch.deletedExternalIds = [batch.periods[0]!.externalId];
    expect(() => assertUntisSyncBatch(batch)).toThrow(/zugleich aktiv/);
  });

  it("begrenzt auch bei zulässigen Feldlängen die gesamten UTF-8-Bytes", () => {
    const batch = validBatch();
    batch.periods = Array.from({ length: 200 }, (_, index) => ({
      ...batch.periods[0]!,
      externalId: `mock:${index}:${"x".repeat(480)}`,
      lessonExternalId: "l".repeat(512),
      subject: "ä".repeat(160),
      room: "ä".repeat(160),
      originalRoom: "ä".repeat(160),
      teacher: "ä".repeat(160),
      originalTeacher: "ä".repeat(160),
      statusText: "ä".repeat(500),
    }));
    expect(() => assertUntisSyncBatch(batch)).toThrow(/UTF-8-Bytes/);
  });

  it("begrenzt die Zahl betroffener Kalendertage pro atomarem Batch", () => {
    const batch = validBatch();
    batch.periods = Array.from(
      { length: MAX_UNTIS_DATES_PER_BATCH + 1 },
      (_, index) => ({
        ...batch.periods[0]!,
        externalId: `mock:day:${index}`,
        dateKey: `2026-08-${String(index + 1).padStart(2, "0")}`,
      }),
    );
    expect(() => assertUntisSyncBatch(batch)).toThrow(/Kalendertage/);
  });

  it("erzeugt für jede materielle Änderung eine monotone Push-Version", () => {
    expect(nextMaterialSourceUpdatedAt(100, 100, 100)).toBe(101);
    expect(nextMaterialSourceUpdatedAt(100, 140, 120)).toBe(140);
    expect(nextMaterialSourceUpdatedAt(100, 120, 150)).toBe(150);
  });

  it("weist ein älteres Delta nach einem neueren Vollsnapshot zurück", () => {
    expect(isUntisObservationCurrent(100, 200, 150)).toBe(false);
    expect(isUntisObservationCurrent(100, 200, 200)).toBe(true);
    expect(isUntisObservationCurrent(100, undefined, 150)).toBe(true);
  });

  it("schützt auch einen leeren autoritativen Tag durch seinen Fence", () => {
    expect(requiredUntisObservationAt(200, undefined)).toBe(200);
    expect(isUntisOperationCurrent(150, 200, undefined)).toBe(false);
    expect(isUntisOperationCurrent(200, 200, undefined)).toBe(true);
  });

  it("ordnet Deltas nach Batch-Abruf statt nach älteren Quellmetadaten", () => {
    const oldSourceUpdatedAt = 100;
    const fetchedAt = 250;
    expect(oldSourceUpdatedAt).toBeLessThan(200);
    expect(isUntisOperationCurrent(fetchedAt, 200, undefined)).toBe(true);
    expect(isUntisOperationCurrent(fetchedAt, 200, 300)).toBe(false);
  });
});
