# Offizielle WebUntis-Integrationsstrategie

Der MVP verwendet ausschließlich `MockUntis`. Ein produktiver Adapter darf erst nach einer offiziellen Untis-Platform-Application und Aktivierung durch die Schule eingesetzt werden.

## Freigegebener Ablauf

1. Platform Application bei Untis beantragen und im Integration-Tenant validieren.
2. Schule aktiviert die Anwendung und stimmt dem Datenaustausch zu.
3. Credentials ausschließlich serverseitig, mandantengetrennt und verschlüsselt speichern.
4. Nutzer über den offiziellen OIDC Authorization Code Flow mit PKCE verknüpfen; niemals das WebUntis-Passwort abfragen.
5. Timetable API v3 mit minimalen Leserechten verwenden.

## Inkrementeller Abruf

- `GET /WebUntis/api/rest/extern/v3/timetable`
- `GET /WebUntis/api/rest/extern/v3/timetable/deleted-periods`
- beide Aufrufe erhalten exakt denselben `dateLastModifiedAfter`-Cursor
- Cursor erst nach zwei erfolgreichen Antworten und atomarer Verarbeitung vorziehen
- gelöschte Perioden als Tombstone samt letztem Snapshot erhalten
- Raum-/Lehrer-/Zeitänderungen durch Ressourcenstatus und Vorversionsvergleich klassifizieren
- lokaler Schulzeitraum ist `Europe/Berlin`; Änderungs-Cursor wird in UTC geführt

Bis Untis die exakte High-Water-Mark-Semantik für den konkreten Integration-Tenant bestätigt, ist ein kleines Überlappungsfenster plus idempotente Upserts die konservative Strategie.

## Implementierter Adaptervertrag und Worker

- `convex/untisAdapter.ts` definiert den normalisierten Batch-Vertrag; Schema
  und öffentliche Statusvalidatoren akzeptieren sowohl `mock_untis` als auch
  `untis_platform_v3`, ohne UI- oder Planner-Verträge umzubauen.
- Der Vertrag besitzt einen Convex-Runtime-Validator und zusätzliche
  Domänenprüfungen für Größenlimits, Zeitfelder, Duplikate und
  quellenqualifizierte externe IDs (`mock:` beziehungsweise
  `untis_platform_v3:`). Provider-Rohdaten erreichen die Persistenz daher nie
  ungeprüft. Ein Batch ist zusätzlich auf 512 KiB UTF-8 begrenzt; die
  Mutationsquittung speichert nur seinen kanonischen SHA-256-Digest. Pro
  atomarem Commit sind höchstens zwei betroffene Kalendertage zulässig,
  einschließlich der serverseitig aufgelösten Deleted-IDs; größere offizielle
  Antworten müssen vor Aktivierung des Live-Adapters dauerhaft gestuft werden.
- Persistierte Perioden tragen ihre Quelle und werden über
  `user/source/dateKey` gelesen. Pro Quelle und Tag gelten 80 aktive Perioden
  sowie ein separates Speicherlimit von 240 Zeilen einschließlich Tombstones.
  Vor jedem Commit prüft eine atomare Kapazitätsplanung den resultierenden
  Bestand. Unter Speicherdruck werden nur bereits zustellungsfreie,
  unverknüpfte alte Tombstones kompakt entfernt; verknüpfte oder noch für Push
  benötigte Löschungen werden nie geopfert.
- `convex/sync.ts` konsumiert den Vertrag in genau einem providerneutralen,
  atomaren `commitNormalizedBatch`-Pfad. Sowohl der Mock als auch der spätere
  offizielle Action-Adapter liefern nur noch einen normalisierten Batch. Der
  ausschließlich interne Einstieg `sync.ingestAdapterBatch` übernimmt
  Cursor-CAS, begrenzte Upserts, Deleted-ID-Tombstones, Vollabgleich,
  Benachrichtigungs-Deduplizierung, SyncRun, Mutation-Receipt und Audit.
- Ein Batch mit Teilfehler schreibt keine Perioden oder Tombstones und zieht
  den Cursor nicht vor. Ein zwischen Abruf und Commit bereits vorgezogener
  Cursor verwirft den gesamten veralteten Batch; der Action-Worker muss ihn mit
  dem neuen Cursor erneut abrufen.
- `convex/crons.ts` startet alle 15 Minuten einen serverseitigen, idempotenten Mock-Lauf. Der Zeit-Bucket ist Teil der Request-ID; ein erneut zugestellter Cron erzeugt daher keinen doppelten Lauf.
- Ein täglicher Vollabgleich prüft den Vortag und die folgenden 14 Tage und
  wandelt im Quellsnapshot fehlende Perioden nachvollziehbar in gelöschte
  Perioden um. Er ist cursorlos und verändert die High-Water-Mark des
  inkrementellen Abrufs nicht. Jeder Tag besitzt einen eigenen Retry-Status;
  erst wenn alle 16 Tage abgeschlossen sind, schreibt der Elternlauf den
  sichtbaren Gesamtstatus. Ein 30-Minuten-Watchdog schließt seit mehr als zwei
  Stunden hängende Teiljobs über den Fehlerpfad ab. Batch, Tagesjob, Watchdog
  und gelöschte IDs sind an dieselbe Quelle und denselben Vollabgleichstag
  gebunden.
- `convex/sync.ts` zieht den Cursor ausschließlich vor, wenn Timetable **und** Deleted-Periods erfolgreich waren. Statusabfragen und der Planner bevorzugen eine konfigurierte `untis_platform_v3`-Verbindung und fallen andernfalls auf `mock_untis` zurück; die UI-Schnittstelle bleibt gleich.
- Teil- und Transportfehler werden exponentiell mit begrenzter Anzahl
  wiederholt. Nach Ausschöpfung schreibt der Worker einen sanitisierten Fehler
  in Sync-Cursor, Laufprotokoll und Audit, sodass der Fehlschlag in der App
  sichtbar bleibt.
- Relevante Änderungen erzeugen genau ein `notificationDeliveries`-Ereignis
  pro fachlichem Fingerprint aus Fach, Datum, Art, Zeit, Raum und Lehrkraft.
  Reine Status-Textkorrekturen erzeugen keine Push-Nachricht; eine wartende
  ältere Version wird vor dem Versand gegen die aktuelle Periode verworfen.
  Ein getrenntes `observedAt`-Feld verhindert außerdem, dass ein nach einem
  neueren Vollsnapshot eintreffendes älteres Delta den Stundenplan zurückdreht,
  ohne dabei die fachliche Push-Version für unveränderte Perioden anzutasten.
  Zusätzlich persistiert `untisDayObservationFences` den letzten
  autoritativen Beobachtungszeitpunkt pro Benutzer, Quelle und Datum. Damit
  bleiben auch in einem Vollsnapshot vollständig fehlende IDs geschützt:
  ein älterer überlappender Vollsnapshot wird atomar als erfolgreicher No-op
  behandelt. Bei Deltas werden nur stale Datumsoperationen vor
  Kapazitätsplanung und Writes ausgefiltert; der erfolgreiche globale Cursor
  darf trotzdem fortschreiten. `fetchedAt` ist dabei die Ordnungszeit, während
  `sourceUpdatedAt` die materielle Push-Version bleibt. Cacheperioden werden
  nach 90 Tagen bereinigt; die kleinen Tages-Fences bleiben dagegen 368 Tage
  erhalten und damit länger als der erlaubte Rückimport von 366 Tagen. Neue
  Ingest-Daten sind zusätzlich auf 366 Tage Vergangenheit und 550 Tage Zukunft
  begrenzt.

Der aktuelle Cron und sein Vollabgleich-Watchdog verarbeiten bewusst nur den lokalen `demo-user`; in einer
Cloud-Umgebung führt er ohne freigeschalteten offiziellen Adapter keine
scheinbare Untis-Abfrage aus. Der produktive Adapter wird als interne
Convex-Action pro aktivierter Untis-Verbindung geplant, lädt die offiziellen
Credentials ausschließlich serverseitig und ruft anschließend nur
`sync.ingestAdapterBatch` auf. Netzwerkabruf, verschlüsselte Credential-Ablage
und Tenant-Freigabe bleiben bis zur offiziellen Untis-Aktivierung bewusst ein
externer Produktions-Gate; es gibt weiterhin keine eingebauten Zugangsdaten
oder inoffizielle WebUntis-Abfrage.

## Primärquellen

- https://developer.untis.com/getting-started/get-platform-application/
- https://developer.untis.com/core-concepts/authentication-model/
- https://developer.untis.com/core-concepts/authorization-model/
- https://developer.untis.com/api-reference/webuntis-apis/timetable-data/
- https://developer.untis.com/openapi/openapi-extern-timetable-api_v3.yaml
