const MATERIALIZED_RECURRENCE_CLIENT_TASK_ID =
  /^recur:[^:]+:\d{4}-\d{2}-\d{2}$/;

export function isMaterializedRecurrenceClientTaskId(clientTaskId: string) {
  return MATERIALIZED_RECURRENCE_CLIENT_TASK_ID.test(clientTaskId);
}

export function shouldRetainFutureMaterializedRecurrence(
  task: {
    clientTaskId: string;
    dateKey?: string;
    recurrenceRuleId?: unknown;
  },
  todayDateKey: string,
) {
  return (
    task.recurrenceRuleId !== undefined &&
    task.dateKey !== undefined &&
    task.dateKey >= todayDateKey &&
    isMaterializedRecurrenceClientTaskId(task.clientTaskId)
  );
}
