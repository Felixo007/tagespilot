import { describe, expect, it } from "vitest";

import { isLoopbackConvexUrl } from "@/lib/auth-mode";
import { isLocalDemoDeployment } from "@/convex/shared";

describe("anonymous demo boundary", () => {
  it("allows only HTTP loopback Convex URLs", () => {
    expect(isLoopbackConvexUrl("http://127.0.0.1:3210")).toBe(true);
    expect(isLoopbackConvexUrl("http://localhost:3210")).toBe(true);
    expect(isLoopbackConvexUrl("http://[::1]:3210")).toBe(true);
  });

  it("does not treat cloud, HTTPS, or malformed URLs as local demo", () => {
    expect(isLoopbackConvexUrl("https://example.convex.cloud")).toBe(false);
    expect(isLoopbackConvexUrl("https://localhost:3210")).toBe(false);
    expect(isLoopbackConvexUrl("not-a-url")).toBe(false);
    expect(isLoopbackConvexUrl(undefined)).toBe(false);
  });

  it("uses the same loopback-only boundary in Convex functions", () => {
    const previous = process.env.CONVEX_SITE_URL;
    process.env.CONVEX_SITE_URL = "http://127.0.0.1:3211";
    expect(isLocalDemoDeployment()).toBe(true);
    process.env.CONVEX_SITE_URL = "https://example.convex.site";
    expect(isLocalDemoDeployment()).toBe(false);
    if (previous === undefined) delete process.env.CONVEX_SITE_URL;
    else process.env.CONVEX_SITE_URL = previous;
  });
});
