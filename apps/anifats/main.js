'use strict';
const mgu = require('./kit/mgu');
const { setImage } = require('./kit/record');
const { Ctl, SOCKET } = require('./afd');
const qr = require('./kit/qr');

const fs = require('fs');

const W = 1600, PAGE_H = 520;
let H = PAGE_H;                  // the page's height: down to the screen's bottom where the kit runs the screen
const VID = 1, VPATH = process.env.ANIFATS_VIDEO || '/dev/shm/mgu-video-vidfats';
const LIT = { literal: true }, BOLD = { literal: true, font: 'bold' };

// colours
const BG = '#0d0b1e', PANEL = '#1a1730', PANEL2 = '#241f42', TXT = '#ffffff', DIM = '#a9a3c9', FAINT = '#6c6690', WARN = '#ffcc66';
const PINK = '#ff4f8b', VIOLET = '#8a5cff';
const ACCENT = [[0, PINK], [1, VIOLET]];
const TOP = 84;                  // where the pages' content starts (under the header)
const X0 = 150;                  // right of the rail
const CW = W - X0 - 28;          // the content's width

// the rail: [page, name]
const RAIL = [['update', 'New'], ['popular', 'Popular'], ['title', 'A-Z'], ['genres', 'Genres'], ['search', 'Search']];
const ORDERS = { update: 'New episodes', popular: 'Popular', title: 'A to Z' };

// the poster grid
const TW = 158, TH = 224, TPX = 176, TPY = 300;
const COLS = Math.floor((CW + TPX - TW) / TPX);
// the episode rows
const RW = 456, RH = 56, RPX = 470, RPY = 64;
const RCOLS = Math.floor((CW + RPX - RW) / RPX);

mgu.run({
    async start(ctx) {
        const { ui, log } = ctx;
        const ctl = new Ctl(process.env.ANIFATS_SOCKET || SOCKET, log);
        let mode = 'update';               // update | popular | title | genres | genre | search | results | show | player
        let status = 'Connecting to anifats-d...';
        let connected = false;
        let hello = null;
        let dirty = true;
        let audio = 'sub';                 // the sound track to play: from the service, then the driver's choice
        // the lists, by key ('list:update', 'genre:action', 'search:naruto'): {items, page, more, loading, error}
        const lists = {};
        let listKey = null;
        let genres = null;
        let genre = null;                  // {id, title}
        let query = '';
        let lastQuery = '';
        // the show open: {id, title, poster, desc, status, genres, episodes, from, loading}
        let show = null;
        let pick = null;                   // the show's number pad (Go to episode): {num: the digits typed}
        let marked = null;                 // {id, until}: the episode the pad went to, ringed in the list a moment
        // what plays: {state, pct, title, elapsed, total, error, buffering, audio, asked, skip, show, ep, ...}
        let play = { state: 'idle', pct: 0, title: '', elapsed: 0, total: 0, error: null, buffering: false };
        let videoIno = null, videoOn = false;
        let controlsUntil = 0;             // the player's controls show until then (a tap shows them again)
        let upNext = null;                 // {at: when the next episode starts, ep}
        let cc = true;                     // the subtitles shown (the player's CC button)
        let full = !!(ctx.settings && ctx.settings.get('fullScreen'));   // the picture over the whole screen (cropped), kept
        let logLines = null, logAsked = 0; // the service's log (the Log page), newest first
        let exp = null;                    // the log's export: {busy} | {url, lines} | {error, url?} (the QR panel)
        let restarting = 0;                // when Refresh asked anifats-d to start again (0: not)
        let refreshArm = 0;                // Refresh's first tap: a second one within 3 s does it
        // scrolling: per page key, {y (shown), to (wanted), max}
        const scrolls = {};
        // posters: url -> {id (setImage), at (when it came)}; ids are reused, the oldest first
        const thumbs = {}, asked = {};
        const thumbOrder = [];
        let nextImg = 8;

        const now = () => Date.now();
        function changed() { dirty = true; if (ctx.background) ctx.background('playing', play.state === 'playing' || play.state === 'paused' || play.state === 'preparing'); }
        const pageKey = () => (mode === 'show' && show ? 'show:' + show.id : mode === 'genres' ? 'genres' : mode === 'search' ? 'search' : mode === 'log' ? 'log' : listKey || mode);
        function sc(key) {
            if (!scrolls[key]) scrolls[key] = { y: 0, to: 0, max: 0 };
            return scrolls[key];
        }
        function scrollBy(dy) {
            const s = sc(pageKey());
            const to = Math.max(0, Math.min(s.max, s.to + dy));
            if (to === s.to) return false;
            s.to = to;
            changed();
            return true;
        }
        // the shown position eases to the wanted one (frame by frame at the screen's rate)
        function ease(s) {
            const d = s.to - s.y;
            if (Math.abs(d) < 0.5) { s.y = s.to; return false; }
            s.y += d * 0.3;
            return true;
        }

        // ---------------------------------------------------------------- talking to the service

        function want(key) {
            if (!connected) return;
            const l = lists[key];
            if (l && (l.loading || l.items.length)) return;
            lists[key] = { items: [], page: 0, more: true, loading: true, error: null };
            sendFor(key, 1);
        }
        function sendFor(key, page) {
            const i = key.indexOf(':'), kind = key.slice(0, i), arg = key.slice(i + 1);
            if (kind === 'list') ctl.send({ cmd: 'list', order: arg, page: page });
            else if (kind === 'genre') ctl.send({ cmd: 'genre', id: arg, page: page });
            else if (kind === 'search') ctl.send({ cmd: 'search', q: arg, page: page });
        }
        function more(key) {
            const l = lists[key];
            if (!l || l.loading || !l.more || l.error) return;
            l.loading = true;
            sendFor(key, l.page + 1);
            changed();
        }
        function go(m) {
            if (m === 'update' || m === 'popular' || m === 'title') { listKey = 'list:' + m; want(listKey); }
            else if (m === 'genres') { if (!genres && connected) ctl.send({ cmd: 'genres' }); }
            else if (m === 'search') listKey = null;
            else if (m === 'log') { askLog(); sc('log').to = 0; }
            mode = m;
            status = '';
            changed();
        }
        // Refresh: everything the app holds dropped, and anifats-d started again (a stuck play, a
        // catalog that will not load) - no head unit restart. The lists load again once it is back.
        function hardRefresh() {
            Object.keys(lists).forEach((k) => { delete lists[k]; });
            Object.keys(scrolls).forEach((k) => { delete scrolls[k]; });
            Object.keys(thumbs).forEach((k) => { delete thumbs[k]; });
            Object.keys(asked).forEach((k) => { delete asked[k]; });
            thumbOrder.length = 0;
            nextImg = 8;
            listKey = 'list:update';
            genres = null; genre = null; show = null; logLines = null; upNext = null; exp = null;
            play = { state: 'idle', pct: 0, title: '', elapsed: 0, total: 0, error: null, buffering: false };
            mode = 'update';
            status = '';
            refreshArm = 0;
            restarting = now();
            if (connected) ctl.send({ cmd: 'restart' });
            changed();
        }
        function exportLog() {
            if (!connected || (exp && exp.busy)) return;
            exp = { busy: true, at: now() };
            ctl.send({ cmd: 'export_log' });
            changed();
        }
        // the export over the log: the link as a QR code for the phone, Delete, Close
        function drawExport(cv) {
            const x = X0, y = TOP + 4, w = W - X0 - 40, h = H - TOP - 20;
            cv.roundRect(x, y, w, h, 16, PANEL);
            if (exp.busy) {
                spinner(cv, x + 50, y + 60, 24);
                cv.text('Uploading the log...', x + 92, y + 68, 22, TXT, LIT);
                if (now() - exp.at > 90000) exp = { error: 'The upload took too long' };
                return;
            }
            if (exp.url) {
                const side = qr.draw(cv, exp.url, x + 24, y + 12, 9);
                const tx = x + side + 60;
                cv.text('Scan with your phone', tx, y + 52, 28, TXT, BOLD);
                cv.text('It opens the log (' + (exp.lines || 0) + ' lines) as a text file.', tx, y + 92, 20, DIM, LIT);
                cv.text(exp.url, tx, y + 132, 22, PINK, LIT);
                cv.text(exp.keeps ? 'Anyone with this link can read the log. It is deleted by itself after ' + exp.keeps + '.' : 'Anyone with this link can read the log until you delete it.', tx, y + 172, 18, FAINT, LIT);
                if (exp.error) cv.text(fit(cv, exp.error, 18, w - side - 100), tx, y + 204, 18, WARN, LIT);
                if (!exp.keeps) button(cv, tx, y + h - 78, 240, 52, 'Delete the upload', () => { exp.error = null; ctl.send({ cmd: 'unpaste' }); changed(); }, 'export:delete');
                button(cv, exp.keeps ? tx : tx + 256, y + h - 78, 140, 52, 'Close', () => { exp = null; changed(); }, 'export:close');
                return;
            }
            cv.text(exp.deleted ? 'The uploaded log was deleted.' : fit(cv, exp.error || 'The upload failed', 22, w - 80), x + 32, y + 68, 22, exp.deleted ? TXT : WARN, LIT);
            if (!exp.deleted) button(cv, x + 32, y + 100, 160, 52, 'Try again', () => exportLog(), 'export:again');
            button(cv, x + (exp.deleted ? 32 : 208), y + 100, 140, 52, 'Close', () => { exp = null; changed(); }, 'export:close');
        }
        function askLog() { if (connected) { logAsked = now(); ctl.send({ cmd: 'log', lines: 400 }); } }
        function openGenre(g) {
            genre = g;
            listKey = 'genre:' + g.id;
            want(listKey);
            mode = 'genre';
            changed();
        }
        function runSearch() {
            const q = query.trim();
            if (q.length < 2) return;
            lastQuery = q;
            listKey = 'search:' + q.toLowerCase();
            delete lists[listKey];
            want(listKey);
            mode = 'results';
            changed();
        }
        function openShow(it) {
            pick = null;
            show = { id: it.id, title: it.title || '', poster: it.poster || null, desc: '', status: it.status || '', genres: [], episodes: null, from: mode, loading: true };
            sc('show:' + it.id).to = 0;
            ctl.send({ cmd: 'series', id: it.id });
            mode = 'show';
            status = '';
            changed();
        }
        function back() {
            if (mode === 'player') { leavePlayer(); return true; }
            if (mode === 'show' && pick) { pick = null; changed(); return true; }
            if (mode === 'show' && show) { mode = show.from && show.from !== 'show' && show.from !== 'player' ? show.from : 'update'; if (mode === 'update' || mode === 'popular' || mode === 'title') listKey = 'list:' + mode; changed(); return true; }
            if (mode === 'genre') { go('genres'); return true; }
            if (mode === 'results') { go('search'); return true; }
            if (mode === 'log') { go('update'); return true; }
            return false;
        }

        // ---------------------------------------------------------------- playing

        function epTitle(s, e) { return (s ? s.title + ' ' : '') + 'E' + (e.label || e.n) + (e.title && !/^Episode\s+[0-9.]+$/i.test(e.title) ? ': ' + e.title : ''); }
        function playEpisode(e, track) {
            if (!show) return;
            const t = track || audio;
            const title = epTitle(show, e);
            ctl.send({ cmd: 'play', episode: e.id, audio: t, title: title, rect: '1920x1080' });
            play = { state: 'preparing', pct: 0, title: title, elapsed: 0, total: 0, error: null, buffering: false, audio: t, asked: t, skip: null, subs: null, subsLabel: '',
                show: { id: show.id, title: show.title, poster: show.poster }, ep: e, episodes: show.episodes || [] };
            upNext = null;
            controlsUntil = now() + 5000;
            mode = 'player';
            changed();
        }
        function nextEp() {
            if (!play.ep || !play.episodes) return null;
            const i = play.episodes.findIndex((x) => x.id === play.ep.id);
            return i >= 0 && i + 1 < play.episodes.length ? play.episodes[i + 1] : null;
        }
        function playNext() {
            const n = nextEp();
            if (!n) return;
            if (!show || show.id !== play.show.id) show = { id: play.show.id, title: play.show.title, poster: play.show.poster, desc: '', status: '', genres: [], episodes: play.episodes, from: 'update', loading: false };
            playEpisode(n, play.audio);
        }
        // stop, and back to the show (the next episode is a tap away), else the lists
        function leavePlayer() {
            ctl.send({ cmd: 'stop' });
            upNext = null;
            if (show && play.show && show.id === play.show.id) mode = 'show';
            else { mode = 'update'; listKey = 'list:update'; want(listKey); }
            changed();
        }
        const seekBy = (ms) => { ctl.send({ cmd: 'seek', ms: Math.max(0, (play.elapsed || 0) + ms) }); controlsUntil = now() + 5000; };
        const playPause = () => { ctl.send({ cmd: play.state === 'playing' ? 'pause' : 'resume' }); controlsUntil = now() + 5000; };
        const inIntro = () => !!(play.skip && play.elapsed >= play.skip[0] * 1000 - 2000 && play.elapsed < play.skip[1] * 1000 - 3000);

        // ---------------------------------------------------------------- the service's events

        ctl.on('up', () => { connected = true; status = ''; restarting = 0; ctl.send({ cmd: 'hello' }); ctl.send({ cmd: 'status' }); go(mode === 'player' ? 'update' : mode === 'show' ? 'update' : mode); changed(); });
        ctl.on('down', () => {
            connected = false;
            status = restarting ? '' : 'anifats-d is not running';
            Object.keys(lists).forEach((k) => { if (lists[k].loading) delete lists[k]; });
            changed();
        });
        ctl.on('msg', (m) => {
            if (m.ev === 'hello') {
                hello = m;
                if (m.audio === 'sub' || m.audio === 'dub') audio = m.audio;
                status = m.internet === false ? 'The service could not set up its internet user (see its log)' : '';
                changed();
                return;
            }
            if (m.ev === 'list') {
                const key = m.which === 'list' ? 'list:' + m.order : m.which === 'genre' ? 'genre:' + m.genre : 'search:' + String(m.q || '').toLowerCase();
                const l = lists[key] || (lists[key] = { items: [], page: 0, more: true, loading: false, error: null });
                const seen = {};
                l.items.forEach((x) => { seen[x.id] = true; });
                (m.items || []).forEach((x) => { if (!seen[x.id]) { seen[x.id] = true; l.items.push(x); } });
                l.page = Math.max(l.page, m.page || 1);
                l.more = !!m.more && (m.items || []).length > 0;
                l.loading = false;
                l.error = null;
                changed();
                return;
            }
            if (m.ev === 'genres') { genres = m.items || []; changed(); return; }
            if (m.ev === 'series') {
                if (!show || m.id !== show.id) return;
                show.title = m.title || show.title;
                show.poster = m.poster || show.poster;
                show.desc = m.desc || '';
                show.status = m.status || show.status;
                show.genres = m.genres || [];
                show.episodes = m.episodes || [];
                show.loading = false;
                changed();
                return;
            }
            if (m.ev === 'thumb' && m.rgba) {
                const url = m.id;
                let id = thumbs[url] ? thumbs[url].id : null;
                if (id === null) {
                    if (thumbOrder.length >= 96) { const old = thumbOrder.shift(); id = thumbs[old].id; delete thumbs[old]; delete asked[old]; } else id = nextImg++;
                    thumbOrder.push(url);
                }
                setImage(id, m.w, m.h, Buffer.from(m.rgba, 'base64'));
                thumbs[url] = { id: id, at: now() };
                changed();
                return;
            }
            if (m.ev === 'error') {
                // a list or a show that was being waited for is not coming
                let used = false;
                Object.keys(lists).forEach((k) => { if (lists[k].loading) { lists[k].loading = false; lists[k].error = m.msg; used = true; } });
                if (show && show.loading) { show.loading = false; show.error = m.msg; used = true; }
                if (!used) status = m.msg;
                changed();
                return;
            }
            if (m.ev === 'state') {
                const was = play.state;
                play.state = m.state;
                play.pct = m.pct || 0;
                play.title = m.title || play.title;
                play.buffering = m.state === 'playing' ? !!m.buffering : false;
                if (m.audio) play.audio = m.audio;
                if (m.asked) play.asked = m.asked;
                if (m.skip !== undefined) play.skip = m.skip;
                if (m.state === 'error') { play.error = m.msg || play.error; play.net = null; }
                if (m.state === 'preparing' || m.state === 'playing' || m.state === 'paused') {
                    if (mode !== 'player' && (was === 'idle' || was === 'ended' || was === 'error') && play.ep) mode = 'player';
                }
                if (m.state === 'ended' && was !== 'ended' && mode === 'player' && nextEp()) upNext = { at: now() + 8000, ep: nextEp() };
                if (m.state === 'paused' || m.buffering) controlsUntil = now() + 5000;
                changed();
                return;
            }
            if (m.ev === 'subs') {
                // the episode's subtitles: [[from ms, to ms, text]], by start
                if (play.ep && m.id === play.ep.id && Array.isArray(m.cues)) { play.subs = m.cues; play.subsLabel = m.label || 'Subtitles'; changed(); }
                return;
            }
            if (m.ev === 'log_export') {
                if (m.deleted) exp = { deleted: true };
                else if (m.url) exp = { url: String(m.url).slice(0, 60), lines: m.lines || (exp && exp.lines) || 0, keeps: m.keeps || null, error: m.error || null };
                else exp = { error: m.error || 'The upload failed' };
                if (mode === 'log') changed();
                return;
            }
            if (m.ev === 'log') {
                logLines = Array.isArray(m.lines) ? m.lines.slice().reverse() : [];
                if (mode === 'log') changed();
                return;
            }
            if (m.ev === 'net') { play.net = m.down || null; changed(); return; }      // the download waits for the internet
            if (m.ev === 'progress') { play.pct = m.pct || 0; dirty = true; return; }   // the download behind the play
            if (m.ev === 'time') { play.elapsed = m.elapsed || 0; play.total = m.total || play.total; dirty = true; return; }
            if (m.ev === 'ready') changed();
        });
        ctl.connect();

        function wantThumb(url) {
            if (!url || thumbs[url] || asked[url] || !connected) return;
            asked[url] = true;
            ctl.send({ cmd: 'thumb', id: url, poster: url });
        }

        // ---------------------------------------------------------------- the picture layer

        const gpu = () => (ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null);
        function syncVideo() {
            let ino = null;
            const on = mode === 'player' && (play.state === 'playing' || play.state === 'paused');
            if (on) { try { const st = fs.statSync(VPATH); ino = st.isFile() ? st.ino : null; } catch (e) { ino = null; } }
            const g = gpu();
            if (g) {
                if (!ino || ino !== videoIno) g.dropVideo(VID);
                if (ino) g.video(VID, VPATH);
            }
            if (!!(ino && g) !== videoOn) dirty = true;
            videoIno = ino;
            videoOn = !!(ino && g);
        }
        setInterval(() => { try { syncVideo(); } catch (e) { log.error('sync', e); } }, 250);

        // ---------------------------------------------------------------- buttons

        // the bar under the page: the player draws its own controls, and the other pages have no use for them
        // (where the kit does not run the screen the HMI's own bar keeps them)
        if (ctx.hideButton) ['BTN_PLAY', 'BTN_RW', 'BTN_PP'].forEach((b) => ctx.hideButton(b));
        ui.onClick('BTN_HOME', () => go('update'));
        ui.onClick('BTN_POPULAR', () => go('popular'));
        ui.onClick('BTN_AZ', () => go('title'));
        ui.onClick('BTN_GENRES', () => go('genres'));
        ui.onClick('BTN_SEARCH', () => go('search'));
        ui.onClick('BTN_AUDIO', () => { audio = audio === 'sub' ? 'dub' : 'sub'; changed(); });
        ui.onClick('BTN_PLAY', playPause);
        ui.onClick('BTN_PLAY_PAUSE', playPause);
        ui.onClick('BTN_RW', () => seekBy(-10000));
        ui.onClick('BTN_PP', () => seekBy(10000));
        ui.onClick('BTN_SKIP', () => seekBy(10000));
        ui.onClick('BTN_NEXT', playNext);
        ui.onClick('BTN_BACK', () => { if (!back()) go('update'); });
        ui.onClick('BTN_LIST', leavePlayer);
        ui.onClick('BTN_NOW_PLAYING', () => { if (play.state !== 'idle') { mode = 'player'; controlsUntil = now() + 5000; changed(); } });
        if (ctx.onBack) ctx.onBack(back);
        if (ctx.onScroll) ctx.onScroll((dy) => (mode === 'player' ? false : scrollBy(dy)));

        // ---------------------------------------------------------------- drawing helpers

        function clock(ms) {
            const s = Math.floor((ms || 0) / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60);
            const two = (n) => (n < 10 ? '0' : '') + n;
            return h ? h + ':' + two(m % 60) + ':' + two(s % 60) : m + ':' + two(s % 60);
        }
        // s cut with "..." to at most w px wide
        function fit(cv, s, size, w, opts) {
            s = String(s === undefined || s === null ? '' : s);
            if (cv.textWidth(s, size, opts || LIT) <= w) return s;
            while (s.length > 1 && cv.textWidth(s + '...', size, opts || LIT) > w) s = s.slice(0, -1);
            return s.replace(/\s+$/, '') + '...';
        }
        // s in lines of at most w px; at most n lines, the last cut with "..."
        function wrap(cv, s, size, w, n, opts) {
            const words = String(s || '').split(/\s+/).filter(Boolean), out = [];
            let line = '';
            for (let i = 0; i < words.length; i++) {
                const t = line ? line + ' ' + words[i] : words[i];
                if (cv.textWidth(t, size, opts || LIT) <= w || !line) { line = t; continue; }
                out.push(line);
                line = words[i];
                if (out.length === n) break;
            }
            if (out.length < n && line) out.push(line);
            if (out.length === n && (words.join(' ').length > out.join(' ').length)) out[n - 1] = fit(cv, out[n - 1] + ' ' + '…'.replace('…', '...'), size, w, opts);
            return out;
        }
        function spinner(cv, cx, cy, r) {
            const a = (now() / 3) % 360;
            cv.arc(cx, cy, r - 5, r, 0, 360, PANEL2);
            cv.arc(cx, cy, r - 5, r, a, a + 100, PINK);
            dirty = true;
        }
        function button(cv, x, y, w, h, label, run, key, opts) {
            opts = opts || {};
            if (opts.accent) cv.card(x, y, w, h, h / 2, ACCENT);
            else cv.roundRect(x, y, w, h, h / 2, opts.bg || PANEL2);
            cv.text(label, x + w / 2, y + h / 2 + 7, opts.size || 20, opts.dim ? FAINT : TXT, { literal: true, align: 'center', font: opts.bold ? 'bold' : undefined });
            if (cv.own && run) cv.target(x, y, w, h, run, key, h / 2);
        }
        function poster(cv, url, x, y, w, h, r) {
            wantThumb(url);
            const t = url ? thumbs[url] : null;
            cv.roundRect(x, y, w, h, r, PANEL2);
            if (!t) return;
            const a = Math.min(1, (now() - t.at) / 250);
            if (a < 1) { cv.alpha(a); dirty = true; }
            if (gpu()) cv.picture(t.id, x, y, w, h, r); else cv.image(t.id, x, y, w, h);
            if (a < 1) cv.alpha(1);
        }
        // a scrolling area from TOP down: clip, the offset eased, the scroll bar; returns the offset
        function scrollArea(cv, key, contentH) {
            const s = sc(key);
            s.max = Math.max(0, contentH - (H - TOP) + 16);
            if (s.to > s.max) s.to = s.max;
            if (ease(s)) dirty = true;
            if (s.max > 0) {
                const bh = Math.max(40, (H - TOP - 16) * (H - TOP) / (contentH + 16));
                const by = TOP + (H - TOP - 16 - bh) * (s.y / s.max);
                cv.roundRect(W - 14, TOP, 5, H - TOP - 16, 3, PANEL);
                cv.roundRect(W - 14, by, 5, bh, 3, VIOLET);
                cv.scroll = { y: TOP, bar: { x: W - 18, y: TOP, w: 12, h: H - TOP - 16 } };
            }
            cv.clip(X0 - 8, TOP, W - X0, H - TOP);
            return s.y;
        }

        // ---------------------------------------------------------------- the pages

        function drawRail(cv) {
            const on = (p) => mode === p || (p === 'genres' && mode === 'genre') || (p === 'search' && mode === 'results') ||
                (mode === 'show' && show && show.from === p);
            RAIL.forEach((r, i) => {
                const y = 24 + i * 64;
                if (on(r[0])) cv.card(16, y, 116, 52, 12, ACCENT); else cv.roundRect(16, y, 116, 52, 12, PANEL);
                cv.text(r[1], 74, y + 33, 20, TXT, { literal: true, align: 'center' });
                if (cv.own) cv.target(16, y, 116, 52, () => go(r[0]), 'rail:' + r[0]);
            });
            if (play.state !== 'idle' && play.state !== 'ended' && mode !== 'player') {
                const y = 24 + RAIL.length * 64;
                cv.roundRect(16, y, 116, 52, 12, PANEL2);
                cv.circle(34, y + 26, 5, play.state === 'error' ? WARN : PINK);
                cv.text('Playing', 82, y + 33, 18, TXT, { literal: true, align: 'center' });
                if (cv.own) cv.target(16, y, 116, 52, () => { mode = 'player'; controlsUntil = now() + 5000; changed(); }, 'rail:player');
            }
            // Refresh (two taps), then the service's log, small at the foot of the rail
            const ry = H - 112, armed = now() - refreshArm < 3000;
            if (armed) { cv.card(16, ry, 116, 44, 12, WARN); dirty = true; } else cv.roundRect(16, ry, 116, 44, 12, PANEL);
            cv.text(armed ? 'Sure?' : 'Refresh', 74, ry + 29, 18, armed ? '#1a1530' : DIM, armed ? { literal: true, align: 'center', font: 'bold' } : { literal: true, align: 'center' });
            if (cv.own) cv.target(16, ry, 116, 44, () => { if (now() - refreshArm < 3000) hardRefresh(); else { refreshArm = now(); changed(); } }, 'rail:refresh');
            const ly = H - 60;
            if (mode === 'log') cv.card(16, ly, 116, 44, 12, ACCENT); else cv.roundRect(16, ly, 116, 44, 12, PANEL);
            cv.text('Log', 74, ly + 29, 18, mode === 'log' ? TXT : DIM, { literal: true, align: 'center' });
            if (cv.own) cv.target(16, ly, 116, 44, () => go('log'), 'rail:log');
        }

        // the service's log, newest first: the time (UTC, as the file has it) and the line, wrapped
        const LOGSZ = 15, LOGLH = 21;
        function drawLog(cv) {
            button(cv, W - 540, 24, 150, 36, 'Export', () => exportLog(), 'log:export', { accent: true });
            button(cv, W - 380, 24, 150, 36, 'Reload', () => askLog(), 'log:refresh');
            if (exp) { drawExport(cv); return; }
            if (!logLines) { spinner(cv, X0 + 26, TOP + 40, 22); if (now() - logAsked > 3000) askLog(); return; }
            if (!logLines.length) { cv.text('The log is empty.', X0, TOP + 40, 20, DIM, LIT); return; }
            const rows = [];
            logLines.forEach((l) => {
                const m = /^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)\.\d+Z (.*)$/.exec(l);
                const t = m ? m[1] : '', body = m ? m[2] : l;
                const warn = /error|fail|could not|refus|stopped|gone|fault|underrun/i.test(body);
                wrap(cv, body, LOGSZ, W - X0 - 130, 4).forEach((w, i) => rows.push([i ? '' : t, w, warn]));
            });
            const off = scrollArea(cv, 'log', rows.length * LOGLH + 8);
            const first = Math.max(0, Math.floor(off / LOGLH) - 1), last = Math.min(rows.length, first + Math.ceil((H - TOP) / LOGLH) + 2);
            for (let i = first; i < last; i++) {
                const y = TOP + 16 + i * LOGLH - off, r = rows[i];
                if (r[0]) cv.text(r[0], X0, y, LOGSZ, FAINT, LIT);
                cv.text(r[1], X0 + 84, y, LOGSZ, r[2] ? WARN : '#dcd8f2', LIT);
            }
        }

        function drawHeader(cv, title, sub) {
            cv.text(fit(cv, title, 30, 900, BOLD), X0, 46, 30, TXT, BOLD);
            if (sub) cv.text(fit(cv, sub, 18, 1000), X0, 72, 18, DIM, LIT);
            // the sound track chosen, top right: a tap swaps it
            const label = audio === 'dub' ? 'DUB' : 'SUB';
            cv.text('Sound', W - 196, 46, 16, FAINT, LIT);
            cv.roundRect(W - 140, 24, 112, 36, 18, PANEL);
            cv.card(audio === 'sub' ? W - 140 : W - 84, 24, 56, 36, 18, ACCENT);
            cv.text('SUB', W - 112, 48, 16, audio === 'sub' ? TXT : DIM, { literal: true, align: 'center', font: 'bold' });
            cv.text('DUB', W - 56, 48, 16, audio === 'dub' ? TXT : DIM, { literal: true, align: 'center', font: 'bold' });
            if (cv.own) cv.target(W - 140, 24, 112, 36, () => { audio = audio === 'sub' ? 'dub' : 'sub'; changed(); }, 'audio:' + label.toLowerCase(), 18);
        }

        function drawMessage(cv, msg, retry) {
            cv.text(fit(cv, msg, 22, CW), X0, TOP + 60, 22, WARN, LIT);
            if (retry) button(cv, X0, TOP + 90, 160, 48, 'Try again', retry, 'retry');
        }

        function drawGrid(cv, key) {
            const l = lists[key];
            if (!l || (!l.items.length && l.loading)) { spinner(cv, X0 + CW / 2, TOP + 140, 28); return; }
            if (!l.items.length) {
                if (l.error) drawMessage(cv, l.error, () => { delete lists[key]; want(key); changed(); });
                else cv.text(key.indexOf('search:') === 0 ? 'Nothing found for "' + lastQuery + '"' : 'Nothing here', X0, TOP + 60, 22, DIM, LIT);
                return;
            }
            const rows = Math.ceil(l.items.length / COLS) + (l.more ? 1 : 0);
            const oy = scrollArea(cv, key, rows * TPY);
            const first = Math.max(0, Math.floor(oy / TPY) * COLS), last = Math.min(l.items.length, first + COLS * 3);
            for (let i = first; i < last; i++) {
                const it = l.items[i];
                const x = X0 + (i % COLS) * TPX, y = TOP + 8 + Math.floor(i / COLS) * TPY - oy;
                poster(cv, it.poster, x, y, TW, TH, 12);
                if (it.dub || it.status) {
                    const badge = it.dub ? 'DUB' : it.status === 'Completed' ? 'DONE' : '';
                    if (badge) {
                        const bw = cv.textWidth(badge, 13, BOLD) + 16;
                        cv.roundRect(x + 8, y + 8, bw, 24, 12, it.dub ? PINK : '#2e7d5b');
                        cv.text(badge, x + 8 + bw / 2, y + 25, 13, TXT, { literal: true, align: 'center', font: 'bold' });
                    }
                }
                const lines = wrap(cv, it.title, 17, TW, 2);
                lines.forEach((t, k) => cv.text(t, x, y + TH + 24 + k * 21, 17, TXT, LIT));
                if (cv.own) cv.target(x, y, TW, TH + 50, () => openShow(it), 'tile:' + it.id, 12);
            }
            // the next page, as the end comes into view
            if (l.more && (last >= l.items.length - COLS)) {
                more(key);
                spinner(cv, X0 + CW / 2, TOP + 8 + Math.ceil(l.items.length / COLS) * TPY - oy + 60, 22);
            } else if (l.loading) spinner(cv, X0 + CW / 2, TOP + 8 + Math.ceil(l.items.length / COLS) * TPY - oy + 60, 22);
            if (l.error && l.items.length) cv.text(l.error, X0, TOP + 8 + Math.ceil(l.items.length / COLS) * TPY - oy + 40, 18, WARN, LIT);
            cv.noclip();
        }

        function drawGenres(cv) {
            if (!genres) { spinner(cv, X0 + CW / 2, TOP + 140, 28); return; }
            if (!genres.length) { drawMessage(cv, 'No genres', () => { genres = null; ctl.send({ cmd: 'genres' }); changed(); }); return; }
            const GW = 212, GH = 56, GPX = 228, GPY = 70, cols = Math.floor((CW + GPX - GW) / GPX);
            const oy = scrollArea(cv, 'genres', Math.ceil(genres.length / cols) * GPY + 8);
            genres.forEach((g, i) => {
                const x = X0 + (i % cols) * GPX, y = TOP + 8 + Math.floor(i / cols) * GPY - oy;
                if (y + GH < TOP || y > H) return;
                cv.roundRect(x, y, GW, GH, 14, PANEL);
                cv.roundRect(x, y + 14, 5, GH - 28, 3, i % 2 ? VIOLET : PINK);
                cv.text(fit(cv, g.title, 20, GW - 36), x + 22, y + 36, 20, TXT, LIT);
                if (cv.own) cv.target(x, y, GW, GH, () => openGenre(g), 'genre:' + g.id, 14);
            });
            cv.noclip();
        }

        const KEYS = ['1234567890', 'QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
        function drawSearch(cv) {
            cv.roundRect(X0, TOP, 760, 58, 14, PANEL);
            cv.text(query ? fit(cv, query, 26, 700) : 'Search for a show', X0 + 22, TOP + 38, 26, query ? TXT : FAINT, LIT);
            if (query && (now() % 1000) < 500) cv.fillRect(X0 + 26 + cv.textWidth(fit(cv, query, 26, 700), 26, LIT), TOP + 14, 2, 30, PINK);
            dirty = true;   // the caret blinks
            const KW = 68, KH = 54, KP = 76;
            KEYS.forEach((row, r) => {
                const x0 = X0 + r * 22;
                for (let i = 0; i < row.length; i++) {
                    const ch = row.charAt(i), x = x0 + i * KP, y = TOP + 74 + r * 62;
                    cv.roundRect(x, y, KW, KH, 12, PANEL);
                    cv.text(ch, x + KW / 2, y + 36, 24, TXT, { literal: true, align: 'center' });
                    if (cv.own) cv.target(x, y, KW, KH, () => { if (query.length < 40) query += ch.toLowerCase(); changed(); }, 'key:' + ch, 12);
                }
            });
            const y = TOP + 74 + 4 * 62;
            button(cv, X0, y, 200, 54, 'Space', () => { if (query && query.slice(-1) !== ' ' && query.length < 40) query += ' '; changed(); }, 'key:space');
            button(cv, X0 + 212, y, 200, 54, 'Delete', () => { query = query.slice(0, -1); changed(); }, 'key:del');
            button(cv, X0 + 424, y, 120, 54, 'Clear', () => { query = ''; changed(); }, 'key:clear');
            button(cv, X0 + 556, y, 204, 54, 'Search', runSearch, 'key:go', { accent: query.trim().length >= 2, dim: query.trim().length < 2, bold: true });
            // the last searches' results, to go back to
            if (lastQuery) {
                cv.text('Last search', X0 + 820, TOP + 30, 18, FAINT, LIT);
                button(cv, X0 + 820, TOP + 44, Math.min(560, cv.textWidth(lastQuery, 20, LIT) + 48), 48, fit(cv, lastQuery, 20, 500), () => { listKey = 'search:' + lastQuery.toLowerCase(); mode = 'results'; changed(); }, 'search:last');
            }
        }

        function drawShow(cv) {
            const s = show;
            const eps = s.episodes || [];
            const rows = Math.ceil(eps.length / RCOLS);
            const headH = 300;
            const oy = scrollArea(cv, 'show:' + s.id, headH + rows * RPY + 16);
            const y0 = TOP + 8 - oy;
            poster(cv, s.poster, X0, y0, 190, 270, 14);
            const x = X0 + 216, w = CW - 216;
            const meta = [s.status, (s.genres || []).slice(0, 5).join(', '), eps.length ? eps.length + (eps.length === 1 ? ' episode' : ' episodes') : ''].filter(Boolean).join('   ·   '.replace('·', '-'));
            cv.text(meta, x, y0 + 22, 18, DIM, LIT);
            wrap(cv, s.desc || (s.loading ? '' : 'No description.'), 19, w, 4).forEach((t, k) => cv.text(t, x, y0 + 60 + k * 27, 19, '#dcd8f2', LIT));
            if (eps.length) {
                const first = eps[0], latest = eps[eps.length - 1];
                button(cv, x, y0 + 188, 230, 56, 'Play E' + (first.label || first.n), () => playEpisode(first), 'play:first', { accent: true, bold: true });
                if (latest !== first) button(cv, x + 244, y0 + 188, 230, 56, 'Latest: E' + (latest.label || latest.n), () => playEpisode(latest), 'play:latest');
                const many = eps.length > 12;
                if (many) button(cv, x + 488, y0 + 188, 230, 56, 'Go to episode', () => { pick = { num: '' }; changed(); }, 'show:goto');
                cv.text('in ' + (audio === 'dub' ? 'English dub' : 'Japanese with subtitles'), x + (many ? 736 : 492), y0 + 222, 18, FAINT, LIT);
            } else if (s.loading) spinner(cv, x + 40, y0 + 216, 22);
            else cv.text(s.error || 'No episodes yet', x, y0 + 222, 20, WARN, LIT);
            const playing = play.ep && play.show && play.show.id === s.id ? play.ep.id : null;
            eps.forEach((e, i) => {
                const ex = X0 + (i % RCOLS) * RPX, ey = y0 + headH + Math.floor(i / RCOLS) * RPY;
                if (ey + RH < TOP || ey > H) return;
                const on = e.id === playing;
                cv.roundRect(ex, ey, RW, RH, 12, on ? PANEL2 : PANEL);
                if (marked && marked.id === e.id) {
                    if (now() < marked.until) { cv.strokeRoundRect(ex, ey, RW, RH, 12, 3, PINK); dirty = true; } else marked = null;
                }
                if (on) cv.roundRect(ex, ey + 12, 5, RH - 24, 3, PINK);
                const num = String(e.label || e.n);
                cv.text(num, ex + 20, ey + 36, 22, on ? PINK : VIOLET, BOLD);
                const nw = Math.max(44, cv.textWidth(num, 22, BOLD) + 16);
                const named = e.title && !/^Episode\s+[0-9.]+$/i.test(e.title);
                const dw = e.date ? cv.textWidth(e.date, 15, LIT) + 16 : 0;
                cv.text(fit(cv, named ? e.title : 'Episode ' + num, 19, RW - 36 - nw - dw), ex + 20 + nw, ey + 35, 19, TXT, LIT);
                if (e.date) cv.text(e.date, ex + RW - 14, ey + 34, 15, FAINT, { literal: true, align: 'right' });
                if (cv.own) cv.target(ex, ey, RW, RH, () => playEpisode(e), 'ep:' + e.id, 12);
            });
            cv.noclip();
            if (pick) drawPick(cv, eps);
        }

        // Go to episode: a number pad over the show; the episode with that number, to play or to show in the list
        const PAD = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', 'del'];
        function drawPick(cv, eps) {
            const x = X0, y = TOP + 4, w = W - X0 - 40, h = H - TOP - 20;
            cv.fillRect(X0 - 8, TOP - 24, W - X0, 28, BG);      // the list's top row, under the header, covered too
            cv.roundRect(x, y, w, h, 16, PANEL);
            const num = pick.num, i = num ? eps.findIndex((e) => String(e.label || e.n) === num) : -1, e = i >= 0 ? eps[i] : null;
            cv.text('Go to episode', x + 32, y + 46, 22, DIM, LIT);
            cv.roundRect(x + 32, y + 64, 300, 70, 14, PANEL2);
            cv.text(num || 'Number', x + 52, y + 112, 36, num ? TXT : FAINT, num ? BOLD : LIT);
            if ((now() % 1000) < 500) cv.fillRect(x + 56 + (num ? cv.textWidth(num, 36, BOLD) : 0), y + 78, 2, 42, PINK);
            dirty = true;   // the caret blinks
            const last = eps[eps.length - 1], range = 'Episodes ' + (eps[0].label || eps[0].n) + ' to ' + (last.label || last.n);
            const line = e ? (e.title && !/^Episode\s+[0-9.]+$/i.test(e.title) ? e.title : 'Episode ' + num) + (e.date ? '   ' + e.date : '')
                : num ? 'No episode ' + num + '. ' + range : range;
            cv.text(fit(cv, line, 20, w - 540), x + 32, y + 172, 20, e || !num ? TXT : WARN, LIT);
            const go = (fn) => () => { if (!e) return; pick = null; fn(); changed(); };
            button(cv, x + 32, y + 200, 200, 56, e ? 'Play E' + num : 'Play', go(() => playEpisode(e)), 'pick:play', { accent: !!e, dim: !e, bold: true });
            button(cv, x + 246, y + 200, 200, 56, 'Show in list', go(() => {
                sc('show:' + show.id).to = Math.max(0, 300 + Math.floor(i / RCOLS) * RPY - 120);
                marked = { id: e.id, until: now() + 4000 };
            }), 'pick:show', { dim: !e });
            button(cv, x + 32, y + h - 74, 140, 52, 'Close', () => { pick = null; changed(); }, 'pick:close');
            const KW = 104, KH = 62, KP = 116, kx = x + w - 3 * KP - 20;
            PAD.forEach((k, n) => {
                const bx = kx + (n % 3) * KP, by = y + 24 + Math.floor(n / 3) * 72;
                const press = () => {
                    if (k === 'del') pick.num = pick.num.slice(0, -1);
                    else if (pick.num.length < 6 && !(k === '.' && (!pick.num || pick.num.indexOf('.') >= 0))) pick.num = (pick.num === '0' ? '' : pick.num) + k;
                    changed();
                };
                cv.roundRect(bx, by, KW, KH, 12, PANEL2);
                cv.text(k === 'del' ? 'Delete' : k, bx + KW / 2, by + 40, k === 'del' ? 20 : 28, TXT, { literal: true, align: 'center' });
                if (cv.own) cv.target(bx, by, KW, KH, press, 'pick:' + k, 12);
            });
        }

        // the subtitle lines on at ms (cues may overlap: up to three), oldest first
        function cuesAt(ms) {
            const c = play.subs;
            if (!c || !c.length) return [];
            let lo = 0, hi = c.length - 1, at = -1;
            while (lo <= hi) { const mid = (lo + hi) >> 1; if (c[mid][0] <= ms) { at = mid; lo = mid + 1; } else hi = mid - 1; }
            const on = [];
            for (let i = at; i >= 0 && i > at - 8 && on.length < 3; i--) if (c[i][1] > ms) on.unshift(c[i]);
            return on;
        }
        // centred over the picture, each line on a dark band; bottom: the lowest line's baseline
        const SUB = 30;
        function drawSubs(cv, bottom) {
            const on = cuesAt(play.elapsed || 0);
            if (!on.length) return;
            let lines = [];
            on.forEach((c) => c[2].split('\n').forEach((l) => { lines = lines.concat(wrap(cv, l, SUB, 1280, 3)); }));
            lines = lines.slice(-4);
            const lh = SUB + 12;
            lines.forEach((l, k) => {
                const y = bottom - (lines.length - 1 - k) * lh;
                const w = cv.textWidth(l, SUB, LIT) + 28;
                cv.roundRect(W / 2 - w / 2, y - SUB + 2, w, lh, 8, '#000000b3');
                cv.text(l, W / 2, y, SUB, TXT, { literal: true, align: 'center' });
            });
        }

        function drawPlayer(cv) {
            const showControls = !videoOn || play.state !== 'playing' || play.buffering || now() < controlsUntil || upNext;
            const pw = cv.place ? cv.place.w : W, ph = cv.place ? cv.place.h : H;
            if (videoOn) {
                cv.clear('#000000');
                // in screen pixels (the page's own are scaled and moved right of the back column and below the
                // header): viddec's 16:9 frame as big as it goes, centred on the whole screen; full screen: as
                // wide as the screen, its top and bottom cut off
                const fw = 1920, fh = 1080, k = Math[full ? 'max' : 'min'](pw / fw, ph / fh), vw = Math.round(fw * k), vh = Math.round(fh * k);
                if (cv.place) cv.xf(1, 0, 0).fillRect(0, 0, pw, ph, '#000000');
                cv.video(VID, Math.round((pw - vw) / 2), Math.round((ph - vh) / 2), vw, vh, 0);
                if (cv.place) cv.xf();
            } else {
                // no picture yet: the show's poster, the title, where it is
                cv.clear(BG);
                if (play.show && play.show.poster) poster(cv, play.show.poster, X0, 40, 190, 270, 14);
                const x = play.show && play.show.poster ? X0 + 220 : X0;
                cv.text(fit(cv, play.title || 'Player', 30, W - x - 40, BOLD), x, 80, 30, TXT, BOLD);
                let line = 'Starting the picture...';
                if (play.state === 'preparing') line = play.net ? 'No connection, waiting for it to come back...' : play.pct ? 'Loading the episode  ' + play.pct + '%' : 'Finding the episode...';
                else if (play.state === 'error') line = play.error || 'Playback failed';
                else if (play.state === 'ended') line = 'The episode is over';
                else if (play.buffering) line = play.net ? 'No connection, waiting for it to come back...' : 'Buffering...';
                else if (!videoOn) line = 'The picture needs mgu-render. The sound plays on.';
                cv.text(fit(cv, line, 22, W - x - 40), x, 126, 22, play.state === 'error' ? WARN : '#dcd8f2', LIT);
                if (play.audio && play.state !== 'error') {
                    const note = (play.audio === 'dub' ? 'English dub' : 'Japanese, subtitled') + (play.asked && play.asked !== play.audio ? '   (no ' + play.asked + ' for this episode)' : '');
                    cv.text(note, x, 160, 18, play.asked && play.asked !== play.audio ? WARN : DIM, LIT);
                }
                if (play.state === 'preparing' || play.buffering) {
                    spinner(cv, x + 26, 226, 24);
                    if (play.state === 'preparing') {
                        cv.roundRect(x + 70, 220, 420, 12, 6, PANEL);
                        if (play.pct > 0) cv.card(x + 70, 220, Math.max(12, 420 * play.pct / 100), 12, 6, ACCENT);
                    }
                }
                if (play.state === 'error') {
                    const other = play.audio === 'dub' ? 'sub' : 'dub';
                    if (play.ep) button(cv, x, 200, 240, 52, 'Try the ' + other, () => playEpisode(play.ep, other), 'play:other');
                    if (play.ep) button(cv, x + 254, 200, 160, 52, 'Again', () => playEpisode(play.ep, play.audio), 'play:again');
                }
            }
            if (videoOn && cc && (play.state === 'playing' || play.state === 'paused')) drawSubs(cv, showControls ? H - 140 : H - 30);
            if (!showControls) return;
            // no play under way (an error, the end with nothing after it): Back, and the next episode
            if (play.state === 'error' || play.state === 'idle' || (play.state === 'ended' && !upNext)) {
                button(cv, 40, H - 62, 130, 50, 'Back', leavePlayer, 'pl:back');
                const n0 = nextEp();
                if (n0) button(cv, W - 240, H - 62, 200, 50, 'Next: E' + (n0.label || n0.n), playNext, 'pl:next');
                return;
            }
            // the controls over the picture: the title on top, the time bar and the buttons below
            if (videoOn) {
                cv.gradientRect(0, 0, W, 110, [[0, '#000000bf'], [1, '#00000000']]);
                cv.gradientRect(0, H - 170, W, 170, [[0, '#00000000'], [1, '#000000d9']]);
                cv.text(fit(cv, play.title, 26, W - 360, BOLD), 40, 48, 26, TXT, BOLD);
                if (play.audio) {
                    const t = play.audio.toUpperCase(), bw = cv.textWidth(t, 14, BOLD) + 18;
                    cv.roundRect(40, 62, bw, 24, 12, play.audio === 'dub' ? PINK : VIOLET);
                    cv.text(t, 40 + bw / 2, 79, 14, TXT, { literal: true, align: 'center', font: 'bold' });
                }
                if (play.buffering || play.state === 'preparing') {
                    spinner(cv, W / 2, H / 2 - 30, 34);
                    cv.text(play.net ? 'No connection, waiting for it to come back...' : 'Buffering...', W / 2, H / 2 + 34, 22, TXT, { literal: true, align: 'center' });
                }
            }
            const by = H - 108, bx = 40, bw = W - 80;
            const total = play.total || 0, el = Math.min(play.elapsed || 0, total || play.elapsed || 0);
            cv.roundRect(bx, by, bw, 8, 4, '#ffffff2e');
            // what is downloaded, then what has played
            if (play.pct > 0) cv.roundRect(bx, by, Math.max(8, bw * Math.min(100, play.pct) / 100), 8, 4, '#ffffff61');
            if (total > 0) {
                const px = bw * el / total;
                if (px > 0) cv.card(bx, by, Math.max(8, px), 8, 4, ACCENT);
                cv.circle(bx + px, by + 4, 9, TXT);
            }
            cv.text(clock(el), bx, by + 34, 18, TXT, LIT);
            const right = (total ? clock(total) : '') + (play.pct > 0 && play.pct < 100 ? '   Downloaded ' + play.pct + '%' : '');
            if (right) cv.text(right, bx + bw, by + 34, 18, DIM, { literal: true, align: 'right' });
            const y = H - 62;
            button(cv, 40, y, 130, 50, 'Back', leavePlayer, 'pl:back');
            if (play.subs) button(cv, 184, y, 96, 50, 'CC', () => { cc = !cc; controlsUntil = now() + 5000; changed(); }, 'pl:cc', { accent: cc, bold: true, dim: !cc });
            if (videoOn) button(cv, play.subs ? 294 : 184, y, 156, 50, full ? 'Fit picture' : 'Full screen', () => {
                full = !full;
                if (ctx.settings) ctx.settings.set('fullScreen', full);
                controlsUntil = now() + 5000;
                changed();
            }, 'pl:full', { accent: full });
            const mid = W / 2;
            button(cv, mid - 220, y, 120, 50, '-10 s', () => seekBy(-10000), 'pl:rw');
            button(cv, mid - 86, y, 172, 50, play.state === 'playing' ? 'Pause' : 'Play', playPause, 'pl:pp', { accent: true, bold: true });
            button(cv, mid + 100, y, 120, 50, '+10 s', () => seekBy(10000), 'pl:ff');
            let rx = W - 40;
            const n = nextEp();
            if (n) { rx -= 200; button(cv, rx, y, 200, 50, 'Next: E' + (n.label || n.n), playNext, 'pl:next'); }
            if (inIntro()) { rx -= 196; button(cv, rx, y, 182, 50, 'Skip intro', () => { ctl.send({ cmd: 'seek', ms: play.skip[1] * 1000 }); controlsUntil = now() + 3000; }, 'pl:skip', { accent: true }); }
            if (upNext) {
                const left = Math.max(0, Math.ceil((upNext.at - now()) / 1000));
                cv.roundRect(W - 460, 130, 420, 120, 16, '#0d0b1eeb');
                cv.text('Up next', W - 436, 166, 18, DIM, LIT);
                cv.text(fit(cv, 'E' + (upNext.ep.label || upNext.ep.n) + (upNext.ep.title && !/^Episode/.test(upNext.ep.title) ? ': ' + upNext.ep.title : ''), 22, 370, BOLD), W - 436, 198, 22, TXT, BOLD);
                cv.text('in ' + left + ' s', W - 436, 230, 18, PINK, LIT);
                if (cv.own) cv.target(W - 460, 130, 420, 120, playNext, 'upnext', 16);
                if (left === 0) playNext();
                dirty = true;
            }
        }

        function draw(cv) {
            if (mode === 'player') { drawPlayer(cv); return; }
            cv.clear(BG);
            drawRail(cv);
            if (restarting) {
                drawHeader(cv, 'AniFats', '');
                spinner(cv, X0 + 26, TOP + 52, 24);
                cv.text('Restarting AniFats...', X0 + 70, TOP + 60, 22, TXT, LIT);
                // not back in 20 s (or never gone): on as it is
                if (now() - restarting > 20000) { restarting = 0; if (connected) go('update'); }
                return;
            }
            if (!connected) {
                drawHeader(cv, 'AniFats', '');
                cv.text('Start anifats-d, then open this page again.', X0, TOP + 60, 22, TXT, LIT);
                return;
            }
            if (status) cv.text(fit(cv, status, 18, 900), X0, 72, 18, WARN, LIT);
            if (mode === 'update' || mode === 'popular' || mode === 'title') {
                drawHeader(cv, ORDERS[mode], status ? '' : mode === 'update' ? 'The shows with the newest episodes' : mode === 'popular' ? 'What most people watch' : 'Every show, by name');
                drawGrid(cv, 'list:' + mode);
            } else if (mode === 'genres') {
                drawHeader(cv, 'Genres', status ? '' : genres ? genres.length + ' genres' : '');
                drawGenres(cv);
            } else if (mode === 'genre') {
                drawHeader(cv, genre ? genre.title : 'Genre', 'Genre');
                drawGrid(cv, listKey);
            } else if (mode === 'search') {
                drawHeader(cv, 'Search', '');
                drawSearch(cv);
            } else if (mode === 'results') {
                drawHeader(cv, '"' + lastQuery + '"', 'Search results');
                drawGrid(cv, listKey);
            } else if (mode === 'show' && show) {
                drawHeader(cv, show.title || 'Show', '');
                drawShow(cv);
            } else if (mode === 'log') {
                drawHeader(cv, 'Log', 'anifats-d, newest first (times in UTC)');
                drawLog(cv);
            }
        }

        let busy = false;
        ctx.loop('VIEW', 4, async () => {
            if (busy) return;
            const live = mode === 'player' || mode === 'search';
            if (!dirty && !live) return;
            dirty = false;
            busy = true;
            try {
                const cv = ctx.canvas(W, PAGE_H);
                H = PAGE_H + (cv.extra || 0);
                draw(cv);
                await ui.image('VIEW_GFX', cv);
            } finally { busy = false; }
        });
        // a tap on the player that is on no button: on the time bar it seeks there, elsewhere it shows or
        // hides the controls
        if (ctx.onTap) {
            ctx.onTap((x, y) => {
                if (mode !== 'player') return;
                if (play.total && y >= H - 130 && y <= H - 80 && x >= 30 && x <= W - 30) {
                    ctl.send({ cmd: 'seek', ms: Math.round(play.total * Math.max(0, Math.min(1, (x - 40) / (W - 80)))) });
                    controlsUntil = now() + 5000;
                } else controlsUntil = now() < controlsUntil ? 0 : now() + 5000;
                changed();
            });
        }
        go('update');
    }
});
