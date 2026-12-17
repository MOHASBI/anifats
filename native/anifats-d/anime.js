'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later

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

// the server buttons of an episode page, in the page's order: [{audio: 'sub' | 'dub' | null, label, url}].
// Each button holds its player iframe base64-encoded (loadMi({ value: '...' })); the buttons sit under a
// SUB or a DUB heading. Pages without buttons give [].
function serversOf(html, base) {
    const out = [], seen = {};
    const re = /loadMi\(\{\s*value:\s*'([A-Za-z0-9+\/=]{8,8000})'[^>]*>([\s\S]{0,400}?)<\/button>/g;
    let m;
    while ((m = re.exec(html)) && out.length < 16) {
        let frame;
        try { frame = Buffer.from(m[1], 'base64').toString('utf8'); } catch (e) { continue; }
        const src = /src="([^"]+)"/.exec(frame);
        if (!src) continue;
        let u;
        try { u = new URL(decode(src[1]), base); } catch (e) { continue; }
        if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1') continue;
        // the nearest SUB / DUB heading before the button
        const before = html.slice(Math.max(0, m.index - 20000), m.index);
        let audio = null, at = -1;
        const h = /\b(SUB|DUB)\b/g;
        let k;
        while ((k = h.exec(before))) if (k.index > at) { at = k.index; audio = k[1].toLowerCase(); }
        const key = (audio || '') + ' ' + u.href;
        if (seen[key]) continue;
        seen[key] = true;
        out.push({ audio: audio, label: clean(m[2]).slice(0, 30), url: u.href });
    }
    return out;
}

// a megavid player (megavid.buzz/mal/{MAL id}/{episode}/{sub|dub}) in a player page -> its source address
function megavidOf(html) {
    const m = /(?:https:\/\/megavid\.[a-z]{2,6}|http:\/\/127\.0\.0\.1:[0-9]{1,5})\/mal\/[0-9]{1,7}\/[0-9.]{1,7}\/(sub|dub)\b/.exec(decode(html).replace(/\\\//g, '/'));
    return m ? { url: m[0] + '/source?noax=1', page: m[0], audio: m[1] } : null;
}

// megavid's answer -> the same shape as pickFiles: one HLS stream (H.264 + AAC), English subtitles
function megavidFiles(body, audio, want, page) {
    if (!body || typeof body.source !== 'string' || !/^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(body.source) || body.source.length > 4000) throw noVideo('The megavid player has no video for this episode');
    const subs = (Array.isArray(body.tracks) ? body.tracks : []).filter((t) => t && t.kind !== 'thumbnails')
        .map((t) => ({ label: t.label, url: t.file }));
    return {
        audio: audio,
        asked: want,
        seconds: 0,
        files: [{ url: body.source, provider: 'megavid', quality: '', hls: true, referer: page }],
        skip: null,
        subs: audio === 'dub' ? null : pickSubs(subs, 'sub')
    };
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

// an episode -> pickFiles(...) plus {page: the player's address, server: the button's name}.
// want: 'sub' | 'dub'. The page's servers are tried in turn, those of the wanted track first, until one
// leads to a player AniFats reads: the anime player (source.json, MP4 files) or megavid (HLS). The site's
// first server often fails (its "Fast" one answers HTTP 500 on some shows).
Anime.prototype.resolve = async function (episode, want, maxHeight) {
    if (!SLUG_RE.test(String(episode || ''))) throw new Error('bad episode id');
    want = want === 'dub' ? 'dub' : 'sub';
    const epUrl = this.base + '/' + episode + '/';
    const html = await this.text(epUrl, {});
    const direct = sourceJsonOf(html);
    if (direct) return this._anihoshi(direct, want, maxHeight, '');
    let servers = serversOf(html, epUrl);
    if (!servers.length) {
        const player = playerOf(html, epUrl);
        if (!player) throw noVideo('The episode page has no player');
        servers = [{ audio: null, label: '', url: player }];
    }
    const rank = (x) => (x.audio === want ? 0 : x.audio === null ? 1 : 2);
    servers = servers.map((x, i) => ({ x: x, i: i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map((a) => a.x);
    const tried = [];
    let failed = null, unread = 0;
    for (let i = 0; i < servers.length; i++) {
        const sv = servers[i];
        try {
            const page = await this.text(sv.url, { Referer: epUrl });
            const src = sourceJsonOf(page);
            if (src) return await this._anihoshi(src, want, maxHeight, sv.label);
            const mv = megavidOf(page);
            if (mv) return await this._megavid(mv, want, sv.label);
            unread++;
            tried.push((sv.label || 'player') + await this._inner(page, sv.url));
        } catch (e) {
            failed = failed || e;
            tried.push((sv.label || 'player') + ' (' + e.message + ')');
        }
    }
    if (failed && !unread) {
        if (failed.noVideo) throw failed;
        throw new Error(servers.length > 1 ? 'every server failed: ' + tried.join(', ') : failed.message);
    }
    throw noVideo(servers.length > 1 ? 'None of this episode\'s ' + servers.length + ' servers is one AniFats can read (' + tried.join(', ') + ')'
        : 'The episode\'s player is not one AniFats can read (' + tried[0].replace(/^player: /, '') + ')');
};

// the player behind a server AniFats cannot read: ': its host', and how it fails when it does, so the
// message and the log say whether the player is down or only unknown
Anime.prototype._inner = async function (page, base) {
    const u = playerOf(page, base);
    if (!u) return '';
    const host = new URL(u).hostname;
    if (host === new URL(base).hostname && host !== '127.0.0.1') return '';
    try { await this.text(u, { Referer: base }); } catch (e) { return ': ' + host + ' is down, ' + e.message; }
    return ': ' + host;
};

Anime.prototype._anihoshi = async function (src, want, maxHeight, label) {
    let body;
    const t = await this.text(src.url, { Accept: 'application/json', Referer: src.page });
    try { body = JSON.parse(t); } catch (e) { throw new Error('the anime player\'s answer was not JSON'); }
    if (!body || body.ok === false) throw noVideo('The anime player has no video for this episode');
    return Object.assign(pickFiles(body, want, maxHeight), { page: src.page, server: label });
};

Anime.prototype._megavid = async function (mv, want, label) {
    let body;
    const t = await this.text(mv.url, { Accept: 'application/json', Referer: mv.page });
    try { body = JSON.parse(t); } catch (e) { throw new Error('the megavid player\'s answer was not JSON'); }
    return Object.assign(megavidFiles(body, mv.audio, want, new URL(mv.page).origin + '/'), { page: mv.page, server: label });
};

module.exports = { Anime, parseTiles, parseGenres, parseSeries, playerOf, serversOf, megavidOf, megavidFiles, sourceJsonOf, pickFiles, pickSubs, parseVtt, decode, SLUG_RE, SITE, ORDERS };
