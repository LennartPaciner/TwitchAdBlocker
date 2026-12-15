<div align="center">

# TwitchAdBlocker

**The stream keeps playing while Twitch serves ads.**

![Firefox](https://img.shields.io/badge/Firefox-userscript-FF7139?logo=firefoxbrowser&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-no_dependencies-F7DF1E?logo=javascript&logoColor=black)
![Twitch](https://img.shields.io/badge/only_for-twitch.tv-9146FF?logo=twitch&logoColor=white)

[About](#about) · [How it works](#how-it-works) · [Installation](#installation) · [Limitations](#limitations) · [Troubleshooting](#troubleshooting)

</div>

---

## About

Twitch inserts ads directly into the video stream, so regular ad blockers can't simply hide them. Many Twitch scripts cut the ads out instead, but that often leaves you with a black or frozen picture until the ad break is over.

This userscript puts the real live video where the ads would be. Picture and sound keep going, sometimes at a lower resolution for a moment while it switches.

| | Cutting ads out | This script |
|---|---|---|
| **During ads** | black or frozen picture | live stream keeps playing |
| **Player reloads** | often needed | only as a last resort |
| **Third-party servers (proxies)** | none | none |

## How it works

A Twitch stream is made of short video segments, usually 2 seconds long. Twitch numbers them across the whole channel, and **the same number is the same video for every viewer**. When an ad displaces a segment, it can therefore be filled in from a second connection.

```mermaid
flowchart LR
    A["Your stream<br/>101 · 102 · ad · ad · 105"] --> S{{"Script"}}
    B["Backup stream<br/>101 · 102 · 103 · 104 · 105"] --> S
    S --> P["Player<br/>101 · 102 · 103 · 104 · 105"]
    style A fill:#3a1d1d,stroke:#e5484d,color:#fff
    style B fill:#1d2b3a,stroke:#4a9eff,color:#fff
    style S fill:#9146ff,stroke:#9146ff,color:#fff
    style P fill:#1d3a26,stroke:#46a758,color:#fff
```

1. **Read:** The script reads the segment lists (playlists) that the Twitch player loads.
2. **Prepare:** When you open a channel, it starts two signed-out backup connections.
3. **Replace:** When ads begin, it swaps the ad segments for the real segments with the same numbers.
4. **Fall back:** If a backup has ads too, it tries other connection types and opens fresh ones.
5. **Return:** After the ads, you are back on your own stream.

While Twitch is serving ads, the player shows **"Werbung blockiert"** (ads blocked) in the top left corner. It can stay there for a few minutes, even though you are already watching the normal stream.

## Installation

1. Install [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/) in Firefox.
2. Turn off other Twitch ad blockers, including old vaft scripts and the uBlock filter `twitch-videoad`. uBlock Origin itself can stay on.
3. Create a new script in Violentmonkey, paste the contents of [`twitch-adblock.user.js`](twitch-adblock.user.js) and save.
4. Reload Twitch. The console (<kbd>F12</kbd>) now shows `[TAB] aktiv`.

To update, replace the script's contents in Violentmonkey. There are no automatic updates.

## Limitations

- **No guarantee:** If every connection has ads, the picture freezes and the player shows "Warte auf werbefreien Stream …" (waiting for an ad-free stream).
- **1080p at most:** 1440p can't be selected on 1440p channels, because the backups need the H.264 video format.
- **Live streams only:** Ads in recordings (VODs) and on the mobile site are not blocked.
- **Twitch changes:** The script may need adjustments at any time.

## Troubleshooting

On the Twitch tab, click the Violentmonkey icon and choose **Diagnose kopieren** ("copy diagnostics"). The report is now in your clipboard. `twitchAdblock.status()` in the console shows the same.

The report shows the state of every backup and the most recent events. The script's own messages are in German.

| Problem | Solution |
|---|---|
| `[TAB] aktiv` is missing | Check that the script is enabled in Violentmonkey, then reload Twitch. |
| `Ein anderer Twitch-Blocker läuft schon` | Another Twitch ad blocker is running. Turn it off. |
| `aktiv (ohne GM_xmlhttpRequest)` | Paste the complete script header, including the `@grant` lines. |
| All backups keep showing `Werbung` (ads) | Try other entries in `BACKUP_TYPES`, such as `embed/web`, `site/ps4` or `thunderdome/web`. |

<details>
<summary><b>For developers</b></summary>

<br>

| File | Contents |
|---|---|
| `twitch-adblock.user.js` | the complete script |
| `tests/test.html` | tests with simulated ad breaks, just open it in Firefox |
| `tests/fixtures.js` | optional playlist recordings of your own, not checked in |

Script structure:

- `createCore`: reads and assembles playlists, without network access
- `workerMain`: runs inside Twitch's video worker and manages the backups
- `pageMain`: shows the player notice, recovers from freezes and hides separate ad videos

</details>
