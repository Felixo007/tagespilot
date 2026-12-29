import { beforeEach, describe, expect, it } from "vitest";
import {
  enqueueOutbox,
  listOutbox,
  loadCachedTasks,
  patchPendingCreate,
  removePendingCreate,
  replaceCachedTasks,
} from "@/lib/offline-store";
import { makeDemoTasks } from "@/lib/demo-data";

describe("persistente Offline-Basis", () => {
  beforeEach(async () => {
    indexedDB.deleteDatabase("tagespilot");
  });

  it("speichert Aufgaben nach Datum in IndexedDB", async () => {
    const tasks = makeDemoTasks("2026-08-06");
    await replaceCachedTasks("2026-08-06", tasks);
    const cached = await loadCachedTasks("2026-08-06");
    expect(cached).toHaveLength(tasks.length);
    expect(cached.map((task) => task.clientId)).toEqual(
      expect.arrayContaining(tasks.map((task) => task.clientId)),
    );
  });

  it("hält die Outbox in Erstellungsreihenfolge", async () => {
    await enqueueOutbox({
      mutationId: "one",
      kind: "create",
      payload: { title: "A" },
      createdAt: 10,
      attempts: 0,
    });
    await enqueueOutbox({
      mutationId: "two",
      kind: "remove",
      payload: { taskId: "x" },
      createdAt: 20,
      attempts: 0,
    });
    expect((await listOutbox()).map((item) => item.mutationId)).toEqual([
      "one",
      "two",
    ]);
  });

  it("führt Folgeänderungen einer noch lokalen Aufgabe in der Create-Mutation zusammen", async () => {
    await enqueueOutbox({
      mutationId: "create-local",
      kind: "create",
      payload: { clientTaskId: "local-task", title: "Alt", status: "open" },
      createdAt: 30,
      attempts: 0,
    });
    expect(
      await patchPendingCreate("local-task", {
        title: "Neu",
        status: "completed",
      }),
    ).toBe(true);
    expect(
      (await listOutbox()).find((item) => item.mutationId === "create-local")
        ?.payload,
    ).toMatchObject({
      title: "Neu",
      status: "completed",
    });
    expect(await removePendingCreate("local-task")).toBe(1);
    expect(
      (await listOutbox()).some((item) => item.mutationId === "create-local"),
    ).toBe(false);
  });
});
