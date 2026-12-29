# Backup und Wiederherstellung

## Zwei getrennte Wege

1. Die Weboberfläche kann jederzeit einen portablen JSON-Snapshot exportieren.
   Der getestete Backend-/CLI-Vertrag kann ihn idempotent im Modus
   `missing_only` oder `overwrite` wiederherstellen; eine Datei-Importmaske ist
   in diesem MVP noch nicht enthalten.
   Snapshot-Format 3 speichert Wiederholungsserien genau einmal, verknüpft
   ihre Aufgaben über eine stabile Serienkennung und enthält Tagesvorlagen
   samt Einträgen. Version 1 und 2 bleiben lesbar. Ein Konto und damit ein
   Snapshot ist auf 200 Aufgaben einschließlich noch aufbewahrter Tombstones,
   100 Vorlagen und insgesamt 300 Vorlageneinträge begrenzt; Notizen sind auf
   1.000 Zeichen begrenzt. Diese gemeinsamen Grenzen halten Klartext und
   Restore-Transaktionen unter den Convex-Ressourcenlimits.
2. Der Server plant täglich um 04:10 UTC einen verschlüsselten Snapshot je
   aktivem Konto. Er verwendet denselben validierten Planner-Snapshot, legt
   aber ausschließlich AES-256-GCM-Chiffretext im Convex File Storage ab.

Fehlt der Deployment-Keyring, bleibt der automatische Job fail-closed und
schreibt einen sichtbaren `not_configured`-Lauf samt Audit-Ereignis. Es gibt
keinen eingebetteten Demo- oder Produktionsschlüssel.
Der Keyring wird vollständig validiert, bevor Benutzerjobs aufgefächert
werden; der Fan-out startet höchstens fünf Konten pro Batch und taktet Batches
im Abstand von 15 Sekunden.

## Deployment-Keyring

Benötigte Convex-Umgebungsvariablen:

- `TAGESPILOT_BACKUP_KEYRING`: JSON-Objekt aus Schlüsselversionen und exakt
  32 Byte langen, Base64-kodierten Schlüsseln
- `TAGESPILOT_BACKUP_ACTIVE_KEY`: aktuell für neue Snapshots verwendete
  Schlüsselversion

Beispiel zum Erzeugen eines neuen Schlüssels in PowerShell; den Wert niemals
in Git, Logs oder Chat kopieren:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$version = "2026-08"
$keyring = @{ $version = [Convert]::ToBase64String($bytes) } | ConvertTo-Json -Compress
pnpm exec convex env set TAGESPILOT_BACKUP_KEYRING $keyring
pnpm exec convex env set TAGESPILOT_BACKUP_ACTIVE_KEY $version
```

Bei einer Rotation wird zuerst die neue Version ergänzt und aktiviert. Alte
Versionen bleiben mindestens so lange im Keyring, bis alle damit
verschlüsselten Snapshots aus der 30-Tage-Retention entfernt wurden.

## Integrität und Fehlerverhalten

- AES-GCM bindet Benutzer-ID, Backup-Datum, Formatversion und Key-Version als
  Additional Authenticated Data. Vertauschte Metadaten oder manipulierte
  Dateien lassen sich nicht entschlüsseln.
- Jeder Snapshot wird vor dem Commit unmittelbar probeentschlüsselt und
  bytegenau verglichen.
- Pro Benutzer und Datum existiert höchstens ein Metadatensatz. Veraltete
  Retry-Versuche verlieren durch Attempt-CAS; doppelte Scheduler-Zustellung
  kann keinen erfolgreichen Lauf zurücksetzen.
- Fehler werden mit 1, 5 und 30 Minuten Abstand begrenzt wiederholt. Nach dem
  letzten Versuch bleiben ein sanitisiertes Fehlerprotokoll und Audit-Ereignis
  sichtbar; private Inhalte oder Crypto-Fehlertexte werden nicht gespeichert.
- Ein 30-Minuten-Watchdog erkennt seit mehr als zwei Stunden hängende Läufe
  und führt sie über denselben Attempt-CAS-Retrypfad fort.
- Die neuesten 30 Snapshots und Läufe bleiben erhalten. Kontolöschung entfernt
  Metadaten und verschlüsselte Dateien gestuft mit.
- Ein täglicher Sweeper entfernt ausschließlich mindestens 24 Stunden alte,
  unreferenzierte Dateien mit dem TagesPilot-Backup-MIME-Typ. Damit bleibt
  auch ein Prozessabbruch direkt nach dem Storage-Upload bereinigbar.

## Wiederherstellung

`dailyBackups.restoreEncryptedBackup` verlangt in Cloud-Deployments eine
angemeldete, weiterhin gültige Sitzung; ausschließlich das lokale
Loopback-Backend erlaubt den anonymen `demo-user`. Zusätzlich sind die konkrete
Backup-ID, eine Idempotenz-ID und die exakte Phrase
`BACKUP WIEDERHERSTELLEN` nötig. Noch vor Storage-Lesen und Entschlüsselung
greift bei einem neuen Auftrag ein auth-gebundenes Rate-Limit; eine identische
Wiederholung mit bereits quittierter Idempotenz-ID verbraucht kein neues
Kontingent. `overwrite` verlangt in der Cloud eine
höchstens zehn Minuten alte Passkey-Sitzung. Danach durchläuft der Klartext
erneut den vollständigen Snapshot-Validator und die zweite, rate-limitierte
Restore-Mutation. Ein Backup eines anderen Kontos ist nicht lesbar.

Auch die direkt nutzbare JSON-Restore-Mutation erzwingt bei `overwrite` die
Bestätigungsphrase und dieselbe frische Passkey-Sitzung. Neue Aufgaben werden
nur bis zum gemeinsamen 200-Aufgaben-Kontolimit eingefügt; Updates vorhandener
Aufgaben bleiben möglich. `missing_only` ergänzt fehlende Vorlagen über stabile
Vorlagenschlüssel. `overwrite` ersetzt vorhandene Vorlagen und entfernt
Vorlagen, die im Snapshot fehlen.

Die automatisierten Tests decken Roundtrip, Key-Rotation, Metadatenbindung,
Manipulation, Restore-Payload-Hash und Seriengruppierung ab. Der lokale
Integrationstest prüft zusätzlich den echten JSON-Export/Restore-Vertrag; ein
verschlüsselter Export, Probe-Decrypt, `missing_only`-Restore und identischer
Replay wurden gegen das lokale Convex-Backend erfolgreich ausgeführt.

## Produktionsgrenze

Convex File Storage liegt in derselben Betriebsplattform wie die Datenbank.
Für echte Disaster-Recovery müssen die bereits verschlüsselten Blobs oder ein
verwaltetes Convex-Deployment-Backup zusätzlich in ein getrenntes EU-Konto
repliziert und regelmäßig in ein isoliertes Staging-Deployment eingespielt
werden. Der App-Snapshot enthält Planner-Aufgaben, Erinnerungen,
Wiederholungsserien, Tagesvorlagen und Stundenplan-Verknüpfungen;
Auth-Sitzungen, Passkeys,
Push-Endpunkte und der erneut abrufbare Mock-/Untis-Cache werden aus
Sicherheitsgründen nicht als Benutzer-Restore importiert.
