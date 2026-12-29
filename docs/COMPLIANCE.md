# Regel-Schalter

Unter **Mehr → App → Regel-Schalter** steht die aktuelle Einstellung für alle angemeldeten Hörer.
Die Anmeldeliste und die Zuordnung für Home Assistant erteilen keine Adminrechte.
Nur wer die Worker-Konfiguration verwaltet, kann die optionale Textvariable
`COMPLIANCE` ändern. Die App hat dafür keinen Schreibzugriff.

Die Variable enthält durch Kommas getrennte Paare aus Name und `on` oder `off`.
Eine fehlende Variable oder ein fehlender Name lässt den jeweiligen Standard gelten.
Nur gültige Paare werden berücksichtigt. Bei Wiederholungen zählt das letzte gültige Paar.
Die App zeigt den wirksamen Stand nach einer Aktualisierung von `/api/state`.
Die Schalter geben Funktionen frei, sie richten keine fehlenden Dienste oder Schlüssel ein.

| Name | Standard | Wirkung bei abweichender Einstellung |
| --- | --- | --- |
| `ai` | on | Keine KI-Vorschläge oder Genreschätzungen über Claude oder Workers AI |
| `deezer_preview` | on | Keine neuen Deezer-Hörproben im Verlauf |
| `external_discovery` | on | Entdeckung überspringt Last.fm und Deezer, Spotify bleibt nutzbar |
| `remote` | on | Kurzbefehle und Schlüsselverwaltung pausieren |
| `ha_resume` | on | Fortsetzen über Home Assistant pausiert |
| `native_ma_bridge` | on | Native Music-Assistant-Brücke und ihr Hintergrundabgleich pausieren |
| `profile_import_plays` | on | Hörprofil und Uploads einzelner Wiedergaben pausieren, Songzählungen bleiben importierbar |
| `favorite_heart` | on | „Öfter spielen“ ersetzt das Herz auf Jetzt. Die Bewertung gilt weiter für alle Kassetten und die Playlist „TrueShuffle Likes“ |

Als Beispiel schaltet `ai=off, favorite_heart=off` nur die KI aus und ändert die
Beschriftung auf Jetzt. Zum Zurücksetzen die vorherige Konfiguration wiederherstellen.
Das Paket setzt keine Variable. Die Verweise unter Mehr sind Prüfthemen für den Betreiber.

Die Einstellungen liegen außerhalb der Hörer-Datenbanken. Sie ändern weder Schlüssel,
Importseiten, Bewertungen noch laufende Sitzungen. Bestehende, ausdrücklich ausgelöste
Funktionen zum Ersetzen oder Löschen von Daten bleiben davon unabhängig.
Bei ausgeschaltetem Hörprofil muss der Hörer vor einem neuen Import ausdrücklich bestätigen, dass die Song-Summen den Import ersetzen. Alte Einzelwiedergaben bleiben gespeichert, zählen danach auch bei erneuter Freigabe nicht mehr und die Genreschätzung wird entfernt. Der Server prüft die Bestätigung bei jedem Block.

Bereits gestartete Anfragen und schon an einen Browser ausgegebene Medienadressen
lassen sich durch eine spätere Änderung nicht zurückrufen. Bei einer erneuten Freigabe
kann der Hintergrundabgleich gespeicherte Aufträge wieder aufnehmen.

Für gesperrte API-Funktionen liefert der Worker HTTP 423 mit `off`, `why` und dem
Fehlercode `feature_off`. Gemischte Entdeckungsaufträge überspringen nur die gesperrten
Quellen. Der Schalterstand läuft in der vorhandenen Zustandsantwort mit und erfordert
keine zusätzliche Datenbankabfrage.
