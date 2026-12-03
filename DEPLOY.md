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

Seit der Sol-Prüfung (Runde 2) ist diese Sperre die **Konto-Sperre**
(`app/runs.py`, `advance_lock` / `account_lock`): eine Sperre je stabiler
Spotify-Konto-ID (`runs.provider_account_id`). Jede Aktivierung, jeder
Wiedergabebefehl, jedes Stoppen/Pausieren/Archivieren und jede
zustandsändernde Watcher-Aktion läuft darunter und liest den Lauf darin
frisch. Auch sie ist prozessweit — bei mehr als einer Instanz müsste sie
zu einer Sperrzeile in der Datenbank werden.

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
fortsetzen kann — genau an der gespeicherten Karte, ohne die Lautstärke
anzufassen. Intern passiert dasselbe wie bei „Fortsetzen" im Dashboard plus
„Start" im Player (`runs.resume_run` → `runs.start` → Watcher); danach rückt
der Watcher wie gewohnt weiter.

### Einschalten

```bash
# Schlüssel erzeugen und direkt als Secret setzen — nicht in die Shell-History tippen
KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
fly secrets set HA_RESUME_KEY="$KEY"
# Auf Fly PFLICHT — ohne ihn antwortet der Endpunkt 503 "disabled":
fly secrets set HA_RESUME_SPOTIFY_USER="<spotify-user-id>"
```

Ohne `HA_RESUME_KEY` ist der Endpunkt aus (503 `disabled`), auf Fly
(`FLY_APP_NAME` gesetzt) ebenso ohne `HA_RESUME_SPOTIFY_USER`. Lokal darf
`HA_RESUME_SPOTIFY_USER` leer bleiben, solange genau ein Spotify-Konto
verbunden ist. Die Spotify-ID wird an derselben Datenbankzeile geprüft, aus
der das Token geladen wird — wurde die Verknüpfung inzwischen auf ein anderes
Konto umgehängt, gibt es 404 `account_not_found` statt Wiedergabe.

Der Zugangscode (`ACCESS_CODE`) gilt nur für **genau** `POST
/api/integrations/ha/resume` nicht — dort ersetzt ihn der Schlüssel. Andere
Methoden, Nachbarpfade, Schrägstrich am Ende, kodierte oder normalisierte
Varianten bleiben hinter dem Code. Verglichen wird in konstanter Zeit.

**Welcher Lauf?** Der Spotify-Lauf im Live-Modus mit Status
`active`/`paused`/`stopped`, nicht archiviert, mit dem jüngsten
`last_played_at` — gesetzt nur bei bestätigter Wiedergabe (gelandeter
Start-Befehl, eigene Karte auf dem Gerät beobachtet, verbuchtes Weiterrücken),
nicht beim bloßen Neu-Mischen. Nie gespielte Läufe kommen nur zum Zug, wenn es
keinen gespielten gibt. Abgeschlossene, beendete und Handoff-Läufe zählen
nicht. Hat die Person mehrere Browser-Identitäten mit demselben Spotify-Konto,
zählen alle — und es spielt immer höchstens **ein** Lauf je Spotify-Konto: Läuft
schon ein anderer (auch aus einer anderen Browser-Identität), kommt 409
`run_conflict`.

**Abgelehnter Start:** Lehnt Spotify den Start ab (z. B. 409
`no_active_device`), bleibt der Lauf exakt wie vorher (Status und Gerät).

**Position im Titel:** Die Karte (`cursor`) ist immer exakt. Mitten im Titel
geht es nur weiter, wenn die letzte Beobachtung dieses Titels jünger als
`RESUME_POSITION_MAX_AGE_SECONDS` (Standard 600 s) ist — sonst beginnt der
Titel von vorn (gleiches Verhalten wie in der App).

### Anfrage

`POST /api/integrations/ha/resume`, Header `Authorization: Bearer <HA_RESUME_KEY>`,
Body (alles optional):

```json
{"device_name": "Wohnzimmer"}
{"spotify_device_id": "abc123…"}
{}
```

`device_name` wird über `GET /me/player/devices` aufgelöst: erst exakt
(ohne Groß/Klein), sonst eindeutiger Teiltreffer. Ohne Gerät nimmt Spotify das
gespeicherte bzw. gerade aktive Gerät.

### Antworten

Erfolg, `200`:

```json
{"ok": true, "status": "playing", "run_id": 12, "run_name": "Alles · 2",
 "playlist_name": "Alles", "cursor": 41, "total": 812,
 "track": {"id": "…", "name": "…", "artist": "…"}, "position_ms": 0,
 "device": {"id": "…", "name": "Wohnzimmer"}}
```

Fehler immer `{"ok": false, "error": "<code>", "message": "<deutscher Satz>"}`:

| HTTP | `error` | Bedeutung |
|---|---|---|
| 401 | `unauthorized` | Schlüssel fehlt/falsch |
| 503 | `disabled` | `HA_RESUME_KEY` nicht gesetzt (auf Fly auch: `HA_RESUME_SPOTIFY_USER` fehlt) |
| 400 | `bad_request` | Body kein JSON-Objekt / Feld kein Text |
| 404 | `account_not_found` | kein (passendes) Spotify-Konto verbunden |
| 409 | `account_ambiguous` | mehrere Konten, `HA_RESUME_SPOTIFY_USER` fehlt |
| 404 | `no_run` | kein fortsetzbarer Live-Modus-Lauf |
| 404 | `device_not_found` | Gerät nicht in Spotify Connect sichtbar; zusätzlich `available_devices: [...]` |
| 409 | `device_ambiguous` | Name passt auf mehrere Geräte; `available_devices` |
| 409 | `spotify_reauth_required` | Spotify-Token ungültig/abgelaufen/widerrufen (auch `invalid_grant` beim Erneuern) → in der App neu verbinden |
| 409 | `no_active_device` | kein Gerät angegeben und keins aktiv |
| 409 | `run_conflict` | ein anderer Lauf steuert gerade (Text nennt ihn) |
| 409 | `run_completed` | die letzte Karte war schon gespielt — neu mischen |
| 402 | `spotify_premium_required` | kein Premium |
| 429 | `spotify_rate_limited` | Spotify bremst (Rate-Limit/Kontingent); ein langes `Retry-After` wird nicht unter der Konto-Sperre abgewartet |
| 503 | `spotify_busy` | das Zeitbudget (`HA_RESUME_BUDGET_SECONDS`, Standard 15 s) reicht nicht — Sperre belegt, Spotify langsam oder `Retry-After` zu lang. true-shuffle hat an keinem Lauf etwas geändert; ggf. `retry_after_s`. Mit `maybe_sent: true` war der Befehl schon unterwegs, als die Frist ablief — Spotify könnte ihn trotzdem ausgeführt haben (eigener Text) |
| 502 | `spotify_error` | sonstiger Spotify-Fehler (feste deutsche Meldung, nie Spotify-Rohtext) |

**Zeitbudget (Runde 3):** Warten auf die Konto-Sperre und alle Spotify-Aufrufe
teilen sich ein Budget von `HA_RESUME_BUDGET_SECONDS` (optional, Standard
`15`). Was nicht mehr hineinpasst, wird gar nicht erst gesendet; die Antwort
ist dann `503 spotify_busy`, der Lauf bleibt wie vorgefunden. Der
`timeout` des `rest_command` muss **größer** sein als das Budget — `25` s
(Budget 15 s + Netz + Puffer). Wer das Budget hochsetzt, setzt den Timeout
mit hoch (Budget + 10 s).

### Beispiel `rest_command` (Home Assistant)

```yaml
# configuration.yaml — Schlüssel gehört in secrets.yaml:
#   true_shuffle_auth: "Bearer <HA_RESUME_KEY>"
rest_command:
  true_shuffle_wohnzimmer:
    url: "https://true-shuffle-poc.fly.dev/api/integrations/ha/resume"
    method: POST
    headers:
      Authorization: !secret true_shuffle_auth
    content_type: "application/json"
    payload: '{"device_name": "Wohnzimmer"}'
    timeout: 25   # > HA_RESUME_BUDGET_SECONDS (15) — sonst bricht HA vor der Antwort ab
```

Im Skript/der Automation kann die Antwort ausgewertet werden
(`response_variable`, dann `ts.status` und `ts.content.error` /
`ts.content.message` für die Push-Meldung).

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
