# TagesPilot-Backend

Dieses Verzeichnis enthält das Convex-Schema und die serverseitigen Verträge
für Planner, Auth/Passkeys, Geräte, Mock-Untis-Sync, Push, Wiederholungen,
Vorlagen, Export/Restore, verschlüsselte Tagesbackups und Kontolöschung.

Wichtige Einstiegspunkte:

- `schema.ts`: Tabellen, Validatoren und Indizes
- `tasks.ts` / `planner.ts`: idempotente Aufgabenmutationen und Tagesqueries
- `sync.ts` / `untisAdapter.ts`: inkrementeller Mock-Sync und Vollabgleich
- `passkeys.ts` / `passkeyStore.ts`: Node-WebAuthn-Prüfung und transaktionale
  One-Time-Challenges
- `backup.ts` / `dailyBackups.ts`: portabler Restore und AES-GCM-Tagesbackups
- `crons.ts`: begrenzte Scheduler-Einstiegspunkte und Watchdogs

Aus dem Projektstamm prüfen:

```powershell
pnpm typecheck
pnpm lint
pnpm test
pnpm test:integration
```

`convex/_generated` wird von Convex erzeugt und nicht manuell bearbeitet.
Deployment-, Auth-, Backup-, Push- und Untis-Grenzen sind unter `docs/`
dokumentiert.
