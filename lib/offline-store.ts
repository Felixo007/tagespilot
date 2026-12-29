import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { PlannerTask } from "@/lib/planner-types";

export interface OutboxItem {
  mutationId: string;
  kind: "create" | "update" | "setStatus" | "reschedule" | "remove";
  payload: Record<string, unknown>;
  createdAt: number;
  attempts: number;
}

interface TagesPilotDb extends DBSchema {
  tasks: {
    key: string;
    value: PlannerTask;
    indexes: { "by-date": string };
  };
  outbox: {
    key: string;
    value: OutboxItem;
    indexes: { "by-created-at": number };
  };
  meta: {
    key: string;
    value: { key: string; value: unknown };
  };
}

let dbPromise: Promise<IDBPDatabase<TagesPilotDb>> | undefined;

function getDb() {
  if (typeof window === "undefined") {
    throw new Error("IndexedDB ist nur im Browser verfügbar.");
  }
  dbPromise ??= openDB<TagesPilotDb>("tagespilot", 1, {
    upgrade(db) {
      const tasks = db.createObjectStore("tasks", { keyPath: "clientId" });
      tasks.createIndex("by-date", "date");
      const outbox = db.createObjectStore("outbox", {
        keyPath: "mutationId",
      });
      outbox.createIndex("by-created-at", "createdAt");
      db.createObjectStore("meta", { keyPath: "key" });
    },
  });
  return dbPromise;
}

export async function loadCachedTasks(date: string) {
  const db = await getDb();
  return db.getAllFromIndex("tasks", "by-date", date);
}

export async function replaceCachedTasks(date: string, tasks: PlannerTask[]) {
  const db = await getDb();
  const tx = db.transaction("tasks", "readwrite");
  const existing = await tx.store.index("by-date").getAllKeys(date);
  await Promise.all(existing.map((key) => tx.store.delete(key)));
  await Promise.all(tasks.map((task) => tx.store.put(task)));
  await tx.done;
}

export async function putCachedTask(task: PlannerTask) {
  return (await getDb()).put("tasks", task);
}

export async function removeCachedTask(clientId: string) {
  return (await getDb()).delete("tasks", clientId);
}

export async function enqueueOutbox(item: OutboxItem) {
  return (await getDb()).put("outbox", item);
}

export async function listOutbox() {
  return (await getDb()).getAllFromIndex("outbox", "by-created-at");
}

export async function removeOutboxItem(mutationId: string) {
  return (await getDb()).delete("outbox", mutationId);
}

export async function patchPendingCreate(
  clientTaskId: string,
  patch: Record<string, unknown>,
) {
  const db = await getDb();
  const tx = db.transaction("outbox", "readwrite");
  const rows = await tx.store.index("by-created-at").getAll();
  const create = rows.find(
    (row) =>
      row.kind === "create" && row.payload.clientTaskId === clientTaskId,
  );
  if (create) {
    await tx.store.put({
      ...create,
      payload: { ...create.payload, ...patch },
    });
  }
  await tx.done;
  return create !== undefined;
}

export async function removePendingCreate(clientTaskId: string) {
  const db = await getDb();
  const tx = db.transaction("outbox", "readwrite");
  const rows = await tx.store.index("by-created-at").getAll();
  const creates = rows.filter(
    (row) =>
      row.kind === "create" && row.payload.clientTaskId === clientTaskId,
  );
  await Promise.all(creates.map((row) => tx.store.delete(row.mutationId)));
  await tx.done;
  return creates.length;
}

export async function setMeta(key: string, value: unknown) {
  return (await getDb()).put("meta", { key, value });
}

export async function getMeta<T>(key: string) {
  const row = await (await getDb()).get("meta", key);
  return row?.value as T | undefined;
}
