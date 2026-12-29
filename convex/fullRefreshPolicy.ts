export type FullRefreshBatchProgress = {
  expectedCount: number;
  completedCount: number;
  errorCount: number;
};

export function completeFullRefreshItem(
  progress: FullRefreshBatchProgress,
  succeeded: boolean,
) {
  if (
    !Number.isInteger(progress.expectedCount) ||
    !Number.isInteger(progress.completedCount) ||
    !Number.isInteger(progress.errorCount) ||
    progress.expectedCount < 1 ||
    progress.completedCount < 0 ||
    progress.errorCount < 0 ||
    progress.completedCount >= progress.expectedCount ||
    progress.errorCount > progress.completedCount
  ) {
    throw new RangeError("Ungültiger Vollabgleich-Fortschritt.");
  }
  const completedCount = progress.completedCount + 1;
  const errorCount = progress.errorCount + (succeeded ? 0 : 1);
  return {
    expectedCount: progress.expectedCount,
    completedCount,
    errorCount,
    done: completedCount === progress.expectedCount,
    status:
      completedCount === progress.expectedCount
        ? errorCount === 0
          ? ("success" as const)
          : ("error" as const)
        : ("pending" as const),
  };
}

export function hasUnresolvedFullRefreshError(
  lastErrorAt?: number,
  lastSuccessAt?: number,
) {
  return (
    lastErrorAt !== undefined &&
    (lastSuccessAt === undefined || lastErrorAt > lastSuccessAt)
  );
}
