type PeriodState = {
  externalId: string;
  kind: string;
};

export function untisDayCapacityPlan(
  existing: PeriodState[],
  incoming: PeriodState[],
  deletedExternalIds: Iterable<string>,
  authoritativeSnapshot: boolean,
  maximumStoredRows: number,
) {
  const existingIds = new Set(existing.map((period) => period.externalId));
  const activeIds = authoritativeSnapshot
    ? new Set(
        incoming
          .filter((period) => period.kind !== "deleted")
          .map((period) => period.externalId),
      )
    : new Set(
        existing
          .filter((period) => period.kind !== "deleted")
          .map((period) => period.externalId),
      );

  if (!authoritativeSnapshot) {
    for (const period of incoming) {
      if (period.kind === "deleted") activeIds.delete(period.externalId);
      else activeIds.add(period.externalId);
    }
    for (const externalId of deletedExternalIds) activeIds.delete(externalId);
  }

  const newRowCount = incoming.filter(
    (period) => !existingIds.has(period.externalId),
  ).length;
  return {
    activeCount: activeIds.size,
    newRowCount,
    rowsToCompact: Math.max(
      0,
      existing.length + newRowCount - maximumStoredRows,
    ),
  };
}
