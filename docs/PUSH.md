# Web-Push konfigurieren

Ohne VAPID-Konfiguration bleibt TagesPilot bewusst im sicheren Mock-Modus:
Der Client legt kein Browser-Abo an und der Worker versendet nichts.

## Schlüssel und Variablen

Ein VAPID-Schlüsselpaar wird einmal pro Deployment erzeugt. Der öffentliche
Schlüssel darf im Browser-Build stehen; der private Schlüssel gehört
ausschließlich in die Convex-Umgebung und niemals in Git, `.env.local`, Logs
oder Screenshots.

```powershell
pnpm exec web-push generate-vapid-keys --json
```

Danach werden serverseitig gesetzt:

```powershell
pnpm exec convex env set VAPID_SUBJECT "mailto:admin@example.org"
pnpm exec convex env set VAPID_PUBLIC_KEY "<publicKey>"
pnpm exec convex env set VAPID_PRIVATE_KEY "<privateKey>"
```

Für den Next.js-Build wird derselbe öffentliche Schlüssel als
`NEXT_PUBLIC_VAPID_PUBLIC_KEY` in `.env.local` oder in der Hosting-Umgebung
gesetzt; `.env.example` zeigt nur den nicht geheimen Platzhalter. Nach einer
Änderung muss der Web-Build neu gestartet beziehungsweise neu gebaut werden.

## Verhalten

- Der Benutzer aktiviert Push ausdrücklich pro Gerät und wählt eine der drei
  Datenschutzstufen sowie optionale Ruhezeiten.
- Für Konten mit fälliger Arbeit existiert jeweils nur eine indexierte
  Arbeitszeile. Nach jeder Bedienung rückt ihr Fairness-Zeitpunkt nach hinten;
  Round-Robin-Auswahl verhindert dadurch, dass ein stark aktives Konto andere
  Konten dauerhaft verdrängt. Eine einmalige, durable Migration erfasst ältere
  Queue-Daten. Pro Minutenlauf werden höchstens zehn Zustellungsdatensätze
  geleast.
- Zustellungen sind lease-basiert und idempotent. Temporäre Fehler werden
  begrenzt wiederholt; HTTP 404/410 entfernt nur das betroffene Abo. Ein
  Zustellungsdatensatz, der nach 48 Stunden noch `pending` ist, wird als
  fehlgeschlagen abgeschlossen.
- Unmittelbar vor jedem externen Request werden Lease, Konto, aktuelle Aufgabe
  oder Untis-Version sowie Endpoint und Schlüsselgeneration erneut geprüft.
  Abmeldung, Kontolöschung, Terminänderung und Abo-Rotation können daher keine
  bereits veraltete Queue-Kopie als erfolgreich quittieren.
- Payloads werden abhängig von der Datenschutzstufe reduziert. Endpunkte und
  Schlüssel werden weder in Anwendungslogs noch in Backups exportiert.
- Für Android ist der vorhandene Web-Push-Endpunkt nicht ausreichend; FCM und
  App-Origin erfordern eine separate Integration.
- Unter Windows liefern die installierte PWA und ihr Service Worker
  Systembenachrichtigungen; auch das App-Badge gehört zum PWA-Pfad. Der native
  WinUI-Client besitzt noch keinen unabhängigen Push-/AppNotification-Transport
  und darf bis zu dessen produktiver Implementierung nicht so ausgewiesen
  werden.

Gesendete und fehlgeschlagene Zustellungen sowie einzelne Transportversuche
werden nach 35 Tagen bereinigt. Die vollständige Betriebsdaten-Retention steht
in `SECURITY.md`.

Das aktuelle globale Versandbudget von zehn Zustellungen pro Minute ist für
Demo und begrenzte Pilotgruppen ausgelegt. Vor öffentlichem Rollout müssen
Lasttest, Monitoring und eine passend geschichtete Senderkapazität für die
erwartete Kontenzahl festgelegt werden.
