// ==UserScript==
// @name         Twitch Adblock (privat)
// @namespace    private.twitch-adblock
// @version      1.0.2
// @description  Ersetzt Werbesegmente im Twitch-Livestream nahtlos durch die echten Live-Segmente
// @match        https://www.twitch.tv/*
// @run-at       document-start
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        unsafeWindow
// @grant        GM_registerMenuCommand
// @grant        GM_setClipboard
// @connect      twitch.tv
// @connect      ttvnw.net
// ==/UserScript==

/*
 * Funktionsweise
 *   Twitch nummeriert Live-Segmente kanalweit (EXT-X-TWITCH-LIVE-SEQUENCE). Segment N ist in jeder
 *   Session dasselbe Video. Verdrängt Werbung im Stream des Players Segment N, wird N aus einer
 *   zweiten, abgemeldeten Session eingesetzt. Der Player sieht eine lückenlose Playlist.
 *
 * Aufbau
 *   createCore   Playlist-Logik ohne Nebenwirkungen (siehe tests/test.html)
 *   workerMain   läuft im Video-Worker von Twitch und fängt dort fetch ab
 *   pageMain     läuft in der Seite: Worker-Hook, Hinweis, Wächter, separate Werbevideos
 *   ganz unten   Userscript-Seite: verschickt die Backup-Anfragen über GM_xmlhttpRequest
 *
 * Idee und Teile der Technik: https://github.com/scamorza/TwitchAdBlock und
 * https://github.com/pixeltris/TwitchAdSolutions, beide unter MIT-Lizenz:
 *
 *   Copyright (c) 2020-present TwitchAdSolutions Contributors
 *   Copyright (c) 2026-present TwitchAdBlock Contributors
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
 *   and associated documentation files (the "Software"), to deal in the Software without
 *   restriction, including without limitation the rights to use, copy, modify, merge, publish,
 *   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
 *   Software is furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all copies or
 *   substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
 *   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 *   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 *   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

// ------------------------------------------------------------------------------------------------
// Playlist-Logik
// ------------------------------------------------------------------------------------------------
function createCore() {
    const WINDOW_SECONDS = 30;   // so viel Video listet Twitch selbst auf
    const KEEP = 64;             // so viele Nummern unterhalb des Fensters bleiben gemerkt
    const EMPTY_URL = 'https://www.twitch.tv/__tab_empty__/';

    function parseAttributes(line) {
        const out = {};
        const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
        const body = line.slice(line.indexOf(':') + 1);
        let m;
        while ((m = re.exec(body))) { out[m[1]] = m[2].replace(/^"|"$/g, ''); }
        return out;
    }

    // ---- Master-Playlist ----
    function parseMaster(text) {
        const lines = text.replace(/\r/g, '').split('\n');
        const variants = [];
        for (let i = 0; i < lines.length - 1; i++) {
            if (!lines[i].startsWith('#EXT-X-STREAM-INF')) { continue; }
            const a = parseAttributes(lines[i]);
            if (!a.RESOLUTION || !/^https?:/.test(lines[i + 1])) { continue; }
            variants.push({
                url: lines[i + 1].trim(),
                height: Number(a.RESOLUTION.split('x')[1]),
                fps: Math.round(Number(a['FRAME-RATE']) || 0),
                codecs: a.CODECS || ''
            });
        }
        return variants;
    }

    // Backups gibt es nur in H.264, und ein Codec-Wechsel mitten im Stream beendet die Wiedergabe.
    function keepAvcOnly(text) {
        const isAvc = (line) => /CODECS="[^"]*avc/.test(line);
        const lines = text.replace(/\r/g, '').split('\n');
        if (!lines.some((l) => l.startsWith('#EXT-X-STREAM-INF') && isAvc(l))) { return text; }
        const out = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-STREAM-INF') && /RESOLUTION=/.test(line) && !isAvc(line)) {
                const group = parseAttributes(line).VIDEO;
                if (group && out.length && out[out.length - 1].startsWith('#EXT-X-MEDIA') &&
                    out[out.length - 1].includes('GROUP-ID="' + group + '"')) { out.pop(); }
                i++;
                continue;
            }
            out.push(line);
        }
        return out.join('\n');
    }

    // Reihenfolge: gleiche Auflösung und Bildrate, gleiche Auflösung, dann die nächstkleinere.
    function rankVariants(variants, want) {
        const height = want ? want.height : 720;
        const score = (v) => (v.height === height ? (want && v.fps === want.fps ? 0 : 1)
            : v.height < height ? 10 + height - v.height : 5000 + v.height);
        return variants.filter((v) => !v.codecs || v.codecs.includes('avc'))
            .sort((a, b) => score(a) - score(b));
    }

    // ---- Medien-Playlist ----
    function parseMedia(text) {
        const out = { items: [], mediaSeq: null, targetDur: 0, version: 3, ended: false,
                      hasAds: false, headIsAd: false, hasAdSegments: false };
        let seq = null, raw = 0, dur = 0, live = false, pdt = null, map = null, disc = false, prevLive = false;
        for (const line of text.replace(/\r/g, '').split('\n')) {
            if (!line) { continue; }
            if (line[0] !== '#') {
                // Werbung hat keine Live-Nummer. Nach Werbung gilt erst wieder die nächste
                // ausdrücklich angegebene Nummer.
                if (!live) { seq = null; out.hasAdSegments = true; }
                out.items.push({ seq, raw, url: line, dur, live, pdt, map, disc: disc && live && prevLive });
                out.headIsAd = !live;
                prevLive = live;
                if (seq !== null) { seq++; }
                raw++;
                pdt = null; disc = false; live = false;
            } else if (line.startsWith('#EXTINF:')) {
                const comma = line.indexOf(',');
                dur = parseFloat(line.slice(8)) || 0;
                live = comma >= 0 && line.slice(comma + 1).trim() === 'live';
            } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
                pdt = Date.parse(line.slice(25)) || null;
            } else if (line.startsWith('#EXT-X-TWITCH-LIVE-SEQUENCE:')) {
                seq = parseInt(line.slice(28), 10);
                disc = disc && prevLive;
                if (isNaN(seq)) { seq = null; }
            } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
                raw = parseInt(line.slice(22), 10) || 0;
                out.mediaSeq = raw;
            } else if (line.startsWith('#EXT-X-TWITCH-PREFETCH:')) {
                // Kurz vor einer Werbepause steht hinter einer Trennmarke schon das erste
                // Werbesegment als Hinweis, ohne neue Live-Nummer.
                if (disc) { seq = null; }
                if (seq !== null) {
                    out.items.push({ seq, raw, url: line.slice(23), hint: true, map });
                    seq++;
                }
                raw++;
            } else if (line === '#EXT-X-DISCONTINUITY') {
                disc = true;
            } else if (line.startsWith('#EXT-X-MAP:')) {
                map = line.slice(11);
            } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
                out.targetDur = parseInt(line.slice(22), 10) || 0;
            } else if (line.startsWith('#EXT-X-VERSION:')) {
                out.version = parseInt(line.slice(15), 10) || 3;
            } else if (line.startsWith('#EXT-X-ENDLIST')) {
                out.ended = true;
            }
        }
        out.hasAds = out.hasAdSegments || text.includes('stitched');
        return out;
    }

    // ---- Segmenttabelle einer Qualitätsstufe ----
    // bySeq: Nummer -> Quellen. served: was der Player schon bekommen hat; das ändert sich nie mehr.
    function newLedger() {
        return { bySeq: new Map(), hints: new Map(), served: new Map(), last: null, from: null,
                 top: null, floor: -1, targetDur: 0, version: 3, endedAt: null };
    }

    function absorb(ledger, model, source, height) {
        let added = 0;
        for (const it of model.items) {
            if (it.seq === null || it.seq < ledger.floor) { continue; }
            const table = it.hint ? ledger.hints : ledger.bySeq;
            let entry = table.get(it.seq);
            if (!entry) { table.set(it.seq, entry = {}); }
            if (it.hint) {
                if (!entry[source]) { entry[source] = { url: it.url, height }; }
                continue;
            }
            if (!entry[source]) {
                entry[source] = { url: it.url, dur: it.dur, pdt: it.pdt, map: it.map, disc: it.disc, height };
            }
            if (ledger.last === null || it.seq > ledger.last) { ledger.last = it.seq; added++; }
        }
        ledger.version = Math.max(ledger.version, model.version);
        if (source === 'main' || !ledger.targetDur) { ledger.targetDur = model.targetDur; }
        if (source === 'main' && model.ended) { ledger.endedAt = ledger.last; }
        return added;
    }

    // Der eigene Stream zuerst, sonst das Backup mit der besten Auflösung.
    function pickSource(entry) {
        if (entry.main) { return 'main'; }
        let best = null;
        for (const key of Object.keys(entry)) {
            if (best === null || (entry[key].height || 0) > (entry[best].height || 0)) { best = key; }
        }
        return best;
    }

    function freeze(ledger, seq) {
        let s = ledger.served.get(seq);
        const entry = ledger.bySeq.get(seq);
        if (!s) { ledger.served.set(seq, s = { source: null, pdt: null }); }
        // Ein Vorab-Hinweis legt die Quelle fest, bevor das Segment selbst gelistet ist.
        if (!s.fixed) {
            if (!s.source || !entry[s.source]) { s.source = pickSource(entry); }
            s.fixed = true;
            const prev = ledger.served.get(seq - 1);
            const prevEntry = ledger.bySeq.get(seq - 1);
            const item = entry[s.source];
            if (prev && prev.fixed && prevEntry) {
                // Die Uhren zweier Sessions weichen leicht ab, daher läuft eine eigene weiter.
                s.pdt = prev.pdt + Math.round(prevEntry[prev.source].dur * 1000);
            } else {
                s.pdt = Math.max(item.pdt || Date.now(), ledger.top ? ledger.top.pdt + 1 : 0);
            }
        }
        if (!ledger.top || seq > ledger.top.seq) { ledger.top = { seq, pdt: s.pdt }; }
        return s;
    }

    // Eine unverändert durchgereichte Playlist: merken, was der Player jetzt kennt.
    function markServedRaw(ledger, model) {
        for (const it of model.items) {
            if (it.seq === null || it.seq < ledger.floor) { continue; }
            if (it.hint) {
                if (!ledger.served.has(it.seq)) { ledger.served.set(it.seq, { source: 'main', pdt: null }); }
                continue;
            }
            ledger.served.set(it.seq, { source: 'main', pdt: it.pdt || Date.now(), fixed: true });
            if (!ledger.top || it.seq > ledger.top.seq) { ledger.top = { seq: it.seq, pdt: it.pdt || Date.now() }; }
        }
        const first = model.items.find((it) => it.seq !== null && !it.hint);
        if (first) { ledger.from = first.seq; prune(ledger); }
    }

    function prune(ledger) {
        const floor = ledger.from - KEEP;
        if (floor <= ledger.floor) { return; }
        for (const table of [ledger.bySeq, ledger.hints, ledger.served]) {
            for (const key of table.keys()) { if (key < floor) { table.delete(key); } }
        }
        ledger.floor = floor;
    }

    // Leeres Platzhalter-Segment, damit die Playlist weiterläuft, solange niemand Live-Video hat.
    function addFiller(ledger, seconds) {
        const seq = ledger.last + 1;
        ledger.bySeq.set(seq, { filler: { url: EMPTY_URL + seq + '.ts', dur: seconds, pdt: null, map: null, height: 0 } });
        ledger.last = seq;
        return seq;
    }

    // Höchste Nummer, die ohne Lücke an das schon Ausgelieferte anschließt.
    function contiguousTop(ledger) {
        let seq = ledger.top ? ledger.top.seq : ledger.last;
        if (!ledger.bySeq.has(seq)) { return ledger.last; }
        while (ledger.bySeq.has(seq + 1)) { seq++; }
        return seq;
    }
    const hasHole = (ledger) => ledger.last !== null && contiguousTop(ledger) < ledger.last;

    // Baut die Playlist für den Player. Mit patient endet sie vor einer Lücke, statt sie zu
    // überspringen. offset verschiebt die Live-Nummern auf seine Zählung.
    function render(ledger, offset, useHints, patient) {
        if (ledger.last === null) { return null; }
        const durOf = (seq) => {
            const e = ledger.bySeq.get(seq);
            const s = ledger.served.get(seq);
            return e[(s && s.fixed) ? s.source : pickSource(e)].dur || 2;
        };
        const hi = patient ? contiguousTop(ledger) : ledger.last;
        let lo = hi, total = durOf(hi);
        while (ledger.bySeq.has(lo - 1) && total + durOf(lo - 1) <= WINDOW_SECONDS) { lo--; total += durOf(lo); }
        // Rückwärts springende Nummern lassen den Player hängen.
        if (ledger.from !== null && lo < ledger.from) { lo = ledger.from; }
        if (lo > hi) { return null; }

        const body = [];
        let maxDur = 0, lastMap = null, prev = null, needsMap = false;
        for (let seq = lo; seq <= hi; seq++) {
            const s = freeze(ledger, seq);
            const item = ledger.bySeq.get(seq)[s.source];
            maxDur = Math.max(maxDur, item.dur);
            const mapChanged = item.map && item.map !== lastMap;
            const sizeChanged = prev && prev.height && item.height && prev.height !== item.height;
            if (prev && (item.disc || sizeChanged || (mapChanged && lastMap))) { body.push('#EXT-X-DISCONTINUITY'); }
            if (mapChanged) { body.push('#EXT-X-MAP:' + item.map); lastMap = item.map; needsMap = true; }
            body.push('#EXT-X-PROGRAM-DATE-TIME:' + new Date(s.pdt).toISOString());
            body.push('#EXTINF:' + (item.dur || 2).toFixed(3) + ',live');
            body.push(item.url);
            if (item.height) { prev = item; }
        }
        if (useHints) {
            for (let seq = hi + 1; seq <= hi + 2; seq++) {
                const hint = ledger.hints.get(seq);
                let s = ledger.served.get(seq);
                const source = s ? s.source : (hint && (useHints === 'main' ? (hint.main ? 'main' : null)
                    : pickSource(Object.fromEntries(Object.entries(hint).filter(([k]) => k !== 'main')))));
                // Ein Wechsel der Auflösung braucht eine Trennmarke, die ein Hinweis nicht hat.
                if (!hint || !source || !hint[source] || (prev && prev.height !== hint[source].height)) { break; }
                if (!s) { ledger.served.set(seq, { source, pdt: null }); }
                body.push('#EXT-X-TWITCH-PREFETCH:' + hint[source].url);
            }
        }
        if (ledger.endedAt !== null && hi >= ledger.endedAt) { body.push('#EXT-X-ENDLIST'); }
        ledger.from = lo;
        prune(ledger);
        return ['#EXTM3U',
            '#EXT-X-VERSION:' + Math.max(ledger.version, needsMap ? 6 : 3),
            '#EXT-X-TARGETDURATION:' + Math.max(ledger.targetDur, Math.ceil(maxDur)),
            '#EXT-X-MEDIA-SEQUENCE:' + (lo + offset),
            '#EXT-X-TWITCH-LIVE-SEQUENCE:' + lo,
            ...body, ''].join('\n');
    }

    // Notfall ohne jede Live-Nummer: Werbung bleibt gelistet, ihre Adressen werden aber leer
    // beantwortet. Eine leere Playlist würde den Kanal als offline anzeigen.
    function stripAds(text, onAdUrl) {
        const lines = text.replace(/\r/g, '').split('\n');
        const out = [];
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (line.startsWith('#EXT-X-DATERANGE') && /stitched|CLASS="twitch-ad|CLASS="twitch-trigger/.test(line)) { continue; }
            if (line.startsWith('#EXT-X-TWITCH-PREFETCH')) { continue; }
            if (line.startsWith('#EXTINF') && !/,live\s*$/.test(line)) {
                const url = lines.slice(i + 1).find((l) => l && l[0] !== '#');
                if (url) { onAdUrl(url); }
            }
            out.push(line);
        }
        return out.join('\n');
    }

    return { EMPTY_URL, parseMaster, keepAvcOnly, rankVariants, parseMedia, newLedger, absorb,
             markServedRaw, addFiller, hasHole, render, stripAds };
}

// ------------------------------------------------------------------------------------------------
// Im Video-Worker
// ------------------------------------------------------------------------------------------------
function workerMain(scope, init, core) {
    const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';   // öffentliche ID der Twitch-Webseite
    const TOKEN_QUERY = 'query PlaybackAccessToken($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) {' +
        ' streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature }' +
        ' videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature } }';
    // Die ersten WARM Typen werden vorab geöffnet, der Rest erst, wenn diese Werbung haben.
    const BACKUP_TYPES = ['mobile_feed/android', 'autoplay/android', 'site/ios', 'popout/web'];
    const WARM = 2;
    // Sessions, die gleichzeitig mit dem Player starten, bekommen meist dieselbe Werbung wie er,
    // kurz danach geöffnete oft nicht. So viele frische Sessions werden je Werbepause versucht.
    const FRESH_LIMIT = 12;
    const T = Object.assign({
        poll: 1000,          // Abstand der Backup-Abfragen während der Werbung
        pollAllDirty: 1500,  // dasselbe, wenn gerade kein Backup sauber ist
        warm: 20000,         // Lebenszeichen der Backups außerhalb der Werbung
        tail: 10000,         // so lange nach der Werbung noch Lücken füllen
        idle: 12000,         // Qualitätsstufe gilt danach als verlassen
        giveUp: 180000,      // so lange weitersuchen, wenn der Player steht
        retry: 30000,        // Pause nach einem Fehler beim Öffnen
        waitEmpty: 7000,     // Wartezeit auf das Backup, wenn noch nichts abgespielt wird
        waitMid: 1200,       // Wartezeit auf das Backup mitten im Stream
        waitFresh: 700,      // Wartezeit auf eine frische Backup-Playlist
        stall: 4000,         // ab dann gilt: kein Live-Video verfügbar
        hole: 6000           // so lange auf fehlende Segmente warten, bevor sie übersprungen werden
    }, init.timing);

    const realFetch = scope.fetch;
    const pending = new Map();
    const byUrl = new Map();        // Playlist-Adresse -> { stream, variant }
    const adUrls = new Map();       // Werbesegmente aus dem Notfallmodus
    let stream = null;
    let requestId = 0;

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const post = (type, data) => scope.postMessage(Object.assign({ tab: type }, data));
    const log = (text) => post('log', { text });

    // ---- Anfragen außerhalb der Seite, abgemeldet ----
    function remote(url, body) {
        return new Promise((resolve, reject) => {
            const id = ++requestId;
            const timer = setTimeout(() => { pending.delete(id); reject(new Error('Zeitüberschreitung')); }, 10000);
            pending.set(id, (answer) => {
                clearTimeout(timer);
                if (answer.status === 200) { resolve(answer.body); } else { reject(new Error('Status ' + answer.status)); }
            });
            post('request', { id, url, body });
        });
    }

    // ---- Backup-Sessions ----
    function openBackup(st, backup) {
        if (backup.opening || backup.variants || Date.now() < backup.retryAt) { return backup.opening || Promise.resolve(); }
        const [playerType, platform] = backup.type.split('/');
        backup.opening = (async () => {
            const answer = JSON.parse(await remote('https://gql.twitch.tv/gql', JSON.stringify({
                operationName: 'PlaybackAccessToken',
                query: TOKEN_QUERY,
                variables: { isLive: true, login: st.channel, isVod: false, vodID: '', playerType, platform }
            })));
            const token = answer.data && answer.data.streamPlaybackAccessToken;
            if (!token) { throw new Error('kein Token'); }
            const url = new URL('https://usher.ttvnw.net/api/v2/channel/hls/' + st.channel + '.m3u8');
            for (const [key, value] of Object.entries({ allow_source: 'true', fast_bread: 'true', platform,
                sig: token.signature, token: token.value })) { url.searchParams.set(key, value); }
            const variants = core.parseMaster(await remote(url.href));
            if (!variants.length) { throw new Error('keine Qualitätsstufen'); }
            backup.variants = variants;
            backup.state = 'offen';
        })().catch((err) => {
            backup.state = 'Fehler: ' + err.message;
            backup.retryAt = Date.now() + T.retry;
        }).then(() => { backup.opening = null; });
        return backup.opening;
    }

    // Liest eine Stufe einer Backup-Session. Ergebnis: geparste Playlist oder null.
    async function readBackup(backup, variant) {
        try {
            const model = core.parseMedia(await remote(variant.url));
            backup.misses = 0;
            backup.clean = !model.headIsAd && model.items.some((it) => it.seq !== null);
            backup.state = (backup.clean ? 'sauber' : 'Werbung') + ' (' + variant.height + 'p)';
            return model;
        } catch (err) {
            backup.clean = false;
            backup.state = 'Fehler: ' + err.message;
            if (++backup.misses >= 3) { backup.misses = 0; backup.variants = null; }
            return null;
        }
    }

    // Hält die Sessions wach. Die Werbung, mit der eine neue Session manchmal beginnt, läuft dabei
    // ab, bevor das Backup gebraucht wird.
    async function keepWarm(st) {
        while (st === stream) {
            if (Date.now() - st.lastSeen < T.idle && !st.lanes.some((lane) => lane.filling)) {
                await Promise.all(st.backups.slice(0, WARM).map(async (backup) => {
                    await openBackup(st, backup);
                    if (backup.variants) { await readBackup(backup, backup.variants[backup.variants.length - 1]); }
                }));
                report(st);
            }
            await sleep(T.warm);
        }
    }

    // ---- Lücken füllen ----
    function needsBackup(lane) {
        return lane.adAnnounced || lane.adAtHead || Date.now() - lane.lastAdAt < T.tail;
    }

    function take(lane, backup, variant, model) {
        // TS- und fMP4-Segmente lassen sich nicht mischen.
        const map = model.items.length ? !!model.items[0].map : null;
        if (lane.usesMap !== null && map !== null && map !== lane.usesMap) { return false; }
        core.absorb(lane.ledger, model, backup.type + '@' + variant.height, variant.height);
        return backup.clean;
    }

    async function fill(st, lane) {
        if (lane.filling) { return; }
        lane.filling = true;
        try {
            // Steht der Player schon, fragt er nicht mehr nach. Dann trotzdem weitersuchen.
            const wanted = () => Date.now() - lane.seen < (st.hold ? T.giveUp : T.idle);
            while (st === stream && needsBackup(lane) && wanted()) {
                let pick = lane.pick;
                if (pick) {
                    const model = await readBackup(pick.backup, pick.variant);
                    if (!model || !take(lane, pick.backup, pick.variant, model)) { pick = null; }
                }
                if (!pick) { pick = await search(st, lane); }
                if (pick && pick !== lane.pick) {
                    log('Backup: ' + pick.backup.type + ' in ' + pick.variant.height + 'p');
                }
                if (!pick && !lane.warned) { lane.warned = true; log('Alle Backups haben gerade Werbung, suche weiter'); }
                if (pick) { lane.warned = false; st.hold = false; }
                lane.pick = pick;
                report(st);
                await sleep(pick ? T.poll : T.pollAllDirty);
            }
        } finally {
            lane.filling = false;
            lane.pick = null;
        }
    }

    // Sucht über alle Sessions: erst die Wunschqualität, dann die kleinste Stufe.
    async function search(st, lane) {
        const tryGroup = async (group) => {
            await Promise.all(group.map((backup) => openBackup(st, backup)));
            const candidates = [];
            for (const backup of group) {
                const ranked = core.rankVariants(backup.variants || [], lane.variant);
                if (ranked.length) { candidates.push({ backup, variant: ranked[0] }); }
            }
            for (const backup of group) {
                const ranked = core.rankVariants(backup.variants || [], lane.variant);
                const lowest = ranked.slice().sort((a, b) => a.height - b.height)[0];
                if (lowest && lowest !== ranked[0]) { candidates.push({ backup, variant: lowest }); }
            }
            const models = await Promise.all(candidates.map(async (c) => {
                const model = await readBackup(c.backup, c.variant);
                return { model, clean: c.backup.clean };
            }));
            for (let i = 0; i < candidates.length; i++) {
                if (!models[i].model || !models[i].clean) { continue; }
                const { backup, variant } = candidates[i];
                backup.clean = true;
                backup.state = 'sauber (' + variant.height + 'p)';
                if (take(lane, backup, variant, models[i].model)) { return candidates[i]; }
            }
            return null;
        };
        const reserve = st.backups.slice(WARM);
        const found = await tryGroup(st.backups.slice(0, WARM)) || await tryGroup(reserve);
        if (found) { return found; }
        // Die ersten Sessions bleiben offen, ihre Werbung läuft ab. Die Reserve wird ersetzt.
        const old = reserve.filter((b) => b.variants && !b.opening).slice(0, Math.max(0, FRESH_LIMIT - st.fresh));
        if (!old.length) { return null; }
        st.fresh += old.length;
        for (const backup of old) { backup.variants = null; }
        return tryGroup(old);
    }

    // ---- Playlists des Players ----
    function onMaster(url, text) {
        const match = new URL(url).pathname.match(/\/([^/]+)\.m3u8$/);
        if (!match) { return text; }
        const channel = match[1].toLowerCase();
        text = core.keepAvcOnly(text);
        const variants = core.parseMaster(text);
        // Dieselbe Session noch einmal geladen: die laufende Zählung behalten.
        if (stream && stream.channel === channel && variants.length && variants.every((v) => byUrl.has(v.url))) { return text; }
        // Jede Master-Playlist ist eine neue Session mit eigener Zählung. Die Backups bleiben.
        const backups = stream && stream.channel === channel ? stream.backups
            : BACKUP_TYPES.map((type) => ({ type, variants: null, opening: null, retryAt: 0, misses: 0, clean: false, state: 'unbenutzt' }));
        const st = stream = { channel, backups, lanes: [], touched: false, offset: null, rawTop: null,
                              lastSeen: Date.now(), inBreak: false, hold: false, fresh: 0 };
        byUrl.clear();
        for (const variant of variants) { byUrl.set(variant.url, { st, variant, lane: null }); }
        log('Kanal ' + channel + ' erkannt');
        keepWarm(st);
        return text;
    }

    function laneFor(entry) {
        if (!entry.lane) {
            entry.lane = { variant: entry.variant, ledger: core.newLedger(), seen: 0, usesMap: null,
                           adAtHead: false, adAnnounced: false, sawAdSegment: false, lastAdAt: 0,
                           filling: false, pick: null, warned: false, holeSince: 0, headAt: Date.now(), headSeq: null, fillers: 0 };
            entry.st.lanes.push(entry.lane);
        }
        return entry.lane;
    }

    async function onMedia(url, text) {
        const entry = byUrl.get(url);
        if (!entry || entry.st !== stream) { return text; }
        const st = entry.st;
        const lane = laneFor(entry);
        const ledger = lane.ledger;
        const model = core.parseMedia(text);
        const now = Date.now();
        lane.seen = st.lastSeen = now;
        if (model.items.length) { lane.usesMap = !!model.items[0].map; }

        if (!model.hasAds) { lane.sawAdSegment = false; }
        if (model.hasAdSegments) { lane.sawAdSegment = true; }
        lane.adAtHead = model.headIsAd;
        // Werbung angekündigt, aber noch nicht da. Nach der Werbung bleibt die Marke rund 30 s
        // stehen; das zählt nicht mehr.
        lane.adAnnounced = model.hasAds && !lane.sawAdSegment;
        if (lane.adAtHead) { lane.lastAdAt = now; }
        if (lane.adAtHead && !st.inBreak) { st.inBreak = true; st.fresh = 0; log('Werbung erkannt (' + lane.variant.height + 'p)'); }

        core.absorb(ledger, model, 'main', lane.variant.height);

        // Ohne Werbung bleibt die Playlist unverändert.
        const firstLive = model.items.find((it) => it.seq !== null);
        if (!st.touched && !model.hasAds && firstLive) {
            const offset = firstLive.raw - firstLive.seq;
            if (st.offset === null) { st.offset = offset; }
            if (st.offset === offset) {
                core.markServedRaw(ledger, model);
                return text;
            }
        }
        if (!st.touched && !model.hasAds && !firstLive) { return text; }
        st.touched = true;

        if (needsBackup(lane)) { fill(st, lane); }

        // Backup genau jetzt lesen, sonst hinkt die Ausgabe bis zu eine Abfrage hinterher und der
        // Puffer des Players wird knapp.
        if (lane.adAtHead && lane.pick) {
            const { backup, variant } = lane.pick;
            await Promise.race([sleep(T.waitFresh),
                readBackup(backup, variant).then((fresh) => { if (fresh) { take(lane, backup, variant, fresh); } })]);
        }

        // Auf das Backup warten, solange es noch nichts Neues gibt.
        if (lane.adAtHead && !lane.pick && (ledger.last === null || !lane.warned)) {
            const before = ledger.last;
            const deadline = now + (before === null ? T.waitEmpty : T.waitMid);
            while (Date.now() < deadline && ledger.last === before && (before === null || !lane.warned)) { await sleep(50); }
        }

        // Der eigene Stream ist zurück, das Backup aber noch ein, zwei Segmente im Rückstand.
        if (!core.hasHole(ledger)) { lane.holeSince = 0; } else if (!lane.holeSince) { lane.holeSince = Date.now(); }
        const patient = () => lane.filling && core.hasHole(ledger) && Date.now() - lane.holeSince < T.hole;
        for (const until = Date.now() + T.waitMid; patient() && Date.now() < until;) { await sleep(50); }

        // Kommt von nirgends Live-Video, läuft die Playlist mit leeren Segmenten weiter. Immer ein
        // Segment weniger als fällig, damit kein echtes Segment überdeckt wird.
        const t = Date.now();
        const segment = Math.max(2, ...model.items.filter((it) => it.live).map((it) => it.dur));
        if (ledger.last !== lane.headSeq) { lane.headSeq = ledger.last; lane.headAt = t; lane.fillers = 0; }
        if (ledger.last !== null && lane.adAtHead && t - lane.headAt > Math.max(T.stall, segment * 2000)) {
            const due = Math.floor((t - lane.headAt) / (segment * 1000)) - 1;
            while (lane.fillers < due) { lane.headSeq = core.addFiller(ledger, segment); lane.fillers++; }
        }
        st.hold = lane.adAtHead && !lane.pick && (ledger.last === null || lane.fillers > 0);
        if (!lane.adAtHead && st.inBreak) { st.inBreak = false; log('Werbung vorbei'); }
        report(st);

        if (ledger.last === null) {
            const last = model.items[model.items.length - 1];
            if (last) { st.rawTop = last.raw; }
            return core.stripAds(text, (adUrl) => adUrls.set(adUrl, Date.now()));
        }
        if (st.offset === null) {
            // Erste Ausgabe. Nach dem Notfallmodus schließt die Zählung an das schon Gelistete an.
            st.offset = st.rawTop === null ? 0 : st.rawTop + 1 - firstSeq(ledger);
        }
        return core.render(ledger, st.offset, lane.adAtHead ? 'backup' : 'main', patient()) || text;
    }

    function firstSeq(ledger) {
        let seq = ledger.last, total = 0;
        while (ledger.bySeq.has(seq - 1) && total < 30) { seq--; total += 2; }
        return seq;
    }

    let lastReport = '';
    function report(st) {
        if (st !== stream) { return; }
        const lane = st.lanes.find((l) => l.pick);
        const status = { channel: st.channel, inBreak: st.inBreak, hold: st.hold,
                         backup: lane ? lane.pick.backup.type + ' ' + lane.pick.variant.height + 'p' : null,
                         backups: st.backups.map((b) => b.type + ': ' + b.state) };
        const key = JSON.stringify(status);
        if (key !== lastReport) { lastReport = key; post('status', { status }); }
    }

    const emptyResponse = () => new Response(new ArrayBuffer(0), { status: 200, headers: { 'Content-Type': 'video/mp2t' } });

    scope.fetch = async function (input, options) {
        if (typeof input !== 'string') { return realFetch.call(scope, input, options); }
        const url = input.trim();
        if (url.startsWith(core.EMPTY_URL)) { return emptyResponse(); }
        if (adUrls.has(url)) {
            const limit = Date.now() - 180000;
            for (const [key, at] of adUrls) { if (at < limit) { adUrls.delete(key); } }
            return emptyResponse();
        }
        const isMaster = url.includes('/channel/hls/') && !url.includes('picture-by-picture');
        if (!isMaster && !byUrl.has(url)) { return realFetch.call(scope, input, options); }

        const response = await realFetch.call(scope, url, options);
        if (response.status !== 200) { return response; }
        const text = await response.text();
        let out = text;
        try {
            out = isMaster ? onMaster(url, text) : await onMedia(url, text);
        } catch (err) {
            log('Fehler: ' + (err && err.stack || err));
        }
        return new Response(out, { status: 200, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
    };

    // Vor dem Code von Twitch angemeldet, damit unsere Nachrichten dort nie ankommen.
    scope.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || data.tab !== 'response') { return; }
        event.stopImmediatePropagation();
        const done = pending.get(data.id);
        if (done) { pending.delete(data.id); done(data); }
    });
}

// ------------------------------------------------------------------------------------------------
// In der Seite
// ------------------------------------------------------------------------------------------------
function pageMain(createCoreFn, workerMainFn, bridgeName) {
    if (window.twitchAdSolutionsVersion !== undefined || window.twitchAdblock) {
        console.warn('[TAB] Ein anderer Twitch-Blocker läuft schon. Bitte nur einen aktivieren.');
        return;
    }
    window.twitchAdSolutionsVersion = 9999;   // ältere vaft-Versionen schalten sich damit selbst ab

    const log = (text) => console.log('[TAB] ' + text);
    let status = null;
    const history = [];
    const note = (text) => {
        history.push(new Date().toLocaleTimeString() + ' ' + text);
        if (history.length > 60) { history.shift(); }
        log(text);
    };

    // ---- Backup-Anfragen an die Userscript-Seite weiterreichen ----
    const waiting = new Map();
    let nextId = 0;
    if (bridgeName) {
        document.addEventListener(bridgeName + '-res', (event) => {
            const answer = JSON.parse(event.detail);
            const done = waiting.get(answer.id);
            if (done) { waiting.delete(answer.id); done(answer); }
        });
    }
    function request(url, body) {
        if (bridgeName) {
            return new Promise((resolve) => {
                const id = ++nextId;
                waiting.set(id, resolve);
                document.dispatchEvent(new CustomEvent(bridgeName + '-req', { detail: JSON.stringify({ id, url, body }) }));
            });
        }
        return pageFetch(url, {
            method: body ? 'POST' : 'GET', body, credentials: 'omit',
            headers: body ? { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko' } : {}
        }).then(async (r) => ({ status: r.status, body: await r.text() }), () => ({ status: 0, body: '' }));
    }
    const pageFetch = window.fetch.bind(window);

    // ---- Worker-Hook ----
    const NativeWorker = window.Worker;
    window.Worker = class Worker extends NativeWorker {
        constructor(url, options) {
            let ours = false;
            try { ours = new URL(url, location.href).origin === location.origin && String(url).startsWith('blob:'); } catch (err) { /* fremder Worker */ }
            if (!ours) { super(url, options); return; }
            const source = `
                (${workerMainFn})(self, {}, (${createCoreFn})());
                (function (url) {
                    try { importScripts(url); return; } catch (err) { /* dann per XHR */ }
                    var r = new XMLHttpRequest();
                    r.open('GET', url, false);
                    r.overrideMimeType('text/javascript');
                    r.send();
                    (0, eval)(r.responseText);
                })(${JSON.stringify(String(url))});`;
            super(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })), options);
            this.addEventListener('message', async (event) => {
                const data = event.data;
                if (!data || !data.tab) { return; }
                event.stopImmediatePropagation();
                if (data.tab === 'log') { note(data.text); }
                if (data.tab === 'status') {
                    if (status && status.hold && !data.status.hold) { setTimeout(restartIfStopped, 5000); }
                    status = data.status;
                    updateNotice();
                }
                if (data.tab === 'request') {
                    const answer = await request(data.url, data.body);
                    this.postMessage({ tab: 'response', id: data.id, status: answer.status, body: answer.body });
                }
            });
        }
    };

    const onStatusChannel = () => !!status && location.pathname.toLowerCase().split('/').includes(status.channel);

    // ---- Hinweis im Player ----
    function updateNotice() {
        const root = document.querySelector('.video-player');
        if (!root) { return; }
        let box = root.querySelector('.tab-notice');
        if (!box) {
            box = document.createElement('div');
            box.className = 'tab-notice';
            box.style.cssText = 'position:absolute;top:8px;left:8px;padding:4px 8px;border-radius:4px;z-index:10;' +
                'pointer-events:none;color:#fff;background:rgba(0,0,0,.6);font-size:12px';
            root.appendChild(box);
        }
        // Nach einem Kanalwechsel gilt der Stand des alten Kanals nicht mehr.
        const text = !status || !status.inBreak || !onStatusChannel() ? ''
            : status.hold ? 'Warte auf werbefreien Stream …' : 'Werbung blockiert';
        box.textContent = text;
        box.style.display = text ? 'block' : 'none';
    }

    // ---- Zugriff auf den Twitch-Player ----
    function findNode(root, test) {
        const stack = [root];
        while (stack.length) {
            const node = stack.pop();
            if (!node) { continue; }
            if (node.stateNode && test(node.stateNode)) { return node.stateNode; }
            if (node.sibling) { stack.push(node.sibling); }
            if (node.child) { stack.push(node.child); }
        }
        return null;
    }
    function getPlayer() {
        const root = document.querySelector('#root');
        const key = root && Object.keys(root).find((k) => k.startsWith('__reactContainer'));
        if (!key) { return {}; }
        const holder = findNode(root[key], (n) => n.setPlayerActive && n.props && n.props.mediaPlayerInstance);
        const player = holder && (holder.props.mediaPlayerInstance.playerInstance || holder.props.mediaPlayerInstance);
        return { player, controller: findNode(root[key], (n) => n.setSrc && n.setInitialPlaybackSettings) };
    }
    const mainVideo = () => document.querySelector('.video-player video');

    // ---- Wächter: hilft, wenn das Bild trotzdem stehen bleibt ----
    const watch = { video: null, time: 0, since: 0, step: 0, played: false, reloadAt: 0 };
    // Bei leerem Puffer pausiert Twitch das Video selbst, der Player gilt dann nicht als pausiert.
    function pausedByUser() {
        const { player } = getPlayer();
        return !player || !player.isPaused || player.isPaused();
    }
    function reload(reason) {
        if (Date.now() - watch.reloadAt < 90000) { return; }
        const { player, controller } = getPlayer();
        if (!controller) { return; }
        watch.reloadAt = Date.now();
        note(reason + ', lade den Player neu');
        controller.setSrc({ isNewMediaPlayerInstance: true, refreshAccessToken: true });
        if (player) { player.play(); }
    }
    // Nach langem Warten gibt der Player manchmal auf, obwohl wieder Live-Video da ist.
    function restartIfStopped() {
        const video = mainVideo();
        if (video && video.readyState < 2 && status && !status.hold) { reload('Sauberer Stream ist da, Player steht noch'); }
    }
    function watchdog() {
        const video = mainVideo();
        const now = Date.now();
        const reset = () => { watch.since = now; watch.step = 0; };
        if (!video || video !== watch.video) {
            watch.video = video;
            watch.time = video ? video.currentTime : 0;
            reset();
            return;
        }
        const moved = Math.abs(video.currentTime - watch.time) > 0.05;
        watch.time = video.currentTime;
        if (moved) { watch.played = true; reset(); return; }
        // Ein abgestürzter Player hat gar keine Daten mehr, ein pausierter schon.
        const dead = video.readyState === 0 && watch.played;
        const live = onStatusChannel();
        if (!live || !watch.played || (status && status.hold) || (video.paused && !dead && pausedByUser()) || video.ended) { reset(); return; }
        const stuck = now - watch.since;
        // Liegt kurz voraus schon Video im Puffer, fehlt nur ein Stück dazwischen: überspringen.
        if (stuck > 1500 && !dead) {
            for (let i = 0; i < video.buffered.length; i++) {
                const start = video.buffered.start(i);
                if (start > video.currentTime && start - video.currentTime < 15) {
                    note('Lücke von ' + (start - video.currentTime).toFixed(1) + ' s im Puffer übersprungen');
                    video.currentTime = start + 0.05;
                    return;
                }
            }
        }
        if (watch.step === 0 && stuck > 3500 && !dead) {
            watch.step = 1;
            const { player } = getPlayer();
            note('Bild steht, versuche Pause/Play');
            if (player) { player.pause(); player.play(); }
        } else if (stuck > 10000 && now - watch.reloadAt > 90000) {
            reset();
            reload('Bild steht weiter');
        }
    }

    // ---- Werbevideos neben dem Stream ----
    const hidden = new Set();
    function isAdVideo(video) {
        try {
            const host = new URL(video.currentSrc || video.src).hostname;
            return host === 'media-amazon.com' || host.endsWith('.media-amazon.com');
        } catch (err) { return false; }
    }
    function hideAdVideos() {
        for (const video of document.querySelectorAll('video')) {
            if (isAdVideo(video)) {
                if (!hidden.has(video)) { hidden.add(video); note('Separates Werbevideo ausgeblendet'); }
                video.style.setProperty('display', 'none', 'important');
                video.muted = true;
                if (!video.paused) { video.pause(); }
            } else if (hidden.delete(video)) {
                video.style.removeProperty('display');
            }
        }
        for (const video of hidden) { if (!video.isConnected) { hidden.delete(video); } }
    }

    setInterval(() => {
        try { hideAdVideos(); watchdog(); updateNotice(); } catch (err) { console.warn('[TAB]', err); }
    }, 1000);

    window.twitchAdblock = {
        status() {
            const video = mainVideo();
            const text = JSON.stringify(Object.assign({}, status, {
                video: video && { hoehe: video.videoHeight, position: video.currentTime, puffer: Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]), pausiert: video.paused, readyState: video.readyState },
                verlauf: history
            }), null, 2);
            console.log(text);
            return text;
        }
    };
    if (bridgeName) {
        document.addEventListener(bridgeName + '-diag', () => {
            document.dispatchEvent(new CustomEvent(bridgeName + '-diag-res', { detail: window.twitchAdblock.status() }));
        });
    }
    log('aktiv' + (bridgeName ? '' : ' (ohne GM_xmlhttpRequest)'));
}

// ------------------------------------------------------------------------------------------------
// Userscript-Seite
// ------------------------------------------------------------------------------------------------
(function () {
    'use strict';
    if (typeof window !== 'undefined' && window.__TAB_TEST__) {
        window.__TAB_TEST__ = { createCore, workerMain, pageMain };
        return;
    }
    const gm = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest
        : typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function' ? GM.xmlHttpRequest.bind(GM) : null;
    const bridgeName = gm ? 'tab-' + Math.random().toString(36).slice(2) : null;

    // Nur diese Ziele, damit die Seite die Brücke nicht für anderes nutzen kann.
    function allowed(url) {
        try {
            const u = new URL(url);
            return u.protocol === 'https:' && (u.href === 'https://gql.twitch.tv/gql' || u.hostname.endsWith('.ttvnw.net'));
        } catch (err) { return false; }
    }

    if (gm) {
        document.addEventListener(bridgeName + '-req', (event) => {
            const { id, url, body } = JSON.parse(event.detail);
            const answer = (status, text) => document.dispatchEvent(
                new CustomEvent(bridgeName + '-res', { detail: JSON.stringify({ id, status, body: text }) }));
            if (!allowed(url)) { answer(0, ''); return; }
            gm({
                method: body ? 'POST' : 'GET',
                url,
                data: body,
                // Ohne Cookies und ohne Login. Laut scamorza bekommen Anfragen, die nach Browser
                // aussehen, eher Werbung.
                anonymous: true,
                headers: Object.assign({ 'User-Agent': 'node' },
                    body ? { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'application/json' } : {}),
                timeout: 9000,
                onload: (r) => answer(r.status, r.responseText),
                onerror: () => answer(0, ''),
                ontimeout: () => answer(0, '')
            });
        });
    }

    // Diagnose ohne Konsole: Violentmonkey-Symbol anklicken, dann den Menüpunkt.
    if (gm && typeof GM_registerMenuCommand === 'function' && typeof GM_setClipboard === 'function') {
        document.addEventListener(bridgeName + '-diag-res', (event) => GM_setClipboard(event.detail));
        GM_registerMenuCommand('Diagnose kopieren', () => document.dispatchEvent(new CustomEvent(bridgeName + '-diag')));
    }

    const script = document.createElement('script');
    script.textContent = '(' + pageMain + ')(' + createCore + ',' + workerMain + ',' + JSON.stringify(bridgeName) + ');';
    (document.head || document.documentElement).appendChild(script);
    script.remove();
})();
