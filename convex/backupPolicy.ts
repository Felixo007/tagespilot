export type RestoreMode = "missing_only" | "overwrite";

export function isMaterializedRecurrenceTaskId(clientTaskId: string) {
  return /^recur:[^:]+:\d{4}-\d{2}-\d{2}$/.test(clientTaskId);
}

type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | CanonicalValue[]
  | { [key: string]: CanonicalValue };

function canonicalize(value: unknown): CanonicalValue | undefined {
  if (value === undefined) return undefined;
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Der Restore-Payload darf nur endliche Zahlen enthalten.");
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item) ?? null);
  }
  if (typeof value === "object") {
    const output: { [key: string]: CanonicalValue } = {};
    for (const key of Object.keys(value).sort()) {
      const child = canonicalize((value as Record<string, unknown>)[key]);
      if (child !== undefined) output[key] = child;
    }
    return output;
  }
  throw new TypeError("Der Restore-Payload enthält einen nicht unterstützten Wert.");
}

export async function restorePayloadKey(mode: RestoreMode, snapshot: unknown) {
  const canonicalPayload = JSON.stringify(canonicalize({ mode, snapshot }));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalPayload),
  );
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `sha256:${hex}`;
}

export function restoreReceiptOperation(
  mode: RestoreMode,
  sourceBackupId?: string,
) {
  return sourceBackupId === undefined
    ? `backup.restore.json:${mode}`
    : `backup.restore.encrypted:${sourceBackupId}:${mode}`;
}

export function recurrenceRestorePlan<T>(
  mode: RestoreMode,
  existingRuleId: T | undefined,
  snapshotHasRecurrence: boolean,
) {
  if (snapshotHasRecurrence || mode === "missing_only") {
    return {
      recurrenceRuleId: existingRuleId,
      deleteCandidate: undefined as T | undefined,
    };
  }
  return {
    recurrenceRuleId: undefined as T | undefined,
    deleteCandidate: existingRuleId,
  };
}

export function shouldRemoveRecurrenceSeries<T>(
  mode: RestoreMode,
  snapshotHasRecurrence: boolean,
  taskId: T | undefined,
  seriesRootTaskId: T | undefined,
) {
  return (
    mode === "overwrite" &&
    !snapshotHasRecurrence &&
    taskId !== undefined &&
    taskId === seriesRootTaskId
  );
}

export function groupRecurrenceSeriesForRestore<TRecurrence>(
  series: Array<{
    seriesKey: string;
    rootClientTaskId: string;
    recurrence: TRecurrence;
  }>,
  tasks: Array<{
    clientTaskId: string;
    recurrenceSeriesKey?: string;
  }>,
) {
  const membersBySeries = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.recurrenceSeriesKey === undefined) continue;
    const members = membersBySeries.get(task.recurrenceSeriesKey) ?? [];
    members.push(task.clientTaskId);
    membersBySeries.set(task.recurrenceSeriesKey, members);
  }
  return series.map((definition) => ({
    ...definition,
    memberClientTaskIds: membersBySeries.get(definition.seriesKey) ?? [],
  }));
}

export function missingOnlyRecurrenceSeriesPlan<T>(
  rootClientTaskId: string,
  memberClientTaskIds: string[],
  existingTasks: Array<{
    clientTaskId: string;
    recurrenceRuleId?: T;
    isDeleted?: boolean;
  }>,
) {
  if (existingTasks.length === 0) {
    return {
      kind: "create" as const,
      recurrenceRuleId: undefined as T | undefined,
      shouldPatchRule: false as const,
    };
  }

  const memberIds = new Set(memberClientTaskIds);
  const relevantExisting = existingTasks.filter((task) =>
    memberIds.has(task.clientTaskId),
  );
  const root = relevantExisting.find(
    (task) => task.clientTaskId === rootClientTaskId,
  );
  if (
    root === undefined ||
    root.isDeleted === true ||
    root.recurrenceRuleId === undefined ||
    relevantExisting.some(
      (task) => task.recurrenceRuleId !== root.recurrenceRuleId,
    )
  ) {
    return {
      kind: "skip" as const,
      recurrenceRuleId: undefined as T | undefined,
      shouldPatchRule: false as const,
    };
  }
  return {
    kind: "reuse" as const,
    recurrenceRuleId: root.recurrenceRuleId,
    shouldPatchRule: false as const,
  };
}
