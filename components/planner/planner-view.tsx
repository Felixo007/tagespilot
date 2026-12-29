"use client";

import { useMemo, useState } from "react";
import {
  addDays,
  format,
  getISOWeek,
  isSameDay,
  parseISO,
  startOfWeek,
} from "date-fns";
import { de } from "date-fns/locale";
import {
  AlertTriangle,
  CalendarDays,
  Check,
  CheckSquare2,
  ChevronLeft,
  ChevronRight,
  CircleUserRound,
  Clock3,
  Home,
  LayoutGrid,
  ListChecks,
  Moon,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Smartphone,
  Sun,
  Wifi,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import { minutesToTime } from "@/lib/demo-data";
import type {
  NewTaskInput,
  PlannerSyncState,
  PlannerTask,
  TaskUpdateInput,
  TaskStatus,
  UntisPeriod,
  UntisPeriodStatus,
} from "@/lib/planner-types";

type ViewName = "today" | "week" | "tasks" | "sync" | "more";

interface PlannerViewProps {
  date: string;
  tasks: PlannerTask[];
  carryoverTasks: PlannerTask[];
  periods: UntisPeriod[];
  syncState: PlannerSyncState;
  connected: boolean;
  syncing: boolean;
  outboxCount: number;
  onDateChange: (date: string) => void;
  onCreateTask: (input: NewTaskInput) => Promise<void> | void;
  onSetTaskStatus: (
    task: PlannerTask,
    status: TaskStatus,
  ) => Promise<void> | void;
  onUpdateTask: (
    task: PlannerTask,
    input: TaskUpdateInput,
  ) => Promise<void> | void;
  onRescheduleTask: (
    task: PlannerTask,
    date: string,
    startMinutes?: number,
  ) => Promise<void> | void;
  onRemoveTask: (task: PlannerTask) => Promise<void> | void;
  onRunSync: () => Promise<void> | void;
  onConfigurePush: (options: {
    enabled: boolean;
    privacy: "full" | "reduced" | "neutral";
    quiet: boolean;
  }) => Promise<string>;
  templates: Array<{ id: string; name: string; itemCount: number }>;
  history: Array<{ id: string; summary: string; createdAt: number }>;
  devices: Array<{
    id: string;
    deviceKey: string;
    name: string;
    platform: "web" | "android" | "windows";
    lastSeenAt: number;
    revoked: boolean;
    current: boolean;
  }>;
  onSaveTemplate: (name: string) => Promise<string>;
  onApplyTemplate: (id: string) => Promise<string>;
  onExportData: () => Promise<string>;
  onRevokeDevice: (deviceKey: string) => Promise<void> | void;
  canDeleteAccount: boolean;
  onDeleteAccount: () => Promise<void>;
  conflictMessage?: string;
  onDiscardConflict: () => Promise<void> | void;
}

const navItems: Array<{
  id: ViewName;
  label: string;
  icon: typeof Home;
}> = [
  { id: "today", label: "Heute", icon: Home },
  { id: "week", label: "Woche", icon: CalendarDays },
  { id: "tasks", label: "Aufgaben", icon: ListChecks },
  { id: "sync", label: "Sync", icon: RefreshCw },
  { id: "more", label: "Mehr", icon: MoreHorizontal },
];

const periodTone: Record<
  UntisPeriodStatus,
  { label: string; color: string; surface: string }
> = {
  regular: { label: "Unterricht", color: "var(--lesson)", surface: "var(--card)" },
  cancelled: { label: "Entfällt", color: "var(--cancel)", surface: "var(--cancel-soft)" },
  substitution: { label: "Vertretung", color: "var(--substitution)", surface: "var(--card)" },
  room_change: { label: "Raum neu", color: "var(--change)", surface: "var(--card)" },
  time_change: { label: "Zeit neu", color: "var(--change)", surface: "var(--card)" },
  additional: { label: "Zusätzlich", color: "var(--change)", surface: "var(--card)" },
  moved: { label: "Verschoben", color: "var(--change)", surface: "var(--card)" },
  deleted: { label: "Gelöscht", color: "var(--muted)", surface: "transparent" },
};

function toDateKey(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function relativeSyncTime(value?: number) {
  if (!value) return "noch nie";
  const time = new Intl.DateTimeFormat("de-DE", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Berlin",
  }).format(new Date(value));
  return `Stand ${time}`;
}

function StatusBadge({ period }: { period: UntisPeriod }) {
  if (period.status === "regular") return null;
  const tone = periodTone[period.status];
  return (
    <span
      className="rounded-[5px] px-1.5 py-1 text-[9px] font-bold uppercase tracking-[.1em]"
      style={{ color: tone.color, background: `color-mix(in srgb, ${tone.color} 12%, transparent)` }}
    >
      {tone.label}
    </span>
  );
}

function TaskCheckbox({
  task,
  onToggle,
}: {
  task: PlannerTask;
  onToggle: () => void;
}) {
  const complete = task.status === "completed";
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        "grid h-6 w-6 shrink-0 place-items-center rounded-lg border-2 transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]",
        complete
          ? "border-[var(--green)] bg-[var(--green)] text-white"
          : "border-[var(--green)] bg-transparent text-transparent hover:bg-[var(--green-soft)]",
      )}
      aria-label={complete ? `${task.title} wieder öffnen` : `${task.title} erledigen`}
      aria-pressed={complete}
    >
      <Check className="h-4 w-4" strokeWidth={3} />
    </button>
  );
}

function WeekStrip({
  selectedDate,
  onSelect,
}: {
  selectedDate: Date;
  onSelect: (date: Date) => void;
}) {
  const weekStart = startOfWeek(selectedDate, { weekStartsOn: 1 });
  return (
    <div className="grid grid-cols-7 gap-1.5" aria-label="Tagesnavigation">
      {Array.from({ length: 7 }, (_, index) => addDays(weekStart, index)).map(
        (day, index) => {
          const selected = isSameDay(day, selectedDate);
          const weekend = day.getDay() === 0 || day.getDay() === 6;
          return (
            <button
              type="button"
              key={day.toISOString()}
              onClick={() => onSelect(day)}
              className={cn(
                "relative min-h-14 rounded-xl px-1 py-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]",
                selected
                  ? "bg-[var(--ink-surface)] text-white"
                  : "bg-[var(--paper)] text-[var(--muted-strong)] hover:bg-[var(--border)]",
                weekend && !selected && "opacity-55",
              )}
              aria-current={selected ? "date" : undefined}
              aria-label={format(day, "EEEE, d. MMMM", { locale: de })}
            >
              <span
                className={cn(
                  "block text-[10px] font-semibold uppercase tracking-[.08em]",
                  selected ? "text-white/60" : "text-[var(--muted)]",
                )}
              >
                {format(day, "EE", { locale: de })}
              </span>
              <span className="mt-1.5 block font-mono text-sm font-semibold">
                {format(day, "d")}
              </span>
              {index === 2 && !selected && (
                <span className="absolute bottom-1 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-[var(--change)]" />
              )}
            </button>
          );
        },
      )}
    </div>
  );
}

function PlannerHeader({
  date,
  syncState,
  connected,
  onDateChange,
}: {
  date: string;
  syncState: PlannerSyncState;
  connected: boolean;
  onDateChange: (date: string) => void;
}) {
  const selected = parseISO(date);
  const sourceHealthy =
    syncState.sourceStatus === "current" || syncState.sourceStatus === "syncing";
  return (
    <header className="border-b border-[var(--border)] bg-[var(--card)] px-4 pb-3 pt-4 sm:px-5 lg:rounded-t-[22px] lg:px-7 lg:pt-6">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[11px] font-semibold uppercase tracking-[.12em] text-[var(--muted)]">
          {format(selected, "EEEE", { locale: de })}
        </p>
        <div
          className={cn(
            "flex items-center gap-2 rounded-full px-3 py-1.5 font-mono text-[11px] font-medium",
            sourceHealthy
              ? "bg-[var(--green-soft)] text-[var(--green)]"
              : "bg-[var(--cancel-soft)] text-[var(--cancel)]",
          )}
          role="status"
        >
          <span
            className={cn(
              "h-1.5 w-1.5 rounded-full",
              sourceHealthy ? "bg-[var(--green)]" : "bg-[var(--cancel)]",
            )}
          />
          {sourceHealthy ? "Untis" : connected ? "Untis veraltet" : "Offline"} · {relativeSyncTime(syncState.lastSuccessAt)}
        </div>
      </div>
      <div className="mt-1 flex items-end justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className="hidden h-9 w-9 place-items-center rounded-full text-[var(--muted)] hover:bg-[var(--paper)] sm:grid"
            onClick={() => onDateChange(toDateKey(addDays(selected, -1)))}
            aria-label="Vorheriger Tag"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <h1 className="truncate text-[clamp(1.65rem,4vw,2.25rem)] font-semibold leading-tight tracking-[-.03em] text-[var(--ink)]">
            {format(selected, "d. MMMM", { locale: de })}
          </h1>
          <button
            type="button"
            className="hidden h-9 w-9 place-items-center rounded-full text-[var(--muted)] hover:bg-[var(--paper)] sm:grid"
            onClick={() => onDateChange(toDateKey(addDays(selected, 1)))}
            aria-label="Nächster Tag"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>
        <p className="shrink-0 text-sm text-[var(--muted)]">KW {getISOWeek(selected)}</p>
      </div>
      <div className="mt-4">
        <WeekStrip
          selectedDate={selected}
          onSelect={(day) => onDateChange(toDateKey(day))}
        />
      </div>
    </header>
  );
}

function PeriodCard({
  period,
  linkedTask,
  onOpenChangeDecision,
}: {
  period: UntisPeriod;
  linkedTask?: PlannerTask;
  onOpenChangeDecision: () => void;
}) {
  const tone = periodTone[period.status];
  const cancelled = period.status === "cancelled";
  const deleted = period.status === "deleted";

  return (
    <article
      className={cn(
        "relative flex min-h-[72px] flex-1 gap-3 overflow-hidden rounded-[14px] border p-3.5",
        deleted ? "border-dashed border-[var(--border-strong)]" : "border-[var(--border)]",
      )}
      style={{ background: tone.surface }}
    >
      <div
        className="w-[3px] shrink-0 rounded-full"
        style={{ background: tone.color }}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3
            className={cn(
              "text-base font-semibold leading-tight text-[var(--ink)]",
              (cancelled || deleted) && "text-[var(--cancel-muted)] line-through",
            )}
          >
            {period.subject}
          </h3>
          <StatusBadge period={period} />
        </div>
        <p className="mt-1 text-[13px] leading-snug text-[var(--muted-strong)]">
          {period.status === "substitution" ? (
            <>
              Raum {period.room} · <strong className="text-[var(--substitution)]">{period.teacher}</strong>
              {period.originalTeacher ? ` statt ${period.originalTeacher}` : ""}
            </>
          ) : period.status === "room_change" ? (
            <>
              <strong className="text-[var(--change)]">Raum {period.room}</strong>
              {period.originalRoom ? (
                <> statt <span className="line-through">{period.originalRoom}</span></>
              ) : null}
              {` · ${period.teacher}`}
            </>
          ) : (
            <>Raum {period.room} · {period.teacher}{period.note ? ` · ${period.note}` : ""}</>
          )}
        </p>
        {cancelled && linkedTask && (
          <div className="mt-3 rounded-xl border border-[rgba(155,44,63,.16)] bg-[var(--card)] p-3">
            <p className="text-[11px] font-medium leading-snug text-[var(--muted-strong)]">
              Deine Aufgabe „{linkedTask.title}“ hängt an dieser Stunde.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="ink" onClick={onOpenChangeDecision}>
                Entscheiden
              </Button>
              <span className="self-center text-[10px] text-[var(--muted)]">
                Nichts geschieht automatisch
              </span>
            </div>
          </div>
        )}
      </div>
      <span className="font-mono text-[10px] text-[var(--muted)]">
        {period.endMinutes - period.startMinutes}′
      </span>
    </article>
  );
}

function TaskCard({
  task,
  onToggle,
  onSkip,
  onRemove,
  onEdit,
  onMoveEarlier,
  onMoveLater,
}: {
  task: PlannerTask;
  onToggle: () => void;
  onSkip?: () => void;
  onRemove?: () => void;
  onEdit?: () => void;
  onMoveEarlier?: () => void;
  onMoveLater?: () => void;
}) {
  const complete = task.status === "completed";
  const skipped = task.status === "skipped";
  const [actionsOpen, setActionsOpen] = useState(false);

  function runAction(action: () => void) {
    setActionsOpen(false);
    action();
  }

  return (
    <article className="group relative flex min-h-[68px] flex-1 items-center gap-3 rounded-[14px] border border-[rgba(20,107,78,.2)] bg-[var(--task-soft)] p-3.5">
      <TaskCheckbox task={task} onToggle={onToggle} />
      <div className="min-w-0 flex-1">
        <h3
          className={cn(
            "text-[15.5px] font-semibold leading-tight text-[var(--ink)]",
            (complete || skipped) && "text-[var(--muted)] line-through",
          )}
        >
          {task.title}
        </h3>
        <p className="mt-1 text-xs text-[var(--green-muted)]">
          {task.durationMinutes ? `${task.durationMinutes} Min` : "Persönlich"}
          {task.note ? ` · ${task.note}` : ""}
          {task.recurrenceLabel ? ` · ${task.recurrenceLabel}` : ""}
          {skipped ? " · Übersprungen" : ""}
        </p>
      </div>
      {task.priority === "high" && (
        <span className="h-7 w-1.5 rounded-full bg-[var(--priority)]" title="Hohe Priorität" />
      )}
      {(onSkip || onRemove || onEdit || onMoveEarlier || onMoveLater) && (
        <div className="relative">
          <button
            type="button"
            aria-label={`${task.title}: Aktionen`}
            aria-expanded={actionsOpen}
            onClick={() => setActionsOpen((current) => !current)}
            className="grid h-9 w-9 place-items-center rounded-full text-[var(--muted-strong)] hover:bg-white/60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]"
          >
            <MoreHorizontal className="h-5 w-5" />
          </button>
          {actionsOpen && (
            <div className="absolute right-0 top-10 z-30 min-w-40 rounded-xl border border-[var(--border)] bg-[var(--card)] p-1.5 text-xs shadow-xl" role="menu">
              {onEdit && <button type="button" role="menuitem" onClick={() => runAction(onEdit)} className="block w-full rounded-lg px-3 py-2 text-left text-[var(--ink)] hover:bg-[var(--input)]">Bearbeiten</button>}
              {onSkip && !complete && <button type="button" role="menuitem" onClick={() => runAction(onSkip)} className="block w-full rounded-lg px-3 py-2 text-left text-[var(--ink)] hover:bg-[var(--input)]">{skipped ? "Wieder öffnen" : "Überspringen"}</button>}
              {onMoveEarlier && <button type="button" role="menuitem" onClick={() => runAction(onMoveEarlier)} className="block w-full rounded-lg px-3 py-2 text-left text-[var(--ink)] hover:bg-[var(--input)]">15 Minuten früher</button>}
              {onMoveLater && <button type="button" role="menuitem" onClick={() => runAction(onMoveLater)} className="block w-full rounded-lg px-3 py-2 text-left text-[var(--ink)] hover:bg-[var(--input)]">15 Minuten später</button>}
              {onRemove && <button type="button" role="menuitem" onClick={() => runAction(onRemove)} className="block w-full rounded-lg px-3 py-2 text-left text-[var(--cancel)] hover:bg-[var(--cancel-soft)]">Löschen</button>}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function TodayView({
  date,
  tasks,
  periods,
  onSetTaskStatus,
  onRescheduleTask,
  onEditTask,
  onOpenAdd,
  onOpenChangeDecision,
}: Pick<
  PlannerViewProps,
  "date" | "tasks" | "periods" | "onSetTaskStatus" | "onRescheduleTask"
> & {
  onOpenAdd: () => void;
  onOpenChangeDecision: () => void;
  onEditTask: (task: PlannerTask) => void;
}) {
  const timedTasks = tasks
    .filter((task) => task.startMinutes !== undefined && task.status !== "cancelled")
    .sort((a, b) => (a.startMinutes ?? 0) - (b.startMinutes ?? 0));
  const untimedTasks = tasks.filter(
    (task) => task.startMinutes === undefined && task.status !== "cancelled",
  );
  const entries = [
    ...periods.map((period) => ({ type: "period" as const, time: period.startMinutes, period })),
    ...timedTasks.map((task) => ({ type: "task" as const, time: task.startMinutes ?? 0, task })),
  ].sort((a, b) => a.time - b.time);
  const cancelledPeriod = periods.find((period) => period.status === "cancelled");
  function startDragging(event: React.DragEvent, task: PlannerTask) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-tagespilot-task", task.clientId);
  }
  function dropAt(event: React.DragEvent, startMinutes: number) {
    event.preventDefault();
    const clientId = event.dataTransfer.getData(
      "application/x-tagespilot-task",
    );
    const task = tasks.find((candidate) => candidate.clientId === clientId);
    if (task) void onRescheduleTask(task, date, startMinutes);
  }
  return (
    <div className="relative px-4 pb-28 pt-4 sm:px-5 lg:px-7 lg:pb-10">
      <section className="rounded-[15px] bg-[var(--ink-surface)] p-4 text-white shadow-[0_12px_35px_rgba(22,24,28,.16)]">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-[9px] font-bold uppercase tracking-[.13em] text-white/55">
              Als Nächstes · Änderung
            </p>
            <p className="mt-2 text-[17px] font-semibold leading-none">
              {cancelledPeriod?.subject ?? "Mathematik"} — {cancelledPeriod ? "entfällt" : "Unterricht"}
            </p>
            <p className="mt-1.5 text-xs text-white/58">Freistunde bis 10:25</p>
          </div>
          <span className="rounded-lg bg-white/10 px-3 py-2 font-mono text-sm font-semibold">
            {minutesToTime(cancelledPeriod?.startMinutes ?? 575)}
          </span>
        </div>
      </section>

      <div className="mt-5 space-y-2.5">
        {entries.map((entry) => {
          if (entry.type === "period") {
            const entryLinkedTask = tasks.find(
              (task) => task.linkedPeriodExternalId === entry.period.externalId,
            );
            return (
              <div key={entry.period.id} className="flex items-start gap-3" onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }} onDrop={(event) => dropAt(event, entry.period.startMinutes)}>
                <time className="w-11 shrink-0 pt-4 text-right font-mono text-[11px] font-medium text-[var(--muted)]">
                  {minutesToTime(entry.period.startMinutes)}
                </time>
                <PeriodCard
                  period={entry.period}
                  linkedTask={entryLinkedTask}
                  onOpenChangeDecision={onOpenChangeDecision}
                />
              </div>
            );
          }
          return (
            <div key={entry.task.id} className="flex cursor-grab items-start gap-3 active:cursor-grabbing" draggable onDragStart={(event) => startDragging(event, entry.task)} onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }} onDrop={(event) => dropAt(event, entry.task.startMinutes ?? 0)} title="Ziehen, um die Aufgabe zeitlich zu verschieben">
              <time className="w-11 shrink-0 pt-4 text-right font-mono text-[11px] font-medium text-[var(--muted)]">
                {minutesToTime(entry.task.startMinutes)}
              </time>
              <TaskCard
                task={entry.task}
                onToggle={() =>
                  onSetTaskStatus(
                    entry.task,
                    entry.task.status === "completed" ? "open" : "completed",
                  )
                }
                onSkip={() => onSetTaskStatus(entry.task, entry.task.status === "skipped" ? "open" : "skipped")}
                onMoveEarlier={() => onRescheduleTask(entry.task, date, Math.max(0, (entry.task.startMinutes ?? 0) - 15))}
                onMoveLater={() => onRescheduleTask(entry.task, date, Math.min(Math.max(0, 1439 - (entry.task.durationMinutes ?? 0)), (entry.task.startMinutes ?? 0) + 15))}
                onEdit={() => onEditTask(entry.task)}
              />
            </div>
          );
        })}
      </div>

      {untimedTasks.length > 0 && (
        <section className="mt-6">
          <h2 className="mb-2 ml-14 text-[10px] font-semibold uppercase tracking-[.12em] text-[var(--muted)]">
            Ohne Uhrzeit
          </h2>
          <div className="space-y-2.5">
            {untimedTasks.map((task) => (
              <div key={task.id} className="flex cursor-grab items-start gap-3 active:cursor-grabbing" draggable onDragStart={(event) => startDragging(event, task)} title="Auf eine Uhrzeit ziehen, um die Aufgabe zu planen">
                <div className="w-11 shrink-0" />
                <TaskCard
                  task={task}
                  onToggle={() =>
                    onSetTaskStatus(
                      task,
                      task.status === "completed" ? "open" : "completed",
                    )
                  }
                  onSkip={() => onSetTaskStatus(task, task.status === "skipped" ? "open" : "skipped")}
                  onEdit={() => onEditTask(task)}
                />
              </div>
            ))}
          </div>
        </section>
      )}

      <Button
        type="button"
        className="fixed bottom-[82px] right-4 z-30 rounded-full px-5 lg:absolute lg:bottom-5 lg:right-7"
        onClick={onOpenAdd}
      >
        <Plus className="h-5 w-5" />
        Aufgabe
      </Button>
      <span className="sr-only">Ansicht für {date}</span>
    </div>
  );
}

function WeekView({ date, periods }: { date: string; periods: UntisPeriod[] }) {
  const selected = parseISO(date);
  const weekStart = startOfWeek(selected, { weekStartsOn: 1 });
  const days = Array.from({ length: 5 }, (_, index) => addDays(weekStart, index));
  const slots = [480, 575, 625, 680, 735];
  const demoSubjects = ["Mathe", "Deutsch", "Engl.", "Physik", "Musik"];

  return (
    <div className="px-3 pb-24 pt-4 sm:px-5 lg:px-7 lg:pb-8">
      <div className="mb-4 flex items-end justify-between">
        <div>
          <p className="text-[10px] font-semibold uppercase tracking-[.12em] text-[var(--muted)]">
            KW {getISOWeek(selected)}
          </p>
          <h2 className="mt-1 text-2xl font-semibold tracking-[-.03em] text-[var(--ink)]">
            {format(weekStart, "d.", { locale: de })}–{format(addDays(weekStart, 4), "d. MMM", { locale: de })}
          </h2>
        </div>
        <span className="font-mono text-xs font-medium text-[var(--green)]">4 Änderungen</span>
      </div>
      <div className="overflow-x-auto pb-2">
        <div className="grid min-w-[650px] grid-cols-[48px_repeat(5,minmax(105px,1fr))] gap-1.5">
          <div />
          {days.map((day) => (
            <div
              key={day.toISOString()}
              className={cn(
                "pb-1 text-center text-[10px] font-semibold uppercase tracking-[.08em] text-[var(--muted)]",
                isSameDay(day, selected) && "font-bold text-[var(--ink)]",
              )}
            >
              {format(day, "EE d.", { locale: de })}
            </div>
          ))}
          {slots.map((slot, row) => (
            <div key={slot} className="contents">
              <time className="pt-2 text-right font-mono text-[10px] text-[var(--muted)]">
                {minutesToTime(slot)}
              </time>
              {days.map((day, column) => {
                const isSelectedColumn = isSameDay(day, selected);
                const selectedPeriod = isSelectedColumn
                  ? periods.find((period) => period.startMinutes === slot)
                  : undefined;
                const status: UntisPeriodStatus = selectedPeriod?.status ??
                  (column === 2 && row === 2 ? "time_change" : "regular");
                const tone = periodTone[status];
                const subject = selectedPeriod?.subject ?? demoSubjects[(row + column) % demoSubjects.length];
                return (
                  <div
                    key={`${day.toISOString()}-${slot}`}
                    className={cn(
                      "h-[62px] rounded-[9px] border border-[var(--border)] bg-[var(--card)] p-2",
                      status === "deleted" && "border-dashed bg-transparent",
                      status === "cancelled" && "bg-[var(--cancel-soft)]",
                    )}
                    style={{ borderLeft: `3px solid ${tone.color}` }}
                  >
                    <p className={cn("text-xs font-semibold text-[var(--ink)]", status === "cancelled" && "line-through")}>
                      {subject}
                    </p>
                    <p className="mt-1 text-[9px] font-bold uppercase tracking-[.06em]" style={{ color: tone.color }}>
                      {status === "regular" ? selectedPeriod?.room ?? "A112" : tone.label}
                    </p>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="mt-4 flex flex-wrap gap-x-4 gap-y-2 rounded-[14px] bg-[var(--card)] p-3 text-[10px] text-[var(--muted-strong)]">
        {["regular", "cancelled", "substitution", "room_change", "deleted"].map((status) => (
          <span key={status} className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-sm" style={{ background: periodTone[status as UntisPeriodStatus].color }} />
            {periodTone[status as UntisPeriodStatus].label}
          </span>
        ))}
      </div>
    </div>
  );
}

function TasksView({
  tasks,
  carryoverTasks,
  date,
  onSetTaskStatus,
  onRescheduleTask,
  onEditTask,
  onRemoveTask,
  onOpenAdd,
}: Pick<
  PlannerViewProps,
  | "tasks"
  | "carryoverTasks"
  | "date"
  | "onSetTaskStatus"
  | "onRescheduleTask"
  | "onRemoveTask"
> & {
  onOpenAdd: () => void;
  onEditTask: (task: PlannerTask) => void;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"inbox" | "planned" | "done">("inbox");
  const visible = tasks.filter((task) => {
    if (!task.title.toLocaleLowerCase("de").includes(query.toLocaleLowerCase("de"))) return false;
    if (tab === "done") return task.status === "completed";
    if (tab === "planned") return task.status !== "completed" && task.startMinutes !== undefined;
    return task.status !== "completed" && task.startMinutes === undefined;
  });

  return (
    <div className="px-4 pb-28 pt-5 sm:px-5 lg:px-7 lg:pb-8">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-3xl font-semibold tracking-[-.03em] text-[var(--ink)]">Aufgaben</h2>
        <Button size="icon" onClick={onOpenAdd} aria-label="Aufgabe hinzufügen">
          <Plus className="h-5 w-5" />
        </Button>
      </div>
      <label className="mt-4 flex h-11 items-center gap-2 rounded-[13px] bg-[var(--input)] px-3 text-[var(--muted)] focus-within:ring-3 focus-within:ring-[var(--focus)]">
        <Search className="h-4 w-4" />
        <span className="sr-only">Aufgaben suchen</span>
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Suchen …"
          className="min-w-0 flex-1 bg-transparent text-sm text-[var(--ink)] outline-none placeholder:text-[var(--muted)]"
        />
      </label>
      <div className="mt-3 flex gap-5 border-b border-[var(--border)]" role="tablist" aria-label="Aufgabenfilter">
        {[
          ["inbox", "Inbox", tasks.filter((task) => task.startMinutes === undefined && task.status !== "completed").length],
          ["planned", "Geplant", tasks.filter((task) => task.startMinutes !== undefined && task.status !== "completed").length],
          ["done", "Erledigt", tasks.filter((task) => task.status === "completed").length],
        ].map(([id, label, count]) => (
          <button
            type="button"
            key={id}
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id as typeof tab)}
            className={cn(
              "border-b-2 px-0.5 pb-2 text-xs font-semibold focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]",
              tab === id
                ? "border-[var(--green)] text-[var(--ink)]"
                : "border-transparent text-[var(--muted)]",
            )}
          >
            {label} {count}
          </button>
        ))}
      </div>

      <div className="mt-4 space-y-2.5">
        {visible.length ? (
          visible.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              onToggle={() =>
                onSetTaskStatus(task, task.status === "completed" ? "open" : "completed")
              }
              onSkip={() => onSetTaskStatus(task, task.status === "skipped" ? "open" : "skipped")}
              onRemove={() => onRemoveTask(task)}
              onEdit={() => onEditTask(task)}
            />
          ))
        ) : (
          <div className="rounded-[16px] border border-dashed border-[var(--border-strong)] p-8 text-center">
            <CheckSquare2 className="mx-auto h-8 w-8 text-[var(--green)]" />
            <p className="mt-3 text-sm font-semibold text-[var(--ink)]">Hier ist alles ruhig.</p>
            <p className="mt-1 text-xs text-[var(--muted)]">Keine passenden Aufgaben gefunden.</p>
          </div>
        )}
      </div>

      {carryoverTasks.length > 0 && (
        <section className="mt-6 rounded-[16px] border border-[rgba(180,100,14,.25)] bg-[var(--warning-soft)] p-4">
          <p className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--change)]">Von gestern offen</p>
          <h3 className="mt-2 text-base font-semibold text-[var(--ink)]">{carryoverTasks.length} {carryoverTasks.length === 1 ? "Aufgabe ist" : "Aufgaben sind"} offen geblieben.</h3>
          <p className="mt-1 text-xs leading-relaxed text-[var(--muted-strong)]">Du entscheidest einzeln oder gesammelt – nichts wird automatisch übernommen.</p>
          <div className="mt-3 space-y-2">
            {carryoverTasks.map((task) => (
              <div key={task.id} className="flex items-center justify-between gap-3 rounded-xl bg-[var(--card)] p-3">
                <span className="min-w-0 truncate text-xs font-semibold text-[var(--ink)]">{task.title}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => onRescheduleTask(task, date, task.startMinutes)}>Heute</Button>
              </div>
            ))}
          </div>
          <Button type="button" size="sm" variant="ink" className="mt-3" onClick={() => Promise.all(carryoverTasks.map((task) => onRescheduleTask(task, date, task.startMinutes)))}>Alle auf heute holen</Button>
        </section>
      )}
    </div>
  );
}

function SyncView({
  syncState,
  connected,
  syncing,
  outboxCount,
  onRunSync,
}: Pick<
  PlannerViewProps,
  "syncState" | "connected" | "syncing" | "outboxCount" | "onRunSync"
>) {
  const stale = syncState.sourceStatus === "stale" || syncState.sourceStatus === "error";
  return (
    <div className="min-h-full bg-[#131417] px-4 pb-28 pt-5 text-[#f2f1ee] sm:px-5 lg:px-7 lg:pb-8">
      <div className="flex items-center justify-between">
        <h2 className="text-2xl font-semibold tracking-[-.02em]">Synchronisierung</h2>
        <span className={cn("h-2.5 w-2.5 rounded-full", connected ? "bg-[#5fc79a]" : "bg-[#e88a85]")} />
      </div>

      <section className={cn("mt-4 rounded-[16px] border p-4", stale ? "border-[#703d42] bg-[#2a1e1f]" : "border-[#2f453d] bg-[#19251f]")}>
        <div className="flex items-center gap-2 text-[9px] font-bold uppercase tracking-[.12em] text-[#e88a85]">
          {stale ? <AlertTriangle className="h-3.5 w-3.5" /> : <Wifi className="h-3.5 w-3.5 text-[#5fc79a]" />}
          {stale ? "Stundenplan veraltet" : "WebUntis aktuell"}
        </div>
        <h3 className="mt-2 text-base font-semibold">
          Letzter erfolgreicher Abgleich: {relativeSyncTime(syncState.lastSuccessAt)}
        </h3>
        <p className="mt-2 text-xs leading-relaxed text-white/58">
          {syncState.message ??
            "Der Mock-Adapter prüft denselben Cursor für Perioden und Löschungen. Erst nach beiden Erfolgen wird er vorgezogen."}
        </p>
        <Button
          className="mt-4 w-full bg-[#f2f1ee] text-[#16181c] shadow-none hover:bg-white"
          onClick={onRunSync}
          disabled={syncing}
        >
          <RefreshCw className={cn("h-4 w-4", syncing && "animate-spin")} />
          {syncing ? "Wird aktualisiert …" : "Jetzt aktualisieren"}
        </Button>
      </section>

      <section className="mt-3 rounded-[16px] border border-white/8 bg-[#1b1d21] p-4">
        <p className="flex items-center gap-2 text-[9px] font-bold uppercase tracking-[.12em] text-white/44">
          <Check className="h-3.5 w-3.5 text-[#5fc79a]" /> Eigene Aufgaben
        </p>
        <h3 className="mt-2 text-sm font-semibold text-[#5fc79a]">Aktuell · Live verbunden</h3>
        <p className="mt-1 text-xs leading-relaxed text-white/52">
          Änderungen erscheinen über Convex reaktiv auf anderen Geräten. Offline bleibt die IndexedDB-Outbox erhalten.
        </p>
      </section>

      <section className="mt-3 rounded-[16px] border border-white/8 bg-[#1b1d21] p-4">
        <div className="flex items-center justify-between">
          <p className="text-[9px] font-bold uppercase tracking-[.12em] text-white/44">Offline-Outbox</p>
          <span className="font-mono text-[10px] font-semibold text-[#e8c07a]">{outboxCount} wartend</span>
        </div>
        {outboxCount ? (
          <ul className="mt-3 space-y-2 text-xs text-white/62">
            {Array.from({ length: Math.min(outboxCount, 3) }, (_, index) => (
              <li key={index} className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-[3px] bg-[#e8c07a]/30" />
                Änderung {index + 1} wird geordnet übertragen
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-xs text-white/48">Keine lokalen Änderungen warten auf Übertragung.</p>
        )}
      </section>

      <section className="mt-3 rounded-[16px] border border-white/8 bg-[#1b1d21] p-4">
        <p className="text-[9px] font-bold uppercase tracking-[.12em] text-white/44">Konfliktschutz</p>
        <h3 className="mt-2 text-sm font-semibold">Keine stillen Datenverluste</h3>
        <p className="mt-1 text-xs leading-relaxed text-white/52">
          Versionen und Idempotenz-IDs verhindern Duplikate; konkurrierende Änderungen werden nachvollziehbar behandelt.
        </p>
      </section>
    </div>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (value: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative h-[27px] w-[46px] rounded-full transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]",
        checked ? "bg-[var(--green)]" : "bg-[var(--border-strong)]",
      )}
    >
      <span className={cn("absolute top-[3px] h-[21px] w-[21px] rounded-full bg-white shadow-sm transition-transform", checked ? "translate-x-[22px]" : "translate-x-[3px]")} />
    </button>
  );
}

function WidgetPreview({ size }: { size: "small" | "medium" | "large" }) {
  return (
    <div
      className={cn(
        "rounded-[20px] bg-[#f4f2ed] p-4 text-[#16181c] shadow-lg",
        size === "small" && "aspect-square w-[150px]",
        size === "medium" && "w-full max-w-[330px]",
        size === "large" && "min-h-[220px] w-full max-w-[330px]",
      )}
    >
      <div className="flex items-center justify-between text-[8px] font-bold uppercase tracking-[.1em] text-[#8a8f98]">
        <span>{size === "small" ? "Als Nächstes" : "Di 18. Nov"}</span>
        {size !== "small" && <span className="font-mono normal-case">Sync 09:26</span>}
      </div>
      {size === "small" ? (
        <>
          <p className="mt-4 font-mono text-3xl font-semibold">09:35</p>
          <p className="mt-1 text-sm font-semibold">Deutsch</p>
          <span className="mt-2 inline-block rounded bg-[#9b2c3f]/12 px-1.5 py-1 text-[8px] font-bold uppercase text-[#9b2c3f]">Entfällt</span>
        </>
      ) : (
        <div className="mt-3 space-y-2 text-[11px]">
          <p><span className="mr-3 font-mono text-[#8a8f98]">09:35</span><strong className="text-[#9b2c3f]">Deutsch · entfällt</strong></p>
          <p><span className="mr-3 font-mono text-[#8a8f98]">10:25</span>Englisch · Vertretung</p>
          <p><span className="mr-3 font-mono text-[#8a8f98]">13:00</span>Sportzeug packen</p>
          {size === "large" && (
            <>
              <hr className="border-black/8" />
              <p className="flex items-center gap-2"><span className="h-3.5 w-3.5 rounded border-2 border-[#146b4e]" /> Hausaufgaben Mathe</p>
              <p className="flex items-center gap-2"><span className="h-3.5 w-3.5 rounded border-2 border-[#a0a5ac]" /> Bibliotheksbuch zurückgeben</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function MoreView({
  onConfigurePush,
  templates,
  history,
  devices,
  onSaveTemplate,
  onApplyTemplate,
  onExportData,
  onRevokeDevice,
  canDeleteAccount,
  onDeleteAccount,
}: Pick<
  PlannerViewProps,
  | "onConfigurePush"
  | "templates"
  | "history"
  | "devices"
  | "onSaveTemplate"
  | "onApplyTemplate"
  | "onExportData"
  | "onRevokeDevice"
  | "canDeleteAccount"
  | "onDeleteAccount"
>) {
  const [notifications, setNotifications] = useState({ cancellation: true, substitution: true, room: true, text: false });
  const [privacy, setPrivacy] = useState<"full" | "reduced" | "neutral">("reduced");
  const [quiet, setQuiet] = useState(true);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState(
    "Web-Push ist in der lokalen Demo noch nicht aktiviert.",
  );
  const [templateName, setTemplateName] = useState("Mein Schultag");
  const [dataMessage, setDataMessage] = useState("");
  const [deletionConfirmation, setDeletionConfirmation] = useState("");
  const [deletingAccount, setDeletingAccount] = useState(false);
  const [dark, setDark] = useState(
    typeof document !== "undefined" && document.documentElement.classList.contains("dark"),
  );

  function changeTheme(value: boolean) {
    setDark(value);
    document.documentElement.classList.toggle("dark", value);
    localStorage.setItem("tagespilot-theme", value ? "dark" : "light");
  }

  async function configurePush(enabled: boolean) {
    setPushBusy(true);
    try {
      const message = await onConfigurePush({ enabled, privacy, quiet });
      setPushEnabled(enabled);
      setPushMessage(message);
    } catch (error) {
      setPushMessage(
        error instanceof Error
          ? error.message
          : "Web-Push konnte nicht konfiguriert werden.",
      );
    } finally {
      setPushBusy(false);
    }
  }

  async function runDataAction(action: () => Promise<string>) {
    try {
      setDataMessage(await action());
    } catch (error) {
      setDataMessage(
        error instanceof Error ? error.message : "Aktion konnte nicht ausgeführt werden.",
      );
    }
  }

  return (
    <div className="px-4 pb-28 pt-5 sm:px-5 lg:px-7 lg:pb-8">
      <h2 className="text-3xl font-semibold tracking-[-.03em] text-[var(--ink)]">Einstellungen</h2>
      <section className="mt-5">
        <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Darstellung</h3>
        <div className="mt-2 flex items-center justify-between rounded-[15px] bg-[var(--card)] p-4">
          <div className="flex items-center gap-3">
            {dark ? <Moon className="h-5 w-5 text-[var(--green)]" /> : <Sun className="h-5 w-5 text-[var(--change)]" />}
            <div><p className="text-sm font-semibold text-[var(--ink)]">Dunkelmodus</p><p className="text-xs text-[var(--muted)]">Für alle Ansichten</p></div>
          </div>
          <Toggle checked={dark} onChange={changeTheme} label="Dunkelmodus" />
        </div>
      </section>

      <section className="mt-5">
        <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Stundenplan</h3>
        <div className="mt-2 overflow-hidden rounded-[15px] bg-[var(--card)]">
          {[
            ["cancellation", "Unterrichtsausfall", "Sofort"],
            ["substitution", "Vertretung", "Sofort"],
            ["room", "Kurzfristige Raumänderung", "Sofort"],
            ["text", "Reine Textänderung", "Nur in der App sichtbar"],
          ].map(([key, title, hint], index) => (
            <div key={key} className={cn("flex items-center justify-between gap-4 p-4", index > 0 && "border-t border-[var(--border)]")}>
              <div><p className="text-sm font-semibold text-[var(--ink)]">{title}</p><p className="mt-1 text-[10px] text-[var(--muted)]">{hint}</p></div>
              <Toggle checked={notifications[key as keyof typeof notifications]} onChange={(value) => setNotifications((current) => ({ ...current, [key]: value }))} label={title} />
            </div>
          ))}
        </div>
      </section>

      <section className="mt-5">
        <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Auf dem Sperrbildschirm</h3>
        <div className="mt-2 space-y-2 rounded-[15px] bg-[var(--card)] p-2">
          {[
            ["full", "Vollständiger Inhalt", "„Deutsch 09:35 entfällt“"],
            ["reduced", "Reduziert", "„1 Stunde entfällt heute“"],
            ["neutral", "Neutral", "„Dein Tagesplan wurde geändert“"],
          ].map(([id, title, example]) => (
            <button key={id} type="button" onClick={() => setPrivacy(id as typeof privacy)} className={cn("flex w-full items-center gap-3 rounded-xl p-3 text-left focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]", privacy === id && "bg-[var(--green-soft)]")}>
              <span className={cn("grid h-5 w-5 place-items-center rounded-full border-2", privacy === id ? "border-[var(--green)]" : "border-[var(--border-strong)]")}>
                {privacy === id && <span className="h-2 w-2 rounded-full bg-[var(--green)]" />}
              </span>
              <span><span className="block text-sm font-semibold text-[var(--ink)]">{title}</span><span className="mt-1 block text-[10px] text-[var(--muted)]">{example}</span></span>
            </button>
          ))}
        </div>
      </section>

      <section className="mt-5 flex items-center justify-between rounded-[15px] bg-[var(--card)] p-4">
        <div><h3 className="text-sm font-semibold text-[var(--ink)]">Nachts stumm</h3><p className="mt-1 font-mono text-[10px] text-[var(--muted)]">21:30 → 06:30</p></div>
        <Toggle checked={quiet} onChange={setQuiet} label="Ruhezeiten" />
      </section>

      <section className="mt-3 rounded-[15px] bg-[var(--card)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[var(--ink)]">Web-Push</h3>
            <p className="mt-1 max-w-sm text-[10px] leading-relaxed text-[var(--muted)]">{pushMessage}</p>
          </div>
          <div className="flex gap-2">
            {pushEnabled && (
              <Button type="button" size="sm" variant="outline" disabled={pushBusy} onClick={() => configurePush(false)}>
                Deaktivieren
              </Button>
            )}
            <Button type="button" size="sm" disabled={pushBusy} onClick={() => configurePush(true)}>
              {pushBusy ? "Wird geprüft …" : pushEnabled ? "Aktualisieren" : "Aktivieren"}
            </Button>
          </div>
        </div>
      </section>

      <section className="mt-5">
        <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Geräte & Sitzungen</h3>
        <div className="mt-2 overflow-hidden rounded-[15px] bg-[var(--card)]">
          {devices.length > 0 ? devices.map((device, index) => (
            <div key={device.id} className={cn("flex items-center justify-between gap-3 p-3.5", index > 0 && "border-t border-[var(--border)]")}>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-[var(--ink)]">{device.name}{device.current ? " · Dieses Gerät" : ""}</p>
                <p className="mt-1 text-[10px] text-[var(--muted)]">{device.platform} · zuletzt {new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" }).format(device.lastSeenAt)}{device.revoked ? " · abgemeldet" : ""}</p>
              </div>
              <Button type="button" size="sm" variant="outline" disabled={device.revoked} onClick={() => runDataAction(async () => { await onRevokeDevice(device.deviceKey); return `${device.name} wurde abgemeldet.`; })}>{device.revoked ? "Abgemeldet" : "Abmelden"}</Button>
            </div>
          )) : <p className="p-4 text-xs text-[var(--muted)]">Noch kein Gerät registriert.</p>}
        </div>
      </section>

      <section className="mt-5">
        <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Tagesvorlagen</h3>
        <div className="mt-2 rounded-[15px] bg-[var(--card)] p-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <label className="min-w-0 flex-1">
              <span className="sr-only">Name der Tagesvorlage</span>
              <input value={templateName} onChange={(event) => setTemplateName(event.target.value)} maxLength={100} className="h-10 w-full rounded-xl bg-[var(--input)] px-3 text-sm text-[var(--ink)] outline-none focus:ring-3 focus:ring-[var(--focus)]" />
            </label>
            <Button type="button" size="sm" disabled={!templateName.trim()} onClick={() => runDataAction(() => onSaveTemplate(templateName.trim()))}>Heute speichern</Button>
          </div>
          {templates.length > 0 && (
            <div className="mt-3 space-y-2 border-t border-[var(--border)] pt-3">
              {templates.map((template) => (
                <div key={template.id} className="flex items-center justify-between gap-3">
                  <div className="min-w-0"><p className="truncate text-sm font-semibold text-[var(--ink)]">{template.name}</p><p className="text-[10px] text-[var(--muted)]">{template.itemCount} Einträge</p></div>
                  <Button type="button" size="sm" variant="outline" onClick={() => runDataAction(() => onApplyTemplate(template.id))}>Anwenden</Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="mt-5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Daten & Verlauf</h3>
          <Button type="button" size="sm" variant="outline" onClick={() => runDataAction(onExportData)}>JSON exportieren</Button>
        </div>
        <div className="mt-2 overflow-hidden rounded-[15px] bg-[var(--card)]">
          {history.length > 0 ? history.map((event, index) => (
            <div key={event.id} className={cn("p-3.5", index > 0 && "border-t border-[var(--border)]")}>
              <p className="text-xs font-medium text-[var(--ink)]">{event.summary}</p>
              <p className="mt-1 font-mono text-[9px] text-[var(--muted)]">{new Intl.DateTimeFormat("de-DE", { dateStyle: "short", timeStyle: "short", timeZone: "Europe/Berlin" }).format(event.createdAt)}</p>
            </div>
          )) : <p className="p-4 text-xs text-[var(--muted)]">Noch keine Aktivität vorhanden.</p>}
        </div>
        {dataMessage && <p role="status" className="mt-2 text-[10px] text-[var(--muted-strong)]">{dataMessage}</p>}
      </section>

      {canDeleteAccount && (
        <section className="mt-5 rounded-[15px] border border-[rgba(155,44,63,.28)] bg-[var(--cancel-soft)] p-4">
          <h3 className="text-sm font-semibold text-[var(--cancel)]">Konto vollständig löschen</h3>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--muted-strong)]">Aufgaben, Stundenplandaten, Geräte, Push-Abos, Passkeys und Sitzungen werden gestuft und unwiderruflich entfernt. Exportiere deine Daten vorher.</p>
          <label className="mt-3 block text-[10px] font-semibold text-[var(--muted-strong)]">
            Zur Bestätigung „KONTO LÖSCHEN“ eingeben
            <input value={deletionConfirmation} onChange={(event) => setDeletionConfirmation(event.target.value)} autoComplete="off" className="mt-1.5 h-10 w-full rounded-xl border border-[rgba(155,44,63,.25)] bg-[var(--card)] px-3 font-mono text-xs text-[var(--ink)] outline-none focus:ring-3 focus:ring-[var(--focus)]" />
          </label>
          <Button type="button" variant="danger" size="sm" className="mt-3" disabled={deletingAccount || deletionConfirmation !== "KONTO LÖSCHEN"} onClick={async () => { setDeletingAccount(true); try { await onDeleteAccount(); } catch (error) { setDataMessage(error instanceof Error ? error.message : "Kontolöschung konnte nicht gestartet werden."); } finally { setDeletingAccount(false); } }}>{deletingAccount ? "Löschung wird gestartet …" : "Konto endgültig löschen"}</Button>
        </section>
      )}

      <section className="mt-7 rounded-[20px] bg-[#2c2a33] p-4 text-white">
        <div className="flex items-center gap-2"><Smartphone className="h-4 w-4" /><h3 className="text-sm font-semibold">Widget-Vorschau</h3></div>
        <p className="mt-1 text-[11px] text-white/52">Web-Vorschau des gemeinsamen Designs; native Glance- und Windows-Widgets liegen unter apps/ bereit.</p>
        <div className="mt-4 flex flex-wrap items-start gap-4"><WidgetPreview size="small" /><WidgetPreview size="medium" /><WidgetPreview size="large" /></div>
      </section>

      <p className="mt-5 rounded-[14px] bg-[var(--input)] p-4 text-[11px] leading-relaxed text-[var(--muted)]">
        Der Server prüft WebUntis im Produktivbetrieb alle 15 Minuten. Android kann Hintergrundarbeit im Energiesparmodus verzögern.
      </p>
    </div>
  );
}

function AddTaskDialog({
  open,
  onOpenChange,
  date,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  date: string;
  onCreate: (input: NewTaskInput) => Promise<void> | void;
}) {
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [taskDate, setTaskDate] = useState(date);
  const [time, setTime] = useState("15:30");
  const [duration, setDuration] = useState("45");
  const [priority, setPriority] = useState<"normal" | "high">("normal");
  const [reminder, setReminder] = useState("15");
  const [recurrence, setRecurrence] = useState<
    "none" | "daily" | "weekly" | "monthly"
  >("none");
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    setSaving(true);
    const [hours, minutes] = time.split(":").map(Number);
    await onCreate({
      title: cleanTitle,
      note: note.trim() || undefined,
      date: taskDate,
      startMinutes: Number.isFinite(hours) && Number.isFinite(minutes) ? hours * 60 + minutes : undefined,
      durationMinutes: Number(duration) || undefined,
      priority,
      reminderMinutesBefore:
        reminder === "none" ? undefined : Number(reminder),
      recurrence:
        recurrence === "none"
          ? undefined
          : {
              frequency: recurrence,
              interval: 1,
              daysOfWeek:
                recurrence === "weekly"
                  ? [new Date(`${taskDate}T12:00:00`).getDay()]
                  : undefined,
            },
    });
    setSaving(false);
    setTitle("");
    setNote("");
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent hideClose className="bottom-0 left-0 right-0 max-h-[92dvh] overflow-y-auto rounded-t-[22px] p-0 sm:bottom-auto sm:left-1/2 sm:right-auto sm:top-1/2 sm:w-[min(560px,calc(100vw-32px))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-[22px]">
        <form onSubmit={submit} className="p-5 sm:p-6">
          <div className="mx-auto h-1 w-9 rounded-full bg-black/15 sm:hidden" />
          <div className="mt-4 flex items-center justify-between sm:mt-0">
            <DialogTitle className="text-xs font-semibold uppercase tracking-[.1em] text-[var(--muted)]">Neue Aufgabe</DialogTitle>
            <DialogClose className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--muted)] hover:text-[var(--ink)]">Abbrechen</DialogClose>
          </div>
          <DialogDescription className="sr-only">Titel, Zeit, Priorität, Erinnerung und Wiederholung einer neuen Aufgabe festlegen.</DialogDescription>
          <label className="mt-5 block">
            <span className="sr-only">Titel</span>
            <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="Was möchtest du erledigen?" maxLength={120} className="w-full border-0 bg-transparent text-[22px] font-semibold leading-tight tracking-[-.01em] text-[var(--ink)] outline-none placeholder:text-[var(--muted)]" />
          </label>
          <label className="mt-3 block">
            <span className="sr-only">Notiz</span>
            <textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="Notiz hinzufügen …" maxLength={500} rows={2} className="w-full resize-none border-0 bg-transparent text-sm text-[var(--ink)] outline-none placeholder:text-[var(--muted)]" />
          </label>

          <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Datum</span>
              <input type="date" value={taskDate} onChange={(event) => setTaskDate(event.target.value)} className="mt-1.5 w-full bg-transparent font-mono text-xs text-[var(--ink)] outline-none" />
            </label>
            <label className="rounded-xl bg-[var(--ink-surface)] p-3 text-white">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-white/55">Uhrzeit</span>
              <input type="time" value={time} onChange={(event) => setTime(event.target.value)} className="mt-1.5 w-full bg-transparent font-mono text-xs text-white outline-none [color-scheme:dark]" />
            </label>
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Dauer</span>
              <select value={duration} onChange={(event) => setDuration(event.target.value)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none"><option value="15">15 Min</option><option value="30">30 Min</option><option value="45">45 Min</option><option value="60">60 Min</option><option value="90">90 Min</option></select>
            </label>
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Priorität</span>
              <select value={priority} onChange={(event) => setPriority(event.target.value as typeof priority)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none"><option value="normal">Normal</option><option value="high">Hoch</option></select>
            </label>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-2">
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Erinnerung</span>
              <select value={reminder} onChange={(event) => setReminder(event.target.value)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none">
                <option value="none">Keine</option>
                <option value="15">15 Min vorher</option>
                <option value="30">30 Min vorher</option>
                <option value="60">1 Std vorher</option>
              </select>
            </label>
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3">
              <span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Wiederholung</span>
              <select value={recurrence} onChange={(event) => setRecurrence(event.target.value as typeof recurrence)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none">
                <option value="none">Einmalig</option>
                <option value="daily">Täglich</option>
                <option value="weekly">Wöchentlich</option>
                <option value="monthly">Monatlich</option>
              </select>
            </label>
          </div>

          <div className="mt-4 flex items-center gap-3 rounded-[14px] border border-[var(--border)] bg-[var(--card)] p-3.5">
            <span className="h-8 w-[3px] rounded-full bg-[var(--lesson)]" />
            <div className="min-w-0 flex-1"><p className="text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Optional verknüpfen</p><p className="mt-1 truncate text-sm font-medium text-[var(--ink)]">Unterrichtsstunde auswählen</p></div>
            <span className="text-xs font-medium text-[var(--green)]">Später</span>
          </div>
          <Button type="submit" className="mt-4 w-full" disabled={!title.trim() || saving}>{saving ? "Wird gespeichert …" : "Speichern"}</Button>
          <p className="mt-2 text-center text-[10px] text-[var(--muted)]">Wird sofort lokal gespeichert · Sync folgt automatisch</p>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditTaskDialog({
  task,
  onOpenChange,
  onSave,
}: {
  task: PlannerTask;
  onOpenChange: (open: boolean) => void;
  onSave: (task: PlannerTask, input: TaskUpdateInput) => Promise<void> | void;
}) {
  const [title, setTitle] = useState(task.title);
  const [note, setNote] = useState(task.note ?? "");
  const [duration, setDuration] = useState(
    String(task.durationMinutes ?? 45),
  );
  const [priority, setPriority] = useState<"low" | "normal" | "high">(
    task.priority,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    setError("");
    try {
      await onSave(task, {
        title: title.trim(),
        note: note.trim() || undefined,
        durationMinutes: Number(duration) || undefined,
        priority,
      });
      onOpenChange(false);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : "Die Aufgabe konnte nicht gespeichert werden.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent hideClose className="left-1/2 top-1/2 w-[min(520px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-[22px] p-5 sm:p-6">
        <form onSubmit={submit}>
          <div className="flex items-center justify-between gap-3">
            <DialogTitle className="text-lg font-semibold text-[var(--ink)]">Aufgabe bearbeiten</DialogTitle>
            <DialogClose className="rounded-lg px-2 py-1 text-xs font-medium text-[var(--muted)]">Abbrechen</DialogClose>
          </div>
          <DialogDescription className="mt-1 text-xs text-[var(--muted)]">Titel, Notiz, Dauer und Priorität ändern. Bei einem Gerätekonflikt bleibt die Serverversion erhalten.</DialogDescription>
          <label className="mt-4 block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Titel<input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} maxLength={160} className="mt-1.5 h-11 w-full rounded-xl bg-[var(--input)] px-3 text-sm font-medium normal-case tracking-normal text-[var(--ink)] outline-none focus:ring-3 focus:ring-[var(--focus)]" /></label>
          <label className="mt-3 block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Notiz<textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} rows={3} className="mt-1.5 w-full resize-none rounded-xl bg-[var(--input)] p-3 text-sm font-normal normal-case tracking-normal text-[var(--ink)] outline-none focus:ring-3 focus:ring-[var(--focus)]" /></label>
          <div className="mt-3 grid grid-cols-2 gap-2">
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3"><span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Dauer</span><select value={duration} onChange={(event) => setDuration(event.target.value)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none"><option value="15">15 Min</option><option value="30">30 Min</option><option value="45">45 Min</option><option value="60">60 Min</option><option value="90">90 Min</option></select></label>
            <label className="rounded-xl border border-[var(--border-strong)] bg-[var(--card)] p-3"><span className="block text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Priorität</span><select value={priority} onChange={(event) => setPriority(event.target.value as typeof priority)} className="mt-1.5 w-full bg-transparent text-xs text-[var(--ink)] outline-none"><option value="low">Niedrig</option><option value="normal">Normal</option><option value="high">Hoch</option></select></label>
          </div>
          {error && <p role="alert" className="mt-3 rounded-xl bg-[var(--cancel-soft)] p-3 text-xs text-[var(--cancel)]">{error}</p>}
          <Button type="submit" className="mt-4 w-full" disabled={saving || !title.trim()}>{saving ? "Wird gespeichert …" : "Änderungen speichern"}</Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChangeDecisionDialog({
  open,
  onOpenChange,
  task,
  period,
  onReschedule,
  onCancelTask,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  task?: PlannerTask;
  period?: UntisPeriod;
  onReschedule: () => Promise<void> | void;
  onCancelTask: () => Promise<void> | void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent hideClose className="left-1/2 top-1/2 w-[min(520px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 rounded-[22px] p-5 sm:p-6">
        <p className="flex items-center gap-2 text-[9px] font-bold uppercase tracking-[.12em] text-[var(--cancel)]"><span className="h-2 w-2 rounded-full bg-[var(--cancel)]" /> Stundenplan geändert</p>
        <DialogTitle className="mt-3 text-[23px] font-semibold leading-tight tracking-[-.02em] text-[var(--ink)]">{period?.subject ?? "Deutsch"} um {minutesToTime(period?.startMinutes ?? 575)} entfällt.</DialogTitle>
        <DialogDescription className="mt-2 text-sm leading-relaxed text-[var(--muted-strong)]">Die Stunde bleibt sichtbar. Du entscheidest separat, was mit der verknüpften Aufgabe passiert.</DialogDescription>
        <div className="mt-4 rounded-[14px] border border-[var(--border)] bg-[var(--card)] p-4"><p className="text-[9px] font-bold uppercase tracking-[.1em] text-[var(--muted)]">Betroffene Aufgabe</p><p className="mt-2 text-base font-semibold text-[var(--ink)]">{task?.title ?? "Referat-Notizen fertigstellen"}</p><p className="mt-1 text-xs text-[var(--muted-strong)]">{task?.durationMinutes ?? 45} Min · hohe Priorität</p></div>
        <div className="mt-4 space-y-2">
          <Button variant="ink" className="w-full justify-between" onClick={async () => { await onReschedule(); onOpenChange(false); }}><span>Auf morgen verschieben</span><span className="font-mono text-xs text-white/55">{minutesToTime(period?.startMinutes ?? 575)}</span></Button>
          <DialogClose asChild><Button variant="outline" className="w-full justify-start">Aufgabe unverändert behalten</Button></DialogClose>
          <Button variant="danger" className="w-full justify-start" onClick={async () => { await onCancelTask(); onOpenChange(false); }}>Aufgabe absagen</Button>
        </div>
        <p className="mt-4 text-center text-[10px] text-[var(--muted)]">TagesPilot löscht nie automatisch etwas.</p>
      </DialogContent>
    </Dialog>
  );
}

export function PlannerView(props: PlannerViewProps) {
  const [activeView, setActiveView] = useState<ViewName>("today");
  const [addOpen, setAddOpen] = useState(false);
  const [changeOpen, setChangeOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<PlannerTask>();
  const cancelledPeriod = props.periods.find((period) => period.status === "cancelled");
  const linkedTask = props.tasks.find((task) => task.linkedPeriodExternalId === cancelledPeriod?.externalId);
  const selectedDate = useMemo(() => parseISO(props.date), [props.date]);

  const view = activeView === "today" ? (
    <>
      <PlannerHeader date={props.date} syncState={props.syncState} connected={props.connected} onDateChange={props.onDateChange} />
      <TodayView date={props.date} tasks={props.tasks} periods={props.periods} onSetTaskStatus={props.onSetTaskStatus} onRescheduleTask={props.onRescheduleTask} onEditTask={setEditingTask} onOpenAdd={() => setAddOpen(true)} onOpenChangeDecision={() => setChangeOpen(true)} />
    </>
  ) : activeView === "week" ? (
    <><PlannerHeader date={props.date} syncState={props.syncState} connected={props.connected} onDateChange={props.onDateChange} /><WeekView date={props.date} periods={props.periods} /></>
  ) : activeView === "tasks" ? (
    <TasksView date={props.date} tasks={props.tasks} carryoverTasks={props.carryoverTasks} onSetTaskStatus={props.onSetTaskStatus} onRescheduleTask={props.onRescheduleTask} onEditTask={setEditingTask} onRemoveTask={props.onRemoveTask} onOpenAdd={() => setAddOpen(true)} />
  ) : activeView === "sync" ? (
    <SyncView syncState={props.syncState} connected={props.connected} syncing={props.syncing} outboxCount={props.outboxCount} onRunSync={props.onRunSync} />
  ) : (
    <MoreView
      onConfigurePush={props.onConfigurePush}
      templates={props.templates}
      history={props.history}
      devices={props.devices}
      onSaveTemplate={props.onSaveTemplate}
      onApplyTemplate={props.onApplyTemplate}
      onExportData={props.onExportData}
      onRevokeDevice={props.onRevokeDevice}
      canDeleteAccount={props.canDeleteAccount}
      onDeleteAccount={props.onDeleteAccount}
    />
  );

  return (
    <div className="min-h-dvh bg-[var(--canvas)] text-[var(--ink)] lg:grid lg:grid-cols-[250px_minmax(0,1fr)] lg:gap-6 lg:p-6 xl:grid-cols-[280px_minmax(0,900px)_minmax(260px,360px)] xl:justify-center">
      <aside className="hidden rounded-[22px] bg-[var(--ink-surface)] p-5 text-white lg:flex lg:min-h-[calc(100dvh-48px)] lg:flex-col lg:sticky lg:top-6">
        <div className="flex items-center gap-3">
          <span className="grid h-11 w-11 place-items-center rounded-[14px] bg-[var(--green)]"><LayoutGrid className="h-5 w-5" /></span>
          <div><p className="text-lg font-semibold tracking-[-.02em]">TagesPilot</p><p className="text-[10px] text-white/45">Dein Tag. Klar im Blick.</p></div>
        </div>
        <nav className="mt-10 space-y-1.5" aria-label="Hauptnavigation">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button type="button" key={id} onClick={() => setActiveView(id)} className={cn("flex min-h-12 w-full items-center gap-3 rounded-[13px] px-3.5 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-white/40", activeView === id ? "bg-white text-[#16181c]" : "text-white/58 hover:bg-white/8 hover:text-white")} aria-current={activeView === id ? "page" : undefined}><Icon className="h-5 w-5" /><span>{label}</span>{id === "sync" && props.outboxCount > 0 && <span className="ml-auto rounded-full bg-[#e8c07a] px-2 py-0.5 font-mono text-[9px] text-[#16181c]">{props.outboxCount}</span>}</button>
          ))}
        </nav>
        <div className="mt-auto rounded-[16px] border border-white/10 bg-white/5 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold"><ShieldCheck className="h-4 w-4 text-[#5fc79a]" /> Sicherer Datenmodus</div>
          <p className="mt-2 text-[10px] leading-relaxed text-white/42">Nur synthetische Mock-Untis-Daten. Kein Passwort, kein Scraping.</p>
        </div>
        <div className="mt-3 flex items-center gap-3 px-2 py-2"><CircleUserRound className="h-8 w-8 text-white/70" /><div><p className="text-xs font-semibold">TagesPilot</p><p className="text-[10px] text-white/40">Passkey-Konto · Mock-Untis</p></div></div>
      </aside>

      <main className="min-w-0 bg-[var(--paper)] lg:min-h-[calc(100dvh-48px)] lg:overflow-hidden lg:rounded-[22px] lg:shadow-[0_24px_70px_rgba(22,24,28,.12)]" id="main-content">
        {props.conflictMessage && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-b border-[rgba(180,100,14,.3)] bg-[var(--warning-soft)] px-4 py-3 text-xs text-[var(--ink)]">
            <span>{props.conflictMessage}</span>
            <Button type="button" size="sm" variant="outline" onClick={props.onDiscardConflict}>Serverversion behalten</Button>
          </div>
        )}
        {view}
      </main>

      <aside className="hidden xl:block xl:sticky xl:top-6 xl:h-[calc(100dvh-48px)] xl:overflow-y-auto">
        <section className="rounded-[20px] bg-[var(--card)] p-5 shadow-[0_20px_60px_rgba(22,24,28,.08)]">
          <p className="text-[9px] font-bold uppercase tracking-[.12em] text-[var(--muted)]">Tagesfortschritt</p>
          <div className="mt-3 flex items-end justify-between"><p className="text-3xl font-semibold tracking-[-.04em]">{props.tasks.filter((task) => task.status === "completed").length}/{props.tasks.length}</p><p className="text-xs text-[var(--muted)]">Aufgaben</p></div>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--input)]"><div className="h-full rounded-full bg-[var(--green)] transition-[width]" style={{ width: `${props.tasks.length ? (props.tasks.filter((task) => task.status === "completed").length / props.tasks.length) * 100 : 0}%` }} /></div>
        </section>
        <section className="mt-4 rounded-[20px] bg-[var(--ink-surface)] p-5 text-white"><p className="text-[9px] font-bold uppercase tracking-[.12em] text-white/45">Ausblick</p><p className="mt-3 text-lg font-semibold">{format(selectedDate, "EEEE", { locale: de })}</p><div className="mt-4 space-y-3">{props.periods.slice(0, 3).map((period) => <div key={period.id} className="flex items-center gap-3"><span className="font-mono text-[10px] text-white/45">{minutesToTime(period.startMinutes)}</span><span className="h-7 w-[3px] rounded-full" style={{ background: periodTone[period.status].color }} /><span className="text-xs font-medium">{period.subject}</span></div>)}</div></section>
        <section className="mt-4 rounded-[20px] border border-[var(--border)] bg-[var(--card)] p-5"><div className="flex items-center gap-2"><Clock3 className="h-4 w-4 text-[var(--green)]" /><p className="text-xs font-semibold">15-Minuten-Prüfung</p></div><p className="mt-2 text-[10px] leading-relaxed text-[var(--muted)]">Der Mock zeigt den späteren offiziellen Sync-Ablauf samt gemeinsamem Cursor und Deleted-Periods-Schritt.</p></section>
      </aside>

      <nav className="fixed bottom-0 left-0 right-0 z-40 grid grid-cols-5 border-t border-[var(--border)] bg-[var(--card)] px-1 pb-[max(4px,env(safe-area-inset-bottom))] pt-1.5 lg:hidden" aria-label="Hauptnavigation">
        {navItems.map(({ id, label, icon: Icon }) => (
          <button type="button" key={id} onClick={() => setActiveView(id)} className={cn("relative flex min-h-14 flex-col items-center justify-center gap-1 rounded-xl text-[10px] font-semibold focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)]", activeView === id ? "text-[var(--ink)]" : "text-[var(--muted)]")} aria-current={activeView === id ? "page" : undefined}><Icon className={cn("h-5 w-5", activeView === id && "fill-[var(--ink)]")} /><span>{label}</span>{id === "sync" && props.outboxCount > 0 && <span className="absolute right-[28%] top-1.5 h-2 w-2 rounded-full bg-[var(--change)]" />}</button>
        ))}
      </nav>

      <AddTaskDialog open={addOpen} onOpenChange={setAddOpen} date={props.date} onCreate={props.onCreateTask} />
      {editingTask && <EditTaskDialog key={editingTask.id} task={editingTask} onOpenChange={(open) => { if (!open) setEditingTask(undefined); }} onSave={props.onUpdateTask} />}
      <ChangeDecisionDialog open={changeOpen} onOpenChange={setChangeOpen} task={linkedTask} period={cancelledPeriod} onReschedule={() => linkedTask && props.onRescheduleTask(linkedTask, toDateKey(addDays(parseISO(props.date), 1)), cancelledPeriod?.startMinutes)} onCancelTask={() => linkedTask && props.onSetTaskStatus(linkedTask, "cancelled")} />
    </div>
  );
}
