import { describe, expect, it } from "vitest";

import { sha256CanonicalPayloadKey } from "@/convex/payloadDigest";

describe("kanonischer Payload-Digest", () => {
  it("ist unabhängig von der Objektschlüssel-Reihenfolge", async () => {
    const left = await sha256CanonicalPayloadKey(
      { b: 2, a: { d: 4, c: 3 } },
      1_024,
      "Test-Payload",
    );
    const right = await sha256CanonicalPayloadKey(
      { a: { c: 3, d: 4 }, b: 2 },
      1_024,
      "Test-Payload",
    );
    expect(left).toBe(right);
    expect(left).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("weist übergroße UTF-8-Payloads vor dem Hashen zurück", async () => {
    await expect(
      sha256CanonicalPayloadKey({ text: "ä".repeat(20) }, 16, "Test-Payload"),
    ).rejects.toThrow(/UTF-8-Bytes/);
  });
});
