import { describe, expect, it } from "vitest";

import {
  completeFullRefreshItem,
  hasUnresolvedFullRefreshError,
} from "@/convex/fullRefreshPolicy";

describe("täglicher Vollabgleich als Batch", () => {
  it("meldet erst nach dem letzten Kind Erfolg", () => {
    const pending = completeFullRefreshItem(
      { expectedCount: 2, completedCount: 0, errorCount: 0 },
      true,
    );
    expect(pending.status).toBe("pending");
    expect(
      completeFullRefreshItem(
        {
          expectedCount: pending.expectedCount,
          completedCount: pending.completedCount,
          errorCount: pending.errorCount,
        },
        true,
      ).status,
    ).toBe("success");
  });

  it("behält einen fehlgeschlagenen Tag bis zum Batchende sichtbar", () => {
    const failed = completeFullRefreshItem(
      { expectedCount: 2, completedCount: 0, errorCount: 0 },
      false,
    );
    expect(failed.status).toBe("pending");
    const finished = completeFullRefreshItem(
      {
        expectedCount: failed.expectedCount,
        completedCount: failed.completedCount,
        errorCount: failed.errorCount,
      },
      true,
    );
    expect(finished).toMatchObject({ status: "error", errorCount: 1 });
  });

  it("löst einen Vollabgleichfehler nur durch einen neueren Vollerfolg", () => {
    expect(hasUnresolvedFullRefreshError(200, 100)).toBe(true);
    expect(hasUnresolvedFullRefreshError(200, 200)).toBe(false);
    expect(hasUnresolvedFullRefreshError(undefined, 200)).toBe(false);
  });
});
