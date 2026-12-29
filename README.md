# TagesPilot

A German school planner with a weekly schedule, tasks, recurring reminders and offline editing. The web app stores pending edits in IndexedDB and synchronizes them with a local Convex backend. Synthetic school data lets you try cancellations and room changes without school credentials.

## Local setup

Use Node.js 22.13+ or a newer supported LTS version and pnpm 11. Run the following in a fresh checkout with ports 3210 and 3211 free.

```sh
pnpm install --frozen-lockfile
pnpm run backend
```

Wait for the local backend to finish preparing its functions. It writes the development URLs to `.env.local`. Leave it running and open another terminal in the same folder.

```sh
pnpm dev
```

Open [localhost:3000](http://localhost:3000). Add a task, change its date and check the week view. The first dependency install, backend setup and font download require internet access. This distribution contains the web client and backend. The timetable integration uses a simulator.

## Checks

```sh
pnpm test
pnpm typecheck
pnpm lint
pnpm build
```

Run `pnpm test:integration` only against a disposable local demo on port 3210. It writes sample tasks and tests restore, concurrent edits, partial sync and duplicate notifications.

The demo shares a local user. Keep it on loopback. Personal credentials, backup keys and generated data must stay out of version control. See [authentication](docs/AUTH.md), [backups](docs/BACKUP.md) and [notifications](docs/PUSH.md) before considering any hosted deployment.
