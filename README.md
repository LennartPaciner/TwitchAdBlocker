<div align="center">

# TwitchAdBlocker

**Der Stream läuft weiter, während Twitch Werbung schickt.**

![Firefox](https://img.shields.io/badge/Firefox-Userscript-FF7139?logo=firefoxbrowser&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-ohne_Abhängigkeiten-F7DF1E?logo=javascript&logoColor=black)
![Twitch](https://img.shields.io/badge/nur_für-twitch.tv-9146FF?logo=twitch&logoColor=white)

[Worum es geht](#worum-es-geht) · [So funktioniert es](#so-funktioniert-es) · [Installation](#installation) · [Grenzen](#grenzen) · [Fehlersuche](#fehlersuche)

</div>

---

## Worum es geht

Twitch baut Werbung direkt in den Videostream ein. Normale Adblocker können sie deshalb nicht einfach ausblenden. Viele Twitch-Skripte schneiden sie heraus, dann bleibt das Bild aber oft schwarz oder hängt, bis die Werbung vorbei ist.

Dieses Userscript setzt stattdessen das echte Live-Video an die Stelle der Werbung. Bild und Ton laufen weiter, beim Umschalten manchmal kurz in niedrigerer Auflösung.

| | Werbung herausschneiden | Dieses Skript |
|---|---|---|
| **Während der Werbung** | schwarzes oder stehendes Bild | Live-Stream läuft weiter |
| **Player neu laden** | oft nötig | nur im Notfall |
| **Fremde Server (Proxys)** | keine | keine |

## So funktioniert es

Ein Twitch-Stream besteht aus kurzen Videosegmenten von meist 2 Sekunden. Twitch nummeriert sie für den ganzen Kanal, und **dieselbe Nummer ist bei jedem Zuschauer dasselbe Video**. Fehlt ein Segment wegen Werbung, lässt es sich also aus einer zweiten Verbindung ersetzen.

```mermaid
flowchart LR
    A["Dein Stream<br/>101 · 102 · Werbung · Werbung · 105"] --> S{{"Skript"}}
    B["Backup-Stream<br/>101 · 102 · 103 · 104 · 105"] --> S
    S --> P["Player<br/>101 · 102 · 103 · 104 · 105"]
    style A fill:#3a1d1d,stroke:#e5484d,color:#fff
    style B fill:#1d2b3a,stroke:#4a9eff,color:#fff
    style S fill:#9146ff,stroke:#9146ff,color:#fff
    style P fill:#1d3a26,stroke:#46a758,color:#fff
```

1. **Mitlesen:** Das Skript liest die Segmentlisten (Playlists), die der Twitch-Player lädt.
2. **Vorbereiten:** Beim Öffnen eines Kanals startet es zwei abgemeldete Backup-Verbindungen.
3. **Einsetzen:** Beginnt Werbung, ersetzt es die Werbesegmente durch die echten Segmente mit derselben Nummer.
4. **Ausweichen:** Hat ein Backup selbst Werbung, probiert es andere Verbindungsarten und öffnet frische.
5. **Zurückkehren:** Nach der Werbung läuft wieder dein eigener Stream.

Solange Twitch Werbung schickt, steht oben links im Player **„Werbung blockiert“**. Das können auch mal ein paar Minuten sein, obwohl du längst das normale Bild siehst.

## Installation

1. [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) in Firefox installieren.
2. Andere Twitch-Blocker abschalten, auch alte vaft-Skripte und den uBlock-Filter `twitch-videoad`. uBlock Origin selbst kann bleiben.
3. In Violentmonkey ein neues Skript anlegen, den Inhalt von [`twitch-adblock.user.js`](twitch-adblock.user.js) einfügen und speichern.
4. Twitch neu laden. In der Konsole (<kbd>F12</kbd>) steht jetzt `[TAB] aktiv`.

Für ein Update den Inhalt des Skripts in Violentmonkey ersetzen. Automatische Updates gibt es nicht.

## Grenzen

- **Keine Garantie:** Haben alle Verbindungen Werbung, steht das Bild, und es erscheint „Warte auf werbefreien Stream …“.
- **Höchstens 1080p:** Auf 1440p-Kanälen ist 1440p nicht auswählbar, weil die Backups das Videoformat H.264 brauchen.
- **Nur Livestreams:** Werbung in Aufzeichnungen (VODs) und auf der mobilen Seite bleibt.
- **Twitch ändert sich:** Das Skript kann jederzeit Anpassungen brauchen.
- **Nutzungsbedingungen:** Adblocker verstoßen gegen die Regeln von Twitch. Nutzung auf eigenes Risiko.

## Fehlersuche

In der Konsole ausführen:

```js
twitchAdblock.status()
```

Die Ausgabe zeigt den Zustand aller Backups und die letzten Ereignisse.

| Problem | Lösung |
|---|---|
| `[TAB] aktiv` fehlt | Prüfen, ob das Skript in Violentmonkey eingeschaltet ist, dann Twitch neu laden. |
| „Ein anderer Twitch-Blocker läuft schon“ | Den anderen Blocker abschalten. |
| `aktiv (ohne GM_xmlhttpRequest)` | Den Kopf des Skripts mit den `@grant`-Zeilen vollständig einfügen. |
| Alle Backups zeigen dauerhaft `Werbung` | In `BACKUP_TYPES` andere Einträge probieren, zum Beispiel `embed/web`, `site/ps4` oder `thunderdome/web`. |

<details>
<summary><b>Für Entwickler</b></summary>

<br>

| Datei | Inhalt |
|---|---|
| `twitch-adblock.user.js` | das komplette Skript |
| `tests/test.html` | Tests mit simulierten Werbepausen, einfach in Firefox öffnen |
| `tests/fixtures.js` | optionale eigene Playlist-Mitschnitte, nicht eingecheckt |

Aufbau des Skripts:

- `createCore`: Playlists lesen und zusammensetzen, ohne Netzwerkzugriff
- `workerMain`: läuft im Video-Worker von Twitch, verwaltet die Backups
- `pageMain`: Hinweis im Player, Neustart bei Hängern, separate Werbevideos ausblenden

</details>

## Danke

Die Technik baut auf [scamorza/TwitchAdBlock](https://github.com/scamorza/TwitchAdBlock) und [pixeltris/TwitchAdSolutions](https://github.com/pixeltris/TwitchAdSolutions) auf, beide unter MIT-Lizenz. Der Lizenztext steht im Kopf des Skripts.

Dieses Projekt steht in keiner Verbindung zu Twitch.
