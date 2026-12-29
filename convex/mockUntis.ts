import { DEFAULT_TIME_ZONE, localMinuteToUtc } from "./shared";
import type {
  NormalizedUntisPeriod,
  NormalizedUntisPeriodKind,
} from "./untisAdapter";

export type MockPeriodTemplate = NormalizedUntisPeriod;

export function buildMockPeriods(
  dateKey: string,
  now: number,
  cursor: string,
  sourceVersion = 1,
  timeZone = DEFAULT_TIME_ZONE,
): MockPeriodTemplate[] {
  const period = (
    suffix: string,
    kind: NormalizedUntisPeriodKind,
    subject: string,
    startMinute: number,
    endMinute: number,
    extra: Omit<
      Partial<MockPeriodTemplate>,
      | "externalId"
      | "dateKey"
      | "kind"
      | "subject"
      | "startMinute"
      | "endMinute"
      | "startAt"
      | "endAt"
      | "sourceVersion"
      | "sourceUpdatedAt"
      | "lastSyncCursor"
    > = {},
  ): MockPeriodTemplate => ({
    externalId: `mock:${dateKey}:${suffix}`,
    dateKey,
    kind,
    subject,
    startMinute,
    endMinute,
    startAt: localMinuteToUtc(dateKey, startMinute, timeZone),
    endAt: localMinuteToUtc(dateKey, endMinute, timeZone),
    sourceVersion,
    sourceUpdatedAt: now,
    lastSyncCursor: cursor,
    ...extra,
  });

  return [
    period("01", "regular", "Mathematik", 8 * 60, 8 * 60 + 45, {
      lessonExternalId: "mock:lesson:mathematik-01",
      room: "A 204",
      teacher: "Frau König",
      statusText: "Regulär",
    }),
    period("02", "cancelled", "Deutsch", 8 * 60 + 50, 9 * 60 + 35, {
      lessonExternalId: "mock:lesson:deutsch-02",
      room: "B 112",
      teacher: "Herr Brandt",
      statusText: "Entfällt",
    }),
    period("03", "substitution", "Englisch", 9 * 60 + 50, 10 * 60 + 35, {
      lessonExternalId: "mock:lesson:englisch-03",
      room: "A 103",
      teacher: "Frau Weiss",
      originalTeacher: "Herr Peters",
      statusText: "Vertretung für Herrn Peters",
    }),
    period("04", "room_change", "Biologie", 10 * 60 + 40, 11 * 60 + 25, {
      lessonExternalId: "mock:lesson:biologie-04",
      room: "Bio-Labor 2",
      originalRoom: "B 202",
      teacher: "Frau Nguyen",
      statusText: "Raum geändert",
    }),
    period("05", "time_change", "Sport", 12 * 60 + 30, 13 * 60 + 15, {
      lessonExternalId: "mock:lesson:sport-05",
      room: "Sporthalle",
      teacher: "Herr Wolf",
      originalStartMinute: 11 * 60 + 40,
      originalEndMinute: 12 * 60 + 25,
      originalStartAt: localMinuteToUtc(dateKey, 11 * 60 + 40, timeZone),
      originalEndAt: localMinuteToUtc(dateKey, 12 * 60 + 25, timeZone),
      statusText: "Auf 12:30 Uhr verschoben",
    }),
    period("06", "deleted", "Informatik", 13 * 60 + 20, 14 * 60 + 5, {
      lessonExternalId: "mock:lesson:informatik-06",
      room: "C 301",
      teacher: "Frau Roth",
      statusText: "Vom Stundenplan gelöscht",
    }),
    period("07", "regular", "Chemie", 14 * 60 + 15, 15 * 60, {
      lessonExternalId: "mock:lesson:chemie-double",
      room: "Chemie 1",
      teacher: "Herr Stein",
      statusText: "Erste Hälfte der Doppelstunde",
    }),
    period("08", "cancelled", "Chemie", 15 * 60 + 5, 15 * 60 + 50, {
      lessonExternalId: "mock:lesson:chemie-double",
      room: "Chemie 1",
      teacher: "Herr Stein",
      statusText: "Nur die zweite Hälfte entfällt",
    }),
    period("09", "additional", "Projektwerkstatt", 16 * 60, 16 * 60 + 45, {
      lessonExternalId: "mock:lesson:project-additional",
      room: "Werkraum",
      teacher: "Frau Sommer",
      statusText: "Zusätzliche Stunde",
    }),
    period("10", "moved", "Physik", 17 * 60, 17 * 60 + 45, {
      lessonExternalId: "mock:lesson:physics-moved",
      room: "C 112",
      teacher: "Herr Nowak",
      originalStartMinute: 13 * 60 + 20,
      originalEndMinute: 14 * 60 + 5,
      originalStartAt: localMinuteToUtc(dateKey, 13 * 60 + 20, timeZone),
      originalEndAt: localMinuteToUtc(dateKey, 14 * 60 + 5, timeZone),
      statusText: "Vom Nachmittag auf 17:00 Uhr verschoben",
    }),
  ];
}
