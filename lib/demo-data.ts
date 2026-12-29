import type {
  PlannerSyncState,
  PlannerTask,
  UntisPeriod,
} from "@/lib/planner-types";

export function minutesToTime(value?: number) {
  if (value === undefined) return "";
  const hours = Math.floor(value / 60);
  const minutes = value % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function formatLocalDate(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function makeDemoPeriods(date: string): UntisPeriod[] {
  return [
    {
      id: "period-math",
      externalId: `mock-${date}-math`,
      date,
      startMinutes: 8 * 60,
      endMinutes: 9 * 60 + 30,
      subject: "Mathematik",
      teacher: "Hr. Weber",
      room: "B204",
      status: "regular",
      note: "Doppelstunde",
    },
    {
      id: "period-german",
      externalId: `mock-${date}-german`,
      date,
      startMinutes: 9 * 60 + 35,
      endMinutes: 10 * 60 + 20,
      subject: "Deutsch",
      teacher: "Fr. Roth",
      room: "A112",
      status: "cancelled",
      note: "seit heute 07:12",
    },
    {
      id: "period-english",
      externalId: `mock-${date}-english`,
      date,
      startMinutes: 10 * 60 + 25,
      endMinutes: 11 * 60 + 10,
      subject: "Englisch",
      teacher: "Hr. Klein",
      originalTeacher: "Fr. Berg",
      room: "B204",
      status: "substitution",
    },
    {
      id: "period-physics",
      externalId: `mock-${date}-physics`,
      date,
      startMinutes: 11 * 60 + 20,
      endMinutes: 12 * 60 + 5,
      subject: "Physik",
      teacher: "Hr. Nowak",
      room: "C112",
      originalRoom: "B204",
      status: "room_change",
    },
    {
      id: "period-sport-time",
      externalId: `mock-${date}-sport-time`,
      date,
      startMinutes: 12 * 60 + 30,
      endMinutes: 13 * 60 + 15,
      subject: "Sport",
      teacher: "Hr. Wolf",
      room: "Sporthalle",
      status: "time_change",
      note: "Neue Zeit 12:30",
    },
    {
      id: "period-project-additional",
      externalId: `mock-${date}-project-additional`,
      date,
      startMinutes: 13 * 60 + 20,
      endMinutes: 14 * 60 + 5,
      subject: "Projektwerkstatt",
      teacher: "Fr. Sommer",
      room: "Werkraum",
      status: "additional",
    },
    {
      id: "period-physics-moved",
      externalId: `mock-${date}-physics-moved`,
      date,
      startMinutes: 14 * 60 + 15,
      endMinutes: 15 * 60,
      subject: "Physik",
      teacher: "Hr. Nowak",
      room: "C112",
      status: "moved",
      note: "Verschoben",
    },
    {
      id: "period-informatics-deleted",
      externalId: `mock-${date}-informatics-deleted`,
      date,
      startMinutes: 15 * 60 + 5,
      endMinutes: 15 * 60 + 50,
      subject: "Informatik",
      teacher: "Fr. Roth",
      room: "C301",
      status: "deleted",
      note: "Gelöscht – bleibt nachvollziehbar",
    },
  ];
}

export function makeDemoTasks(date: string): PlannerTask[] {
  return [
    {
      id: "task-sports",
      clientId: "demo-sports",
      title: "Sportzeug packen",
      note: "Erinnerung 12:45",
      date,
      startMinutes: 13 * 60,
      durationMinutes: 15,
      priority: "normal",
      category: "personal",
      status: "open",
      reminderMinutesBefore: 15,
      recurrenceLabel: "jeden Dienstag",
      serverVersion: 1,
    },
    {
      id: "task-math",
      clientId: "demo-math-homework",
      title: "Hausaufgaben Mathe",
      date,
      startMinutes: 15 * 60 + 30,
      durationMinutes: 45,
      priority: "high",
      category: "school",
      status: "open",
      serverVersion: 1,
    },
    {
      id: "task-library",
      clientId: "demo-library",
      title: "Bibliotheksbuch zurückgeben",
      date,
      priority: "normal",
      category: "personal",
      status: "open",
      serverVersion: 1,
    },
    {
      id: "task-notes",
      clientId: "demo-german-notes",
      title: "Referat-Notizen fertigstellen",
      note: "Mit der entfallenen Deutschstunde verknüpft",
      date,
      durationMinutes: 45,
      priority: "high",
      category: "school",
      status: "open",
      linkedPeriodExternalId: `mock-${date}-german`,
      serverVersion: 1,
    },
  ];
}

export const demoSyncState: PlannerSyncState = {
  sourceStatus: "current",
  lastSuccessAt: Date.parse("2026-08-06T07:26:00.000Z"),
  lastAttemptAt: Date.parse("2026-08-06T07:26:00.000Z"),
  cursor: "mock-cursor-7",
  pendingMutations: 0,
};
