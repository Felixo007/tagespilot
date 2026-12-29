export type TaskStatus =
  | "open"
  | "in_progress"
  | "completed"
  | "skipped"
  | "cancelled";

export type TaskPriority = "low" | "normal" | "high";

export type UntisPeriodStatus =
  | "regular"
  | "cancelled"
  | "substitution"
  | "room_change"
  | "time_change"
  | "additional"
  | "moved"
  | "deleted";

export interface PlannerTask {
  id: string;
  clientId: string;
  title: string;
  note?: string;
  date: string;
  startMinutes?: number;
  endMinutes?: number;
  durationMinutes?: number;
  priority: TaskPriority;
  category: "school" | "personal" | "health";
  status: TaskStatus;
  reminderMinutesBefore?: number;
  recurrenceLabel?: string;
  linkedPeriodExternalId?: string;
  serverVersion: number;
}

export interface UntisPeriod {
  id: string;
  externalId: string;
  date: string;
  startMinutes: number;
  endMinutes: number;
  subject: string;
  teacher: string;
  room: string;
  originalRoom?: string;
  originalTeacher?: string;
  status: UntisPeriodStatus;
  note?: string;
}

export interface PlannerSyncState {
  sourceStatus: "current" | "syncing" | "stale" | "error";
  lastSuccessAt?: number;
  lastAttemptAt?: number;
  cursor: string;
  message?: string;
  pendingMutations: number;
}

export interface NewTaskInput {
  title: string;
  note?: string;
  date: string;
  startMinutes?: number;
  durationMinutes?: number;
  priority: TaskPriority;
  reminderMinutesBefore?: number;
  recurrence?: {
    frequency: "daily" | "weekly" | "monthly" | "yearly";
    interval?: number;
    daysOfWeek?: number[];
  };
}

export interface TaskUpdateInput {
  title: string;
  note?: string;
  durationMinutes?: number;
  priority: TaskPriority;
}
