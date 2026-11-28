---
name: true-shuffle
description: Deine Playlists als Kassetten. Every station is a home-recorded mixtape; Jetzt is its unfolded J-card, and the whole app is drawn in 2px ink on card stock with one ember key.
colors:
  # Day (default; data-illumination="day" or system light)
  card-stock: "#efece4"
  paper: "#fbfaf6"
  sunk: "#e3dfd4"
  ink: "#141414"
  ink-soft: "#403e39"
  ink-quiet: "#59564f"
  rule: "#d3cec2"
  rule-strong: "#76726a"
  contour: "#141414"
  ember: "#ff5b1f"
  ember-hover: "#ff7440"
  ember-ink: "#141414"
  ember-text: "#a8360b"
  ember-soft: "#ffe1d4"
  pen-blue: "#1d3a9a"
  confirmed-green: "#17663f"
  wait-amber: "#7a4e00"
  wait-amber-soft: "#f6e8c8"
  error-red: "#b0241b"
  error-red-soft: "#f9dcd7"
  focus-blue: "#1d4ed8"
  # Night (data-illumination="night" or system dark under Automatisch)
  card-stock-night: "#0e0e10"
  paper-night: "#18181b"
  sunk-night: "#050506"
  ink-night: "#f3f1ea"
  ink-soft-night: "#cdc9be"
  ink-quiet-night: "#a9a59b"
  rule-night: "#2e2e33"
  rule-strong-night: "#77746d"
  contour-night: "#d9d5ca"
  ember-night: "#ff6a2b"
  ember-hover-night: "#ff8655"
  ember-text-night: "#ff8a5c"
  ember-soft-night: "#3a1d12"
  pen-blue-night: "#a9bdf5"
  confirmed-green-night: "#5cd08f"
  wait-amber-night: "#e9b85c"
  wait-amber-soft-night: "#2d2410"
  error-red-night: "#ff8a80"
  error-red-soft-night: "#3a1714"
  focus-blue-night: "#8fb4ff"
  # The mixtape object (same by day and night, except rim and edge)
  shell-smoke: "#2a2a2e"
  shell-rim: "#3b3b41"
  shell-edge: "#141414"
  shell-rim-night: "#45454c"
  shell-edge-night: "#5c5c63"
  label-paper: "#f6f0e0"
  label-ink: "#18181a"
  label-rule: "#c9bfa6"
  reel-brown: "#4a2e1e"
  hub-white: "#ecebe6"
  # Station bands (label stripe and case spine), one per station
  band-red: "#e0412a"
  band-blue: "#2f6fd0"
  band-green: "#2f9a5a"
  band-orange: "#ff8a1f"
  band-teal: "#12a3a0"
  band-violet: "#8a5ad8"
  band-smoke: "#141414"
typography:
  display:
    fontFamily: "Archivo Variable, Archivo, system-ui, sans-serif"
    fontSize: "clamp(2rem, 9vw, 3rem)"
    fontWeight: 800
    lineHeight: 1.02
    letterSpacing: "-0.018em"
    fontVariation: "'wdth' 112"
  headline:
    fontFamily: "Archivo Variable, Archivo, system-ui, sans-serif"
    fontSize: "clamp(1.25rem, 5.4vw, 1.625rem)"
    fontWeight: 800
    lineHeight: 1.08
    letterSpacing: "-0.02em"
    fontVariation: "'wdth' 110"
  title:
    fontFamily: "Archivo Variable, Archivo, system-ui, sans-serif"
    fontSize: "1.1875rem"
    fontWeight: 800
    lineHeight: 1.1
    fontVariation: "'wdth' 115"
  body:
    fontFamily: "Archivo Variable, Archivo, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "-0.003em"
    fontVariation: "'wdth' 100"
  label:
    fontFamily: "Archivo Variable, Archivo, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 750
    lineHeight: 1.15
  caption-mono:
    fontFamily: "JetBrains Mono Variable, JetBrains Mono, ui-monospace, monospace"
    fontSize: "0.9375rem"
    fontWeight: 750
    letterSpacing: "0.04em"
    fontFeature: "'tnum', 'zero'"
  data:
    fontFamily: "JetBrains Mono Variable, JetBrains Mono, ui-monospace, monospace"
    fontSize: "1.125rem"
    fontWeight: 800
    lineHeight: 1.1
    letterSpacing: "0.06em"
    fontFeature: "'tnum', 'zero'"
  data-small:
    fontFamily: "JetBrains Mono Variable, JetBrains Mono, ui-monospace, monospace"
    fontSize: "0.8125rem"
    fontWeight: 600
    letterSpacing: "0.02em"
    fontFeature: "'tnum', 'zero'"
  handwriting:
    fontFamily: "Permanent Marker, Archivo Variable, cursive"
    fontSize: "1.25rem"
    fontWeight: 400
    lineHeight: 1.2
rounded:
  state: "2px"
  cover: "8px"
  card: "10px"
  case: "12px"
  key-tile: "16px"
  jcard: "18px"
  pill: "999px"
spacing:
  hair: "4px"
  tight: "8px"
  group: "10px"
  stack: "12px"
  gutter: "16px"
  section: "32px"
components:
  key-start:
    backgroundColor: "{colors.ember}"
    textColor: "{colors.ember-ink}"
    typography: "{typography.title}"
    rounded: "{rounded.pill}"
    padding: "0 20px"
    height: "60px"
  key-start-hover:
    backgroundColor: "{colors.ember-hover}"
  key-start-pending:
    backgroundColor: "{colors.ember-soft}"
    textColor: "{colors.ink}"
  key:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    padding: "0 20px"
    height: "48px"
  key-hover:
    backgroundColor: "{colors.sunk}"
  key-held:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
  key-danger:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.error-red}"
    rounded: "{rounded.pill}"
  key-tile:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.key-tile}"
    padding: "5px 4px"
    height: "56px"
  spine-swap:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.pill}"
    padding: "0 14px"
    height: "44px"
  jcard:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.jcard}"
  jcard-spine:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    padding: "6px 6px 6px 14px"
  jcard-bay:
    backgroundColor: "{colors.card-stock}"
    padding: "10px 16px 8px"
  case-spine:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    typography: "{typography.handwriting}"
    rounded: "{rounded.card}"
    padding: "8px 10px 8px 22px"
    height: "68px"
  list:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.card}"
  sheet:
    backgroundColor: "{colors.paper}"
    rounded: "{rounded.jcard}"
  tag:
    textColor: "{colors.ink-soft}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
  tabbar-current:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.pill}"
    padding: "4px 18px"
---

# Design System: true-shuffle

## Overview

**Creative North Star: "The Hand-Written Mixtape"**

Every station is a home-recorded mixtape. Jetzt is that tape's unfolded J-card: the spine across the top says which tape and how far (lamp, counter, "Kassette wechseln"), the bay below holds the cassette seen through its clear case, and the front of the card carries the song, the saved place, the state and the keys that act on it. Other tapes are chosen by their spines, like cases on a shelf. Every other screen (Kassetten, Verlauf, Mehr) is drawn with the same pen: card stock, white paper panels, 2px ink contours, pill keys, mono data in tracked capitals.

The look is drawn, not modelled. Surfaces are flat paper; edges are ink lines; depth comes from contour weight and from a single drawn key edge, never from blur. One ember orange marks the thing to do now. The cassette is the only illustrated object and it is the same smoked shell with a paper label by day and night; only the room around it relights.

The metaphor carries facts and never decorates: the reels show the share of the round already heard (left reel heard, right reel still to come, area-proportional), the spine counter shows songs heard, the label carries the station name in hand-writing. Everything drawn is also printed as text nearby, and the cassette SVG is hidden from assistive tech for that reason. The visual source is a home-made mixtape as an object; the system never names the owner's reference film or uses its title, logo, marks or imagery. The 1.3 brass tape deck and the walkman of PR #42 (a device built around the cassette) are discarded anti-references.

**Key Characteristics:**
- Card stock ground, paper panels, 2px ink contours around every card, list, key, sheet and case spine.
- One ember (#ff5b1f day, #ff6a2b night) for the key that acts now and for section squares.
- Pill = action, rounded rectangle = object, square = state.
- Archivo wide and heavy for display and UI, JetBrains Mono for every number and caption, Permanent Marker only where a mixtape is hand-written.
- State is always a shape plus a word (filled, hollow, dashed, dotted, "!"), never colour alone.
- Hell, Dunkel or Automatisch only: one system re-lit, no design picker.

## Colors

A warm off-white paper world in black ink, with one hot ember and a small set of state hues that never stand alone.

### Primary
- **Ember** (`--tape`, ember / ember-night): the key that acts now ("Fortsetzen", "Wiedergabe starten"), the filled square before each section heading, the running lamp in the spine, text selection, the caret, the underline of text actions and the filled icon of a held key. Ink sits on ember (ember-ink), never white. Ember-hover lightens the key on hover; ember-soft fills the start key while a command is pending.
- **Ember Text** (`--tape-text`): ember dark enough for paper (4.5:1 and up); used for the dashed "Eingelegt · noch nicht gestartet" tag outline and any ember line that must read on paper.

### Secondary
- **Pen Blue** (`--pen`): ballpoint blue for song titles in lists (Als Nächstes, Verlauf). It marks "this is a song", nothing else.

### Neutral
- **Card Stock** (`--ground`): the page ground and the cassette bay behind the tape.
- **Paper** (`--paper`): J-card front, lists, panels, sheets, keys, tab bar.
- **Sunk** (`--sunk`): hover and pressed fill of keys, spines and tab icons; selected shelf case.
- **Ink** (`--ink`): text, the J-card spine band, held keys, the current tab pill. **Ink Soft** and **Ink Quiet** (`--ink-2`, `--ink-3`): secondary text and the disabled-key label.
- **Contour** (`--line`): every 2px drawn edge. Equal to ink by day, a slightly softer light line (contour-night) by night.
- **Rule** and **Rule Strong** (`--rule`, `--rule-strong`): 1px row hairlines and panel borders; dashed fold lines, the remaining-time track and estimate outlines.

### State
- **Confirmed Green** (`--ok`): fills the state square only when Spotify confirmed playback.
- **Wait Amber** with **Wait Amber Soft** (`--warn`, `--warn-soft`): dashed warning notices.
- **Error Red** with **Error Red Soft** (`--err`, `--err-soft`): the "!" square, error notices, destructive keys.
- **Focus Blue** (`--focus`): the 3px focus outline everywhere except on the ink spine, where the outline turns ember.

### The Mixtape Object
- **Shell Smoke**, **Shell Rim**, **Shell Edge**: the smoked plastic cassette. Rim and edge brighten at night so the shell keeps its silhouette on the dark ground.
- **Label Paper**, **Label Ink**, **Label Rule**: the paper label, the marker writing and the blank ruled lines.
- **Reel Brown** and **Hub White**: the tape wound on each reel and the toothed hubs.
- **Station Bands** (band-red, band-blue, band-green, band-orange, band-teal, band-violet; band-smoke for "Alles"): the stripe across the label top and the 10px colour strip on the case spine. Assigned per station by id; they tell tapes apart at a glance and always sit next to the hand-written name.

### Named Rules
**The Ember Means Act Now Rule.** Ember fills one key per state (the start or resume key) and marks the section squares and the running lamp. It is never a background for panels, never a second filled key on the same screen.

**The Green Means Spotify Said So Rule.** Confirmed green fills the state square only for confirmed playback. Every other good state is ink.

**The One Illumination Rule.** Night is the same tokens re-lit through `data-illumination` (day / night) or the system preference under Automatisch. There is no second palette and no design picker.

## Typography

**Display Font:** Archivo Variable (with Archivo, system-ui)
**Body Font:** Archivo Variable at width 100
**Label/Mono Font:** JetBrains Mono Variable (with ui-monospace)
**Hand-writing:** Permanent Marker (with Archivo Variable, cursive)

**Character:** A wide, heavy grotesque (width axis 110-118 for display) that reads like a printed J-card, paired with a mono that makes every number and caption read as data. Marker hand-writing appears only where a person would have written on the tape.

### Hierarchy
- **Display** (800, clamp(2rem, 9vw, 3rem), 1.02, width 112): page titles ("Deine Kassetten", "Mehr") and the welcome masthead.
- **Headline** (800, clamp(1.25rem, 5.4vw, 1.625rem), 1.08, width 110): the current song title on the J-card. Sheet titles use the same weight at clamp(1.25rem, 6vw, 1.5rem).
- **Title** (800, 1.1875rem, 1.1, width 115): the label of the ember start key.
- **Body** (400, 1.0625rem, 1.5): running text, the state sentence (1rem / 1.4), artist line (1.0625rem, ink soft).
- **Label** (650-750, 0.8125rem): side-key labels, tab labels (650, 800 when current), tags (700). Keys at 48px use 700 at body size.
- **Caption Mono** (750, 0.9375rem, +0.04em, sentence case): section headings on their drawn rule, so the brand name inside a heading stays lower case. The state word is the one uppercase caption ("PAUSIERT", 800, +0.1em).
- **Data** (JetBrains Mono, tabular and slashed-zero numerals): spine counter (800, 1.125rem, +0.06em), spine caption (600, 0.75rem, uppercase), progress times (600, 0.8125rem), queue numbers, volume value, case-spine counts.
- **Hand-writing** (Permanent Marker 400, 1.25rem on case spines, 1.0625rem on shelf picks): cassette labels, case spines, cassette names on the shelf.

### Named Rules
**The Numbers Are Data Rule.** Every count, time, step and volume is set in JetBrains Mono with tabular, slashed-zero numerals.

**The Marker Is For Labels Rule.** Permanent Marker writes cassette labels, case spines and shelf names. Never body text, keys, headings or any number someone must read precisely.

**The Lower-Case Name Rule.** The brand is always written "true-shuffle", lower case with a hyphen, in every heading, label and asset. No uppercase transform may ever reach it: a caption-mono heading or other uppercase caption that would contain the name must be reworded or set without the transform.

## Layout

Phone first, one column, 16px gutter both on the page and inside the J-card. A fixed four-target tab bar (Jetzt, Kassetten, Verlauf, Mehr) sits at the bottom with a 2px top contour and safe-area padding. Rhythm: 8-10px inside key groups, 12-14px between song, place, state and keys on the J-card, 32px between sections.

The first phone viewport on Jetzt (390x844 and 320x640) holds the spine, the tape, the song, the saved place, the state and the start key above the tab bar; at 390 the three side keys also fit. On short screens (max-height 720px below 960px wide) the tape shrinks first (to 150px wide), then covers drop to 40px and spacing tightens, so state and key stay in view. Below 360px wide the spine caption is hidden and case spines and keys tighten.

From 960px the shell becomes two columns: a 232px left rail holding the brand and the tab bar (now a bordered paper panel with pill items), and the main area. On Jetzt the J-card is a sticky left column (340-460px, top 24px) and Als Nächstes, the promise and the shelf flow on the right. The cassette grows to 340px in the bay.

## Elevation & Depth

Flat by default. Depth is drawn: 2px ink contours separate surfaces, a 3px contour (or a 2px outer ring) marks the selected case, and dashed lines mark folds. There are no gradients, no glow and no blur lift on resting surfaces.

### Shadow Vocabulary
- **Key edge** (`box-shadow: 0 3px 0 var(--line)`): only under the ember start key, as the drawn bottom edge it travels onto. Pressed, and held while a command is pending, the key drops 3px and the edge goes to 0.
- **Selected ring** (`box-shadow: 0 0 0 2px var(--line)`): the inserted case on the shelf and the selected tape pick; a contour, not a shadow.
- **Floating layer** (`box-shadow: 0 20px 60px rgb(0 0 0 / 0.35)`): sheets (dialogs) only, because they float over the page.

### Named Rules
**The One Key Edge Rule.** The start key is the only element with a drawn bottom edge, and the edge exists to show travel: up = ready, down = pressed or pending. Side keys, spines and tabs press 1px into a sunk fill instead.

**The Contour Not Shadow Rule.** A resting card, list, panel or case is separated by its 2px contour on card stock, never by a soft shadow.

## Shapes

Shape carries role. Pills (999px) are actions: keys, the spine's "Kassette wechseln", tags, segmented choices, device and volume controls, tab icons. Rounded rectangles are objects: the J-card and sheets (18px), side-key tiles (16px), shelf cases and the empty bay (12px), lists, panels, notices and case spines (10px), covers (8px). Squares (2px corners) are state: the spine lamp, the state square, section squares.

Line form is vocabulary. Solid 2px = drawn edge. Dashed = the J-card fold below the bay, a disabled key, a waiting state, a pending start key, a warning notice, the remaining part of the progress track (6px dash, 5px gap). Dotted = estimate (state square and notice outline; estimated progress fills in 2px strokes). 1px hairlines divide list rows; 1.5px outlines tags and the guest chip.

The cassette is an SVG drawing (320x200 viewBox): smoked shell with 12px corners, rim, four screws, a paper label with a station-band stripe, ruled lines and a boxed side "A", a window with two reels and toothed hubs, a trapezoid foot with two holes and a pad. Its label name is fitted to the label width.

## Components

### Buttons (keys)
Drawn pill keys with a heavy label.
- **Shape:** pill (999px), 2px contour, 48px minimum height, 0 20px padding.
- **Default:** paper face, ink label 700. Hover and press fill sunk; press moves 1px down.
- **Start key:** ember face, ink label in Title type, 60px high (56px on short screens), play or pause icon 26px, the one key edge. While a command runs it stays down, dashed, on ember-soft.
- **Held (aria-pressed):** ink face, paper label.
- **Danger:** paper face, error-red label and contour.
- **Disabled:** dashed contour, transparent face, ink-quiet label; opacity stays 1 so the label stays readable.
- **Text action:** ink text with a 2px ember underline.
- **Focus:** 3px focus-blue outline, 3px offset.

### Side keys (Weiter, Favorit, Nie wieder)
Three equal tiles in a row (8px gap), 56px high, 16px corners, 2px contour, icon 22px above a 0.8125rem label. Held on (Favorit, Nie wieder): the tile turns ink and the icon fills ember.

### J-card (signature)
The Jetzt surface. Paper card, 2px contour, 18px corners, clipped. Top to bottom:
- **Spine:** an ink band (light band at night, because it is drawn in ink) with the lamp square, the mono counter "000" and caption "VON 400 GEHÖRT", and the "Kassette wechseln" pill in a paper contour on the right (focus outline turns ember here). A dashed paper chip marks guest mode.
- **Bay:** card-stock well holding the cassette (250px; 340px on desktop; 150px on short screens), closed by a 2px dashed fold line. Empty: a dashed 12px frame "Leg eine Kassette ein". Inserted but not started: a dashed ember-text pill in mono capitals "Eingelegt · noch nicht gestartet".
- **Front:** 48px cover in a 2px contour, song title (Headline), artist, tags; the progress track; the state square and word with one sentence; the start key; the three side keys; volume and device.

### Cassette (signature)
Decorative SVG, `aria-hidden`. Reels are area-proportional to the heard share (radius 15-33). Motion: hubs turn every 2.4s while playing and every 7s while waiting; on insert the tape drops into the bay once (620ms, 760ms after a swap) with the shared ease-out. All motion stops under reduced motion.

### Case spines (Kassette wechseln)
A sheet of cases, one per row, seen from the spine: 68px high, 10px corners, 2px contour, a 10px station-band strip on the left, the station name in marker, the mono count "x von y gehört", and a pill on the right ("Einlegen" or "Im Fach"). The case in the bay gets a 3px contour and an ink-filled "Im Fach" pill. Choosing closes the sheet, the tape drops into the bay and the start key gets focus.

### State line and progress
- **State:** a 14px square plus the state word in caption-mono capitals and a plain sentence. Filled green = confirmed; hollow = held/paused; dashed = waiting; dotted = estimate; red square with "!" (18px) = failed. The spine lamp follows the same grammar in ember (filled = running, hollow = held, dashed = waiting).
- **Progress:** an 8px track; the heard part is solid ink, the rest a dashed rule-strong line; mono times below ("1:37 gespeichert", "3:40").

### Chips (tags)
Pills with a 1.5px rule-strong outline and ink-soft 700 label at 0.8125rem: song origin ("Aus der Kassette"). Recommendation is ink-filled; favourite takes an ember outline. Record facts ("noch nicht gezählt, kein Verlauf importiert") are plain quiet text without an outline.

### Section headings
Caption-mono capitals with a 12px ember square in a 2px contour before the text, on a 2px ink rule.

### Lists and panels
Lists: paper, 2px ink contour, 10px corners, 1px hairlines between rows, song titles in pen blue, mono queue numbers. Panels and notices: paper, 2px rule-colour contour, 10px corners; warning = dashed amber on amber-soft; error = solid red on red-soft; estimate = dotted rule-strong.

### Navigation
Bottom tab bar on paper with a 2px top contour; each target is a 22px icon in a pill and a 0.8125rem label. Current: the icon pill fills ink with a paper icon and the label goes 800 (shape plus weight, not colour). From 960px the bar is a 2px-contoured paper panel with 18px corners in the left rail; items become full pills and the current one fills ink.

### Inputs and choices
Device select and volume keys are 2px-contoured pills on paper; focus-within draws the 3px focus outline. Segmented choices are a contoured pill row; the chosen option is an ink-filled pill at 800. Caret is ember; native accents are ink.

## Do's and Don'ts

### Do:
- **Do** draw every card, list, key, sheet and case spine with a 2px contour (`--line`) on paper.
- **Do** give each state exactly one ember key, and keep the song, the place and the state directly above it.
- **Do** carry state as square plus word: filled, hollow, dashed, dotted or "!", with a sentence. The owner has protanomaly; colour is never the only carrier.
- **Do** make the metaphor carry facts: reels = heard share of the round, counter = songs heard, label = station name, and print each fact as text nearby.
- **Do** set every number in JetBrains Mono with tabular, slashed-zero numerals.
- **Do** write "true-shuffle" in lower case with a hyphen everywhere, and keep the interface German.
- **Do** keep pills for actions, rounded rectangles for objects and squares for state.
- **Do** keep the tape shrinking first on short screens so state and start key stay in the first viewport.

### Don't:
- **Don't** name the reference film or use its title, logo, marks or imagery.
- **Don't** build a device around the cassette (the 1.3 brass deck, the PR #42 walkman); the cassette sits in its J-card.
- **Don't** offer a design picker or alternate looks; illumination is Hell, Dunkel or Automatisch only.
- **Don't** use confirmed green for anything other than confirmed playback.
- **Don't** put a second ember-filled key on a screen or use ember as a panel background.
- **Don't** give resting cards, lists or panels soft drop shadows, or any element other than the start key a drawn bottom edge.
- **Don't** set body text, keys, headings or precise numbers in Permanent Marker.
- **Don't** let an uppercase transform reach the brand name, and don't capitalise "true-shuffle" anywhere.
- **Don't** let a song tag claim more than was recorded.
