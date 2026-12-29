# Web Architecture

The Next.js app renders the planner and caches its offline state in IndexedDB. A local outbox replays changes when the Convex client reconnects. A stable mutation identifier lets the server detect retries. The sync logic records a cursor only after a complete response.

The local school provider generates synthetic periods. A real school login is outside this distribution. Loopback demo access is limited to the shared test user. Nonlocal deployments require authentication.

| Directory | Responsibility |
| --- | --- |
| app | Routes, providers and install metadata |
| components | Planner, authentication and settings screens |
| lib | Client-side models, cache and sample data |
| convex | Server functions, persistence, push and scheduled tasks |
| tests | Unit and component tests |
| scripts | Local backend startup and two-client verification |
