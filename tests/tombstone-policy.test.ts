import { describe, expect, it } from "vitest";

import {
  isMaterializedRecurrenceClientTaskId,
  shouldRetainFutureMaterializedRecurrence,
} from "@/convex/tombstonePolicy";

describe("Tombstone-Aufbewahrung", () => {
  const today = "2026-08-09";

  it("behält nur tatsächlich materialisierte zukünftige Serienvorkommen", () => {
    expect(
      shouldRetainFutureMaterializedRecurrence(
        {
          clientTaskId: "recur:series-root:2026-08-12",
          dateKey: "2026-08-12",
          recurrenceRuleId: "rule-1",
        },
        today,
      ),
    ).toBe(true);
    expect(
      shouldRetainFutureMaterializedRecurrence(
        {
          clientTaskId: "recur:series-root:2026-08-09",
          dateKey: today,
          recurrenceRuleId: "rule-1",
        },
        today,
      ),
    ).toBe(true);

    expect(
      shouldRetainFutureMaterializedRecurrence(
        { clientTaskId: "standalone", dateKey: "2027-08-09" },
        today,
      ),
    ).toBe(false);
    expect(
      shouldRetainFutureMaterializedRecurrence(
        {
          clientTaskId: "series-root",
          dateKey: "2027-08-09",
          recurrenceRuleId: "rule-1",
        },
        today,
      ),
    ).toBe(false);
    expect(
      shouldRetainFutureMaterializedRecurrence(
        {
          clientTaskId: "recur:series-root:2026-08-08",
          dateKey: "2026-08-08",
          recurrenceRuleId: "rule-1",
        },
        today,
      ),
    ).toBe(false);
  });

  it("erkennt nur stabile IDs materialisierter Serienvorkommen", () => {
    expect(
      isMaterializedRecurrenceClientTaskId(
        "recur:series-root:2026-08-12",
      ),
    ).toBe(true);
    expect(isMaterializedRecurrenceClientTaskId("series-root")).toBe(false);
  });
});
