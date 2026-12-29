# Sicherheitsstatus

## Aktuelle Grenze

Dieser Stand besitzt eine Web-Passkey-Authentifizierung über Convex Auth. Der
anonyme `demo-user` bleibt ausschließlich für ein Convex-Backend mit echter
Loopback-Site-URL erreichbar und darf nicht veröffentlicht oder mit echten
Schülerdaten betrieben werden. In Cloud-Deployments wird Ownership aus der
signierten Auth-User-ID abgeleitet; ein vom Client gesendetes `userKey` ist dort
keine Autorisierung.

- Keine WebUntis-Zugangsdaten, Tokens oder Provider-Secrets im Browser, in nativen Clients oder in Logs.
- Kein Scraping und keine Passwortweitergabe; der spätere Adapter nutzt ausschließlich die offizielle Untis Platform Application.
- Convex-Mutationen verwenden Idempotenz-IDs, Versionsprüfungen und
  Auth-gebundene Ownership-Prüfungen; der lokale Demo-Fallback ist
  Loopback-begrenzt.
- Passkey-Challenges laufen nach fünf Minuten ab, werden einmalig verbraucht
  und sind global sowie je E-Mail begrenzt. Signaturzähler werden atomar
  fortgeschrieben.
- Geräte werden an die aktuelle Auth-Sitzung gebunden. Widerruf löscht die
  Sitzung serverseitig; geschützte Funktionen prüfen die weiterhin vorhandene
  Session-Zeile und abgemeldete Geräte bei jedem Zugriff.
- Die irreversible Kontolöschung verlangt eine aktive Passkey-Sitzung und die
  exakte Bestätigungsphrase; die Sitzung darf höchstens zehn Minuten alt sein.
  Der gestufte Purge blockiert neue Datenproduzenten bereits ab der ersten
  Markierung. Ein dauerhafter Löschjob speichert die letzte bestätigte Phase;
  Wiederholungsanfragen und ein 30-Minuten-Watchdog setzen dort idempotent fort.
- Löschungen bleiben 30 Tage als Tombstones synchronisierbar und werden danach
  samt abhängigen Zeilen in begrenzten Jobs endgültig entfernt; zukünftige
  Serieneinträge bleiben bis zu ihrem Datum erhalten. Backup/Restore und
  Sync-Läufe erzeugen Audit-Ereignisse. Ist ein inkrementeller Task-Cursor nach
  einem Hard-Purge zu alt, liefert `tasks:listChanges` einen als autoritativ
  markierten Vollsnapshot; Clients ersetzen damit alle sauberen lokalen Tasks.
- Jeder neue `overwrite`-Restore verlangt die exakte Bestätigungsphrase und in
  der Cloud eine höchstens zehn Minuten alte Passkey-Sitzung. Das gemeinsame
  Kontolimit beträgt 200 Aufgaben einschließlich Tombstones. Das hält auch
  maximal große Restore-Transaktionen und verschlüsselte Snapshots innerhalb
  der Convex-Ressourcengrenzen.
- Tägliche Planner-Snapshots werden nur mit einem Deployment-Keyring aktiviert,
  per AES-256-GCM samt gebundener Metadaten verschlüsselt, vor dem Commit
  probeentschlüsselt und nach 30 Tagen rotiert; Details stehen in `BACKUP.md`.
- Security Header sperren Framing, unnötige Browserberechtigungen und MIME-Sniffing.

## Betriebsdaten-Retention

- Push-Zustellungen dürfen höchstens 48 Stunden im Status `pending` bleiben.
  Danach werden sie als fehlgeschlagen abgeschlossen und nicht weiter
  zugestellt.
- Gesendete und fehlgeschlagene Push-Zustellungen, einzelne Pushversuche sowie
  Mutation-Receipts werden nach 35 Tagen entfernt.
- Abgeschlossene Sync-Läufe, Audit-Ereignisse und abgeschlossene
  Vollabgleichs-Items und -Batches werden nach 90 Tagen entfernt.
- Nicht mehr verknüpfte Untis-Cacheperioden älter als 90 Tage werden entfernt;
  von Aufgaben referenzierte Perioden bleiben erhalten.
- Autoritative Untis-Tages-Fences bleiben 368 Tage erhalten und damit länger
  als der erlaubte Rückimport von 366 Tagen; ältere Fences werden indexbasiert
  entfernt.
- Ein täglicher, indexbasierter Purge verarbeitet diese Daten in begrenzten
  Batches. Aktive Vollabgleiche werden von der 90-Tage-Bereinigung nicht
  erfasst.

Ein Repository-Scan über Anwendungscode und Konfiguration findet keine eingebetteten Passwörter, API-Schlüssel, Access- oder Refresh-Tokens.

## Harte Produktions-Gates

1. Den echten Passkey-Roundtrip auf der finalen HTTPS-Origin nach
   `docs/AUTH.md` prüfen; Dev-Schlüssel niemals nach Production übernehmen.
2. EU-Deployment, HTTPS/HSTS, Netzwerk-Rate-Limit für Pre-Auth-Actions, CSP und
   Monitoring konfigurieren.
3. Untis-Credentials mandantengetrennt mit KMS/Secret Store verschlüsseln; Rotation und Webhook-Signaturen testen.
4. Android-Tokens nur in hardwaregestütztem Keystore, Windows-Tokens in Credential Locker/DPAPI ablegen.
5. Den Gerätewiderruf und die Kontolöschung zusätzlich mit einer frischen
   Passkey-Reauthentifizierung auf der finalen Origin testen; Push-Tokens nie in
   Client-Logs schreiben.
6. Die verschlüsselten App-Snapshots zusätzlich in eine getrennte EU-
   Fehlerdomäne replizieren und regelmäßig in ein isoliertes
   Staging-Deployment zurückspielen; Integrität und Recovery-Zeit messen.
7. Dependency-, SAST-, DAST- und Datenschutzprüfung vor Veröffentlichung wiederholen.
8. E-Mail-Verifikation, Wiederherstellung und Verlust des letzten Passkeys als
   eigenen, missbrauchsresistenten Flow implementieren.
