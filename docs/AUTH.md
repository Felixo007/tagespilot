# Passkey-Authentifizierung

TagesPilot verwendet `@convex-dev/auth` 0.0.94 für Sitzungen, JWTs und
Refresh-Tokens. WebAuthn wird mit den dazu kompatibel gepinnten
SimpleWebAuthn-Paketen 9.0.x umgesetzt. Die Passkey-Verifikation läuft in einer
Node-Action; Datenbankzugriffe und die einmalige Challenge-Verwendung bleiben
in indizierten Convex-Queries und -Mutations.

## Laufzeitmodi

- Ein lokales Convex-Backend mit einer `http://localhost`, `127.0.0.1` oder
  `::1`-Site-URL darf ohne Token ausschließlich auf `demo-user` zugreifen. So
  bleiben PWA, Android- und Windows-Demo-Clients startbar.
- Auf jeder anderen Deployment-URL ist `ctx.auth` verpflichtend. Das
  mitgesendete `userKey` wählt dort keinen Benutzer aus; die Besitzgrenze wird
  aus der von Convex Auth signierten User-ID abgeleitet.
- Die Weboberfläche überspringt den Route Guard nur bei einer lokalen
  Loopback-Convex-URL. Cloud-Deployments zeigen die Passkey-Anmeldung.

## Deployment-Konfiguration

Diese Werte sind pro Convex-Deployment zu setzen und werden nicht von Dev nach
Production übernommen:

- `JWT_PRIVATE_KEY`
- `JWKS`
- `SITE_URL`, exakt die öffentliche HTTPS-Origin der Web-App
- optional `PASSKEY_RP_ID`, ohne Scheme oder Port; standardmäßig der Host von
  `SITE_URL`

Für eine lokale Test-Deployment:

```powershell
pnpm exec auth --skip-git-check --web-server-url http://localhost:3000
```

Für Production denselben Auth-Setup-Befehl mit der Production-Auswahl des
Convex-CLI ausführen. Niemals Schlüssel aus Dev kopieren oder in `.env.local`
beziehungsweise Git ablegen.

## Ablauf

1. `passkeys.beginRegistration` oder `passkeys.beginAuthentication` erzeugt
   eine fünf Minuten gültige Challenge.
2. Der Browser führt die WebAuthn-Zeremonie mit zwingender
   Benutzerverifikation aus.
3. `auth:signIn` ruft die Node-isolierte kryptografische Prüfung auf.
4. Challenge und Signaturzähler werden einmalig und transaktional verbraucht.
5. Erst danach stellt Convex Auth Access- und Refresh-Tokens aus.

Die E-Mail ist in diesem MVP der eindeutige Kontoname. Sie wird durch einen
Passkey nicht als erreichbare Postfachadresse bestätigt; E-Mail-Verifikation
und Kontowiederherstellung sind getrennte, noch zu implementierende Flows.

## Release-Gate für den echten Roundtrip

Ein vollständiger Passkey-Roundtrip benötigt eine Browser-/OS-Geste und einen
realen oder virtuellen WebAuthn-Authenticator. Er kann nicht durch einen reinen
HTTP-Test ersetzt werden. Vor Veröffentlichung müssen auf der finalen
HTTPS-Origin manuell oder per isoliertem Browser-E2E mit virtuellem
Authenticator erfolgreich geprüft werden:

1. Registrierung und sofortige authentifizierte Planner-Query,
2. Abmelden und erneutes Anmelden mit demselben Passkey,
3. Access-Token-Erneuerung über den Refresh-Token,
4. Ablehnung einer wiederverwendeten oder abgelaufenen Challenge,
5. Ablehnung bei falscher Origin beziehungsweise falscher RP-ID,
6. strikte Trennung zweier Konten bei manipuliertem `userKey`,
7. Recovery, Kontolöschung und Verlust des letzten Passkeys.

Zusätzlich braucht die öffentliche Pre-Auth-Route Schutz auf Netzwerkebene.
Die Anwendung begrenzt aktive Challenges global und je E-Mail, Convex-Actions
stellen aber keine belastbare Client-IP für ein IP-basiertes Limit bereit.
