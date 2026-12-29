# Backup und Wiederherstellung

Die aktuelle, konsolidierte Beschreibung des JSON-Snapshot-Formats 3, des
täglichen AES-256-GCM-Jobs, der Key-Rotation, Retention und des getesteten
Restore-Ablaufs steht in [`BACKUP.md`](./BACKUP.md).

Der lokale Integrationstest exportiert den Demo-Datensatz, spielt ihn mit
`missing_only` zurück und wiederholt dieselbe Idempotenz-ID. Dadurch werden
Snapshot-Validierung, unveränderte bestehende Aufgaben und die
Deduplicated-Antwort des zweiten Laufs geprüft.
