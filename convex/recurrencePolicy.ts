export function isMaterializedRecurrenceTaskId(clientTaskId: string) {
  return /^recur:[^:]+:\d{4}-\d{2}-\d{2}$/.test(clientTaskId);
}

export function missingRecurrenceDateKeys(
  candidateDateKeys: string[],
  existingTasks: Array<{ dateKey?: string }>,
) {
  const existingDateKeys = new Set(
    existingTasks.flatMap((task) =>
      task.dateKey === undefined ? [] : [task.dateKey],
    ),
  );
  return candidateDateKeys.filter((dateKey) => !existingDateKeys.has(dateKey));
}

export function recurrenceCreationPlan(
  materializableDateKeys: string[],
  remainingCapacity: number,
  hasMoreAllowedDates: boolean,
) {
  const datesToCreate = materializableDateKeys.slice(
    0,
    Math.max(0, remainingCapacity),
  );
  const capacityAfter = Math.max(
    0,
    remainingCapacity - datesToCreate.length,
  );
  const capacityReached =
    materializableDateKeys.length > datesToCreate.length ||
    (hasMoreAllowedDates && capacityAfter === 0);
  return {
    datesToCreate,
    capacityAfter,
    capacityReached,
    scheduleContinuation: hasMoreAllowedDates && !capacityReached,
  };
}
