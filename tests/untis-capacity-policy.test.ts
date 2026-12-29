import { describe, expect, it } from "vitest";

import { untisDayCapacityPlan } from "@/convex/untisCapacityPolicy";
import {
  MAX_UNTIS_INGEST_PAST_DAYS,
  UNTIS_OBSERVATION_FENCE_RETENTION_DAYS,
} from "@/convex/untisStorage";

const periods = (prefix: string, count: number, kind = "regular") =>
  Array.from({ length: count }, (_, index) => ({
    externalId: `${prefix}:${index}`,
    kind,
  }));

describe("Untis-Tageskapazität", () => {
  it("bewahrt Snapshot-Fences länger als den erlaubten Rückimport auf", () => {
    expect(UNTIS_OBSERVATION_FENCE_RETENTION_DAYS).toBeGreaterThan(
      MAX_UNTIS_INGEST_PAST_DAYS,
    );
  });

  it("erkennt mehrere Deltas, die zusammen das Aktivlimit überschreiten", () => {
    const plan = untisDayCapacityPlan(
      periods("old", 80),
      periods("new", 80),
      [],
      false,
      240,
    );
    expect(plan.activeCount).toBe(160);
    expect(plan.newRowCount).toBe(80);
  });

  it("modelliert einen autoritativen Austausch ohne falsches Aktivwachstum", () => {
    const plan = untisDayCapacityPlan(
      periods("old", 80),
      periods("new", 80),
      [],
      true,
      240,
    );
    expect(plan.activeCount).toBe(80);
    expect(plan.rowsToCompact).toBe(0);
  });

  it("gibt einem Vollabgleich Headroom zum Reparieren eines alten 160er Aktivbestands", () => {
    const plan = untisDayCapacityPlan(
      periods("legacy", 160),
      periods("current", 80),
      [],
      true,
      240,
    );
    expect(plan.activeCount).toBe(80);
    expect(plan.rowsToCompact).toBe(0);
  });

  it("fordert bei Churn nur die nötige Tombstone-Kompaktion an", () => {
    const plan = untisDayCapacityPlan(
      [...periods("active", 80), ...periods("deleted", 160, "deleted")],
      periods("new", 80),
      [],
      true,
      240,
    );
    expect(plan.activeCount).toBe(80);
    expect(plan.rowsToCompact).toBe(80);
  });

  it("zieht eine vor dem Preflight verworfene stale Löschung nicht ab", () => {
    const existing = periods("old", 80);
    const incoming = [{ externalId: "new:0", kind: "regular" }];
    const withoutStaleDelete = untisDayCapacityPlan(
      existing,
      incoming,
      [],
      false,
      240,
    );
    const withApplicableDelete = untisDayCapacityPlan(
      existing,
      incoming,
      [existing[0]!.externalId],
      false,
      240,
    );
    expect(withoutStaleDelete.activeCount).toBe(81);
    expect(withApplicableDelete.activeCount).toBe(80);
  });
});
