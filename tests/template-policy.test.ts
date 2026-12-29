import { describe, expect, it } from "vitest";

import {
  canCreateDayTemplate,
  MAX_ACTIVE_DAY_TEMPLATES,
  MAX_DAY_TEMPLATE_ITEMS,
  MAX_TEMPLATE_LIST_DOCUMENT_READS,
  MAX_TOTAL_DAY_TEMPLATE_ITEMS,
  MAX_TOTAL_DAY_TEMPLATES,
} from "@/convex/templatePolicy";

describe("Tagesvorlagen-Ressourcenbudget", () => {
  it("begrenzt die Erstellung hart an der Listenbatch-Grenze", () => {
    expect(
      canCreateDayTemplate(
        MAX_ACTIVE_DAY_TEMPLATES - 1,
        MAX_TOTAL_DAY_TEMPLATES - 1,
      ),
    ).toBe(true);
    expect(
      canCreateDayTemplate(
        MAX_ACTIVE_DAY_TEMPLATES,
        MAX_ACTIVE_DAY_TEMPLATES,
      ),
    ).toBe(false);
    expect(
      canCreateDayTemplate(0, MAX_TOTAL_DAY_TEMPLATES),
    ).toBe(false);
  });

  it("hält den maximalen Listenbatch deutlich unter dem Convex-Read-Limit", () => {
    expect(MAX_ACTIVE_DAY_TEMPLATES).toBe(20);
    expect(MAX_DAY_TEMPLATE_ITEMS).toBe(100);
    expect(MAX_TOTAL_DAY_TEMPLATE_ITEMS).toBe(300);
    expect(MAX_TEMPLATE_LIST_DOCUMENT_READS).toBe(2_040);
    expect(MAX_TEMPLATE_LIST_DOCUMENT_READS).toBeLessThan(16_000);
  });
});
