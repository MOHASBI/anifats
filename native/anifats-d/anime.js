'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// The anime catalog and the address of an episode's video. Runs inside fetch.js (the internet helper,
// as the service's fetch uid): root has no internet on the car.
//
// The catalog is 4anime's site (a WordPress "animestream" theme): its list pages, genre pages and
// search are plain HTML. An episode page carries a player iframe; that player page (asked with the
// episode page as referer) embeds the shared anime player
//
//     https://play.anihoshi.tv/embed/hv/{series}/{episode}/{sub|dub}
//
// whose source.json lists, per sound track (sub / dub), the providers of the episode's video as plain
// MP4 files with signed addresses: "blogger" (H.264 + AAC, 720p / 360p), "r2" and "drive" (the same
// picture, no sound in the ones seen so far). The blogger file is tried first; the fetch tells a
// soundless file by its track list anyway.
//
// text(url, headers) -> Promise<string> is the caller's (get.js through the uplink). Node 8.

const URL = require('url').URL;

const SITE = 'https://4anime.com.ro';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;
const ORDERS = { update: 'update', popular: 'popular', latest: 'latest', title: 'title' };

const noVideo = (msg) => { const e = new Error(msg); e.noVideo = true; return e; };

// &amp; &#8211; &#x27; ... -> text
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', hellip: '...', ndash: '-', mdash: '-', rsquo: '\'', lsquo: '\'', ldquo: '"', rdquo: '"' };
function decode(s) {
    return String(s || '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e) => {
        if (e[0] === '#') {
            const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            if (n === 8211 || n === 8212) return '-';
            if (n === 8216 || n === 8217) return '\'';
            if (n === 8220 || n === 8221) return '"';
            if (n === 8230) return '...';
            return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
        }
        return NAMED[e] !== undefined ? NAMED[e] : m;
    });
}
// s cut at a word to at most n characters, with "..." when cut
const short = (s, n) => (s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, '') + '...');
const clean = (s) => decode(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// the slug of a site address under base: /anime/<slug>/ (a show) or /<slug>/ (an episode)
function slugOf(href, base, kind) {
    let u;
    try { u = new URL(decode(href), base); } catch (e) { return null; }
    const parts = u.pathname.split('/').filter(Boolean);
    if (kind === 'anime') return parts.length === 2 && parts[0] === 'anime' && SLUG_RE.test(parts[1]) ? parts[1] : null;
    return parts.length === 1 && SLUG_RE.test(parts[0]) ? parts[0] : null;
}

// the poster tiles of a list page: [{id, title, poster, status, kind, sub, dub}]
function parseTiles(html, base) {
    const out = [], seen = {};
    const re = /<article class="bs"[\s\S]*?<\/article>/g;
    let m;
    while ((m = re.exec(html))) {
        const a = m[0];
        const link = /<a href="([^"]+)"[^>]*title="([^"]*)"/.exec(a);
        if (!link) continue;
        const id = slugOf(link[1], base, 'anime');
        if (!id || seen[id]) continue;
        seen[id] = true;
        const img = /<img[^>]*\bsrc="([^"]+)"/.exec(a);
        const status = /<span class="epx">([^<]*)</.exec(a);
        const type = /<div class="typez[^"]*">([^<]*)</.exec(a);
        out.push({
            id: id,
            title: decode(link[2]).trim() || id,
            poster: img ? decode(img[1]) : null,
            status: status ? clean(status[1]) : '',
            kind: type ? clean(type[1]) : '',
            sub: /class="sb Sub"/.test(a),
            dub: /class="sb Dub"|>Dub</.test(a)
        });
    }
    return out;
}

// whether a list page has a next page
function hasNext(html) { return /class="next page-numbers"|class="r"[^>]*>\s*<a[^>]*>\s*Next/i.test(html); }

// the genre filter on the list pages: [{id, title}]
function parseGenres(html) {
    const out = [], seen = {};
    const re = /name="genre\[\]"\s+value="([a-z0-9-]+)"[^>]*>\s*<label[^>]*>([^<]+)</g;
    let m;
    while ((m = re.exec(html))) {
        if (seen[m[1]]) continue;
        seen[m[1]] = true;
        out.push({ id: m[1], title: decode(m[2]).trim() });
    }
    if (!out.length) {
        const re2 = /href="[^"]*\/genres\/([a-z0-9-]+)\/"[^>]*>([^<]+)</g;
        while ((m = re2.exec(html))) {
            if (seen[m[1]]) continue;
            seen[m[1]] = true;
            out.push({ id: m[1], title: decode(m[2]).trim() });
        }
    }
    return out.sort((a, b) => a.title.localeCompare(b.title));
}

// a show's page: {id, title, poster, desc, status, genres, episodes: [{n, title, id, date}]} (oldest first)
function parseSeries(html, base, id) {
    const title = /<h1 class="entry-title"[^>]*>([\s\S]*?)<\/h1>/.exec(html);
    const big = html.indexOf('class="bigcontent');
    const img = /<img[^>]*\bsrc="([^"]+)"/.exec(big >= 0 ? html.slice(big, big + 3000) : '');
    const desc = /<div class="desc">([\s\S]*?)<\/div>/.exec(html);
    const status = /<b>Status:<\/b>\s*([^<]*)</.exec(html);
    const gx = /<div class="genxed">([\s\S]*?)<\/div>/.exec(html);
    const genres = gx ? (gx[1].match(/>([^<]+)<\/a>/g) || []).map((g) => clean(g.slice(1, -4))) : [];
    const eps = [], seen = {};
    const list = html.indexOf('class="eplister"');
    if (list >= 0) {
        const re = /<a href="([^"]+)"[^>]*>\s*<div class="epl-num">([^<]*)<\/div>\s*<div class="epl-title">([^<]*)<\/div>(?:\s*<div class="epl-date">([^<]*)<\/div>)?/g;
        re.lastIndex = list;
        let m;
        while ((m = re.exec(html))) {
            const eid = slugOf(m[1], base, 'episode');
            if (!eid || seen[eid]) continue;
            seen[eid] = true;
            const n = parseFloat(m[2]);
            eps.push({ n: isFinite(n) ? n : null, label: clean(m[2]), title: clean(m[3]), id: eid, date: clean(m[4] || '') });
        }
    }
    eps.sort((a, b) => (a.n === null) - (b.n === null) || (a.n || 0) - (b.n || 0));
    return {
        id: id,
        title: title ? clean(title[1]) : id,
        poster: img ? decode(img[1]) : null,
        desc: desc ? short(clean(desc[1]), 600) : '',
        status: status ? clean(status[1]) : '',
        genres: genres,
        episodes: eps
    };
}

// the player iframe of an episode page (the site's own player page, or the anime player itself)
function playerOf(html, base) {
    const direct = /https:\/\/play\.anihoshi\.tv\/embed\/[^"'<>\s]+/.exec(html);
    const frames = html.match(/<iframe[^>]*\bsrc="([^"$]+)"/g) || [];
    for (let i = 0; i < frames.length; i++) {
        const src = decode(/src="([^"]+)"/.exec(frames[i])[1]);
        let u;
        try { u = new URL(src, base); } catch (e) { continue; }
        if (u.protocol === 'https:' || u.hostname === '127.0.0.1') return u.href;
    }
    return direct ? decode(direct[0]) : null;
}

// the anime player's address in the site's player page -> its source.json
function sourceJsonOf(html) {
    const m = /(https?:\/\/[A-Za-z0-9.:-]+\/embed\/hv\/[0-9]+\/[0-9.]+)\/(sub|dub)\b/.exec(decode(html).replace(/\\\//g, '/'));
    return m ? { url: m[1] + '/source.json', page: m[0], audio: m[2] } : null;
}

// source.json -> the files to try, best first: [{url, provider, quality}], for the sound track wanted
// (sub | dub; the other when that one is missing) at most maxHeight tall
function pickFiles(src, want, maxHeight) {
    const audios = (src && src.audios) || {};
    const other = want === 'dub' ? 'sub' : 'dub';
    const track = audios[want] ? want : audios[other] ? other : null;
    if (!track) throw noVideo('This episode has no video yet');
    const a = audios[track], files = [];
    const low = (maxHeight || 1080) < 720;
    (Array.isArray(a.providers) ? a.providers : []).forEach((p) => {
        const part = p && Array.isArray(p.parts) && p.parts.length === 1 ? p.parts[0] : null;   // one file a part; split episodes are not played
        if (!part || typeof part.url !== 'string') return;
        if (p.type === 'blogger') {
            const q = part.q || {};
            const best = low ? (q['360p'] || part.url) : (q['720p'] || part.url);
            files.push({ url: best, provider: 'blogger', quality: low ? '360p' : '720p', rank: 0 });
            if (!low && q['360p']) files.push({ url: q['360p'], provider: 'blogger', quality: '360p', rank: 3 });
        } else if (p.type === 'r2') files.push({ url: part.url, provider: 'r2', quality: '', rank: 1 });
        else if (p.type === 'drive') files.push({ url: part.url, provider: 'drive', quality: '', rank: 2 });
    });
    files.sort((x, y) => x.rank - y.rank);
    if (!files.length) throw noVideo('This episode\'s video is in no form the car can play');
    return {
        audio: track,
        asked: want,
        seconds: Number(a.duration) || 0,
        files: files.map((f) => ({ url: f.url, provider: f.provider, quality: f.quality })),
        skip: a.skip && Array.isArray(a.skip.intro) ? a.skip.intro.slice(0, 2).map(Number) : null,
        subs: pickSubs(a.subtitles, track)
    };
}

// The subtitles to show with a track: the player lists a few English files for each ("English", the
// full text; "English (Forced)", the signs and songs only; "English (CC)", with the sounds). The sub track
// gets the full text; the dub track the forced one (its speech is English already), none if it has none.
// -> {label, url} | null
function pickSubs(list, track) {
    const subs = (Array.isArray(list) ? list : []).filter((x) => x && typeof x.url === 'string' && /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(x.url) && x.url.length < 2000)
        .map((x) => ({ label: String(x.label || 'Subtitles').slice(0, 40), url: x.url }));
    const forced = (x) => /forced|signs/i.test(x.label), cc = (x) => /\b(cc|sdh)\b/i.test(x.label);
    const english = (x) => /english|^en\b/i.test(x.label);
    if (track === 'dub') return subs.filter((x) => forced(x) && english(x))[0] || subs.filter(forced)[0] || null;
    return subs.filter((x) => english(x) && !forced(x) && !cc(x))[0] || subs.filter((x) => !forced(x) && !cc(x))[0] ||
        subs.filter((x) => !forced(x))[0] || null;
}

// Subtitle text the car's fonts can draw: Latin with its accents, quotes, dashes; music notes as "#",
// anything else left out.
const DRAWABLE = /[ -~\u00a0-\u017f\u2018-\u201e\u2039\u203a\u2013\u2014\u2026\u2022\u20ac]/;
function drawable(s) {
    let out = '';
    for (const ch of s.replace(/[\u266a\u266b\u266c\u2669]/g, '#').replace(/\t/g, ' ')) if (DRAWABLE.test(ch)) out += ch;
    return out;
}

// A WebVTT (or SRT) file -> [[start ms, end ms, text]], by start; the text without its tags, lines
// joined by "\n". At most 6000 cues, 300 characters each.
function parseVtt(text) {
    const cues = [];
    const time = (t) => {
        const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(t.trim());
        if (!m) return null;
        return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number((m[4] + '00').slice(0, 3));
    };
    const blocks = String(text || '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
    for (let i = 0; i < blocks.length && cues.length < 6000; i++) {
        const lines = blocks[i].split('\n');
        const at = lines.findIndex((l) => l.indexOf('-->') >= 0);
        if (at < 0 || at > 1) continue;                         // WEBVTT, NOTE, STYLE, REGION
        const parts = lines[at].split('-->');
        const a = time(parts[0]), b = time(String(parts[1]).trim().split(/\s+/)[0]);
        if (a === null || b === null || b <= a) continue;
        const body = lines.slice(at + 1).map((l) => drawable(decode(l.replace(/<[^>]*>/g, ''))).replace(/\s+/g, ' ').trim())
            .filter(Boolean).join('\n').slice(0, 300);
        if (body) cues.push([a, b, body]);
    }
    cues.sort((x, y) => x[0] - y[0]);
    return cues;
}

function Anime(text, opts) {
    opts = opts || {};
    this.text = text;
    this.base = (opts.site || SITE).replace(/\/+$/, '');
    this.genreCache = null;
}

Anime.prototype.page = function (path) { return this.text(this.base + path, {}); };

// 'update' (new episodes), 'popular', 'latest' (new shows), 'title' (A-Z)
Anime.prototype.list = async function (order, page) {
    const o = ORDERS[order] || 'update', p = Math.max(1, Math.min(500, page | 0 || 1));
    const html = await this.page((p > 1 ? '/anime/page/' + p + '/' : '/anime/') + '?order=' + o);
    if (!this.genreCache) { const g = parseGenres(html); if (g.length) this.genreCache = g; }
    return { items: parseTiles(html, this.base), page: p, more: hasNext(html) };
};

Anime.prototype.genres = async function () {
    if (this.genreCache) return this.genreCache;
    const g = parseGenres(await this.page('/anime/?order=popular'));
    if (g.length) this.genreCache = g;
    return g;
};

Anime.prototype.genre = async function (id, page) {
    if (!SLUG_RE.test(String(id || ''))) throw new Error('bad genre');
    const p = Math.max(1, Math.min(500, page | 0 || 1));
    const html = await this.page('/genres/' + id + '/' + (p > 1 ? 'page/' + p + '/' : ''));
    return { items: parseTiles(html, this.base), page: p, more: hasNext(html) };
};

Anime.prototype.search = async function (q, page) {
    q = String(q || '').trim();
    if (q.length < 2 || q.length > 80) throw new Error('search needs 2 to 80 characters');
    const p = Math.max(1, Math.min(100, page | 0 || 1));
    const html = await this.page((p > 1 ? '/page/' + p + '/' : '/') + '?s=' + encodeURIComponent(q));
    return { items: parseTiles(html, this.base), page: p, more: hasNext(html) };
};

Anime.prototype.series = async function (id) {
    if (!SLUG_RE.test(String(id || ''))) throw new Error('bad show id');
    const s = parseSeries(await this.page('/anime/' + id + '/'), this.base, id);
    return s;
};

// an episode -> pickFiles(...) plus {page: the anime player's address}. want: 'sub' | 'dub'
Anime.prototype.resolve = async function (episode, want, maxHeight) {
    if (!SLUG_RE.test(String(episode || ''))) throw new Error('bad episode id');
    const epUrl = this.base + '/' + episode + '/';
    const html = await this.text(epUrl, {});
    let src = sourceJsonOf(html);
    if (!src) {
        const player = playerOf(html, epUrl);
        if (!player) throw noVideo('The episode page has no player');
        const page = await this.text(player, { Referer: epUrl });
        src = sourceJsonOf(page);
        if (!src) throw noVideo('The episode\'s player is not one AniFats can read');
    }
    let body;
    const t = await this.text(src.url, { Accept: 'application/json', Referer: src.page });
    try { body = JSON.parse(t); } catch (e) { throw new Error('the anime player\'s answer was not JSON'); }
    if (!body || body.ok === false) throw noVideo('The anime player has no video for this episode');
    return Object.assign(pickFiles(body, want === 'dub' ? 'dub' : 'sub', maxHeight), { page: src.page });
};

module.exports = { Anime, parseTiles, parseGenres, parseSeries, playerOf, sourceJsonOf, pickFiles, pickSubs, parseVtt, decode, SLUG_RE, SITE, ORDERS };
