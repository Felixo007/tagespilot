"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuthActions, useConvexAuth } from "@convex-dev/auth/react";
import {
  useConvex,
  useConvexConnectionState,
  useMutation,
  useQuery,
} from "convex/react";
import type { FunctionReturnType } from "convex/server";
import type { Id } from "@/convex/_generated/dataModel";
import { api } from "@/convex/_generated/api";
import { PlannerView } from "@/components/planner/planner-view";
import {
  demoSyncState,
  formatLocalDate,
  makeDemoPeriods,
  makeDemoTasks,
} from "@/lib/demo-data";
import {
  enqueueOutbox,
  listOutbox,
  loadCachedTasks,
  patchPendingCreate,
  putCachedTask,
  removeCachedTask,
  removePendingCreate,
  removeOutboxItem,
  replaceCachedTasks,
  type OutboxItem,
} from "@/lib/offline-store";
import type {
  NewTaskInput,
  PlannerSyncState,
  PlannerTask,
  TaskUpdateInput,
  TaskStatus,
  UntisPeriod,
} from "@/lib/planner-types";
import {
  pushDeviceKey,
  subscribeToWebPush,
  unsubscribeFromWebPush,
} from "@/lib/web-push";

const DEMO_USER_KEY = "demo-user";

type DayResult = FunctionReturnType<typeof api.planner.getDay>;
type ServerTask = DayResult["tasks"][number];
type ServerPeriod = DayResult["periods"][number];

function recurrenceLabel(task: ServerTask): string | undefined {
  const recurrence = task.recurrence;
  if (!recurrence) return undefined;
  const interval = recurrence.interval;
  if (recurrence.frequency === "daily") {
    return interval === 1 ? "täglich" : `alle ${interval} Tage`;
  }
  if (recurrence.frequency === "weekly") {
    return interval === 1 ? "wöchentlich" : `alle ${interval} Wochen`;
  }
  if (recurrence.frequency === "monthly") {
    return interval === 1 ? "monatlich" : `alle ${interval} Monate`;
  }
  return interval === 1 ? "jährlich" : `alle ${interval} Jahre`;
}

export function mapTask(
  task: ServerTask,
  date: string,
  cancelledPeriodId?: string,
  existingLinkedPeriodExternalId?: string,
): PlannerTask {
  return {
    id: task._id,
    clientId: task.clientTaskId,
    title: task.title,
    note: task.note,
    date: task.dateKey ?? date,
    startMinutes: task.startMinute,
    endMinutes: task.endMinute,
    durationMinutes: task.durationMinutes,
    priority: task.priority === "medium" ? "normal" : task.priority,
    category:
      task.category?.toLocaleLowerCase("de").includes("schule") ||
      task.category?.toLocaleLowerCase("de").includes("lern")
        ? "school"
        : "personal",
    status: task.status,
    reminderMinutesBefore: task.reminderMinutesBefore,
    recurrenceLabel: recurrenceLabel(task),
    linkedPeriodExternalId:
      task.linkedPeriodExternalId ??
      existingLinkedPeriodExternalId ??
      (task.clientTaskId.includes("letter") ||
        task.title.toLocaleLowerCase("de").includes("referat")
        ? cancelledPeriodId
        : undefined),
    serverVersion: task.serverVersion,
  };
}

function mapPeriod(period: ServerPeriod): UntisPeriod {
  return {
    id: period._id,
    externalId: period.externalId,
    date: period.dateKey,
    startMinutes: period.startMinute,
    endMinutes: period.endMinute,
    subject: period.subject,
    teacher: period.teacher ?? "Lehrkraft",
    room: period.room ?? "—",
    originalRoom: period.originalRoom,
    originalTeacher: period.originalTeacher,
    status: period.kind,
    note: period.statusText,
  };
}

function mapSync(day?: DayResult): PlannerSyncState {
  if (!day) return demoSyncState;
  const sync = day.sync;
  return {
    sourceStatus:
      sync.status === "syncing"
        ? "syncing"
        : sync.status === "partial_error" || sync.status === "error"
          ? "error"
          : sync.isStale
            ? "stale"
            : "current",
    lastSuccessAt: sync.lastSuccessAt,
    lastAttemptAt: sync.lastAttemptAt,
    cursor: sync.cursor,
    message: sync.lastError,
    pendingMutations: 0,
  };
}

function mutationId() {
  return crypto.randomUUID();
}

export function PlannerApp() {
  const { isAuthenticated } = useConvexAuth();
  const { signOut } = useAuthActions();
  const [date, setDate] = useState(() => formatLocalDate(new Date()));
  const [queryNow, setQueryNow] = useState(() => Date.now());
  const day = useQuery(api.planner.getDay, {
    userKey: DEMO_USER_KEY,
    dateKey: date,
    now: queryNow,
  });
  const templates = useQuery(api.templates.list, { userKey: DEMO_USER_KEY });
  const history = useQuery(api.history.list, {
    userKey: DEMO_USER_KEY,
    limit: 8,
  });
  const devices = useQuery(api.devices.list, { userKey: DEMO_USER_KEY });
  const convexClient = useConvex();
  const ensureDemoData = useMutation(api.planner.ensureDemoData);
  const createTaskMutation = useMutation(api.tasks.create);
  const updateTaskMutation = useMutation(api.tasks.update);
  const setStatusMutation = useMutation(api.tasks.setStatus);
  const rescheduleMutation = useMutation(api.tasks.reschedule);
  const removeTaskMutation = useMutation(api.tasks.remove);
  const runMockSync = useMutation(api.sync.runMock);
  const registerPush = useMutation(api.push.registerSubscription);
  const revokePush = useMutation(api.push.revokeSubscription);
  const createTemplate = useMutation(api.templates.createFromDay);
  const applyTemplate = useMutation(api.templates.applyToDay);
  const registerDevice = useMutation(api.devices.register);
  const revokeDevice = useMutation(api.devices.revoke);
  const requestAccountDeletion = useMutation(api.account.requestDeletion);
  const connection = useConvexConnectionState();

  useEffect(() => {
    const interval = window.setInterval(() => setQueryNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);

  const [tasks, setTasks] = useState<PlannerTask[]>(() => makeDemoTasks(date));
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [conflictMessage, setConflictMessage] = useState<string>();
  const [conflictMutationId, setConflictMutationId] = useState<string>();
  const seededDates = useRef(new Set<string>());
  const flushing = useRef(false);
  const connected = connection.isWebSocketConnected;

  const periods = day?.periods.length
    ? day.periods.map(mapPeriod)
    : makeDemoPeriods(date);
  const carryoverTasks =
    day?.carryoverTasks.map((task) =>
      mapTask(task, task.dateKey ?? date),
    ) ?? [];

  const syncState = { ...mapSync(day), pendingMutations: outbox.length };

  const refreshOutbox = useCallback(async () => {
    try {
      setOutbox(await listOutbox());
    } catch {
      setOutbox([]);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadCachedTasks(date)
      .then((cached) => {
        if (!cancelled && cached.length) setTasks(cached);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [date]);

  useEffect(() => {
    let active = true;
    listOutbox()
      .then((items) => {
        if (active) setOutbox(items);
      })
      .catch(() => {
        if (active) setOutbox([]);
      });
    return () => {
      active = false;
    };
  }, [refreshOutbox]);

  useEffect(() => {
    if (seededDates.current.has(date)) return;
    seededDates.current.add(date);
    ensureDemoData({ userKey: DEMO_USER_KEY, dateKey: date }).catch(() => {
      seededDates.current.delete(date);
    });
  }, [date, ensureDemoData]);

  useEffect(() => {
    if (!day) return;
    let active = true;
    const cancelledPeriod = day.periods.find((period) => period.kind === "cancelled");
    const merged = [...day.tasks, ...day.inboxTasks]
      .filter((task) => !task.isDeleted)
      .map((task) => mapTask(task, date, cancelledPeriod?.externalId));
    if (!merged.length) return;
    Promise.resolve().then(() => {
      if (active) setTasks(merged);
    });
    replaceCachedTasks(date, merged).catch(() => undefined);
    return () => {
      active = false;
    };
  }, [date, day]);

  const queue = useCallback(
    async (item: OutboxItem) => {
      await enqueueOutbox(item);
      await refreshOutbox();
    },
    [refreshOutbox],
  );

  const flushOutbox = useCallback(async () => {
    if (!connected || flushing.current) return;
    flushing.current = true;
    try {
      const pending = await listOutbox();
      for (const item of pending) {
        try {
          if (item.kind === "create") {
            await createTaskMutation(item.payload as Parameters<typeof createTaskMutation>[0]);
          } else if (item.kind === "update") {
            const result = await updateTaskMutation(
              item.payload as Parameters<typeof updateTaskMutation>[0],
            );
            if (result.outcome === "conflict") {
              setConflictMessage(
                "Eine Offline-Bearbeitung kollidiert mit einer Änderung eines anderen Geräts.",
              );
              setConflictMutationId(item.mutationId);
              break;
            }
          } else if (item.kind === "setStatus") {
            const result = await setStatusMutation(
              item.payload as Parameters<typeof setStatusMutation>[0],
            );
            if (result.outcome === "conflict") {
              setConflictMessage(
                "Ein Offline-Status kollidiert mit einer Änderung eines anderen Geräts.",
              );
              setConflictMutationId(item.mutationId);
              break;
            }
          } else if (item.kind === "reschedule") {
            const result = await rescheduleMutation(
              item.payload as Parameters<typeof rescheduleMutation>[0],
            );
            if (result.outcome === "conflict") {
              setConflictMessage(
                "Eine Offline-Verschiebung kollidiert mit einer Änderung eines anderen Geräts.",
              );
              setConflictMutationId(item.mutationId);
              break;
            }
          } else {
            const result = await removeTaskMutation(
              item.payload as Parameters<typeof removeTaskMutation>[0],
            );
            if (result.outcome === "conflict") {
              setConflictMessage(
                "Eine Offline-Löschung kollidiert mit einer Änderung eines anderen Geräts.",
              );
              setConflictMutationId(item.mutationId);
              break;
            }
          }
          await removeOutboxItem(item.mutationId);
        } catch {
          break;
        }
      }
    } finally {
      flushing.current = false;
      await refreshOutbox();
    }
  }, [
    connected,
    createTaskMutation,
    refreshOutbox,
    removeTaskMutation,
    rescheduleMutation,
    setStatusMutation,
    updateTaskMutation,
  ]);

  useEffect(() => {
    if (!connected) return;
    flushOutbox();
    const onFocus = () => flushOutbox();
    window.addEventListener("focus", onFocus);
    window.addEventListener("online", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("online", onFocus);
    };
  }, [connected, flushOutbox]);

  useEffect(() => {
    if (!connected) return;
    registerDevice({
      userKey: DEMO_USER_KEY,
      deviceKey: pushDeviceKey(),
      name: "TagesPilot Web",
      platform: "web",
    }).catch(() => undefined);
  }, [connected, registerDevice]);

  useEffect(() => {
    const badgeNavigator = navigator as Navigator & {
      setAppBadge?: (contents?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const updateBadge =
      outbox.length > 0
        ? badgeNavigator.setAppBadge?.(outbox.length)
        : badgeNavigator.clearAppBadge?.();
    updateBadge?.catch(() => undefined);
  }, [outbox.length]);

  async function createTask(input: NewTaskInput) {
    const clientTaskId = crypto.randomUUID();
    const idempotencyKey = mutationId();
    const optimistic: PlannerTask = {
      id: `local:${clientTaskId}`,
      clientId: clientTaskId,
      title: input.title,
      note: input.note,
      date: input.date,
      startMinutes: input.startMinutes,
      durationMinutes: input.durationMinutes,
      endMinutes:
        input.startMinutes !== undefined && input.durationMinutes !== undefined
          ? input.startMinutes + input.durationMinutes
          : undefined,
      priority: input.priority,
      category: "personal",
      status: "open",
      reminderMinutesBefore: input.reminderMinutesBefore,
      recurrenceLabel:
        input.recurrence?.frequency === "daily"
          ? "täglich"
          : input.recurrence?.frequency === "weekly"
            ? "wöchentlich"
            : input.recurrence?.frequency === "monthly"
              ? "monatlich"
              : input.recurrence?.frequency === "yearly"
                ? "jährlich"
                : undefined,
      serverVersion: 0,
    };
    setTasks((current) => [...current, optimistic]);
    await putCachedTask(optimistic).catch(() => undefined);
    const payload = {
      userKey: DEMO_USER_KEY,
      mutationId: idempotencyKey,
      clientTaskId,
      title: input.title,
      note: input.note,
      dateKey: input.date,
      startMinute: input.startMinutes,
      durationMinutes: input.durationMinutes,
      endMinute:
        input.startMinutes !== undefined && input.durationMinutes !== undefined
          ? input.startMinutes + input.durationMinutes
          : undefined,
      timeZone: "Europe/Berlin",
      priority: input.priority === "normal" ? ("medium" as const) : input.priority,
      category: "Persönlich",
      color: "#146B4E",
      status: "open" as const,
      reminderMinutesBefore: input.reminderMinutesBefore,
      recurrence: input.recurrence,
    };
    if (!connected) {
      await queue({ mutationId: idempotencyKey, kind: "create", payload, createdAt: Date.now(), attempts: 0 });
      return;
    }
    try {
      const result = await createTaskMutation(payload);
      const serverTask = mapTask(result.task, input.date);
      setTasks((current) => current.map((task) => (task.clientId === clientTaskId ? serverTask : task)));
      await putCachedTask(serverTask);
    } catch {
      await queue({ mutationId: idempotencyKey, kind: "create", payload, createdAt: Date.now(), attempts: 1 });
    }
  }

  async function setTaskStatus(task: PlannerTask, status: TaskStatus) {
    const idempotencyKey = mutationId();
    const optimistic = { ...task, status };
    setTasks((current) => current.map((row) => (row.clientId === task.clientId ? optimistic : row)));
    await putCachedTask(optimistic).catch(() => undefined);
    if (task.id.startsWith("local:")) {
      await patchPendingCreate(task.clientId, { status });
      await refreshOutbox();
      return;
    }
    const payload = {
      userKey: DEMO_USER_KEY,
      mutationId: idempotencyKey,
      taskId: task.id as Id<"tasks">,
      status,
      expectedVersion: task.serverVersion,
    };
    if (!connected) {
      await queue({ mutationId: idempotencyKey, kind: "setStatus", payload, createdAt: Date.now(), attempts: 0 });
      return;
    }
    try {
      const result = await setStatusMutation(payload);
      const serverTask = mapTask(
        result.task,
        task.date,
        undefined,
        task.linkedPeriodExternalId,
      );
      setTasks((current) => current.map((row) => (row.clientId === task.clientId ? serverTask : row)));
      await putCachedTask(serverTask);
    } catch {
      await queue({ mutationId: idempotencyKey, kind: "setStatus", payload, createdAt: Date.now(), attempts: 1 });
    }
  }

  async function updateTask(task: PlannerTask, input: TaskUpdateInput) {
    const idempotencyKey = mutationId();
    const optimistic: PlannerTask = {
      ...task,
      title: input.title,
      note: input.note,
      durationMinutes: input.durationMinutes,
      endMinutes:
        task.startMinutes !== undefined && input.durationMinutes !== undefined
          ? task.startMinutes + input.durationMinutes
          : task.endMinutes,
      priority: input.priority,
      serverVersion: task.serverVersion + 1,
    };
    setTasks((current) =>
      current.map((row) =>
        row.clientId === task.clientId ? optimistic : row,
      ),
    );
    await putCachedTask(optimistic).catch(() => undefined);
    const serverPriority =
      input.priority === "normal" ? ("medium" as const) : input.priority;
    if (task.id.startsWith("local:")) {
      await patchPendingCreate(task.clientId, {
        title: input.title,
        note: input.note,
        durationMinutes: input.durationMinutes,
        endMinute:
          task.startMinutes !== undefined && input.durationMinutes !== undefined
            ? task.startMinutes + input.durationMinutes
            : undefined,
        priority: serverPriority,
      });
      await refreshOutbox();
      return;
    }
    const payload = {
      userKey: DEMO_USER_KEY,
      mutationId: idempotencyKey,
      taskId: task.id as Id<"tasks">,
      expectedVersion: task.serverVersion,
      title: input.title,
      note: input.note ?? null,
      durationMinutes: input.durationMinutes ?? null,
      priority: serverPriority,
    };
    if (!connected) {
      await queue({
        mutationId: idempotencyKey,
        kind: "update",
        payload,
        createdAt: Date.now(),
        attempts: 0,
      });
      return;
    }
    try {
      const result = await updateTaskMutation(payload);
      const serverTask = mapTask(
        result.task,
        task.date,
        undefined,
        task.linkedPeriodExternalId,
      );
      setTasks((current) =>
        current.map((row) =>
          row.clientId === task.clientId ? serverTask : row,
        ),
      );
      await putCachedTask(serverTask);
      if (result.outcome === "conflict") {
        throw new Error(
          "Die Aufgabe wurde gleichzeitig auf einem anderen Gerät geändert. Die Serverversion wurde geladen.",
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("gleichzeitig")) {
        throw error;
      }
      await queue({
        mutationId: idempotencyKey,
        kind: "update",
        payload,
        createdAt: Date.now(),
        attempts: 1,
      });
    }
  }

  async function rescheduleTask(task: PlannerTask, nextDate: string, startMinutes?: number) {
    const idempotencyKey = mutationId();
    const optimistic = { ...task, date: nextDate, startMinutes, serverVersion: task.serverVersion + 1 };
    setTasks((current) => current.filter((row) => row.clientId !== task.clientId));
    await putCachedTask(optimistic).catch(() => undefined);
    if (task.id.startsWith("local:")) {
      await patchPendingCreate(task.clientId, {
        dateKey: nextDate,
        startMinute: startMinutes,
        endMinute:
          startMinutes !== undefined && task.durationMinutes !== undefined
            ? startMinutes + task.durationMinutes
            : undefined,
        durationMinutes: task.durationMinutes,
      });
      await refreshOutbox();
      return;
    }
    const payload = {
      userKey: DEMO_USER_KEY,
      mutationId: idempotencyKey,
      taskId: task.id as Id<"tasks">,
      dateKey: nextDate,
      startMinute: startMinutes ?? null,
      endMinute:
        startMinutes !== undefined && task.durationMinutes !== undefined
          ? startMinutes + task.durationMinutes
          : null,
      durationMinutes: task.durationMinutes ?? null,
      timeZone: "Europe/Berlin",
      expectedVersion: task.serverVersion,
    };
    if (!connected) {
      await queue({ mutationId: idempotencyKey, kind: "reschedule", payload, createdAt: Date.now(), attempts: 0 });
      return;
    }
    try {
      await rescheduleMutation(payload);
    } catch {
      await queue({ mutationId: idempotencyKey, kind: "reschedule", payload, createdAt: Date.now(), attempts: 1 });
    }
  }

  async function removeTask(task: PlannerTask) {
    const idempotencyKey = mutationId();
    setTasks((current) => current.filter((row) => row.clientId !== task.clientId));
    await removeCachedTask(task.clientId).catch(() => undefined);
    if (task.id.startsWith("local:")) {
      await removePendingCreate(task.clientId);
      await refreshOutbox();
      return;
    }
    const payload = {
      userKey: DEMO_USER_KEY,
      mutationId: idempotencyKey,
      taskId: task.id as Id<"tasks">,
      expectedVersion: task.serverVersion,
    };
    if (!connected) {
      await queue({ mutationId: idempotencyKey, kind: "remove", payload, createdAt: Date.now(), attempts: 0 });
      return;
    }
    try {
      await removeTaskMutation(payload);
    } catch {
      await queue({ mutationId: idempotencyKey, kind: "remove", payload, createdAt: Date.now(), attempts: 1 });
    }
  }

  async function configurePush(options: {
    enabled: boolean;
    privacy: "full" | "reduced" | "neutral";
    quiet: boolean;
  }) {
    if (!options.enabled) {
      await unsubscribeFromWebPush();
      await revokePush({ userKey: DEMO_USER_KEY, deviceKey: pushDeviceKey() });
      return "Web-Push ist für dieses Gerät deaktiviert.";
    }
    const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    if (!publicKey) {
      throw new Error(
        "Für die sichere Demo ist kein VAPID-Schlüssel konfiguriert. Der Push-Worker bleibt im Mock-Modus.",
      );
    }
    const subscription = await subscribeToWebPush(publicKey);
    await registerPush({
      userKey: DEMO_USER_KEY,
      ...subscription,
      privacy: options.privacy,
      quietStartMinute: options.quiet ? 21 * 60 + 30 : undefined,
      quietEndMinute: options.quiet ? 6 * 60 + 30 : undefined,
    });
    return "Web-Push ist aktiv; Datenschutz- und Ruhezeitwahl wurden gespeichert.";
  }

  async function discardConflict() {
    if (conflictMutationId) await removeOutboxItem(conflictMutationId);
    setConflictMutationId(undefined);
    setConflictMessage(undefined);
    await refreshOutbox();
    await flushOutbox();
  }

  async function saveTemplate(name: string) {
    const template = await createTemplate({
      userKey: DEMO_USER_KEY,
      clientTemplateId: crypto.randomUUID(),
      name,
      dateKey: date,
    });
    return `„${template.name}“ wurde mit ${template.items.length} Einträgen gespeichert.`;
  }

  async function applySavedTemplate(templateId: string) {
    const result = await applyTemplate({
      userKey: DEMO_USER_KEY,
      templateId: templateId as Id<"dayTemplates">,
      dateKey: date,
    });
    return result.created > 0
      ? `${result.created} Vorlageneinträge wurden für heute angelegt.`
      : "Diese Vorlage wurde für heute bereits angewendet.";
  }

  async function exportData() {
    const snapshot = await convexClient.query(api.backup.exportSnapshot, {
      userKey: DEMO_USER_KEY,
      now: Date.now(),
    });
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `tagespilot-backup-${date}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
    return `Backup mit ${snapshot.tasks.length} Aufgaben wurde exportiert.`;
  }

  async function signOutDevice(deviceKey: string) {
    await revokeDevice({ userKey: DEMO_USER_KEY, deviceKey });
  }

  async function deleteAccount() {
    await requestAccountDeletion({ confirmation: "KONTO LÖSCHEN" });
    await signOut();
  }

  async function runSync() {
    if (!connected) return;
    setSyncing(true);
    try {
      await runMockSync({
        userKey: DEMO_USER_KEY,
        mutationId: mutationId(),
        dateKey: date,
        failureMode: "none",
      });
    } finally {
      setSyncing(false);
    }
  }

  return (
    <PlannerView
      date={date}
      tasks={tasks}
      carryoverTasks={carryoverTasks}
      periods={periods}
      syncState={syncState}
      connected={connected}
      syncing={syncing}
      outboxCount={outbox.length}
      onDateChange={setDate}
      onCreateTask={createTask}
      onSetTaskStatus={setTaskStatus}
      onUpdateTask={updateTask}
      onRescheduleTask={rescheduleTask}
      onRemoveTask={removeTask}
      onRunSync={runSync}
      onConfigurePush={configurePush}
      templates={(templates ?? []).map((template) => ({
        id: template._id,
        name: template.name,
        itemCount: template.items.length,
      }))}
      history={(history ?? []).map((event) => ({
        id: event._id,
        summary: event.summary,
        createdAt: event.createdAt,
      }))}
      devices={(devices ?? []).map((device) => ({
        id: device._id,
        deviceKey: device.deviceKey,
        name: device.name,
        platform: device.platform,
        lastSeenAt: device.lastSeenAt,
        revoked: device.revokedAt !== undefined,
        current: device.deviceKey === pushDeviceKey(),
      }))}
      onSaveTemplate={saveTemplate}
      onApplyTemplate={applySavedTemplate}
      onExportData={exportData}
      onRevokeDevice={signOutDevice}
      canDeleteAccount={isAuthenticated}
      onDeleteAccount={deleteAccount}
      conflictMessage={conflictMessage}
      onDiscardConflict={discardConflict}
    />
  );
}
