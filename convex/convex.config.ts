import { defineApp } from "convex/server";

// @convex-dev/auth 0.0.94 is wired through authTables/auth.ts/http.ts. The
// package does not expose a Convex component config, so there is intentionally
// no app.use(...) call to a non-existent export here.
const app = defineApp();

export default app;
