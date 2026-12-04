# Home-Assistant-Anbindung

Seit 1.4.1 kann Home Assistant die **zuletzt gespielte Kassette** genau an ihrer gespeicherten
Stelle fortsetzen, auf einem Spotify-Connect-Gerät, das Home Assistant nennt. Es spielt immer
true-shuffle: Lief zwischendurch etwas anderes in Spotify, setzt der Aufruf trotzdem die Kassette
fort, nicht das andere.

## Was „zuletzt gespielte Kassette“ heißt

true-shuffle merkt sich je Konto eine aktive Kassette (`active_session_station` im UserHub). Sie
wird nur gesetzt, wenn

- eine Kassette aus true-shuffle gestartet wird (App, Home Assistant), oder
- ein Blick auf Spotify den Player **in der eigenen Playlist dieser Kassette** sieht.

Andere Spotify-Wiedergabe (ein Album, eine fremde Playlist, ein einzelner Song) ändert sie nie;
die Kassette steht dann nur auf „extern“. Die Stelle ist die gespeicherte Stelle der Kassette
(Song und Position im Song), dieselbe, die „Fortsetzen“ in der App spielt.

## Endpunkt

`POST /api/integrations/ha/resume`

- **Schlüssel:** `Authorization: Bearer <HA_RESUME_KEY>`. Kein Cookie, kein `x-ts`.
- **Konto:** fest im Worker (`HA_RESUME_ACCOUNT`), nie in der Anfrage.
- **Körper (JSON, höchstens 1 KB, gelesen erst nach dem Schlüssel), genau eines von beiden:**
  - `{"device_name": "Wohnzimmer"}` – exakt, sonst exakt ohne Groß/Klein, sonst der **eine**
    Name, der den Text enthält. Passen mehrere, wird nichts gestartet.
  - `{"spotify_device_id": "…"}` – die Spotify-Geräte-ID, exakt.
- **Lautstärke** wird nie geändert.

Es läuft derselbe Weg wie „Fortsetzen“ in der App (`HubCore.resumeSession` mit der
Sitzungs-ID der gespeicherten Kassette), in derselben Konto-Sperre des UserHub und derselben
Befehlskette. Ein gleichzeitiger Tipp in der App wartet, bis der andere Befehl fertig ist.

Vorher wird geprüft, und bei einem Fehler wird an der Kassette **nichts** geschrieben und an
Spotify **nichts** gestartet: Konto, Spotify-Verbindung, Kassette vorhanden, Stelle hat einen
Song, Gerät gefunden, eindeutig und nicht eingeschränkt. Für die Gerätesuche wird bei jedem
Aufruf die Geräteliste **frisch** von Spotify gelesen, nie aus dem Zwischenspeicher der App (der
dabei erneuert wird): ein gemerkter Teiltreffer wie „Küche Echo“ gewinnt nie gegen ein inzwischen
erschienenes „Echo“, und ein zweiter Teiltreffer („Bad Echo“) macht den Namen mehrdeutig (409).

**Frist:** der Aufruf hat 20 s, deutlich unter den 30 s von Home Assistant. Sie gilt für das
Warten auf die Konto-Sperre und für die Spotify-Anfragen (jede höchstens bis zum Fristende). Der
Start-Befehl geht nur hinaus, wenn noch mindestens 5 s übrig sind; sonst wird nichts gesendet und
die Antwort ist 503 `busy` – ebenso, wenn die Frist vor dem Start erreicht ist. Ist der Start schon
gesendet, aber bis Fristende nicht bestätigt, kommt 202 `unconfirmed`; true-shuffle prüft den
Zustand danach selbst.

Die Abfragen an die gemeinsame Spotify-Sperre (Registry: Sperre setzen, Sperre lösen,
Operations-Abfrage) zählen **nicht** gegen die Frist: Sie laufen immer mit ihrem normalen
Timeout zu Ende, genau wie in der App. Würden sie abgeschnitten, könnte eine verspätete Antwort
eine schon gelöste Sperre lokal wieder eintragen, oder eine Sperre würde gar nicht gesetzt bzw.
gelöst. **Grenze:** Hängt die Registry selbst, kann ein Aufruf länger als 20 s dauern. Home
Assistant bricht dann nach 30 s ab; true-shuffle verhält sich dabei wie im Normalbetrieb der App
(die Konto-Sperre ist frei, sobald der Registry-Aufruf endet, spätestens nach dessen Timeout).

Hat Spotify den Start bestätigt, ist die Antwort immer 200. Lassen sich Titel und Interpreten
danach nicht lesen, fehlen nur diese (`title: null`, `artists: []`). Die Nutzungsstatistik zu
Antworten, die Spotify bestätigt hat, läuft im Hintergrund weiter; scheitert sie, wird das nur
protokolliert, und die Antwort bleibt 200.

### Antwort bei Erfolg (200)

```json
{
  "ok": true,
  "message": "„Alles“ läuft weiter auf „Wohnzimmer“ bei Song 1.319 von 2.400 (1. Durchgang), „Titel“ von Künstler.",
  "cassette": { "id": 3, "name": "Alles" },
  "position": { "song": 1319, "of": 2400, "heard": 1318, "round": 1, "progressMs": 83000 },
  "track": { "id": "4uLU6hMCjMI75M1A2tKUQC", "title": "Titel", "artists": ["Künstler"] },
  "device": { "id": "…", "name": "Wohnzimmer" }
}
```

`position.heard` ist der Zähler der App („1.318 von 2.400 Songs gehört“), `song` ist dieser
Zähler plus eins, `of` die Songs der Kassette, `round` der Durchgang, `progressMs` die
gespeicherte Stelle im Song. Ist der Zähler noch unbekannt, sind `song`, `of`, `heard` `null`.

### Fehler

Immer `{"ok": false, "error": {"code": "…", "message": "…"}}` mit festem deutschem Text, nie
dem Rohtext von Spotify. Bei `device_not_found` und `device_ambiguous` steht zusätzlich
`devices` (Namen der Spotify-Geräte) dabei.

| Status | `code` | Bedeutung |
| --- | --- | --- |
| 503 | `not_configured` | `HA_RESUME_KEY` (≥ 32 Zeichen) oder `HA_RESUME_ACCOUNT` fehlt: Endpunkt aus |
| 401 | `unauthorized` | Schlüssel fehlt oder falsch |
| 400 | `bad_request` | nicht genau eines von `device_name` / `spotify_device_id`, oder kein JSON; Körper nicht lesbar (Text „Die Anfrage konnte nicht gelesen werden.“) |
| 413 | `too_large` | Körper größer als 1 KB |
| 403 | `account` | Konto nicht freigegeben (`ALLOWED_SPOTIFY_IDS`) oder nicht das gebundene |
| 409 | `not_connected` | true-shuffle ist nicht mit Spotify verbunden |
| 409 | `no_cassette` | noch nie eine Kassette gespielt |
| 409 | `finished` | an der gespeicherten Stelle steht kein Song mehr |
| 404 | `device_not_found` / `no_device` | Gerät nicht in der Spotify-Liste bzw. verschwunden |
| 409 | `device_ambiguous` | Name passt auf mehrere Geräte |
| 409 | `device_restricted` / `restricted` | Gerät nimmt keine Fernsteuerung an |
| 202 | `unconfirmed` | gesendet, Spotify hat innerhalb der Frist nicht bestätigt; true-shuffle prüft nach |
| 503 | `busy` | Frist (20 s) vor dem Start erreicht; nichts gesendet, später erneut versuchen |
| 409 | `premium`, `not_ready`, `empty`, `auth` | wie in der App |
| 429 | `rate`, `quota` | Spotify bremst |
| 502 | `unknown` | sonstiger Fehler |

## Einrichten (Worker)

```sh
openssl rand -base64 48                         # Schlüssel erzeugen
npx wrangler secret put HA_RESUME_KEY           # Schlüssel einfügen
npx wrangler secret put HA_RESUME_ACCOUNT       # Spotify-Konto-ID, z. B. mikahertler
```

`HA_RESUME_ACCOUNT` muss genau die Spotify-Konto-ID sein, mit der man sich in true-shuffle
anmeldet (bei älteren Konten der Benutzername, sonst eine Zeichenfolge; zu sehen unter
spotify.com → Konto → „Benutzername“). Steht `ALLOWED_SPOTIFY_IDS`, muss sie dort auch stehen.
Ohne beide Werte bleibt der Endpunkt aus (503). Entfernen eines der beiden schaltet ihn sofort ab.

## Einrichten (Home Assistant)

Doku: <https://www.home-assistant.io/integrations/rest_command/> (Stand HA 2026.12:
`url`, `method`, `headers`, `payload` als Template, `timeout` in Sekunden, Standard 10;
die Antwort hat `status`, `content`, `headers`).

`secrets.yaml` (der ganze Kopfwert, mit „Bearer “):

```yaml
true_shuffle_ha_auth: "Bearer HIER-DER-SCHLUESSEL"
```

`configuration.yaml`:

```yaml
rest_command:
  true_shuffle_fortsetzen:
    url: "https://true-shuffle.mikahertler-72c.workers.dev/api/integrations/ha/resume"
    method: post
    timeout: 30
    content_type: "application/json"
    headers:
      authorization: !secret true_shuffle_ha_auth
    payload: "{{ {'device_name': geraet} | to_json }}"
```

Das Payload baut das JSON mit `to_json`; so bleiben Anführungszeichen in Gerätenamen gültig.
Wer es lieber von Hand schreibt: in einfachen Anführungszeichen
`payload: '{"device_name": "{{ geraet }}"}'`, in doppelten mit escapten inneren Zeichen
`payload: "{\"device_name\": \"{{ geraet }}\"}"`.

Ein Skript, das die Antwort ansagt bzw. meldet:

```yaml
script:
  true_shuffle_kassette_fortsetzen:
    alias: "True Shuffle: Kassette fortsetzen"
    fields:
      geraet:
        description: "Spotify-Connect-Gerät (Name)"
        example: "Wohnzimmer"
    sequence:
      - action: rest_command.true_shuffle_fortsetzen
        data:
          geraet: "{{ geraet }}"
        response_variable: antwort
        continue_on_error: true
      - if:
          - condition: template
            value_template: "{{ antwort is defined and antwort['status'] == 200 }}"
        then:
          - action: notify.send_message
            target:
              entity_id: notify.mein_handy
            data:
              message: "{{ antwort['content']['message'] }}"
        else:
          - action: notify.send_message
            target:
              entity_id: notify.mein_handy
            data:
              message: >-
                {{ antwort['content']['error']['message']
                   if antwort is defined and antwort['content'] is mapping
                   else 'True Shuffle hat nicht geantwortet.' }}
```

`timeout: 30`: das Fortsetzen wartet auf Spotify (Gerät, Wiedergabe-Modus, Start), das dauert
selten länger als wenige Sekunden. true-shuffle beendet den ganzen Aufruf nach spätestens 20 s
(Sperre und Spotify zusammen) mit 200, 202 oder 503 – Home Assistant bekommt also immer eine
Antwort, bevor seine 30 s ablaufen. `continue_on_error` sorgt dafür,
dass das Skript auch bei einem Fehlerstatus die Meldung noch ausgibt.

## Ressourcen

Ein Aufruf liest im UserHub die Kassette, das Deck und die Geräteliste – nur bei einem Aufruf,
nie pro Abfrage der App. Das DO-Lese-Budget (`test/hub/do-reads-budget.test.ts`) bleibt
unverändert.
