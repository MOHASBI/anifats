'use strict';
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

function ffmpeg(args, cwd) {
    const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { cwd: cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('ffmpeg: ' + r.stderr);
}
const haveFfmpeg = () => cp.spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

// seconds of testsrc + a sine, H.264 (with B-frames) + AAC, as the anime player's files are
function makeMp4(file, seconds, opts) {
    opts = opts || {};
    const args = ['-f', 'lavfi', '-i', 'testsrc=size=' + (opts.size || '160x90') + ':rate=' + (opts.rate || 10)];
    if (!opts.noAudio) args.push('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100');
    args.push('-t', String(seconds), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', String(opts.gop || 20), '-bf', '2');
    if (!opts.noAudio) args.push('-c:a', 'aac', '-b:a', '48k', '-ac', '2');
    if (!opts.atEnd) args.push('-movflags', '+faststart');
    args.push(path.basename(file));
    ffmpeg(args, path.dirname(file));
}

const tile = (slug, title, poster) => '<article class="bs" itemscope="itemscope" itemtype="http://schema.org/CreativeWork">\n\t<div class="bsx">\n\t\t<a href="' +
    '{AT}anime/' + slug + '/" itemprop="url" title="' + title + '" class="tip" rel="1">\n\t\t<div class="limit">\n\t\t\t<div class="typez TV">TV</div>\n' +
    '\t\t\t<div class="bt">\n\t\t\t\t<span class="epx">Ongoing</span>\n\t\t\t\t<span class="sb Sub">Sub</span>\t\t\t</div>\n' +
    '\t\t\t<img itemprop="image"  width="230" height="326" src="' + poster + '" class="thumb wp-post-image" alt="' + title + '" loading="lazy" />\t\t</div>\n' +
    '\t\t\t<div class="tt">\n\t\t\t\t' + title + '\t\t\t\t<h2 itemprop="headline">' + title + '</h2>\n\t\t\t</div>\n\t\t</a>\n\t</div>\n</article>';
const listPage = (tiles, next) => '<html><body><div class="listupd">' + tiles.join('') + '</div><div class="pagination">' +
    (next ? '<a class="next page-numbers" href="' + next + '">Next &raquo;</a>' : '') + '</div>' +
    '<div class="filter dropdown"><ul class="dropdown-menu c4 scrollz">' +
    '<li><input type="checkbox" id="genre-action" name="genre[]" value="action" > <label for="genre-action">Action</label></li>' +
    '<li><input type="checkbox" id="genre-slice-of-life" name="genre[]" value="slice-of-life" > <label for="genre-slice-of-life">Slice of Life</label></li>' +
    '<li><input type="checkbox" id="genre-comedy" name="genre[]" value="comedy" > <label for="genre-comedy">Comedy</label></li></ul></div></body></html>';

const seriesPage = (slug, title, eps) => '<html><body><div class="bigcontent"><div class="thumbook"><div class="thumb" itemprop="image">' +
    '<img itemprop="image"  width="230" height="352" src="{AT}img/poster.jpg" class="thumb wp-post-image" alt="' + title + '" /></div></div>' +
    '<div class="infox"><h1 class="entry-title" itemprop="name">' + title + '</h1><div class="desc"><p>A test show &amp; its &#8220;story&#8221;.</p></div>' +
    '<div class="info-content"><div class="spe"><span><b>Status:</b> Completed</span></div></div>' +
    '<div class="genxed"><a href="{AT}genres/action/" rel="tag">Action</a> <a href="{AT}genres/comedy/" rel="tag">Comedy</a></div></div></div>' +
    '<div class="eplister"><div class="ephead"></div><ul>' + eps.slice().reverse().map((e) => '<li>\n<a href="{AT}' + e.id + '/" title="' + e.title + '">\n' +
    '<div class="epl-num">' + e.n + '</div>\n<div class="epl-title">' + e.title + '</div>\n<div class="epl-date">December 1, 2026</div>\n</a></li>').join('') +
    '</ul></div></body></html>';

const episodePage = (token) => '<html><body><div class="video-content"><div id="embed_holder"><div class="player-embed" id="pembed">' +
    '<iframe width="100%" height="100%" src="{AT}wp-content/themes/animestream-child/player/?source=embed&#038;url=' + token + '" frameborder="0" allowfullscreen></iframe>' +
    '</div></div></div><script>const x = `<iframe width="100%" height="100%" src="${src}" frameborder="0" allowfullscreen>`;</script></body></html>';

// the page as the site shows it when an episode has several servers: buttons under SUB / DUB headings,
// each with its player iframe base64-encoded
const serversPage = (ep, servers, at) => {
    const button = (sv, i) => '<button class="server-button ' + (i ? '' : 'selected') + '"\n onclick="loadMi({ value: \'' +
        Buffer.from('<iframe width="100%" height="100%" src="' + at + 'wp-content/themes/animestream-child/player/?source=' + (sv.kind === 'fast500' ? 'blogger' : 'embed') +
            '&#038;url=' + Buffer.from(ep + '|' + i).toString('base64').replace(/=/g, '%3D') + '" frameborder="0" allowfullscreen></iframe>').toString('base64') +
        '\', autoplay: true })">\n <span>' + sv.label + '</span>\n</button>';
    const section = (a) => '<div class="server-type"><span class="type-name">' + a.toUpperCase() + ':</span></div><div class="server-buttons">' +
        servers.map((sv, i) => (sv.audio === a ? button(sv, i) : '')).join('') + '</div>';
    return '<html><body><div class="player-embed" id="pembed"></div>' + section('sub') + section('dub') + '</body></html>';
};

// opts: {dir, files: {name: path}, cap: bytes an answer, episodes: {...}}
// an episode's servers: [{label, audio: 'sub' | 'dub', kind: 'fast500' | 'hoshi' | 'megavid' | 'none'}]; megavid
// answers with {source: hls, an address in the episode's 'hls'} for its 'mal' id
// episodes: {<episode slug>: {player: 7, n: 1, sub: [{type, file}], dub: [...], skip, subs: {sub: <WebVTT>, dub: <WebVTT>}}}
// (each track's subtitles listed as the real player does: "English" the text given, "English (Forced)" a sign)
function StandIn(opts) {
    this.o = opts;
    this.cap = opts.cap || (2 << 20);
    this.hits = [];
    this.holdAt = null;    // {file, from}: bytes of that file at or past `from` wait for letGo()
    this.held = [];
    this.sig = 'ok1';       // the signature the file server takes; a change makes the old addresses run out
    this.refused = 0;
    this.pastes = {};       // the paste site's texts, by id
    this.pasteN = 0;
}
StandIn.prototype.letGo = function () { const h = this.held; this.held = []; this.holdAt = null; h.forEach((f) => f()); };
StandIn.prototype.start = function () {
    const o = this.o;
    this.server = http.createServer((req, res) => this.answer(req, res));
    return new Promise((r) => this.server.listen(0, '127.0.0.1', r)).then(() => {
        this.at = 'http://127.0.0.1:' + this.server.address().port + '/';
        this.site = this.at.replace(/\/$/, '');
        return this;
    });
};
StandIn.prototype.close = function () { this.letGo(); this.server.close(); };
StandIn.prototype.page = function (res, html) { res.setHeader('Content-Type', 'text/html; charset=UTF-8'); res.end(html.split('{AT}').join(this.at)); };
StandIn.prototype.answer = function (req, res) {
    const o = this.o, at = this.at;
    const u = new (require('url').URL)(req.url, at);
    const p = u.pathname;
    this.hits.push(p);
    // a paste site (paste.rs's way): POST the text -> 201 and its link; DELETE the link -> 200
    if (p === '/paste/' && req.method === 'POST') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const id = 'p' + (++this.pasteN);
            this.pastes[id] = Buffer.concat(chunks).toString('utf8');
            res.writeHead(201, { 'Content-Type': 'text/plain' });
            res.end(at + 'paste/' + id);
        });
        return undefined;
    }
    if (/^\/paste\/p\d+$/.test(p) && req.method === 'DELETE') {
        const had = delete this.pastes[p.slice(7)];
        res.writeHead(had ? 200 : 404);
        return res.end(had ? 'deleted' : 'none');
    }
    const shows = o.shows || {};
    const tiles = Object.keys(shows).map((s) => tile(s, shows[s].title, at + 'img/poster.jpg'));
    if (p === '/anime/' || /^\/anime\/page\/\d+\/$/.test(p)) {
        const pg = Number((/page\/(\d+)/.exec(p) || [])[1] || 1);
        const order = u.searchParams.get('order') || 'update';
        const list = pg === 1 ? (order === 'title' ? tiles.slice().reverse() : tiles) : tiles.slice(0, 1);
        return this.page(res, listPage(list, pg === 1 ? at + 'anime/page/2/?order=' + order : null));
    }
    if (/^\/genres\/[a-z0-9-]+\/(page\/\d+\/)?$/.test(p)) return this.page(res, listPage(tiles.slice(0, 1), null));
    if (p === '/' && u.searchParams.get('s') !== null) {
        const q = u.searchParams.get('s').toLowerCase();
        return this.page(res, listPage(Object.keys(shows).filter((s) => shows[s].title.toLowerCase().indexOf(q) >= 0).map((s) => tile(s, shows[s].title, at + 'img/poster.jpg')), null));
    }
    const sm = /^\/anime\/([a-z0-9-]+)\/$/.exec(p);
    if (sm && shows[sm[1]]) return this.page(res, seriesPage(sm[1], shows[sm[1]].title, shows[sm[1]].episodes));
    if (p === '/img/poster.jpg' && o.poster) { res.setHeader('Content-Type', 'image/jpeg'); return res.end(fs.readFileSync(o.poster)); }
    // an episode page: its player iframe carries a token for the episode
    const em = /^\/([a-z0-9-]+)\/$/.exec(p);
    const eps = o.episodes || {};
    if (em && eps[em[1]] && eps[em[1]].servers) return this.page(res, serversPage(em[1], eps[em[1]].servers, at));
    if (em && eps[em[1]]) return this.page(res, episodePage(Buffer.from(em[1]).toString('base64').replace(/=/g, '%3D')));
    // the site's player page: needs the episode page as referer (as the real one), embeds the anime player
    if (p === '/wp-content/themes/animestream-child/player/') {
        const tok = u.searchParams.get('url') || '';
        const tk = Buffer.from(tok, 'base64').toString('utf8').split('|'), ep = tk[0];
        if (!eps[ep]) { res.statusCode = 200; return res.end('Error: Invalid or missing source.'); }
        if (req.headers.referer !== at + ep + '/') { res.writeHead(302, { Location: at }); return res.end(); }
        const e = eps[ep];
        const sv = tk.length > 1 && e.servers ? e.servers[Number(tk[1])] : null;
        if (sv && sv.kind === 'fast500') { res.statusCode = 500; return res.end(''); }
        if (sv && sv.kind === 'none') return this.page(res, '<html><body>&#10060; Missing required parameters.</body></html>');
        if (sv && sv.kind === 'megavid') return this.page(res, '<html><body><iframe src="{AT}mal/' + e.mal + '/' + e.n + '/' + sv.audio + '" allowfullscreen></iframe></body></html>');
        return this.page(res, '<!DOCTYPE html><html><head><title>Player</title></head><body><div class="player-wrap"><iframe class="player-iframe" src="{AT}embed/hv/' + e.player + '/' + e.n + '/' + (e.dub ? 'dub' : 'sub') + '" allowfullscreen></iframe></div></body></html>');
    }
    const mv = /^\/mal\/(\d+)\/(\d+)\/(sub|dub)\/source$/.exec(p);
    if (mv) {
        const e = Object.keys(eps).map((k) => eps[k]).filter((x) => String(x.mal) === mv[1] && String(x.n) === mv[2])[0];
        res.setHeader('Content-Type', 'application/json');
        if (!e || u.searchParams.get('noax') !== '1') { res.statusCode = 404; return res.end('{"error":"Not Found"}'); }
        return res.end(JSON.stringify({ status: 'ok', source: e.hls || at + 'hls/index.m3u8', tracks: [{ file: at + 'vtt/' + e.mal + '/' + e.n + '/sub/full.vtt', label: 'English', kind: 'captions' }, { file: at + 'thumbs.vtt', kind: 'thumbnails' }], mega: false }));
    }
    const sj = /^\/embed\/hv\/(\d+)\/(\d+)\/source\.json$/.exec(p);
    if (sj) {
        const e = Object.keys(eps).map((k) => eps[k]).filter((x) => String(x.player) === sj[1] && String(x.n) === sj[2])[0];
        res.setHeader('Content-Type', 'application/json');
        if (!e) return res.end(JSON.stringify({ ok: false }));
        const track = (name) => {
            const t = e[name];
            if (!t) return undefined;
            const exp = '&exp=1&sig=' + this.sig;
            return {
                audio: name, duration: e.seconds || 0, skip: e.skip ? { intro: e.skip } : undefined,
                subtitles: e.subs && e.subs[name] ? ['full', 'forced'].map((k) => ({ label: k === 'full' ? 'English' : 'English (Forced)', url: at + 'vtt/' + e.player + '/' + e.n + '/' + name + '/' + k + '.vtt?sig=' + this.sig, default: k === 'full' })) : [],
                providers: t.map((pv) => pv.type === 'blogger'
                    ? { type: 'blogger', qualities: ['720p', '360p'], parts: [{ url: at + 'files/' + pv.file + '?' + exp, duration: e.seconds, q: { '720p': at + 'files/' + pv.file + '?q=720' + exp, '360p': at + 'files/' + (pv.low || pv.file) + '?q=360' + exp } }] }
                    : { type: pv.type, parts: [{ url: at + 'files/' + pv.file + '?' + exp, duration: e.seconds }] })
            };
        };
        return res.end(JSON.stringify({ ok: true, audios: { sub: track('sub'), dub: track('dub') } }));
    }
    const vt = /^\/vtt\/(\d+)\/(\d+)\/(sub|dub)\/(full|forced)\.vtt$/.exec(p);
    if (vt) {
        const e = Object.keys(eps).map((k) => eps[k]).filter((x) => (String(x.player) === vt[1] || String(x.mal) === vt[1]) && String(x.n) === vt[2])[0];
        if (!e || !e.subs || !e.subs[vt[3]]) { res.statusCode = 404; return res.end('no'); }
        this.vttHits = (this.vttHits || 0) + 1;
        res.setHeader('Content-Type', 'text/vtt');
        return res.end(vt[4] === 'full' ? e.subs[vt[3]] : 'WEBVTT\n\n00:00.500 --> 00:01.500\nA SIGN ON THE WALL\n');
    }
    // an HLS stream's playlists and segments, as files in opts.hlsDir
    const hm = /^\/hls\/([A-Za-z0-9._-]+)$/.exec(p);
    if (hm && o.hlsDir && fs.existsSync(path.join(o.hlsDir, hm[1]))) return res.end(fs.readFileSync(path.join(o.hlsDir, hm[1])));
    // the file server: ranges of at most cap bytes, the signature checked, held bytes wait
    const fm = /^\/files\/([A-Za-z0-9._-]+)$/.exec(p);
    if (fm && (o.files || {})[fm[1]]) {
        if (u.searchParams.get('sig') !== this.sig) { this.refused++; res.statusCode = 403; return res.end('expired'); }
        const f = o.files[fm[1]], size = fs.statSync(f).size;
        const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || 'bytes=0-');
        const a = Number(m[1]), b = Math.min(size - 1, m[2] ? Number(m[2]) : size - 1, a + this.cap - 1);
        if (a >= size) { res.statusCode = 416; return res.end(); }
        const send = () => {
            res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes ' + a + '-' + b + '/' + size, 'Content-Length': b - a + 1, 'Accept-Ranges': 'bytes' });
            fs.createReadStream(f, { start: a, end: b }).pipe(res);
        };
        if (this.holdAt && this.holdAt.file === fm[1] && b >= this.holdAt.from) return this.held.push(send);
        return send();
    }
    res.statusCode = 404;
    return res.end('no');
};

module.exports = { StandIn, makeMp4, ffmpeg, haveFfmpeg };
