# Walkman 1.4 — Richtung, Screens, Prüfstand

Arbeitsnotiz zum Redesign 1.4.0 (Branch `feat/true-shuffle-walkman-redesign`).
Verfahren: das im App-UX-Labor erarbeitete Rezept **`mika-app-ux-kombi`
Version `0.4.0-kandidat`** (SKILL.md, SHA-256
`bfe011c6992c90309df04173ab477a2128c50df1a63c2ad942baaedef9d6409f`,
3 728 Byte; dieselbe Fassung, mit der `ts-beta-3` gebaut wurde, belegt in
`pilot-ts/beta-3/NOTES-BETA-3.md:4` und `PREREG-3.md:8` des Labors). Der
Kandidat ist nicht installiert und nicht freigegeben; er wurde für diese
Arbeit nur privat und byte-gleich (Hash geprüft) als Grundlage gepinnt und
liegt nicht im Repo. Dazu `mika-app-version-updates` (Version, Notiz,
Rückweg) und `impeccable`-Grundsätze aus `.agents/skills`.

Was ausdrücklich **nicht** übernommen wurde: der App-Code von `ts-beta-3`.
Das Labor-Nein zu P1 (Varianten wirkten identisch, beta-2 zu zurückhaltend)
ist die Lehre: Diesmal ändert sich der Aufbau, nicht nur die Songkarte.

## Eingaben nach Rezept

| Eingabe | Hier |
|---|---|
| Produktbrief + Kernaufgaben | `PRODUCT.md` (Glance, tap, gone). Aufgaben: K1 pausierten Stand lesen und fortsetzen, K2 andere Kassette einlegen und starten, K3 Kassetten überblicken und eine einlegen, K4 Einstellungen/Verlauf erreichen. |
| APPUX-Blatt | keines passend zitiert (wie bei `ts-beta-3`); Flow-Regeln aus `PRODUCT.md` und den Abnahmetests des Repos. |
| Stilvertrag | kein MXL-Eintrag: **Produktmarke** (`docs/BRAND.md`, `DESIGN.md`) plus Owner-Auftrag „physischer Walkman mit Guardians-of-the-Galaxy-Flair“. Nach Rezept also als markengebunden, nicht MXL-gebunden gekennzeichnet. |
| Datenkern + Prüfvertrag | unverändert: Worker, FakeSpotify (`e2e/fake-server.ts`) und die vorhandene Playwright-Suite (Klassen und Rollen bleiben Prüfvertrag). |

## Richtungs-Brief (≤ 15 Zeilen)

1. Leitidee: Die App ist **ein tragbarer Kassettenspieler in der Hand**. Alles, was zum Hören gehört, ist am Gerät; alles andere ist Papier drumherum.
2. Gehäuse bleibt Tag und Nacht dasselbe Objekt: mitternachtsblau eloxiert (`--body`), Chromtasten, **eine** orange Play-Taste, cremefarbenes Etikettfenster.
3. Seite: warmes Papier am Tag, Weltraum mit wenigen festen Sternen in der Nacht.
4. Flair (70er, Mixtape-Weltraum, ohne Filmassets/Logo): Dreifarbstreifen Orange/Senf/Türkis an der Gehäuseoberkante, an Überschriften und am Tabbar-Rand.
5. Schriften: Bricolage Grotesque (Titel), Atkinson Hyperlegible (Text, bleibt wegen Lesbarkeit), **Martian Mono als Siebdruck** (Zählwerk, Tastenbeschriftung, Status, Überschriften), Permanent Marker nur auf dem Kassettenetikett.
6. Farbrollen (Fläche): Gehäuse ~45 % am Telefon, Papier/Weltraum ~40 %, Etikett ~10 %, Orange ≤ 5 % (nur Play, „du bist hier“).
7. Formgrammatik: große Radien am Gehäuse (26 px), Tasten 12 px mit gezeichneter Kante, die beim Drücken einsinkt; keine schwebenden Karten auf dem Gerät.
8. **Funktionstragendes Erkennungsmerkmal:** das Etikettfenster — Song, gespeicherte Stelle als Bandspur, Status in Siebdruck — direkt über der Taste, die darauf wirkt.
9. Zustände nie nur über Farbe (Protanomalie): Status als Wort + Linienform, gehaltene Tasten sinken ein und zeigen eine Lampe, aktiver Tab hat Lampe + Unterstrich + Gewicht.

## Screen-Inventar (eine Hauptaufgabe je Screen)

| Screen | Hauptaufgabe | Telefon | Desktop |
|---|---|---|---|
| Jetzt (`/`) | Stand lesen, fortsetzen/pausieren | Gerät füllt den ersten Bildschirm: Zählwerk, Kassettenfenster (= Taste „Kassette wechseln“), Etikett, Play, Weiter/Favorit/Nie wieder, Lautstärke; darunter Ausgang (Gerät), Hinweise, „Als Nächstes“, Kassettenleiste, Versprechen | Gerät links, sticky; Liste rechts |
| Kassettentasche (Blatt auf `/`) | andere Kassette einlegen | Blatt über dem Gerät, 2 Spalten, Neue Kassette / Playlists hinzufügen | zentriertes Blatt |
| Kassetten (`/sender`) | Kassetten überblicken, eine einlegen | Regal: eine Zeile je Kassette, „Einlegen“ orange | 2–3 Spalten |
| Verlauf, Mehr, Kassette, Import, Geräte | unverändert im Aufbau, neues System (Tokens, Siebdruck-Überschriften, Tasten) | | |

## Pflicht-Gates (Stand siehe `docs/releases/1.4.0.md`)

Funktion (Playwright-Suite, Chromium), Aktionszahl je Aufgabe ≤ Kontrolle,
Layout-Gate 390/320 (nichts unter der festen Leiste, kein Querüberlauf),
Fehler-/Datenstand am Entscheidungsort (unverändert aus 1.3.2: Hinweise und
Befehlsstatus bleiben direkt unter dem Gerät), Motiv am Telefon verdichtet
(Kassette auf ≤ 250 px Breite, damit Song und Tasten in den ersten
Bildschirm passen).

## Grenzen

Emulation ist kein Gerät: kein physisches iPhone, kein WebKit-Lauf in diesem
Schritt, keine echte Spotify-Wiedergabe. Kein Blind-Review durch zwei
Modelle zweier Firmen wie im Rezept vorgesehen, sondern eine unabhängige
Prüfung durch ein Modell eines anderen Anbieters.
