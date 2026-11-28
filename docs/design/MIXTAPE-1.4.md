# Mixtape 1.4 — Richtung, Quellen, Übertragung

Arbeitsnotiz zum Redesign 1.4.0 auf Branch `feat/true-shuffle-mixtape-ux`
(Basis `release/1.3.0` @ `7c50871` = live 1.3.2 `c70e309` + Doku).
PR #42 („Walkman“, `d060f46`) bleibt unverändert und ungemergt; er dient hier
nur als negative Vergleichsbasis.

## Auftrag in einem Satz

Eine Playlist ist eine Kassette: auswählen, sichtbar einlegen, starten.
Thema ist das handbeschriftete Mixtape aus dem Filmvorbild des Besitzers,
nicht ein generischer Walkman. Schrift, Tasten, Farben, Raster, Navigation
und Screenaufbau sind neu; Funktionen und Texte der Live-App bleiben.

## Vorbild-Kassette: was gefunden wurde und was nicht

- **Nicht gefunden:** ein Bild der ursprünglichen Film-Kassette in den
  erlaubten Projektbelegen. Gesucht in Repo-Historie (`git log --all` nach
  Bilddateien), `docs/`, Anhängen des Arbeitsbereichs und dem Labor
  (`refs/owner-captures` enthält nur Website-Entwürfe). Es wird deshalb
  nichts als „Original“ ausgegeben.
- **Vorhanden:** die Beschreibung des Besitzers in `docs/BRAND.md`
  („Mixtape-Soundtrack-Cover mit Messing-Kassettendeck“, 2026-10-08) und die
  Regel „Name und Zeichen des Films werden nie verwendet“.
- **Übernommen als Gegenstand, nicht als Abbild:** ein selbst aufgenommenes
  Mixtape: rauchgraue Schale, Papieretikett mit Handschrift, Seite „A“,
  Hülle mit J-Karte (Rücken, Vorderseite, Klappe mit Titelliste). Kein
  Filmname, kein Logo, keine Filmgrafik, keine Fotos.

## Verfahren

- **Rezept:** `mika-app-ux-kombi` **0.4.0-kandidat** aus dem App-UX-Labor
  (`2026-11-27-pwa-qualitaetsabstand-pilot`), SKILL.md SHA-256
  `bfe011c6992c90309df04173ab477a2128c50df1a63c2ad942baaedef9d6409f`, lesend
  benutzt, nicht installiert, nicht im Repo. Dazu die Originalauswertung
  (`docs/BERICHT.md`, `docs/REGELN.md`, `docs/TEIL2.md`,
  `pilot-ts/P1-URSACHE.md`) und Mikas Blindtest
  (`evidence/mensch/blindtest-pq-20261127-rc2-r-53efd4403c958941.json`,
  zugeordnet über `evidence/ARM-MAP.json`).
- **Lehre aus dem Labor (P1):** ts-beta-2 und PR #42 hielten dieselbe
  Komposition (Gerät oben, Song darunter, gleiche Tastenreihe). Mikas Urteil
  „wirkt identisch, falls Unterschied dann Verschlechterung“. Hier ändert
  sich deshalb der **Aufbau**: J-Karte statt Gerät, Kassettenwahl über
  Hüllenrücken, ein Tastensystem für die ganze App.
- **Richtungswahl:** impeccable `concept-seed` (Schlüssel `4ee90f3e`),
  durch den Auftrag festgelegte Welt (Mixtape), Kandidat „J-Karte“; vom
  Besitzer-Kanal bestätigt (Frage im Lauf: „J-Karte so bauen“).
- **Versionen:** `mika-app-version-updates` über das vorhandene System
  (`package.json` → `src/shared/release.ts`), keine neue Mechanik.

## Getrennter visueller Brief: tatsächliche Referenzen

Nur PWAs, die Mika im Blindtest gut bewertet hat (Telefon, 27.11.2026), plus
die eigene UX-Galerie. Bewertet wurde blind; die Zuordnung steht in
`ARM-MAP.json`.

| Arm (Blindtest-ID) | Mikas Werte (Klarheit/Design/Zugang/Vertrauen) | Mikas Satz | Was hier übertragen wird |
|---|---|---|---|
| `s-sk` Schnittliste „Schwarzkant“ (`v-8283a2`) | 5/5/5/5, **Favorit** | „am detailliertsten … Status wo man ist sehr gut erkennen“ | Status direkt am Objekt (Song, Stelle, Zustand stehen über der Taste, die darauf wirkt); große weiße/helle Pillentasten mit klarer Kontur; eine einzige gefüllte Haupttaste je Zustand; Zeitangaben als Daten in Tabellenziffern. |
| `s-066-it2` Schnittliste MXL-066 (`v-199010`) | 5/5/4/4 | – | Papier hell, Bühne dunkel; eckige Datenkachel vs. runde Aktion (Objekt ≠ Taste ohne Farbe); gestrichelte Kontur für „noch offen/gesperrt“. |
| `d-ctrl` Werkstattpflege MXL-090 (`v-22c43b`) | 4/5/4/5, **Favorit** | „deutlich intuitiver und übersichtlicher“ | 2-px-Tintenkonturen um Listen und Tasten; Abschnittsköpfe in Mono-Versalien mit einem gefüllten Quadrat; Archivo (breit, normales bis fettes Gewicht) für Anzeige und UI, JetBrains Mono für Daten; eine Glut-Farbe nur für „jetzt handeln“. |
| `h-v2-it2` Hüttenruf (`v-b94e8c`) | 4/5/4/5 | „Info-Texte etwas kompliziert“ | Zustand mit Uhrzeit bzw. Wort am Entscheidungsort; kurze Sätze. |
| UX-Galerie APPUX-013 „Fernbedienung, läuft gerade“ | – | – | Flow: Läuft-gerade-Fläche mit einer Haupttaste und Nebentasten in Daumenhöhe, Gerät darunter. |

Nicht übernommen: Inhalte, Texte, Logos, die Videobühne, Farbbalken, die
Spurenpult-Zeitachse, Lavendel-Glühen (Schwarzkant), Tischlerei-Inhalte.

## Was konkret übertragen wird

| Ebene | Umsetzung in true-shuffle 1.4 |
|---|---|
| **Typografie** | Archivo Variable: Anzeige 800 mit Breite 110–118 (Songtitel, Seitentitel, Haupttaste), UI 650–800 bei Breite 100. JetBrains Mono: Zähler, Zeiten, Zustandswort in Versalien +0,1 em; Abschnittsköpfe in Mono ohne Versalien (der Markenname bleibt klein). Permanent Marker nur dort, wo im Mixtape Handschrift steht: Kassettenetikett, Hüllenrücken, Kassettenname im Regal. Atkinson und Bricolage entfallen. |
| **Konturen** | 2 px Tinte um J-Karte, Listen, Tasten, Hüllenrücken, Blätter; 1 px Haarlinie zwischen Zeilen; gestrichelt = Faltkante der J-Karte und gesperrte Taste; gepunktet = Schätzung. |
| **Abstände** | 16 px Seitenrand und Kartenrand, 8–10 px innerhalb von Tastengruppen, 12–16 px zwischen Song, Stelle, Status und Tasten, 32 px zwischen Abschnitten. |
| **Formen** | Pille = Aktion (Haupttaste 60 px hoch, auf kurzen Telefonen 56 px; Nebentasten 56 px mit 16-px-Radius, Hüllenrücken-Aktion, Navigation); 18-px-Radius = J-Karte/Blatt; 10 px = Liste und Hülle; Quadrat = Zustand. |
| **Aktiv** | Navigation: Symbol in einer gefüllten Tintenpille, Beschriftung fett (Form + Gewicht, nicht Farbe). Gehaltene Taste (Favorit/Nie wieder): Taste wird Tinte, Symbol gefüllt. Kassette im Fach: Hüllenrücken mit 3-px-Rahmen und gefülltem „Im Fach“. |
| **Gedrückt** | Haupttaste sinkt 3 px auf ihre gezeichnete Kante (Schatten 3 px → 0); Nebentasten, Rücken und Navigation 1 px mit eingesunkener Fläche. Während ein Befehl läuft bleibt die Haupttaste unten, gestrichelt. |
| **Zustand** | Quadrat + Wort: gefüllt = bestätigt, leer = gehalten, gestrichelt = wartet, gepunktet = geschätzt, „!“ = fehlgeschlagen. Lampe im Rücken genauso. Mika hat Protanomalie; Farbe ist nie allein Träger. |
| **Farben** | Tag: Karton `#efece4`, Papier `#fbfaf6`, Tinte `#141414`, Glut `#ff5b1f` nur auf der Haupttaste und den Abschnittsquadraten. Nacht: `#0e0e10`/`#18181b`, Tinte `#f3f1ea`, Glut `#ff6a2b`. Die Kassette ist Tag und Nacht dasselbe Objekt (rauchgraue Schale, Papieretikett, braunes Band). |
| **Raster/Navigation** | Telefon: eine Spalte, Tab-Leiste unten mit vier Zielen; ab 960 px Seitenleiste, J-Karte links fest, Liste rechts. |

## Screen-Inventar (Durchstich)

| Screen | Hauptaufgabe | Aufbau |
|---|---|---|
| Jetzt (`/`) pausiert/spielt | Stand lesen, fortsetzen/pausieren | J-Karte: Rücken (Lampe, Zähler, „Kassette wechseln“) → Fach mit Kassette → Song → Stelle → Zustand + Satz → Haupttaste → Weiter/Favorit/Nie wieder → Lautstärke → Gerät. Darunter Klappe „Als Nächstes“, Versprechen, Regal. |
| Kassette wechseln (Blatt auf `/`) | andere Kassette einlegen | Hüllenrücken je Kassette (Farbstreifen, Handschrift-Name, „x von y gehört“, „Einlegen“/„Im Fach“). Wahl schließt das Blatt, die Kassette fällt sichtbar ins Fach, Rücken trägt „Eingelegt · noch nicht gestartet“, Fokus auf „Wiedergabe starten“. |
| Übrige Seiten | unverändert im Aufbau | übernehmen Schriften, Konturen, Tasten, Navigation, Zustände über das gemeinsame Stilsystem (`src/client/styles/mixtape.css`). |

## Grenzen

Emulation ist kein Gerät (WebKit mit iPhone-15-Profil und Chromium,
headless). Keine echte Spotify-Wiedergabe, kein Konto von Mika, kein
physisches iPhone. Die Vergleichsbilder entstehen mit der Spotify-Attrappe
und synthetischen Songs.
