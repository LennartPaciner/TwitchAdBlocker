# TwitchAdBlocker

Privates Firefox-Userscript. Es ersetzt Werbung in Twitch-Livestreams durch die echten Live-Segmente, sodass der Stream weiterläuft.

## Installation

1. [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) in Firefox installieren.
2. Andere Twitch-Blocker abschalten, auch alte vaft-Skripte und den uBlock-Filter `twitch-videoad`. uBlock Origin selbst kann bleiben.
3. Violentmonkey öffnen, **+** → **Neu**, den Inhalt von `twitch-adblock.user.js` einfügen und speichern.
4. Twitch neu laden. In der Konsole (F12) steht `[TAB] aktiv`.

Steht dort `aktiv (ohne GM_xmlhttpRequest)`, fehlt dem Skript die Berechtigung für Anfragen außerhalb der Seite.

## Funktionsweise

Twitch nummeriert Live-Segmente kanalweit. Segment N ist in jeder Session dieselbe Datei. Verdrängt Werbung ein Segment, holt das Skript es aus einer zweiten, abgemeldeten Session (`BACKUP_TYPES`). Haben alle Sessions Werbung, öffnet es frische.

## Grenzen

- 1440p-Kanäle laufen mit höchstens 1080p, weil Backups nur in H.264 verfügbar sind.
- Findet sich kein werbefreier Stream, steht das Bild, und der Hinweis „Warte auf werbefreien Stream …“ erscheint.
- Werbung in Aufzeichnungen (VODs) wird nicht blockiert.

## Wenn etwas hakt

In der Konsole `twitchAdblock.status()` ausführen. Die Ausgabe zeigt den Zustand aller Backups und die letzten Ereignisse.

Zeigen alle Backups dauerhaft `Werbung`, hat Twitch etwas geändert. Dann zuerst andere Einträge in `BACKUP_TYPES` probieren, zum Beispiel `embed/web`, `site/ps4` oder `thunderdome/web`.

## Tests

`tests/test.html` in Firefox öffnen. Eigene Playlist-Mitschnitte können in `tests/fixtures.js` liegen (wird nicht eingecheckt).
