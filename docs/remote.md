# Remote-Betrieb auf Fly.io

Der MCP-Server läuft hier als privater HTTPS-Dienst und ist für genau einen Menschen gebaut. Claude (claude.ai,
Handy, Desktop) verbindet sich als „Custom Connector“ mit `https://<app>.fly.dev/mcp`. Die stdio-Variante
(`src/index.ts`) bleibt unverändert.

## Architektur

```
Claude ──HTTPS──▶ Fly.io (fra, 1 Maschine, 256 MB) ──HTTPS + Login-Token──▶ ChurchTools
                    /authorize /token  eigener OAuth-2.1-Server, Login über GitHub
                    /mcp               Streamable HTTP, zustandslos, nur mit Access-Token
                    /healthz           ohne Daten
```

- **Wer darf rein?** Nur GitHub-Konten aus `ALLOWED_GITHUB_IDS` (numerische ID, nicht der Name). Der Login läuft
  über eine GitHub-OAuth-App; das GitHub-Token wird nach dem Lesen der ID verworfen.
- **Keine Client-Registrierung.** Es gibt genau einen Client (`OAUTH_CLIENT_ID`/`OAUTH_CLIENT_SECRET`) und standardmäßig zwei
  erlaubte Rücksprung-Adressen (`https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback`).
  Optional lassen `OAUTH_CHATGPT_REDIRECT_URI` und `OAUTH_EXTRA_REDIRECT_URI` je genau eine explizit
  konfigurierte HTTPS-Adresse zu. `OAUTH_ENABLE_GROK_REDIRECTS=true` aktiviert zusätzlich genau die drei
  veröffentlichten HTTPS-Callbacks für Grok Bot / Cursor (Standard `false`).
  PKCE (S256) ist Pflicht, der `resource`-Parameter muss `${PUBLIC_URL}/mcp` sein.
- **Tokens.** JWT HS256 mit `JWT_SECRET`, Zielgruppe `${PUBLIC_URL}/mcp`. Access-Token 10 Minuten, Refresh-Token
  30 Tage mit Rotation. Bei jedem Refresh werden Allowlist und `TOKEN_EPOCH` neu geprüft. Auth-Codes gelten 60
  Sekunden und einmal.
- **ChurchTools.** Ein persönlicher Login-Token (`CT_LOGIN_TOKEN`) mit den Rechten des Kontos. Er liegt nur als
  Fly-Secret vor und geht nur an `CT_URL`.
- **Standard ist lesen.** `CT_READONLY=true`: Schreib-Tools, `ct_execute_plan` und `ct_login` gibt es nicht.
  `ct_api_request` (mit `ct_search_api`, `ct_get_operation`) ist aus; mit `CT_REMOTE_GENERIC_API=true` liest es nur
  per GET, nur unter `/api`, ohne Host, `..` und Query im Pfad.
- **Audit.** Eine JSON-Zeile je Tool-Aufruf (Zeit, Tool, ok/Fehler) und je Login-Ereignis. Erfolgreiche und
  abgelehnte Logins nennen nur die GitHub-ID. Kein Inhalt, keine Personendaten: `fly logs`.
- **Eine Maschine.** Codes, verbrauchte Refresh-Tokens und das Rate-Limit liegen im Speicher. Nie mehr als eine
  Maschine betreiben. Nach einem Neustart ist der Speicher leer: ein bereits benutzter Refresh-Token wäre bis zum
  Ablauf wieder gültig. Gegen Missbrauch hilft `TOKEN_EPOCH`.

## Secrets

| Name                    | Inhalt                                                                 |
| ----------------------- | ---------------------------------------------------------------------- |
| `CT_URL`                | `https://<kirche>.church.tools`                                        |
| `CT_LOGIN_TOKEN`        | persönlicher Login-Token des ChurchTools-Kontos                        |
| `OAUTH_CLIENT_ID`       | frei gewählt, zufällig                                                 |
| `OAUTH_CLIENT_SECRET`   | zufällig, mindestens 32 Bytes                                          |
| `GITHUB_CLIENT_ID`      | der OAuth-App bei GitHub                                               |
| `GITHUB_CLIENT_SECRET`  | der OAuth-App bei GitHub                                               |
| `ALLOWED_GITHUB_IDS`    | numerische GitHub-ID, mehrere kommagetrennt                            |
| `JWT_SECRET`            | zufällig, mindestens 32 Bytes; ohne ihn startet der Server nicht       |
| `TOKEN_EPOCH`           | optional, ganze Zahl, Standard `1`; erhöhen macht alle Tokens ungültig |
| `CT_READONLY`           | optional, Standard `true`                                              |
| `CT_REMOTE_GENERIC_API` | optional, Standard `false`                                             |

`PUBLIC_URL` und `PORT` stehen in `fly.toml`, denn sie sind nicht geheim. Bei einer eigenen Domain `PUBLIC_URL`
dort ändern.

## Optional: ChatGPT als weiterer MCP-Client

Nur aktivieren, wenn der gewählte ChatGPT-Workspace eigene MCP-Server zulässt und die dafür vorgesehenen
ChurchTools-Daten dort verarbeitet werden dürfen. Zuerst eine getrennte Testinstanz mit fiktiven Daten verwenden.
`CT_READONLY=true` und `CT_REMOTE_GENERIC_API=false` beibehalten: Nur-Lese-Zugriff verhindert Änderungen,
aber nicht die Weitergabe von Daten an den verbundenen Client.

1. In ChatGPT Web unter **Plugins → + → Benutzerdefinierten MCP-Server hinzufügen** die URL
   `${PUBLIC_URL}/mcp` und OAuth wählen. Für die manuelle Client-Konfiguration `OAUTH_CLIENT_ID` und
   `OAUTH_CLIENT_SECRET` verwenden, nicht die GitHub-Zugangsdaten.
2. Die exakte ChatGPT-Callback-URL als `OAUTH_CHATGPT_REDIRECT_URI` im nicht geheimen `[env]`-Block von
   `fly.toml` hinterlegen. Verwende die von ChatGPT angezeigte URL, keine Wildcards, Parameter oder Platzhalter.
   Den Callback der GitHub OAuth App unverändert lassen.
3. Nach einem bewusst freigegebenen Deploy der Testinstanz die Anmeldung über GitHub prüfen. Die
   Einwilligungsseite muss **ChatGPT** und die exakte Rücksprung-Adresse zeigen.

Ohne die optionalen Einstellungen bleiben nur die bestehenden Claude-Callbacks zulässig.
[ChatGPT OAuth-Dokumentation](https://developers.openai.com/plugins/build/auth#redirect-url)

## Optional: Grok Bot als weiterer MCP-Client

Grok Bot unterstützt Remote HTTPS (Streamable HTTP) und vorkonfigurierte OAuth-Clients mit Client ID und Secret.
Der Server bleibt bei einem statischen vertraulichen Client; keine dynamische Registrierung (DCR), kein CIMD-Client
mit Auth-Methode `none`. Die Freigabe über GitHub, S256-PKCE und der exakte `resource`-Parameter bleiben Pflicht.

1. Zunächst getrennte Testinstanz mit fiktiven Daten und `CT_READONLY=true`, `CT_REMOTE_GENERIC_API=false` betreiben.
2. In Grok Bot unter **Connect apps → Add a custom connector → Remote HTTPS** die URL `${PUBLIC_URL}/mcp` und
   `OAUTH_CLIENT_ID` / `OAUTH_CLIENT_SECRET` eintragen, nicht die GitHub-Zugangsdaten. Secret nicht im Chat posten.
3. `OAUTH_ENABLE_GROK_REDIRECTS = "true"` im `[env]`-Block von `fly.toml` setzen. Damit werden genau diese drei
   publizierten HTTPS-Callbacks gemeinsam aktiviert:
   - `https://www.cursor.com/bot/mcp/oauth/callback`
   - `https://www.cursor.com/agents/mcp/oauth/callback`
   - `https://grok.com/connectors-oauth-exchange-code/`

   Das Client-Metadatendokument nennt weitere Rücksprung-Adressen (z. B. Loopback), die nicht freigeschaltet
   werden. `OAUTH_EXTRA_REDIRECT_URI` bleibt unabhängig für einen ausdrücklich konfigurierten zusätzlichen
   HTTPS-Callback verfügbar. Der GitHub-Callback bleibt unverändert. Ohne den neuen Schalter (oder bei `false`)
   bleiben die bisherigen erlaubten Adressen unverändert.

4. Nach freigegebenem Test-Deploy über **Authenticate** anmelden. Die Einwilligungsseite zeigt „Grok Bot / Cursor“
   und die genaue Rückkehradresse. Erst nach erfolgreicher Testanmeldung und Prüfung der Tool-Liste für echte Daten freigeben.

Falls Grok Bot nur dynamische Registrierung verlangt, die Client-Authentifizierung nicht sendet oder `resource` fehlt,
bleibt die Anmeldung gesperrt. Dann die tatsächliche OAuth-Fehlermeldung und Callback-Adresse prüfen (keine Secrets,
Codes oder Tokens teilen), statt die Schutzmechanismen zu deaktivieren. Read-only schützt nicht vor Datenweitergabe.
Die Änderung ist opt-in und wurde mit Mock-GitHub getestet; keine echte Grok-Bot-Anmeldung wurde durchgeführt.

Quellen: [Grok Bot MCP-Support](https://docs.grok.com/grok-bot/mcp),
[Connector-Einrichtung](https://docs.grok.com/grok-bot/computer-and-apps),
[Client-Metadaten](https://cursor.com/oauth/mcp-client.json).

## Einrichten

1. **Login-Token holen.** Am besten für ein eigenes ChurchTools-Konto mit knappen Rechten. Der Token steht hinter
   `GET /persons/{personId}/logintoken` deiner Instanz (der Server blockiert das Tool dafür absichtlich; im
   eingeloggten Browser aufrufen). Ob der Token bei einem Konto mit 2FA gilt, ist nicht live geprüft: zuerst
   testen ([churchtools-api.md](churchtools-api.md)).
2. **GitHub-OAuth-App anlegen.** GitHub → Settings → Developer settings → OAuth Apps → New OAuth App.
   Homepage: `${PUBLIC_URL}`. Authorization callback URL: `${PUBLIC_URL}/oauth/github/callback`. Danach ein Client
   Secret erzeugen. Keine Scopes nötig. Deine numerische ID zeigt `https://api.github.com/users/<login>` im Feld `id`.
3. **Zufallswerte** (zweimal, einmal je Secret): `openssl rand -base64 48`.
4. **App anlegen und Secrets setzen.** Den Block per Stdin einlesen, so landen die Werte nicht in der Shell-History:

   ```bash
   cp fly.toml.example fly.toml   # app und PUBLIC_URL eintragen
   fly apps create <app>
   fly secrets import --stage <<'EOF'
   CT_URL=https://<kirche>.church.tools
   CT_LOGIN_TOKEN=<token>
   OAUTH_CLIENT_ID=<zufall>
   OAUTH_CLIENT_SECRET=<zufall>
   GITHUB_CLIENT_ID=<github>
   GITHUB_CLIENT_SECRET=<github>
   ALLOWED_GITHUB_IDS=<numerische-id>
   JWT_SECRET=<zufall>
   EOF
   ```

5. **Ausrollen, genau eine Maschine.** Die Basis-Images sind im `Dockerfile` per Digest festgeschrieben; Dependabot
   schlägt neue Digests vor.

   ```bash
   fly deploy --ha=false
   fly scale count 1
   curl https://<app>.fly.dev/healthz   # ok
   ```

6. **Connector in Claude eintragen.** claude.ai → Einstellungen → Konnektoren → Benutzerdefinierten Konnektor
   hinzufügen. URL: `${PUBLIC_URL}/mcp`. Unter „Erweiterte Einstellungen“ `OAUTH_CLIENT_ID` und
   `OAUTH_CLIENT_SECRET` eintragen. „Verbinden“: die Freigabe-Seite des Servers erscheint, dann der GitHub-Login.
   Nur das Konto aus `ALLOWED_GITHUB_IDS` kommt durch.

Schreiben freischalten (nur wenn nötig): `fly secrets set CT_READONLY=false`. Jede Änderung braucht danach wie lokal
das Ja zur Vorschau und `ct_execute_plan`.

## Kill-Switch

Von schnell nach gründlich; jeder Schritt allein genügt, um Claude auszusperren:

1. `fly secrets set TOKEN_EPOCH=<alt+1>`: alle Access- und Refresh-Tokens sind sofort ungültig, der Connector muss
   neu verbinden.
2. `fly secrets set JWT_SECRET=<neu>`: alle Tokens unlesbar, ebenfalls ein neuer Login.
3. **ChurchTools-Token widerrufen** (Token neu erzeugen oder Konto sperren): der Server sieht dann nur noch 401
   von ChurchTools. Die API-Operationen dafür mit `ct_get_operation` unter `/persons/{personId}/logintoken` nachschlagen.
4. GitHub-ID aus `ALLOWED_GITHUB_IDS` nehmen, die OAuth-App bei GitHub löschen oder `fly scale count 0`.

## Rotation

| Was                    | Wie                                                                               |
| ---------------------- | --------------------------------------------------------------------------------- |
| `JWT_SECRET`           | neuen Wert setzen; der Connector verbindet danach neu                             |
| `OAUTH_CLIENT_SECRET`  | neu setzen und dasselbe in den erweiterten Einstellungen des Konnektors eintragen |
| `GITHUB_CLIENT_SECRET` | bei GitHub neues Secret erzeugen, setzen, dann das alte bei GitHub löschen        |
| `CT_LOGIN_TOKEN`       | in ChurchTools neuen Token erzeugen, setzen; der alte ist damit ungültig          |

Alle Werte ein bis zweimal im Jahr drehen, und sofort bei Verdacht. `fly secrets set` startet die Maschine neu.
