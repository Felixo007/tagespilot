import { describe, expect, it } from "vitest";

import {
  groupRecurrenceSeriesForRestore,
  isMaterializedRecurrenceTaskId,
  missingOnlyRecurrenceSeriesPlan,
  recurrenceRestorePlan,
  restoreReceiptOperation,
  restorePayloadKey,
  shouldRemoveRecurrenceSeries,
} from "@/convex/backupPolicy";

const snapshot = {
  format: "tagespilot-backup",
  formatVersion: 1,
  userKey: "demo-user",
  timeZone: "Europe/Berlin",
  createdAt: 1_754_400_000_000,
  tasks: [
    {
      clientTaskId: "task-1",
      title: "Mathe",
      note: "Kapitel 4",
      dateKey: "2026-08-06",
      isInbox: false,
      startMinute: 600,
      endMinute: 660,
      startAt: 1_754_470_800_000,
      endAt: 1_754_474_400_000,
      durationMinutes: 60,
      timeZone: "Europe/Berlin",
      priority: "high",
      category: "Schule",
      color: "#8B5CF6",
      status: "open",
      isDeleted: false,
      createdAt: 1_754_400_000_000,
      updatedAt: 1_754_400_100_000,
      serverVersion: 3,
      recurrence: {
        frequency: "weekly",
        interval: 1,
        daysOfWeek: [4],
        timeZone: "Europe/Berlin",
      },
      reminders: [{ triggerAt: 1_754_469_000_000, kind: "push" }],
      linkedPeriodExternalId: "period-1",
    },
  ],
};

function reverseObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseObjectKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reverseObjectKeys(child)]),
    );
  }
  return value;
}

describe("Backup-Restore-Idempotenz", () => {
  it("kanonisiert Objektfelder, bindet aber Modus und den vollständigen Snapshot", async () => {
    const key = await restorePayloadKey("overwrite", snapshot);
    expect(key).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      await restorePayloadKey("overwrite", reverseObjectKeys(snapshot)),
    ).toBe(key);
    expect(await restorePayloadKey("missing_only", snapshot)).not.toBe(key);
    expect(
      await restorePayloadKey("overwrite", {
        ...snapshot,
        tasks: [{ ...snapshot.tasks[0], title: "Physik" }],
      }),
    ).not.toBe(key);
    expect(
      await restorePayloadKey("overwrite", {
        ...snapshot,
        tasks: [
          {
            ...snapshot.tasks[0],
            recurrence: { ...snapshot.tasks[0].recurrence, interval: 2 },
          },
        ],
      }),
    ).not.toBe(key);
    expect(
      await restorePayloadKey("overwrite", {
        ...snapshot,
        tasks: [
          {
            ...snapshot.tasks[0],
            reminders: [{ triggerAt: 1_754_468_000_000, kind: "push" }],
          },
        ],
      }),
    ).not.toBe(key);
    expect(
      await restorePayloadKey("overwrite", {
        ...snapshot,
        tasks: [
          { ...snapshot.tasks[0], linkedPeriodExternalId: "period-2" },
        ],
      }),
    ).not.toBe(key);
    expect(
      await restorePayloadKey("overwrite", {
        ...snapshot,
        formatVersion: 3,
        recurrenceSeries: [],
        templates: [
          {
            templateKey: "morning",
            name: "Morgen",
            isArchived: false,
            createdAt: 1,
            updatedAt: 1,
            items: [],
          },
        ],
      }),
    ).not.toBe(key);
  });

  it("bindet Restore-Quittungen an Quelle und Modus", () => {
    expect(restoreReceiptOperation("missing_only")).toBe(
      "backup.restore.json:missing_only",
    );
    expect(restoreReceiptOperation("overwrite", "backup-1")).toBe(
      "backup.restore.encrypted:backup-1:overwrite",
    );
    expect(restoreReceiptOperation("overwrite", "backup-2")).not.toBe(
      restoreReceiptOperation("overwrite", "backup-1"),
    );
  });

  it("entfernt eine alte Regel nur beim Overwrite ohne Recurrence", () => {
    expect(recurrenceRestorePlan("overwrite", "rule-1", false)).toEqual({
      recurrenceRuleId: undefined,
      deleteCandidate: "rule-1",
    });
    expect(recurrenceRestorePlan("missing_only", "rule-1", false)).toEqual({
      recurrenceRuleId: "rule-1",
      deleteCandidate: undefined,
    });
    expect(recurrenceRestorePlan("overwrite", "rule-1", true)).toEqual({
      recurrenceRuleId: "rule-1",
      deleteCandidate: undefined,
    });
  });

  it("entfernt die ganze Serie nur wenn der deterministische Root überschrieben wird", () => {
    expect(
      shouldRemoveRecurrenceSeries(
        "overwrite",
        false,
        "root-task",
        "root-task",
      ),
    ).toBe(true);
    expect(
      shouldRemoveRecurrenceSeries(
        "overwrite",
        false,
        "child-task",
        "root-task",
      ),
    ).toBe(false);
    expect(
      shouldRemoveRecurrenceSeries(
        "missing_only",
        false,
        "root-task",
        "root-task",
      ),
    ).toBe(false);
  });

  it("plant für einen exportierten Root mit zwei Kindern genau eine Regel", () => {
    const groups = groupRecurrenceSeriesForRestore(
      [
        {
          seriesKey: "root:root-task",
          rootClientTaskId: "root-task",
          recurrence: { frequency: "weekly", interval: 1 },
        },
      ],
      [
        {
          clientTaskId: "root-task",
          recurrenceSeriesKey: "root:root-task",
        },
        {
          clientTaskId: "recur:source-root:2026-08-13",
          recurrenceSeriesKey: "root:root-task",
        },
        {
          clientTaskId: "recur:source-root:2026-08-20",
          recurrenceSeriesKey: "root:root-task",
        },
      ],
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      seriesKey: "root:root-task",
      rootClientTaskId: "root-task",
      memberClientTaskIds: [
        "root-task",
        "recur:source-root:2026-08-13",
        "recur:source-root:2026-08-20",
      ],
    });

    const createdRuleBySeries = new Map(
      groups.map((group, index) => [group.seriesKey, `new-rule-${index + 1}`]),
    );
    expect(createdRuleBySeries.size).toBe(1);
    expect(
      groups[0].memberClientTaskIds.map(() =>
        createdRuleBySeries.get(groups[0].seriesKey),
      ),
    ).toEqual(["new-rule-1", "new-rule-1", "new-rule-1"]);
  });

  it("erkennt die in V1 nicht sicher rekonstruierbaren materialisierten Kinder", () => {
    expect(
      isMaterializedRecurrenceTaskId("recur:source-root:2026-08-13"),
    ).toBe(true);
    expect(isMaterializedRecurrenceTaskId("root-task")).toBe(false);
  });

  it("behält im Missing-only-Modus eine abweichende vorhandene Root-Regel unverändert", () => {
    expect(
      missingOnlyRecurrenceSeriesPlan(
        "root-task",
        ["root-task", "missing-child"],
        [
          {
            clientTaskId: "root-task",
            recurrenceRuleId: "existing-rule",
            isDeleted: false,
          },
        ],
      ),
    ).toEqual({
      kind: "reuse",
      recurrenceRuleId: "existing-rule",
      shouldPatchRule: false,
    });
  });

  it("überspringt im Missing-only-Modus eine detachte oder inkonsistente Serie komplett", () => {
    expect(
      missingOnlyRecurrenceSeriesPlan(
        "root-task",
        ["root-task", "missing-child"],
        [{ clientTaskId: "root-task", isDeleted: false }],
      ).kind,
    ).toBe("skip");
    expect(
      missingOnlyRecurrenceSeriesPlan(
        "root-task",
        ["root-task", "existing-child", "missing-child"],
        [
          {
            clientTaskId: "root-task",
            recurrenceRuleId: "root-rule",
            isDeleted: false,
          },
          {
            clientTaskId: "existing-child",
            recurrenceRuleId: "other-rule",
            isDeleted: false,
          },
        ],
      ).kind,
    ).toBe("skip");
  });
});
