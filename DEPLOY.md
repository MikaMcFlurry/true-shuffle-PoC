# DEPLOY.md — true-shuffle online stellen

Ziel: eine feste HTTPS-Adresse, die du deinem Bruder und deinem Kumpel schicken
kannst, und die als Redirect-URI bei Spotify funktioniert.

---

## Warum Fly.io und nicht Vercel

Das ist keine Geschmacksfrage, sondern folgt aus zwei Eigenschaften dieser App:

**1. Der Watcher ist ein Dauerläufer.** `app/watcher.py` fragt alle paar
Sekunden nach, ob der Titel zu Ende ist, und rückt den Trennstreifen weiter.
Genau das macht die Zusage *„Tab zu, der Lauf läuft weiter"* bei Spotify wahr.
Vercel führt Funktionen nur pro Request aus und beendet sie danach — der
Watcher würde dort gar nicht existieren.

**2. Die Karten-Sperre lebt im Prozess.** In `app/runs.py`:

```python
_advance_locks: Dict[int, asyncio.Lock] = {}
```

Ihr eigener Kommentar nennt den Fehler, den sie verhindert, *„the single
nastiest bug class in this design"*: der Browser meldet „Titel zu Ende" und der
Watcher merkt es im selben Moment — und ein Song verbraucht zwei Karten. Diese
Sperre wirkt **nur innerhalb eines Prozesses**. Auf einer Plattform, die
mehrere Instanzen parallel startet, schützt sie nichts mehr.

Deshalb: **ein Prozess, eine Maschine.** Das steht so in `fly.toml` und ist
dort auch als Korrektheitsanforderung kommentiert, nicht als Sparmaßnahme.

Auf Fly.io läuft die App **ohne eine einzige Codeänderung**. Ein Vercel-Umbau
wären ~1.000 Zeilen an der heikelsten Stelle des Projekts (SQLite → Postgres,
Watcher → Cron, asyncio-Sperre → Datenbank-Sperre) — inklusive der Regel, auf
der das ganze Produkt steht.

> Für die **Landing-Page** (`true-shuffle-site`, reines HTML) ist Vercel dagegen
> ideal. Nur der MVP selbst gehört auf einen echten Prozess.

---

## Was es kostet

Geprüft auf fly.io/docs/about/pricing, Juli 2026:

| Posten | Preis |
|---|---|
| `shared-cpu-1x`, 512 MB, Europa | **3,32 $/Monat** |
| Volume, 1 GB | **0,15 $/Monat** |
| **Summe** | **≈ 3,50 $/Monat** (~3,20 €) |

**Kein Free Tier mehr für neue Konten**, aber auch **keine Mindestgebühr** —
abgerechnet wird anteilig nach Laufzeit. Wenn der Test nach einer Woche vorbei
ist und du die App löschst, zahlst du ungefähr einen Euro.

Kreditkarte ist bei der Registrierung nötig.

---

## Was hiervon geprüft ist

Ehrlichkeitshalber, weil der Unterschied zählt:

| | |
|---|---|
| ✅ **Geprüft** | Der Startbefehl aus dem `Dockerfile` — mit derselben Umgebung, die Fly setzt (nur Secrets, `DB_PATH` auf dem Volume-Pfad, `BASE_URL` auf `https://…`). Health-Check grün, Datenbank auf dem Volume angelegt, Zugangsseite da, keine Fehler im Log. |
| ✅ **Geprüft** | `fly.toml` ist gültiges TOML mit den Werten, die dort stehen sollen. |
| ✅ **Geprüft** | Die App baut **keine** URL aus dem Request. Die Redirect-URI kommt fest aus `BASE_URL`, also gibt es hinter Flys TLS-Proxy kein `http://`-Problem — der klassische Fehler an dieser Stelle. |
| ⚠️ **Nicht geprüft** | Der eigentliche `docker build`. In der Umgebung, in der das entstanden ist, läuft kein Docker-Daemon. Das Image ist Standard (`python:3.11-slim`, `pip install -r requirements.txt`), aber der erste `fly deploy` ist der erste echte Build. |
| ⚠️ **Nicht geprüft** | Fly selbst. Kein Konto, kein `flyctl` hier. Die Befehle unten folgen Flys Dokumentation, nicht einem Durchlauf. |

Wenn der erste `fly deploy` an etwas scheitert: `fly logs`, und schick mir die
Ausgabe.

---

## Schritt 1 — Fly-CLI installieren und anmelden

```bash
# macOS / Linux
curl -L https://fly.io/install.sh | sh

# Windows (PowerShell)
pwsh -Command "iwr https://fly.io/install.sh -useb | iex"
```

```bash
fly auth signup     # oder: fly auth login
```

## Schritt 2 — Namen festlegen

Der App-Name bestimmt die URL. `true-shuffle-mvp` ist vermutlich vergeben —
nimm etwas Eigenes, z. B. `true-shuffle-mika`.

**In `fly.toml` an zwei Stellen ändern, und die müssen zusammenpassen:**

```toml
app = "true-shuffle-mika"

[env]
  BASE_URL = "https://true-shuffle-mika.fly.dev"
```

> `BASE_URL` baut die Redirect-URI, die an Spotify geschickt wird. Steht dort
> etwas anderes als im Spotify-Dashboard, bricht der Login mit
> *INVALID_CLIENT: Invalid redirect URI* ab. Das ist der häufigste Fehler
> überhaupt.

## Schritt 3 — App und Volume anlegen

```bash
fly launch --no-deploy --copy-config --name true-shuffle-mika --region fra
fly volumes create true_shuffle_data --region fra --size 1
```

`--no-deploy` ist wichtig: erst müssen die Geheimnisse gesetzt sein.

Das Volume ist die Festplatte. **Ohne sie wäre nach jedem Deploy alles weg** —
verbundene Konten, Läufe, Positionen: die Container-Festplatte wird bei jedem
Deploy neu gebaut.

## Schritt 4 — Geheimnisse setzen

Diese Werte gehören **nicht** in `fly.toml` (die Datei liegt im Git):

```bash
fly secrets set \
  SECRET_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')" \
  SPOTIFY_CLIENT_ID="deine_client_id" \
  ACCESS_CODE="ein-code-den-du-verschickst"
```

| Wert | Wofür |
|---|---|
| `SECRET_KEY` | Signiert Sitzungen **und** verschlüsselt die gespeicherten OAuth-Tokens. Ändern trennt alle Konten — die Tokens sind damit nicht mehr lesbar. |
| `SPOTIFY_CLIENT_ID` | Aus dem Spotify-Dashboard. Kein Secret nötig, die App nutzt PKCE. |
| `ACCESS_CODE` | Der gemeinsame Zugangscode (siehe unten). Weglassen = offen für jeden, der die URL kennt. |

Optional, falls die Tester auch ohne Spotify etwas sehen sollen:

```bash
fly secrets set ENABLE_DEMO_PROVIDER=true
```

## Schritt 5 — Deployen

```bash
fly deploy
fly open
```

Erwartet: die Zugangsseite **Geschlossene Beta**.

---

## Schritt 6 — Spotify auf die neue URL umstellen

Im [Spotify-Dashboard](https://developer.spotify.com/dashboard) → deine App →
**Settings** → **Redirect URIs** die neue Adresse **hinzufügen**:

```
https://true-shuffle-mika.fly.dev/auth/spotify/callback
```

Die lokale `http://127.0.0.1:8000/auth/spotify/callback` kannst du daneben
stehen lassen — Spotify erlaubt mehrere. Dann funktioniert beides.

> Seit Juli 2026 erlaubt Spotify bis zu **25 Client IDs pro Entwicklerkonto**
> (vorher genau eine). Du kannst also auch eine zweite App nur für die
> Fly-Adresse anlegen — dann gehört zu jeder `BASE_URL` genau eine Client ID.
> Das **Kontingent** teilen sich deine Apps trotzdem: es zählt seit Juli 2026
> pro Entwicklerkonto, nicht pro Client ID.

## Schritt 7 — Bruder und Kumpel freischalten

Das ist der Schritt, den man am leichtesten vergisst, und ohne ihn bekommen
beide ein **403**.

Dashboard → deine App → **Settings** → **User Management** → **Add new user**,
mit Name und der **E-Mail-Adresse ihres Spotify-Kontos** (nicht irgendeiner).

> „Up to 5 authenticated Spotify users can use an app that is in development
> mode." — Spotify, *Quota modes*
>
> Du + Bruder + Kumpel = 3. Passt.
>
> Und weiterhin gilt: **du als App-Besitzer brauchst Premium**, sonst
> funktioniert die App im Entwicklungsmodus für niemanden. Ob deine Tester
> Premium haben, entscheidet nur, ob sie den **Live-Modus** nutzen können —
> Handoff geht auch ohne.
>
> **Sag ihnen dazu:** Ihren Tarif kann die App ihnen nicht anzeigen. Spotify hat
> `product` im Februar 2026 aus `GET /me` entfernt; im Laufzettel steht deshalb
> nur der Kontoname. Wer kein Premium hat, erfährt das erst beim ersten
> **Lauf starten** — und wird dort auf Handoff verwiesen. Das ist kein Fehler
> deines Deployments.

## Schritt 8 — Verschicken

Schick beiden **zwei** Dinge:

1. den Link `https://true-shuffle-mika.fly.dev`
2. den `ACCESS_CODE`

Und einen Satz dazu, was sie testen sollen — sonst klicken sie herum und
melden nichts Brauchbares. Vorschlag:

> „Verbinde Spotify, wähl eine große Playlist, starte den Live-Modus, und dann
> **schließ den Tab**. Öffne ihn später wieder — läuft der Lauf da weiter, wo
> die Musik inzwischen ist? Und kommt irgendein Titel doppelt?"

---

## Der Zugangscode

Das README dieses Projekts sagt: *„It has no password login — a browser session
**is** the identity. Do not expose it to the internet as-is."* Genau das tun
wir hier, also braucht es eine Tür.

Was `ACCESS_CODE` leistet: ein gemeinsamer Code, einmal pro Browser abgefragt,
in der signierten Sitzung gemerkt, in konstanter Zeit verglichen.

Was er **nicht** leistet: er ist kein Benutzersystem. Alle Tester teilen sich
einen Code. Er hält Fremde aus einer Beta heraus — mehr nicht.

> **Auflage (Security-Review SEC-10, 2026-08-01):** Es gibt **kein**
> Rate-Limiting und **kein** Lockout — gemessen ~544 Rateversuche/Sekunde
> gegen `/zugang`. Der Beispielwert oben (`ein-code-den-du-verschickst`) ist
> dafür zu schwach. Verwende einen Code mit **mindestens 24 zufälligen
> Zeichen** (z. B. `python -c "import secrets; print(secrets.token_urlsafe(18))"`).
> Ein Rate-Limiter ist als Restrisiko für eine öffentliche Version notiert
> (`docs/ts-fable-01/SECURITY_PRIVACY_STATUS.md`), nicht für den Beta-Betrieb
> mit einem starken Code.

Die Sitzungen der Tester sind voneinander getrennt: jede Lauf- und
Job-Abfrage ist auf den Besitzer eingegrenzt, ein fremder Lauf ist ein 404
(nicht 403 — das würde bestätigen, dass die ID existiert). Dein Bruder sieht
also deine Läufe nicht, auch wenn ihr denselben Code habt.

---

## Home-Assistant-Anbindung

Ein schmaler Endpunkt, damit Home Assistant per Knopf oder Automation den
**zuletzt gespielten Live-Modus-Lauf** (Spotify) auf einem bestimmten Gerät
fortsetzen kann. Er macht genau das, was man heute im Dashboard klickt — mit
denselben Funktionen und Sperren, ohne eigene Wiedergabelogik:

1. den zuletzt gespielten Lauf dieses Kontos öffnen,
2. „Fortsetzen" (`runs.resume_run`, nur bei gestopptem Lauf — wie der Knopf
   im Dashboard),
3. „Start" im Player auf dem gewünschten Gerät (`runs.start` unter
   `runs.advance_lock`, danach `watcher.ensure` — wie `POST /api/runs/{id}/start`).

Die Lautstärke wird nie angefasst.

### Einschalten

```bash
# Schlüssel erzeugen und direkt als Secret setzen — nicht in die Shell-History tippen
fly secrets set HA_RESUME_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
# Pflicht: die Spotify-Nutzer-ID, für die Home Assistant handeln darf
fly secrets set HA_RESUME_SPOTIFY_USER="<spotify-user-id>"
# optional, Standard 15
# fly secrets set HA_RESUME_BUDGET_SECONDS=15
```

| Variable | Pflicht | Bedeutung |
|---|---|---|
| `HA_RESUME_KEY` | ja | Bearer-Schlüssel; Vergleich in konstanter Zeit |
| `HA_RESUME_SPOTIFY_USER` | ja | Spotify-Nutzer-ID des Kontos; nur dessen Läufe zählen |
| `HA_RESUME_BUDGET_SECONDS` | nein | Gesamtzeitbudget je Aufruf (Standard 15) |

Fehlt einer der beiden Pflichtwerte, antwortet der Endpunkt `503 disabled`.
Die Spotify-ID wird an derselben Konto-Zeile (derselbe Lesezugriff) geprüft,
aus der das Token geladen wird — **vor** einer Token-Erneuerung und vor jedem
Befehl an Spotify. Ist dort inzwischen ein anderes Konto verbunden, kommt
`404 account_not_found`, ohne dass eine Anfrage an Spotify geht.

Der Zugangscode (`ACCESS_CODE`) entfällt **nur** für den exakten rohen Pfad
`/api/integrations/ha/resume` mit `POST`. Andere Methoden, Nachbarpfade,
Schrägstrich am Ende, prozentkodierte oder `..`-Varianten bleiben hinter dem
Code.

**Welcher Lauf?** Ein Spotify-Lauf im Live-Modus (`active`/`paused`/`stopped`,
nicht archiviert), dessen Verlauf das jüngste echte Wiedergabeereignis enthält:
`started` (Startbefehl wurde von Spotify angenommen), `advanced` (gespielte
Karte verbucht) oder `replayed` — nur angewandte Einträge, sortiert nach der
fortlaufenden Ereignis-ID. Ein frisch gemischter, nie gespielter Lauf hat nur
`run_created` und wird **nie** gewählt. Grenze: Das ist der vorhandene
Verlauf, keine neue Spalte — `started` bedeutet „Befehl angenommen", nicht
„Ton bestätigt"; dieselbe Bedeutung wie im Verlauf der App.

**Vorbedingungen — geprüft, bevor irgendetwas geschrieben wird:** Schlüssel
und Kontobindung, Laufauswahl — **hier**, vor jedem Netzwerkaufruf, werden
Status, Cursor, Gerät und Archivstatus (`archived_at`) des Laufs in **einer** SQL-Abfrage festgehalten —, Token-Refresh,
Geräteliste; dann unter der Lauf-Sperre (`runs.advance_lock`) der Lauf frisch
gelesen und mit dem festgehaltenen Stand verglichen: Abweichung (ein
Dashboard-„Stopp", „Pause", „Abbrechen", „Weiter" oder Gerätewechsel während
Refresh, Geräteliste oder Sperrwarten) → `409 run_changed`. Danach:

* `run_completed` — keine Karte mehr übrig, oder die letzte Karte ist laut
  gespeicherter Beobachtung schon ausgespielt (dann würde `runs.start` den
  Lauf beenden);
* `run_conflict` — ein anderer Lauf derselben Browser-Identität belegt den
  einen Wiedergabeplatz (`active`);
* Gerät — `device_not_found`, `device_ambiguous`, `device_restricted` oder
  `no_active_device` (siehe „Anfrage").

**Archivieren/Löschen im Dashboard** (`DELETE /api/runs/{id}`) bricht zuerst den
Watcher ab und läuft dann unter derselben Lauf-Sperre wie der HA-Start; ein
archivierter Lauf ergibt `409 run_changed`.

**Bekannte Grenze (parallele Klicks, bewusst nicht behandelt):** Wird ein Lauf
genau zwischen angenommenem HA-Play und dem Start des Watchers archiviert, kann
der Watcher auf dem archivierten Lauf noch einmal Play senden. Im Zweifel den
Lauf in der App pausieren. Weitere Mehrfach-Sitzungs-Randfälle der App sind in
PR #46 gesammelt.

Unmittelbar vor dem ersten Schreiben wird der Lauf noch einmal frisch gelesen
und wieder mit dem bei der Auswahl festgehaltenen Stand verglichen; Abweichung
→ `409 run_changed` („Der Lauf wurde gerade in true-shuffle geändert …").

Scheitert eine davon, bleibt der Lauf **unverändert** (Zeile, Verlauf,
Cursor), und es geht kein Befehl an Spotify außer dem Lesen der Geräteliste
(und ggf. des Wiedergabestands, siehe „Anfrage").

**Nicht behandelt (bewusst):** Seltene Randfälle mit **mehreren Sitzungen**
derselben Person (mehrere Browser-Identitäten mit demselben Spotify-Konto,
die gleichzeitig steuern; Läufe, die noch an ein früher verbundenes Konto
gebunden sind; Sperren über Identitäten hinweg) sind in PR #46 untersucht und
dokumentiert und werden hier **nicht** behandelt. Diese Variante ändert weder
`runs.start` noch Watcher, Migrationen oder Player-Logik; einzige Änderung an
den Sperren: die Browser-Aktionen „Pause", „Abbrechen", „Stopp" und
„Fortsetzen" nehmen jetzt ebenfalls die Lauf-Sperre (siehe unten);
`accounts.open_session` bekommt nur einen optionalen Parameter für die
Kontoprüfung (ohne ihn verhält es sich wie bisher).

### Anfrage

`POST /api/integrations/ha/resume`, Header `Authorization: Bearer <HA_RESUME_KEY>`,
Body (alles optional):

```json
{"device_name": "Wohnzimmer"}
{"spotify_device_id": "abc123…"}
{}
```

`device_name` wird über `GET /me/player/devices` aufgelöst: erst exakt (ohne
Groß/Klein), sonst ein **eindeutiger** Teiltreffer. Ohne Gerät gilt wie im
Player das gespeicherte Gerät des Laufs; ist es gerade nicht in der
Geräteliste, kommt `404 device_not_found` (mit `available_devices`). Ein
gestoppter Lauf hat kein Gerät mehr — dann wird das gerade **aktive**
Spotify-Gerät genommen. Manche Player meldet Spotify mit `id: null`; sie fehlen
in der Geräteliste. Ist dort keins aktiv, wird deshalb der Wiedergabestand
(`GET /me/player`) gelesen: meldet er das Gerät als aktiv
(`is_active: true`) **und** nicht eingeschränkt (`is_restricted: false`), geht
der Play-Befehl **ohne** `device_id` raus und Spotify spielt dort. Sonst kommt
`409 no_active_device`. Ein eingeschränktes Gerät aus der Geräteliste — per
Name/ID gewählt, gespeichert oder aktiv — wird mit `409 device_restricted`
abgelehnt, bevor irgendetwas geschrieben wird. Die Geräteliste wird deshalb bei jedem Aufruf einmal
gelesen.

### Antworten

Erfolg, `200`:

```json
{"ok": true, "status": "playing", "run_id": 12, "run_name": "Alles · 2",
 "playlist_name": "Alles", "cursor": 41, "total": 812,
 "track": {"id": "…", "name": "…", "artist": "…"},
 "device": {"id": "…", "name": "Wohnzimmer"}}
```

Fehler immer `{"ok": false, "error": "<code>", "message": "<fester deutscher Satz>"}`
— nie Spotify-Rohtext:

| HTTP | `error` | Bedeutung |
|---|---|---|
| 503 | `disabled` | `HA_RESUME_KEY` oder `HA_RESUME_SPOTIFY_USER` nicht gesetzt |
| 401 | `unauthorized` | Schlüssel fehlt/falsch |
| 400 | `bad_request` | Body kein JSON-Objekt / Feld kein Text |
| 404 | `account_not_found` | das eingestellte Spotify-Konto ist nicht (mehr) verbunden |
| 404 | `no_run` | kein fortsetzbarer, schon einmal gespielter Live-Modus-Lauf |
| 404 | `device_not_found` | Gerät nicht sichtbar; zusätzlich `available_devices` (nur nach erfolgreicher Anmeldung) |
| 409 | `device_ambiguous` | Name passt auf mehrere Geräte; `available_devices` |
| 409 | `run_conflict` | die bestehende Logik lehnt ab (anderer Lauf aktiv, Lauf beendet) |
| 409 | `run_completed` | die letzte Karte war schon gespielt — neu mischen |
| 409 | `run_changed` | der Lauf wurde während der Prüfung in der App geändert — nichts gestartet |
| 409 | `spotify_reauth_required` | Spotify-Anmeldung ungültig/abgelaufen; beim Erneuern OAuth-Feld `error` = `invalid_grant` → in der App neu verbinden |
| 503 | `spotify_app_config_error` | beim Erneuern OAuth-Feld `error` = `invalid_client`/`unauthorized_client` → App-Zugangsdaten (Client-ID/Redirect) bei Spotify prüfen |
| 409 | `no_active_device` | kein Gerät angegeben und keins aktiv |
| 402 | `spotify_premium_required` | kein Premium |
| 429 | `spotify_rate_limited` | Spotify bremst / Kontingent erschöpft |
| 503 | `spotify_busy` | Zeitbudget überschritten |
| 502 | `spotify_error` | sonstiger Spotify-Fehler |

Scheitert der Aufruf **nachdem** die Zustandsänderung begonnen hat (siehe
unten), enthält die Fehlerantwort zusätzlich:

```json
{"maybe_sent": true,
 "run_state": {"status": "active", "device_id": "…", "cursor": 41},
 "hint": "Der Lauf steht jetzt auf aktiv. In der App pausieren oder erneut starten."}
```

**Zeitbudget:** Token-Erneuerung, Geräteliste, Warten auf die Lauf-Sperre und
der Start teilen sich `HA_RESUME_BUDGET_SECONDS` (Standard 15 s). Das Anwerfen
des Watchers wartet höchstens bis zum Ende des Budgets und läuft danach im
Hintergrund weiter.

**Fehlgeschlagener Start — keine Rücknahme:** Sind alle Vorbedingungen
erfüllt, führt der Endpunkt unter derselben Lauf-Sperre „Fortsetzen"
(`runs.resume_run`, nur bei gestoppten Läufen) und „Start" (`runs.start`) aus.
Scheitert es ab hier (Spotify lehnt den Play-Befehl ab, Zeitüberschreitung,
Netzfehler), wird **nichts zurückgesetzt** und kein `GET /me/player`-Abgleich
gemacht. Das ist bewusst dasselbe Verhalten wie bei den Klicks im Dashboard auf
`main`: Ein Fehlschlag kann den Lauf `active` (mit dem neuen Gerät) stehen
lassen, obwohl keine Musik läuft — der Watcher wird dann nicht angeworfen. Die
Antwort sagt das ehrlich: `run_state` (Status, Gerät, Cursor nach dem Versuch)
und der feste `hint` „Der Lauf steht jetzt auf <Status>. In der App pausieren
oder erneut starten." Eine schon verbuchte, gehörte Karte bleibt verbucht.

`maybe_sent` ist nur ein Hinweis: `true`, sobald der Play-Request auf der
Leitung zu schreiben begonnen wurde (httpcore-Ereignis
`send_request_headers`), sonst `false` — ein Fehlschlag beim
TCP-/TLS-Verbindungsaufbau, ein Connect-Timeout oder das `CONNECT` eines
HTTPS-Proxys zählt **nicht** als gesendet — nur der `PUT /me/player/play`
selbst. `true` heißt nicht, dass Spotify den Befehl angenommen hat.

„Pause", „Abbrechen", „Stopp" und „Fortsetzen" im Browser nehmen dieselbe
Lauf-Sperre wie „Start", „Weiter", Gerätewechsel und der Watcher und lesen den
Lauf darunter frisch. Klick während eines HA-Versuchs: er wartet (höchstens
Budget + 2 s des HA-Versuchs) und gewinnt danach — die Pause ist der letzte
Befehl an das Gerät. Klick vorher: der HA-Aufruf wartet und sieht danach den
neuen Status (`run_changed`, nichts gestartet). „Pause", „Abbrechen" und
„Stopp" brechen den Watcher **vor** dem Warten auf die Sperre ab; „Fortsetzen"
auf einem schon aktiven Lauf antwortet ohne Sperre — kein Knopf wartet auf
einen Watcher-Schritt, der in Spotify-Wiederholungen hängt. Ohne laufenden
HA-Aufruf ist die Sperre frei, die Klicks verhalten sich wie bisher.

Das Lesen von `run_state` nach einem Fehlschlag darf bis zu 2 s über das
Budget hinaus dauern. Der `timeout` des `rest_command` muss **größer** sein als
Budget + 2 s + 3 s Titelauskunft: `25` s.

### Beispiel `rest_command` (Home Assistant)

Optionen laut <https://www.home-assistant.io/integrations/rest_command/>
(`url`, `method`, `headers`, `content_type`, `payload`, `timeout`).

```yaml
# configuration.yaml — der Schlüssel gehört in secrets.yaml:
#   true_shuffle_auth: "Bearer <HA_RESUME_KEY>"
rest_command:
  true_shuffle_fortsetzen:
    url: "https://<app>.fly.dev/api/integrations/ha/resume"
    method: POST
    headers:
      Authorization: !secret true_shuffle_auth
    content_type: "application/json"
    payload: '{"device_name": "Wohnzimmer"}'
    timeout: 25   # > HA_RESUME_BUDGET_SECONDS (15)
```

Im Skript kann die Antwort ausgewertet werden (`response_variable: ts`, dann
`ts.status`, `ts.content.error`, `ts.content.message` für eine Push-Meldung).

---

## Betrieb

```bash
fly logs                 # Live-Logs, hier steht auch was der Watcher tut
fly status               # läuft die Maschine?
fly deploy               # neue Version ausrollen
fly ssh console          # auf die Maschine
fly secrets list         # Namen der gesetzten Werte (nicht die Werte)
```

**Datenbank sichern** (vor größeren Änderungen):

```bash
fly ssh console -C "cat /data/true_shuffle.db" > backup.db
```

**Test beendet, Kosten stoppen:**

```bash
fly apps destroy true-shuffle-mika
```

Das löscht Volume und Daten mit. Vorher exportieren, falls ein Lauf erhalten
bleiben soll — `/runs` → **Exportieren**.

---

## Wenn etwas nicht geht

| Symptom | Ursache |
|---|---|
| `INVALID_CLIENT: Invalid redirect URI` | `BASE_URL` in `fly.toml` und die URI im Spotify-Dashboard stimmen nicht zeichengenau überein. Auf `https://` und den fehlenden Schrägstrich am Ende achten. |
| Tester bekommt **403** beim Verbinden | Nicht im *User Management* freigeschaltet — oder du als Besitzer hast kein Premium. |
| Im Laufzettel steht kein **Markt** und kein **Tarif** | Richtig so. Spotify hat `country` und `product` im Februar 2026 aus `GET /me` entfernt; die App schreibt dort jetzt „gibt Spotify nicht mehr heraus". Nichts zu reparieren. |
| Tester meldet „meine Playlists haben alle 0 Titel" | Alter Stand. Seit Februar 2026 heißt das Feld `items` statt `tracks`; ein Deployment, das noch `tracks` liest, zählt überall null. `fly deploy` mit dem aktuellen Stand. |
| Tester kann eine Playlist nicht mischen, **Fach anlegen** bleibt grau | Sie gehört ihm nicht. Seit Februar 2026 gibt Spotify nur noch Inhalte eigener oder mitbearbeiteter Playlists heraus — gefolgte und redaktionelle bleiben leer. In Spotify kopieren, dann geht es. |
| Spotify antwortet **429** mit `"reason":"QUOTA_EXCEEDED"` | Das Kontingent des Entwicklungsmodus ist aufgebraucht. Es zählt seit Juli 2026 pro **Entwicklerkonto**, nicht pro Client ID — andere Apps von dir zählen mit. Warten; die App versucht es bei dieser Antwort bewusst nicht erneut. |
| Nach `fly deploy` sind alle Konten weg | Volume nicht gemountet. `fly volumes list` prüfen; `[mounts]` in `fly.toml` muss auf `/data` zeigen und `DB_PATH` dorthin. |
| Der Lauf rückt nicht weiter, wenn der Tab zu ist | `auto_stop_machines` steht auf `true` oder es laufen mehrere Maschinen. `fly status` prüfen; es darf **genau eine** sein. |
| „Zugangscode nötig" bei jedem Klick | Der Browser blockt Cookies von Drittanbietern oder es ist ein privates Fenster mit strikten Einstellungen. |
| App startet nicht | `fly logs` — meist fehlt ein Secret. `SECRET_KEY` ist Pflicht. |

---

## Was das hier **nicht** ist

Ein Produktionsbetrieb. Es fehlen: echte Benutzerkonten, Rate-Limiting,
Backups, Monitoring, DSGVO-Dokumentation für die Tokens, und eine
Löschfunktion für Nutzerdaten. Für drei Leute und zwei Wochen ist das in
Ordnung. Für die Warteliste auf der Landing-Page ist es das nicht.

Und wie überall gilt: dass Spotify hier läuft, ist erst dann eine belegte
Aussage, wenn es jemand mit echten Zugangsdaten getan und in `STATUS.md`
eingetragen hat.
