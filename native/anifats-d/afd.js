'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Audio, monoMs, IFACES } = require('./audio');
const uids = require('./uids');

const VERSION = '0.1.6';   // component.json's
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,199}$/;
const START_MS = 6000;    // picture fetched ahead before playback starts (the buffering pause covers a slow link)
const HEAD_END = 4000;     // a car STOP this close to the head's end is the head running out
const QUIET_MS = 2500;     // the car player's STOP or PAUSE this soon after a command of ours is looked at again later
const HEAD_MARGIN = 1500; // a seek this close to the head's end joins the wait for audio.m4a
const HOP_MS = 20000;     // this long before the sound head playing ends, the play hops to a longer one
const RECT_RE = /^[0-9]{2,4}x[0-9]{2,4}$/;
const ORDER_RE = /^(update|popular|latest|title)$/;
// viddec (shared with VidFats, the same tool) writes here; one of the two plays at a time
const SHM = '/dev/shm/mgu-video-vidfats';
const NODE22 = '/var/opt/jap-node22/current/bin/node';   // RideTube's newer Node, used when it is installed
const LOG_MAX = 1 << 20;
const THUMB_W = 160, THUMB_H = 240;

// https only; loopback: plain http to this machine too (the tests' server)
function mediaUrlOk(url, loopback) {
    if (typeof url !== 'string' || url.length < 12 || url.length > 2000) return false;
    if (/\s/.test(url)) return false;
    if (loopback && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/\S*$/.test(url)) return true;
    return /^https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?\/\S*$/.test(url);
}

function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}

function defaults() {
    const env = process.env, here = __dirname;
    const onCar = fs.existsSync('/usr/lib/oap-mainapp') || fs.existsSync('/usr/lib/oap-mainapp21');
    const home = env.ANIFATS_HOME || (onCar ? '/var/opt/anifats-d' : path.join(os.tmpdir(), 'anifats-d'));
    const beside = path.join(here, '..', 'viddec', 'build', 'target', 'viddec');
    return Object.assign(uids.defaults(), {
        sock: env.ANIFATS_SOCKET || (onCar ? '/run/anifats-d/ctl.sock' : path.join(os.tmpdir(), 'anifats-d.sock')),
        sockGid: 12202,        // tm_oap_app
        appId: 'anifats',      // the app's id in MainApp's registry: ctl.sock is that uid's
        workDir: env.ANIFATS_WORK || path.join(home, 'work'),
        stateDir: path.join(home, 'state'),
        logDir: path.join(home, 'log'),
        // the owner's settings: the first file that exists. /var/opt/anifats-d/config.json survives updates
        configFiles: [path.join(home, 'config.json'), path.join(here, 'config.json')],
        helper: [fs.existsSync(NODE22) ? NODE22 : process.execPath, path.join(here, 'fetch.js')],
        leaseFile: '/run/mgu-uplink/lease.json',
        viddec: env.VIDDEC || (fs.existsSync(beside) ? beside : '/var/opt/viddec/current/viddec'),
        noSetuid: process.getuid() !== 0,   // not root (a desk, the tests): no uid can be switched to
        loopback: false,
        tickMs: 5000,
        quiet: env.ANIFATS_QUIET === '1'
    });
}

// {site, audio, maxHeight, stream}. site: the catalog's address (4anime). audio: the sound track an
// episode starts with, 'sub' (Japanese, subtitles burnt in where the file has them) or 'dub' (English);
// the app can ask for the other one per play. stream: one fixed address played for every episode
// (a test stream), normally empty. pasteSite: where the Log page's Export sends the log (paste.rs).
function loadConfig(o) {
    let c = {};
    for (let i = 0; i < o.configFiles.length; i++) {
        const j = uids.readJson(o.configFiles[i]);
        if (j && typeof j === 'object') { c = j; break; }
    }
    const h = Number(c.maxHeight);
    const site = String(process.env.ANIFATS_SITE || c.site || '').trim().replace(/\/+$/, '');
    return {
        site: mediaUrlOk(site + '/', o.loopback) ? site : 'https://4anime.com.ro',
        audio: c.audio === 'dub' ? 'dub' : 'sub',
        maxHeight: h >= 144 && h <= 1080 ? Math.floor(h) : 1080,
        stream: String(process.env.ANIFATS_STREAM || c.stream || '').trim(),
        pasteSite: mediaUrlOk(String(c.pasteSite || '').replace(/\/+$/, '') + '/', o.loopback) ? String(c.pasteSite).replace(/\/+$/, '') : 'https://paste.rs'
    };
}

function Daemon(opts) {
    opts = opts || {};
    const o = this.opts = Object.assign(defaults(), opts);
    if (opts.work) o.workDir = opts.work;
    o.log = (m) => this.log(m);
    this.cfg = loadConfig(o);
    if (opts.site !== undefined) this.cfg.site = opts.site;
    if (opts.stream !== undefined) this.cfg.stream = opts.stream;
    this.audio = new Audio((m) => this.log(m), { stateDir: o.stateDir });
    this.audio.onTick = (el, total, car, was) => this.onAudioTick(el, total, car, was);
    this.audio.onState = (v) => this.onPlayerState(v);
    this.audio.onError = (v) => this.onAudioError(v);
    this.clients = [];
    this.fetchUid = null;
    this.srv = null;          // the helper that answers TMDB requests, kept running
    this.asked = {};
    this.askN = 0;
    this.thumbs = {};         // poster address -> {w, h, rgba}
    this.thumbOrder = [];
    this.thumbQueue = [];
    this.thumbBusy = 0;
    this.gen = 0;
    this.fetch = null;
    this.dec = null;
    this.clockTimer = null;
    this.timers = [];
    this.state = 'idle';
    this.id = null;
    this.title = '';
    this.audioTrack = null;   // 'sub' | 'dub' of what plays
    this.skip = null;         // [from, to] s: the opening, when the anime player knows it
    this.subs = null;         // {label, cues: [[from ms, to ms, text]]}: the subtitles of the episode playing
    this.pct = 0;
    this.error = null;
    this.play_ = path.join(o.workDir, 'play');
    // one title under way (RideTube's prefix rule: a few seconds of picture and a short complete
    // sound file start the play, the fetch goes on, the buffering pause covers the slow link)
    this.playGen = 0;
    this.playDir = null;
    this.playRect = '1920x1080';
    this._what = '';
    this.started = false;
    this.fetchedMs = 0;        // picture on disk, in pts ms (Infinity: the fetch is over)
    this.headMs = null;        // the sound head's length in ms (playing it until audio.m4a is whole)
    this.headFile = null;      // that head's file name (audio.head.m4a, audio.head-2.m4a, ...)
    this.nextHead = null;      // {file, ms}: the newest, longer head the fetch has written since
    this.fullAudio = false;    // audio.m4a complete
    this.noAudio = false;      // the stream has no AAC: the play goes on soundless, the log names it
    this.headWait = false;     // past the head: player and viddec stopped, buffering until audio.m4a
    this.switching = false;    // head -> full under way
    this.sawPlay = false;      // the player played since the last stop we know of
    this.buffering = false;    // held for the fetch, or in the head wait
    this.held = false;         // short of picture: the sound and viddec paused until more is in
    this.playerStopped = false; // the car player stopped on its own mid-file: the resume plays the file again
    this.extPaused = false;     // the car player paused on its own (another sound): it may play ours again by itself
    this.quietUntil = 0;        // the car player's STOP/PAUSE before this is looked at again after it (onPlayerState)
    this.restarts = [];         // the plays again after a stop that followed a command of ours, the last minute
    this.lastPlayerState = null;
    this.decKnew = 0;          // the picture fetched when this viddec started (it knows that much of the index)
    this.decBehind = false;    // viddec was sent past the picture fetched: a new one there once it is in
    this.underruns = [];       // the recoveries of the last minute (onAudioError)
    this.settle = null;        // {ms, until}: a file restart's stale times are held at ms until then
    this._resetPlay();
}

// what a new play, or none, starts without
Daemon.prototype._resetPlay = function () {
    this.pinAt = null;          // ms: where the play stands while the car player is stopped (its late times are not ours)
    this.pendingSeek = null;    // ms: a seek asked for while preparing or mid a switch, done right after
    this.pauseTries = 0;        // PAUSE pressed again since the app's pause, the car player having played on
    this.pauseTaken = false;    // and the car player did pause (or stop) then
    this.fetchError = null;     // the fetch failed for good while playing: said when what is on disk runs out
    this.netDown = null;        // the fetch waits for the internet: why
};

Daemon.prototype.log = function (m) {
    const line = new Date().toISOString() + ' ' + m;
    try {
        const f = path.join(this.opts.logDir, 'anifats-d.log');
        try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, f + '.1'); } catch (e) { /* none yet */ }
        fs.appendFileSync(f, line + '\n');
    } catch (e) { /* no log dir */ }
    if (!this.opts.quiet) console.error(line);
};

Daemon.prototype.broadcast = function (msg) {
    const line = JSON.stringify(msg) + '\n';
    this.clients.forEach((s) => { try { s.write(line); } catch (e) { /* dropped */ } });
};

Daemon.prototype.setState = function (state, extra) {
    this.state = state;
    const msg = Object.assign({ ev: 'state', state: state, pct: this.pct, id: this.id, title: this.title,
        buffering: state === 'playing' ? !!this.buffering : false }, extra || {});
    if (state === 'error') msg.msg = this.error;
    this.broadcast(msg);
};

// ---------------------------------------------------------------- the internet helper

// the fetch uid (picked on first need; none: an error naming why, never a crash)
Daemon.prototype.uid = function () {
    if (this.opts.noSetuid) return null;
    if (this.fetchUid === null) {
        try { this.fetchUid = uids.pickFetchUid(this.opts); } catch (e) { this.log('internet uid: ' + e.message); }
    }
    if (this.fetchUid === null) throw new Error('No internet user could be set up on the car (see the service\'s log)');
    return this.fetchUid;
};

Daemon.prototype.spawnHelper = function (cmd) {
    const u = this.uid(), h = this.opts.helper;
    const ids = u === null ? {} : { uid: u, gid: u };
    return cp.spawn(h[0], h.slice(1).concat([cmd]), Object.assign(ids, { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'] }));
};

function onLines(stream, fn) {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.trim()) fn(line);
        }
    });
}

// one request to the serving helper -> its answer; q: {op, url, ...}
Daemon.prototype.ask = function (q, waitMs) {
    return new Promise((resolve, reject) => {
        if (!this.srv) {
            let child;
            try { child = this.spawnHelper('serve'); } catch (e) { return reject(e); }
            this.srv = child;
            const gone = (why) => {
                if (this.srv === child) this.srv = null;
                Object.keys(this.asked).forEach((n) => { const a = this.asked[n]; if (a.child === child) { delete this.asked[n]; clearTimeout(a.timer); a.reject(new Error(why)); } });
            };
            child.on('error', (e) => gone('the internet helper did not start: ' + e.message));
            child.on('exit', () => gone('the internet helper stopped'));
            child.stdin.on('error', () => {});
            child.stderr.on('data', (d) => this.log('helper: ' + String(d).trim().slice(0, 300)));
            onLines(child.stdout, (line) => {
                let a = null;
                try { a = JSON.parse(line); } catch (e) { return; }
                const w = this.asked[a.n];
                if (!w) return;
                delete this.asked[a.n];
                clearTimeout(w.timer);
                if (a.error) w.reject(new Error(a.error)); else w.resolve(a);
            });
        }
        const n = ++this.askN, child = this.srv;
        const timer = setTimeout(() => { delete this.asked[n]; reject(new Error('timeout')); }, waitMs || 25000);
        this.asked[n] = { resolve: resolve, reject: reject, timer: timer, child: child };
        try { child.stdin.write(JSON.stringify(Object.assign({ n: n, lease: this.opts.leaseFile }, q)) + '\n'); } catch (e) { delete this.asked[n]; clearTimeout(timer); reject(e); }
        return undefined;
    });
};

// ---------------------------------------------------------------- commands

Daemon.prototype.onLine = function (msg) {
    const cmd = msg && msg.cmd;
    if (cmd === 'hello') {
        let internet = true;
        try { this.uid(); } catch (e) { internet = false; }
        this.broadcast({
            ev: 'hello', service: VERSION, caps: ['anime', 'mp4', 'hls', 'h264', 'aac', 'subdub', 'early'],
            internet: internet, audio: this.cfg.audio, maxHeight: this.cfg.maxHeight,
            rect: '1920x1080', fps: 30, shm: SHM
        });
        return undefined;
    }
    if (cmd === 'status') {
        const s = this.audio.sample();
        this.broadcast({ ev: 'state', state: this.state, pct: this.pct, id: this.id, title: this.title, audio: this.audioTrack, skip: this.skip });
        this.broadcast({ ev: 'time', elapsed: s.elapsed, total: s.total });
        if (this.subs && this.state !== 'idle') this.broadcast(Object.assign({ ev: 'subs', id: this.id }, this.subs));
        return undefined;
    }
    if (cmd === 'list') return this._catalog('list', [ORDER_RE.test(msg.order) ? msg.order : 'update', this._page(msg.page)], { order: msg.order });
    if (cmd === 'genres') return this._catalog('genres', [], {});
    if (cmd === 'genre') {
        if (!SLUG_RE.test(String(msg.id || ''))) return this._fail(new Error('bad genre id'));
        return this._catalog('genre', [String(msg.id), this._page(msg.page)], { genre: String(msg.id) });
    }
    if (cmd === 'search') {
        const q = String(msg.q || '').trim();
        if (q.length < 2 || q.length > 80) return this._fail(new Error('search needs 2 to 80 characters'));
        return this._catalog('search', [q, this._page(msg.page)], { q: q });
    }
    if (cmd === 'series') {
        if (!SLUG_RE.test(String(msg.id || ''))) return this._fail(new Error('bad show id'));
        return this._catalog('series', [String(msg.id)], {});
    }
    if (cmd === 'thumb') return this._thumb(msg.poster, msg.id);
    if (cmd === 'log') return this._sendLog(msg.lines);
    if (cmd === 'restart') return this.restart();
    if (cmd === 'export_log') return this.exportLog();
    if (cmd === 'unpaste') return this.unpaste();
    // what the app asks for, and where the play stands then: the log's trail of a play
    if (cmd === 'play' || cmd === 'pause' || cmd === 'resume' || cmd === 'seek' || cmd === 'stop') {
        this.log('app: ' + cmd + (cmd === 'play' ? ' ' + String(msg.episode || msg.url || '').slice(0, 120) + ' (' + msg.audio + ')' : '') +
            (cmd === 'seek' ? ' to ' + Math.round(Number(msg.ms) || 0) + ' ms' : '') + this._where());
    }
    if (cmd === 'play') return this.play(msg);
    if (cmd === 'pause') return this.pause();
    if (cmd === 'resume') return this.resume();
    if (cmd === 'seek') return this.seek(msg.ms);
    if (cmd === 'stop') return this.stop();
    return this.broadcast({ ev: 'error', msg: 'unknown cmd ' + cmd });
};

// the app's Refresh: the service from scratch. Under systemd (main): out with a failing code, and
// Restart=on-failure starts it again in RestartSec (3 s), the installed code and config read afresh.
// Without (the tests): the play stopped, the catalog helper ended (what it was asked fails), the
// clients dropped (they connect again).
Daemon.prototype.restart = function () {
    this.log('app: restart' + this._where());
    this.broadcast({ ev: 'restarting' });
    if (this.onRestart) return this.onRestart();
    this.stop();
    if (this.srv) { try { this.srv.kill('SIGKILL'); } catch (e) { /* gone */ } this.srv = null; }
    setTimeout(() => this.clients.slice().forEach((c) => c.destroy()), 100);
    return undefined;
};

// Export: the log (its end, ~3000 lines) to the paste site; the app shows the link as a QR code. The
// link is kept for Delete, and the one before is deleted when a new one is made.
const EXPORT_LINES = 3000;
Daemon.prototype.exportLog = function () {
    if (this.exporting) return undefined;
    this.exporting = true;
    this.log('app: export the log to ' + this.cfg.pasteSite);
    const f = path.join(this.opts.logDir, 'anifats-d.log');
    const tail = (file, max) => {
        try { return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l).slice(-max); } catch (e) { return []; }
    };
    let lines = tail(f, EXPORT_LINES);
    if (lines.length < EXPORT_LINES) lines = tail(f + '.1', EXPORT_LINES - lines.length).concat(lines);
    // at most ~400 KB, the newest kept
    for (let size = 0, i = lines.length - 1; i >= 0; i--) { size += lines[i].length + 1; if (size > 400000) { lines = lines.slice(i + 1); break; } }
    const head = ['AniFats log, anifats-d ' + VERSION + ', exported ' + new Date().toISOString() + ' (times in UTC), ' + lines.length + ' lines', ''];
    const old = this.pasted;
    // paste.rs fails at times: dpaste.com then (not for a site the owner set)
    const fallback = this.opts.pasteFallback || (this.cfg.pasteSite === 'https://paste.rs' ? 'https://dpaste.com' : undefined);
    return this.ask({ op: 'paste', site: this.cfg.pasteSite, fallback: fallback, text: head.concat(lines).join('\n') + '\n' }, 80000).then((a) => {
        this.exporting = false;
        this.pasted = a.keeps ? null : a.url;      // one that expires by itself cannot be deleted
        this.log('log exported: ' + a.url + (a.failed ? ' (after ' + a.failed + ')' : ''));
        this.broadcast({ ev: 'log_export', url: a.url, lines: lines.length, keeps: a.keeps });
        if (old && old !== a.url) this.ask({ op: 'unpaste', url: old }).catch(() => {});
    }, (e) => {
        this.exporting = false;
        this.log('log export: ' + e.message);
        this.broadcast({ ev: 'log_export', error: 'The log could not be uploaded: ' + e.message });
    });
};
// Delete: the last export off the paste site
Daemon.prototype.unpaste = function () {
    const u = this.pasted;
    if (!u) return this.broadcast({ ev: 'log_export', deleted: true });
    return this.ask({ op: 'unpaste', url: u }).then(() => {
        if (this.pasted === u) this.pasted = null;
        this.log('log export deleted: ' + u);
        this.broadcast({ ev: 'log_export', deleted: true });
    }, (e) => this.broadcast({ ev: 'log_export', url: u, error: 'It could not be deleted: ' + e.message }));
};

// ' (state, at N ms, on <sound file>, buffering...)': where the play is, for the log
Daemon.prototype._where = function () {
    if (this.state === 'idle') return ' (idle)';
    const bits = [this.state];
    if (this.started) {
        bits.push('at ' + this.position() + ' ms');
        bits.push('on ' + (this.noAudio ? 'no sound' : this.headMs !== null ? this.headFile + ' (' + Math.round(this.headMs / 1000) + ' s)' : 'audio.m4a'));
    }
    bits.push((this.fetchedMs === Infinity ? 'all' : Math.round(this.fetchedMs / 1000) + ' s') + ' fetched');
    if (this.headWait) bits.push('waiting for the sound');
    if (this.held) bits.push('held for picture');
    if (this.switching) bits.push('switching');
    if (this.playerStopped) bits.push('player stopped');
    return ' (' + bits.join(', ') + ')';
};

// the end of the log (and the file before it when short), newest last, for the app's Log page
Daemon.prototype._sendLog = function (want) {
    const n = Math.max(20, Math.min(1000, Number(want) || 400));
    const f = path.join(this.opts.logDir, 'anifats-d.log');
    const tail = (file, max) => {
        try {
            const st = fs.statSync(file), len = Math.min(st.size, max * 300), fd = fs.openSync(file, 'r');
            const b = Buffer.alloc(len);
            try { fs.readSync(fd, b, 0, len, st.size - len); } finally { fs.closeSync(fd); }
            const lines = b.toString('utf8').split('\n').filter((l) => l);
            if (len < st.size) lines.shift();   // cut mid-line
            return lines;
        } catch (e) { return []; }
    };
    let lines = tail(f, n);
    if (lines.length < n) lines = tail(f + '.1', n - lines.length).concat(lines);
    this.broadcast({ ev: 'log', lines: lines.slice(-n).map((l) => l.slice(0, 400)), file: f });
    return undefined;
};

Daemon.prototype._fail = function (e) {
    this.broadcast({ ev: 'error', msg: e && e.message ? e.message : String(e) });
};

Daemon.prototype._page = function (p) { return Math.max(1, Math.min(500, Number(p) | 0 || 1)); };

// the catalog's answers: {ev: 'list', which, page, more, items} | {ev: 'genres', items} | {ev: 'series', ...}
Daemon.prototype._catalog = function (what, args, extra) {
    return this.ask({ op: 'anime', what: what, args: args, site: this.cfg.site }).then((a) => {
        const r = a.result || {};
        if (what === 'genres') return this.broadcast({ ev: 'genres', items: Array.isArray(r) ? r : [] });
        if (what === 'series') return this.broadcast(Object.assign({ ev: 'series' }, r));
        return this.broadcast(Object.assign({ ev: 'list', which: what, page: r.page || 1, more: !!r.more, items: r.items || [] }, extra));
    }).catch((e) => this._fail(new Error(what === 'series' ? 'The show could not be loaded: ' + e.message : 'The catalog could not be loaded: ' + e.message)));
};

// posters: three at a time, the last 80 kept
Daemon.prototype._thumb = function (poster, id) {
    if (!mediaUrlOk(poster, this.opts.loopback) || poster.length > 600) return;
    const send = (pic) => this.broadcast({ ev: 'thumb', id: String(id || poster), w: pic.w, h: pic.h, rgba: pic.rgba });
    if (this.thumbs[poster]) { send(this.thumbs[poster]); return; }
    if (this.thumbQueue.length > 200) this.thumbQueue.shift();
    this.thumbQueue.push({ poster: poster, send: send });
    this._thumbNext();
};
Daemon.prototype._thumbNext = function () {
    while (this.thumbBusy < 3 && this.thumbQueue.length) {
        const job = this.thumbQueue.shift();
        if (this.thumbs[job.poster]) { job.send(this.thumbs[job.poster]); continue; }
        this.thumbBusy++;
        this.ask({ op: 'thumb', url: job.poster, w: THUMB_W, h: THUMB_H }).then((a) => {
            const pic = { w: a.w, h: a.h, rgba: a.rgba };
            this.thumbs[job.poster] = pic;
            this.thumbOrder.push(job.poster);
            if (this.thumbOrder.length > 80) delete this.thumbs[this.thumbOrder.shift()];
            job.send(pic);
        }).catch(() => { /* a missing poster is an empty tile */ }).then(() => { this.thumbBusy--; this._thumbNext(); });
    }
};

// ---------------------------------------------------------------- playback

Daemon.prototype._killDec = function () {
    if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; }
    if (this.dec) {
        try { this.dec.stdin.write('quit\n'); } catch (e) { /* closed */ }
        try { this.dec.kill('SIGTERM'); } catch (e) { /* gone */ }
        this.dec = null;
    }
};

Daemon.prototype._killFetch = function () {
    if (this.fetch) { try { this.fetch.kill('SIGKILL'); } catch (e) { /* gone */ } this.fetch = null; }
};

// The folder one title is pulled into. It is the fetch uid's (0711: BMW's media engine, a uid of its
// own, must pass through to open audio.m4a; nobody can list it), in root's work folder. A tree the fetch
// uid owns is emptied as that uid, so a symlink in it reaches nothing that uid could not touch already.
Daemon.prototype._rmPlay = function () {
    const p = this.play_;
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (!st.isDirectory() || st.uid === 0 || this.opts.noSetuid) { rmrf(p); return; }
    cp.spawnSync('/bin/rm', ['-rf', '--', p], { uid: st.uid, gid: st.uid, cwd: '/', env: {}, stdio: 'ignore', timeout: 30000 });
    try { fs.rmdirSync(p); } catch (e) { if (e.code !== 'ENOENT') this.log('rm ' + p + ': ' + e.message); }
};
Daemon.prototype._newPlay = function () {
    this._rmPlay();
    uids.mkdirp(this.opts.workDir);
    if (!this.opts.noSetuid) fs.chmodSync(this.opts.workDir, 0o711);
    fs.mkdirSync(this.play_, 0o711);
    if (!this.opts.noSetuid) { fs.chownSync(this.play_, this.uid(), this.uid()); fs.chmodSync(this.play_, 0o711); }
    return this.play_;
};

Daemon.prototype.stop = function (reason) {
    this.gen++;
    this.sawPlay = false;
    this.headWait = false;
    this.switching = false;
    this.headMs = null;
    this.headFile = null;
    this.nextHead = null;
    this.buffering = false;
    this.held = false;
    this.playerStopped = false;
    this.extPaused = false;
    this.decBehind = false;
    this.settle = null;
    this.audio.tickWaiter = null;
    this._resetPlay();
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});
    try { this._rmPlay(); } catch (e) { this.log('stop: ' + e.message); }
    this.pct = 0;
    this.id = null;
    this.error = null;
    this.setState(reason === 'ended' ? 'ended' : 'idle');
    return Promise.resolve();
};

Daemon.prototype.toDec = function (line) {
    if (this.dec) { try { this.dec.stdin.write(line + '\n'); } catch (e) { /* closed */ } }
};

Daemon.prototype._failPlay = function (m) {
    if (this.gen !== this.playGen) return;
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});      // no sound running on under the error
    this.error = m;
    this.log('play ' + this._what + ': ' + m);
    this.setState('error');
};

// connect + playFile, tried again after a release (1, 2 and 4 s later): BMW can refuse a route just after
// a disconnect, and its player can be away for a moment ("Service unavailable")
Daemon.prototype.startAudio = async function (file) {
    const gen = this.gen;
    for (let wait = 1000; ; wait *= 2) {
        try {
            return await this.audio.play(file);
        } catch (e) {
            if (wait > 4000 || gen !== this.gen) throw e;
            this.log('play ' + this._what + ': audio start ' + e.message + ', again in ' + wait + ' ms');
            await this.audio.stop().catch(() => {});
            await new Promise((r) => setTimeout(r, wait));
            if (gen !== this.gen) throw new Error('stopped meanwhile');
        }
    }
};

// the start rule (RideTube's): the sound is ready when audio.m4a is whole, the head file exists, or
// the stream has no AAC; the picture when START_MS of it is on disk or the fetch is over.
Daemon.prototype.checkGate = function () {
    if (this.started || this.state !== 'preparing' || this.gen !== this.playGen) return;
    if (!(this.fullAudio || this.headFile !== null || this.noAudio)) return;
    if (this.fetchedMs < START_MS) return;
    this.started = true;
    const dir = this.playDir, rect = this.playRect, gen = this.playGen;
    const file = this.noAudio ? null : path.join(dir, this.fullAudio ? 'audio.m4a' : this.headFile);
    this.log('play ' + this._what + ': playing with ' + (file ? path.basename(file) : 'no sound') + ', ' +
        (this.fetchedMs === Infinity ? 'all of' : Math.round(this.fetchedMs / 1000) + ' s of') + ' the picture fetched');
    this.quiet();
    this.startAudio(file).then(() => {
        if (gen !== this.gen) return;
        this._spawnDec(dir, rect);
        this.setState('playing');
        this.checkBuffering();
        if (this.pendingSeek === null || gen !== this.gen) return undefined;
        // a seek asked for while preparing: once the player plays (a setTime before its first time is lost)
        this.switching = true;
        this.settle = { ms: this.pendingSeek, until: Date.now() + 4000 };
        return this._firstTick().then(() => { if (gen === this.gen) this._switched(); });
    }).catch((e) => this._failPlay(e.message));
};

// the car player's first time after a file (or 3 s): it takes a setTime from then on
Daemon.prototype._firstTick = async function () {
    if (this.audio.mode === 'car') await new Promise((r) => { this.audio.tickWaiter = r; setTimeout(r, 3000); });
    this.audio.tickWaiter = null;
};
// a switch (a file, a start) is over: a pause asked for meanwhile is pressed (the new file plays by
// itself), and the last seek asked for meanwhile is done
Daemon.prototype._switched = function () {
    const was = this.switching;                // replayAt sees to a pause itself
    this.switching = false;
    if (was && this.state === 'paused' && !this.headWait) { this.quiet(); this.audio.paused = true; this.audio.button('PAUSE'); }
    const at = this.pendingSeek;
    this.pendingSeek = null;
    if (at !== null) this.seek(at);
};

// where the play is now: the player's last time, run on to now unless the sound is held
Daemon.prototype.position = function () {
    const s = this.audio.sample();
    return s.paused || this.headWait ? s.elapsed : s.elapsed + Math.max(0, monoMs() - s.mono);
};
Daemon.prototype.shortOfPicture = function () {
    return this.fetch !== null && this.position() + 1000 > this.fetchedMs;
};

// Playing ahead of the picture fetched so far, while the fetcher still writes it: the sound and the
// picture are held (`held`) until START_MS more of it is in or the fetch is over, so the sound never
// runs on over a frozen picture. The head wait is the other buffering.
Daemon.prototype.checkBuffering = function () {
    // the fetch failed while playing, and what it left has run out
    if (this.fetchError && this.state === 'playing' && !this.switching) {
        const at = this.position();
        if (this.headWait ? !(this.nextHead && this.nextHead.ms > at + HEAD_MARGIN) : at + 1000 > this.fetchedMs) { this._failPlay(this.fetchError); return; }
    }
    if (this.state === 'playing' && !this.headWait && !this.switching) {
        const at = this.position();
        if (!this.held && this.shortOfPicture()) {
            this.held = true;
            this.quiet();
            this.log('play ' + this._what + ': short of picture at ' + at + ' ms (' + this.fetchedMs + ' fetched), holding');
            this.audio.pause();
            this.toDec('pause');
        } else if (this.held && (this.fetch === null || this.fetchedMs >= at + START_MS)) {
            this.held = false;
            this.log('play ' + this._what + ': ' + (this.fetch === null ? 'the fetch is over' : this.fetchedMs + ' ms fetched') + ', going on at ' + at + ' ms');
            this.goOn();
        }
    }
    if (this.decBehind && this.dec && this.state === 'playing' && !this.headWait) {
        const at = this.position();
        if (at + 1000 < this.fetchedMs) {
            this.log('play ' + this._what + ': ' + this.fetchedMs + ' ms fetched, past the seek: viddec again at ' + at);
            this._restartDec(at);
        }
    }
    const b = this.state === 'playing' && (this.headWait || this.held);
    if (b !== this.buffering) {
        this.buffering = b;
        if (this.state === 'playing') this.setState('playing');
    }
};

// the sound and the picture on again after a pause or a hold; on the head with audio.m4a whole, that
// is the switch to it
Daemon.prototype.goOn = function () {
    if (this.playerStopped) {
        this.playerStopped = false;
        this.replayAt('the player stopped', this.playDir, this.position(), this.soundFile()).catch((e) => this.log(e.message));
        return;
    }
    if (this.headMs !== null && this.fullAudio) {
        this.switchToFull().catch((e) => this.log('audio switch: ' + e.message));
        return;
    }
    this.audio.resume();
    this.toDec('resume');
};

// every time the car player reports (audio.js): a file restart's stale times (from 0) are held at the
// switch's place until it is ours, and a file restart wakes the waiter of its first tick
// The car player stopped: its late times are not where the play is (one put a play waiting at 157 s back
// to 81 s). Paused: a time far behind is a late one too, from before a seek or a stop's 0.
Daemon.prototype.onAudioTick = function (elapsed, total, car, was) {
    if (car && this.pinAt !== null && (this.headWait || this.playerStopped)) {
        this.audio.elapsed = this.pinAt;
        return;
    }
    if (car && this.state === 'paused' && this.audio.paused && elapsed < was - 2000) {
        this.audio.elapsed = was;
        return;
    }
    const st = this.settle;
    if (st && elapsed < st.ms && Date.now() < st.until) {
        this.audio.elapsed = st.ms;
        this.audio.anchorMono = monoMs();
        return;
    }
    if (st && Date.now() >= st.until) this.settle = null;
};

Daemon.prototype.onPlayerState = function (v, again) {
    if (v !== this.lastPlayerState) {
        this.lastPlayerState = v;
        if (this.state !== 'idle') this.log('car player: ' + v + this._where());
    }
    if (!this.started || this.gen !== this.playGen) return;
    if (this.state === 'idle' || this.state === 'error' || this.state === 'preparing') return;
    if (v === 'PLAYER_STATE_PLAY') {
        this.sawPlay = true;
        if (this.state === 'paused' && !this.switching && !this.headWait) this.onPlayWhilePaused(again);
        return;
    }
    if (v !== 'PLAYER_STATE_STOP' && v !== 'PLAYER_STATE_PAUSE') return;
    this.pauseTaken = true;
    if (this.switching) return;
    // just after a command of ours (a seek, a file, a pause) the car player passes through STOP and PAUSE:
    // looked at again once it settles, and acted on only if it is still there
    const gen = this.gen;
    if (!again && Date.now() < this.quietUntil) {
        setTimeout(() => { if (gen === this.gen && this.lastPlayerState === v) this.onPlayerState(v, 'settled'); }, this.quietUntil - Date.now() + 150);
        return;
    }
    const s = this.audio.sample();
    // stopped under our pause or hold: PLAY would do nothing now, so going on starts the file again here
    if (v === 'PLAYER_STATE_STOP' && this.audio.paused && !this.headWait && (this.state === 'paused' || this.state === 'playing')) {
        if (!this.playerStopped) {
            this.playerStopped = true;
            this.extPaused = false;
            this.pinAt = s.elapsed;
            this.log('play ' + this._what + ': the car player stopped while paused, at ' + s.elapsed + ' ms');
        }
        return;
    }
    if (this.state !== 'playing' || this.audio.paused || this.headWait) return;   // ours: a pause, a hold, the head wait
    if (v === 'PLAYER_STATE_STOP' && this.sawPlay && this.headMs !== null && !this.fullAudio && s.elapsed >= this.headMs - HEAD_END) {
        // the head file ran out before audio.m4a: wait for it (or the next head), never `ended`
        this.sawPlay = false;
        this.waitFull(s.elapsed);
        return;
    }
    if (v === 'PLAYER_STATE_STOP' && this.sawPlay && (this.headMs === null || this.fullAudio)) {
        const total = this.totalMs || s.total;
        if (!total || total - s.elapsed < 4000) {
            this.log('play ' + this._what + ': the sound ended');
            this.stop('ended');
            return;
        }
    }
    if (again === 'settled') {
        // it stayed stopped after a command of ours: the file again where the play is, three times a minute
        const now = Date.now();
        this.restarts = (this.restarts || []).filter((t) => now - t < 60000);
        if (this.restarts.length < 3) {
            this.restarts.push(now);
            this.log('play ' + this._what + ': the car player stayed ' + v.replace('PLAYER_STATE_', '').toLowerCase() + ' after our command, playing again at ' + this.position() + ' ms');
            this.replayAt('the player stopped', this.playDir, this.position(), this.soundFile()).catch((e) => this.log(e.message));
            return;
        }
    }
    // a stop or a pause we did not ask for (the phone's sound, a call, the car's own source): held as
    // paused where it is. A pause: the car may play ours again by itself, or the resume presses PLAY; a
    // stop: the resume starts the file again there.
    this.sawPlay = false;
    this.held = false;
    const stop = v === 'PLAYER_STATE_STOP';
    this.log('play ' + this._what + ': the car player ' + (stop ? 'stopped' : 'paused') + ' by itself at ' + s.elapsed + ' ms, held as paused');
    this.playerStopped = stop;
    this.extPaused = !stop;
    this.pinAt = s.elapsed;
    this.audio._note(s.elapsed, this.audio.total);
    this.audio.paused = true;
    this.toDec('pause');
    this.setState('paused');
};

// The car player plays while the play is paused. Paused by the car (another sound over ours): it goes on,
// picture and sound. Paused in the app: the driver wants silence, and the car player goes on by itself at
// times (6 s after a pause, seen on the car), so PAUSE is pressed again; should it not take that, STOP (the
// resume starts the file again there). Only a PLAY after that PAUSE was taken is someone's: followed.
Daemon.prototype.onPlayWhilePaused = function (again) {
    const gen = this.gen;
    const check = (ms) => setTimeout(() => { if (gen === this.gen && this.lastPlayerState === 'PLAYER_STATE_PLAY') this.onPlayerState('PLAYER_STATE_PLAY', 'settled'); }, ms);
    if (!this.extPaused) {
        // an earlier PLAY of ours, still on its way: looked at once it settles
        if (!again && Date.now() < this.quietUntil) { check(this.quietUntil - Date.now() + 150); return; }
        if (this.pauseTries === 0) {
            this.pauseTries = 1;
            this.pauseTaken = false;
            this.log('play ' + this._what + ': the car player plays while paused, PAUSE again');
            this.audio.button('PAUSE');
            check(1500);
            return;
        }
        if (again) {
            this.log('play ' + this._what + ': the car player does not pause, stopped at ' + this.audio.sample().elapsed + ' ms');
            this.pinAt = this.audio.sample().elapsed;
            this.playerStopped = true;
            this.audio.button('STOP');
            return;
        }
        if (!this.pauseTaken) return;       // the same PLAY reported once more
    }
    this.extPaused = false;
    this.pauseTries = 0;
    this.log('play ' + this._what + ': the car player plays again by itself, going on');
    this.setState('playing');
    if (this.playerStopped) { this.goOn(); this.checkBuffering(); return; }      // from its stop: the file again, at our place
    this.audio.paused = false;
    this.audio._note(this.audio.elapsed, this.audio.total);
    if (this.shortOfPicture()) { this.held = true; this.quiet(); this.audio.pause(); } else {
        this.toDec('resume');
        if (this.headMs !== null && this.fullAudio) this.switchToFull().catch((e) => this.log('audio switch: ' + e.message));
    }
    this.checkBuffering();
};

// the sound file the play is on: a head's name while audio.m4a is not whole, else undefined (audio.m4a)
Daemon.prototype.soundFile = function () {
    return this.headMs !== null && !this.fullAudio && this.headFile ? this.headFile : undefined;
};
Daemon.prototype.quiet = function () { this.quietUntil = Date.now() + QUIET_MS; };

// the car player ran dry: ITEM_BUFFER_UNDERRUN (its own error event), not the end. On the head before
// audio.m4a: wait for it. Mid a switch: the same stall, ignored. Else the player again at the clock
// after a short wait, three times in a rolling minute, then an error.
Daemon.prototype.onAudioError = function (v) {
    if (this.state !== 'idle') this.log('car player error: ' + JSON.stringify(v).slice(0, 200) + this._where());
    if (!this.started || this.gen !== this.playGen || this.state !== 'playing') return;
    const msg = 'playback error ' + JSON.stringify(v);
    if (!/UNDERRUN/.test(msg)) return;   // logged above
    if (this.switching || this.headWait || this.audio.paused || this.settle) {
        this.log('play ' + this._what + ': underrun mid a switch, ignored');
        return;
    }
    const s = this.audio.sample();
    if (this.headMs !== null && !this.fullAudio && s.elapsed >= this.headMs - HEAD_END) {
        this.log('play ' + this._what + ': underrun on the sound head at ' + s.elapsed + ' ms, waiting for audio.m4a');
        this.waitFull(s.elapsed);
        return;
    }
    const now = Date.now(), gen = this.gen;
    this.underruns = this.underruns.filter((t) => now - t < 60000);
    if (this.underruns.length >= 3) {
        this._failPlay('The car player ran out of sound ' + this.underruns.length + ' times in a minute');
        return;
    }
    this.underruns.push(now);
    this.log('play ' + this._what + ': the player ran out of sound at ' + s.elapsed + ' ms, again in 500 ms');
    setTimeout(() => {
        if (gen !== this.gen || this.state !== 'playing') return;
        this.replayAt('underrun recovery', this.playDir, this.audio.sample().elapsed, this.soundFile()).catch((e) => this.log(e.message));
    }, 500);
};

// past the head before audio.m4a: stop the player and viddec at ms, buffering until the switch
Daemon.prototype.waitFull = function (ms) {
    if (this.headWait || this.headMs === null) return;
    this.log('play ' + this._what + ': past the sound head at ' + ms + ' ms, waiting for audio.m4a');
    this.headWait = true;
    this.held = false;
    this.pinAt = ms;
    this.audio._note(ms, this.audio.total);
    this.toDec('pause');
    this.sawPlay = false;
    this.audio.button('STOP');
    this.checkBuffering();
    this.checkHop();                 // a longer head already there: on with it at once
};

// audio.m4a is whole. On the head: switch now; paused or held: the going on switches (goOn);
// preparing: the gate picks it; a play started soundless (the first segments said no AAC): the sound
// starts now
Daemon.prototype.onFullAudio = function () {
    this.fullAudio = true;
    if (this.started) {
        if (this.noAudio) { this.noAudio = false; return this.attachSound(path.join(this.playDir, 'audio.m4a')); }
        if (this.state === 'playing' && !this.held && this.headMs !== null && !this.switching) this.switchToFull().catch((e) => this.log('audio switch: ' + e.message));
        return;
    }
    this.checkGate();
};

// the stream turned out to have sound after all (its first segments said none): it starts now, from
// where the play already is
Daemon.prototype.attachSound = function (file) {
    const gen = this.playGen;
    const at = this.position();
    this.log('play ' + this._what + ': sound found after the start, the player takes it at ' + Math.round(at / 1000) + ' s');
    return this.startAudio(file).then(() => {
        if (gen !== this.gen) return;
        this.audio.seek(at);
        if (this.held || this.state === 'paused') this.audio.pause();
    }).catch((e) => this._failPlay(e.message));
};

// the full file on the player, then the clock where it is. While the head still plays: playFile on the
// live connection (replay). Stopped (the head wait) or paused: the player ignores playFile on its own -
// a fresh connection, as a new video starts, and its first tick before the setTime (a setTime before
// it is lost).
Daemon.prototype.switchToFull = async function () {
    if (this.headMs === null) return;
    const dir = this.playDir, gen = this.gen;
    const at = this.position();
    if (this.headWait || this.audio.paused) {
        this.log('play ' + this._what + ': sound head -> full at ' + at + ' ms (' + (this.headWait ? 'waiting' : 'paused') + ')');
        this.headWait = false;
        this.headMs = null;
        this.headFile = null;
        this.nextHead = null;
        await this.replayAt('audio switch', dir, at);
        this._rmHead();
        return;
    }
    this.switching = true;
    this.sawPlay = false;
    this.quiet();
    this.settle = { ms: at, until: Date.now() + 4000 };
    this.log('play ' + this._what + ': sound head -> full at ' + at + ' ms');
    try {
        await this.audio.replay(path.join(dir, 'audio.m4a'));
        if (gen !== this.gen) return;
        this.headMs = null;
        this.headFile = null;
        this.nextHead = null;
        await this.audio.seek(at);
        this._rmHead();
        this.checkBuffering();
    } catch (e) {
        if (gen === this.gen) this._failPlay('audio switch: ' + e.message);
    } finally {
        if (gen === this.gen) this._switched();
    }
};

// the file again at at, on a fresh connection: release, playFile(audio.m4a), the first tick, setTime(at)
Daemon.prototype.replayAt = async function (why, dir, at, file) {
    const gen = this.gen;
    this.quiet();
    this.sawPlay = false;
    this.switching = true;
    this.playerStopped = false;
    this.settle = { ms: at, until: Date.now() + 20000 };      // (the start can take some tries)
    this.decSeek(at);
    try {
        await this.audio.stop();
        if (gen !== this.gen) return;
        await this.startAudio(path.join(dir, file || 'audio.m4a'));
        if (gen !== this.gen) return;
        this.settle = { ms: at, until: Date.now() + 4000 };
        if (!file && this.headMs !== null) { this.headMs = null; this.headFile = null; this.nextHead = null; this._rmHead(); }
        await this._firstTick();
        if (gen !== this.gen) return;
        await this.audio.seek(at);
        if (gen !== this.gen) return;
        this.switching = false;
        // paused meanwhile, or the picture is short at the new place: the sound waits there too
        if (this.state !== 'playing' || this.shortOfPicture()) {
            this.quiet();
            this.audio.pause();
            if (this.state === 'playing') this.held = true;
        } else this.toDec('resume');
        this.checkBuffering();
    } catch (e) {
        if (gen === this.gen) this._failPlay(why + ': ' + e.message);
    } finally {
        if (gen === this.gen) this._switched();
    }
};

// a sound head no longer played (name), or all of them (none: audio.m4a plays now)
Daemon.prototype._rmHead = function (name) {
    if (!this.playDir) return;
    let names = [name];
    if (!name) { try { names = fs.readdirSync(this.playDir).filter((n) => /^audio\.head(-[0-9]+)?\.m4a$/.test(n)); } catch (e) { names = []; } }
    names.forEach((n) => {
        try { fs.unlinkSync(path.join(this.playDir, n)); } catch (e) { /* the player keeps reading it a moment, or it is gone */ }
    });
};

// On a sound head, with a longer one written since: hop to it HOP_MS before the one playing ends (a
// live playFile and setTime, as the switch to audio.m4a), or at once out of the wait at a head's end
// when the new one reaches past where the play stands.
Daemon.prototype.checkHop = function () {
    const nx = this.nextHead;
    if (!nx || this.fullAudio || this.headMs === null || this.switching || !this.started) return;
    if (this.state !== 'playing' && this.state !== 'paused') return;
    const at = this.position();
    if (this.headWait) {
        if (nx.ms > at + HEAD_MARGIN) this.hopHead('waiting').catch((e) => this.log('audio hop: ' + e.message));
        return;
    }
    if (this.state === 'playing' && !this.held && at > this.headMs - HOP_MS) this.hopHead('live').catch((e) => this.log('audio hop: ' + e.message));
};
Daemon.prototype.hopHead = async function (how, to) {
    const nx = this.nextHead, old = this.headFile, dir = this.playDir, gen = this.gen;
    const at = to === undefined ? this.position() : to;
    this.nextHead = null;
    this.headFile = nx.file;
    this.headMs = nx.ms;
    this.log('play ' + this._what + ': sound ' + old + ' -> ' + nx.file + ' at ' + at + ' ms (' + how + ')');
    if (how === 'waiting' || this.audio.paused) {
        this.headWait = false;
        await this.replayAt('audio hop', dir, at, nx.file);
        if (gen === this.gen && old !== nx.file) this._rmHead(old);
        return;
    }
    this.switching = true;
    this.sawPlay = false;
    this.quiet();
    this.settle = { ms: at, until: Date.now() + 4000 };
    try {
        await this.audio.replay(path.join(dir, nx.file));
        if (gen !== this.gen) return;
        await this.audio.seek(at);
        if (old !== nx.file) this._rmHead(old);
        this.checkBuffering();
    } catch (e) {
        if (gen === this.gen) this._failPlay('audio hop: ' + e.message);
    } finally {
        if (gen === this.gen) this._switched();
    }
};

Daemon.prototype.pause = function () {
    if (this.state !== 'playing') return;
    this.quiet();
    this.held = false;
    this.extPaused = false;
    this.pauseTries = 0;
    if (this.headWait) { this.setState('paused'); return; }   // the player is already stopped
    this.audio.pause();
    this.toDec('pause');
    this.setState('paused');
};

Daemon.prototype.resume = function () {
    if (this.state !== 'paused') return;
    this.quiet();
    this.extPaused = false;
    this.setState('playing');
    // still waiting for audio.m4a (the player is stopped), or still short of picture: held from here
    if (this.headWait) return this.checkBuffering();
    if (this.shortOfPicture()) this.held = true;
    else this.goOn();
    this.checkBuffering();
    return undefined;
};

Daemon.prototype.seek = function (ms) {
    if (this.state !== 'playing' && this.state !== 'paused' && this.state !== 'preparing') return;
    const total = this.totalMs || this.audio.total || 0;
    let at = Math.max(0, Math.round(Number(ms) || 0));
    if (total) at = Math.min(at, Math.max(0, total - 1000));
    // not playing yet, or mid a switch (it ends with a seek of its own): done right after
    if (this.state === 'preparing' || this.switching) {
        this.pendingSeek = at;
        if (this.switching) this.settle = { ms: at, until: Date.now() + 4000 };
        this.broadcast({ ev: 'time', elapsed: at, total: total });
        return;
    }
    this.quiet();
    if (this.pinAt !== null) this.pinAt = at;
    this.audio._note(at, this.audio.total || total);
    this.broadcast({ ev: 'time', elapsed: at, total: total });
    if (this.headWait) {
        // back inside the sound there is: on from there; else the switch replays the longer file at the new place
        if (this.headFile && at <= this.headMs - HEAD_MARGIN) {
            this.headWait = false;
            this.log('play ' + this._what + ': back inside the sound fetched, going on at ' + at + ' ms');
            this.replayAt('seek back', this.playDir, at, this.soundFile()).catch((e) => this.log(e.message));
            return undefined;
        }
        this.checkHop();
        return this.checkBuffering();
    }
    this.decSeek(at);
    // on the head: past its end, the wait for audio.m4a; audio.m4a already whole (a pause or a hold
    // put the switch off): the going on plays it from here
    if (this.headMs !== null && !this.fullAudio && at > this.headMs - HEAD_MARGIN) {
        if (this.nextHead && this.nextHead.ms > at + HEAD_MARGIN && !this.switching) this.hopHead('seek', at).catch((e) => this.log('audio hop: ' + e.message));
        else this.waitFull(at);
    }
    else if (this.headMs === null || !this.fullAudio) this.audio.seek(at);
    this.checkBuffering();
    return undefined;
};

// viddec reads its index again only when it runs out of frames, and a seek past what it knew at its
// start decodes up to the target unseen (RideTube's ytdec, the same code: ~100 s of a frozen picture on
// the car). So past that: a new viddec there; past the picture fetched: the seek now, and a new viddec
// at the clock once the picture is in (checkBuffering).
Daemon.prototype.decSeek = function (at) {
    if (!this.dec) return;
    if (at + 1000 < this.decKnew) { this.toDec('seek ' + at); return; }
    if (at + 1000 < this.fetchedMs) { this._restartDec(at); return; }
    this.decBehind = true;
    this.toDec('seek ' + at);
};

Daemon.prototype._restartDec = function (at) {
    this._killDec();
    try { this._spawnDec(this.playDir, this.playRect, at); } catch (e) { this._failPlay(e.message); }
};

Daemon.prototype._spawnDec = function (dir, rect, seekMs) {
    const bin = this.opts.viddec;
    if (!fs.existsSync(bin)) throw new Error('The video decoder is not installed (' + bin + ')');
    const dec = cp.spawn(bin, ['--dir', dir, '--rect', rect], { stdio: ['pipe', 'pipe', 'pipe'] });
    dec.stdin.on('error', () => {});
    this.decKnew = this.fetchedMs;
    this.decBehind = seekMs !== undefined && seekMs + 1000 >= this.fetchedMs;
    if (seekMs !== undefined) {
        try { dec.stdin.write('seek ' + seekMs + '\n'); } catch (e) { /* closed */ }
    }
    if (this.state === 'paused' || this.held || this.headWait) {
        try { dec.stdin.write('pause\n'); } catch (e) { /* closed */ }
    }
    onLines(dec.stdout, (line) => {
        let ev = null;
        try { ev = JSON.parse(line); } catch (e) { return; }
        if (this.dec !== dec) return;
        if (ev.ev === 'ready') this.broadcast({ ev: 'ready', w: ev.w, h: ev.h, fps: ev.fps });
        else if (ev.ev === 'eof') this.setState('ended');
        else if (ev.ev === 'error') { this.error = ev.msg; this.setState('error'); }
    });
    dec.stderr.on('data', (d) => this.log('viddec: ' + String(d).trim().slice(0, 300)));
    dec.on('error', (e) => { if (this.dec === dec) { this.error = 'The video decoder did not start: ' + e.message; this.setState('error'); } });
    dec.on('exit', (code) => {
        if (this.dec === dec && code && (this.state === 'playing' || this.state === 'paused')) {
            this.error = 'The video decoder stopped (exit ' + code + ')';
            this.setState('error');
        }
    });
    this.dec = dec;
    this.clockTimer = setInterval(() => {
        if (this.dec !== dec || this.audio.paused || this.state !== 'playing') return;
        const s = this.audio.sample();
        try { dec.stdin.write('clock ' + s.elapsed + ' ' + s.mono + '\n'); } catch (e) { /* closed */ }
        this.broadcast({ ev: 'time', elapsed: this.position(), total: this.totalMs || s.total || 0 });
        this.checkBuffering();
        this.checkHop();
    }, 200);
};

// {episode (the episode's id in the catalog), audio: 'sub' | 'dub', title, rect} | {url} (an address
// played as it is: an MP4 or an HLS playlist; the tests, a fixed test stream)
Daemon.prototype.play = function (msg) {
    const episode = String(msg.episode || '');
    const url = String(msg.url || this.cfg.stream || '');
    if (!url && !SLUG_RE.test(episode)) return this._fail(new Error('play needs an episode'));
    if (url && !mediaUrlOk(url, this.opts.loopback)) return this._fail(new Error('The stream address is not an https address'));
    const track = msg.audio === 'dub' || msg.audio === 'sub' ? msg.audio : this.cfg.audio;
    const id = episode || 'stream';
    const what = id + (url ? '' : ' (' + track + ')');
    const rect = RECT_RE.test(String(msg.rect || '')) ? String(msg.rect) : '1920x1080';
    const gen = ++this.gen;
    this._killFetch();
    this._killDec();
    this.audio.stop().catch(() => {});
    this.id = id;
    this.title = String(msg.title || '').slice(0, 200);
    this.audioTrack = url ? null : track;
    this.skip = null;
    this.subs = null;
    this.pct = 0;
    this.error = null;
    this.totalMs = 0;
    this.playGen = gen;
    this._what = what;
    this.playRect = rect;
    this.started = false;
    this.fetchedMs = 0;
    this.headMs = null;
    this.headFile = null;
    this.nextHead = null;
    this.fullAudio = false;
    this.noAudio = false;
    this.headWait = false;
    this.switching = false;
    this.sawPlay = false;
    this.buffering = false;
    this.held = false;
    this.playerStopped = false;
    this.extPaused = false;
    this.quietUntil = 0;
    this.restarts = [];
    this.lastPlayerState = null;
    this.decKnew = 0;
    this.decBehind = false;
    this.underruns = [];
    this.settle = null;
    this.audio.tickWaiter = null;
    this._resetPlay();
    this.setState('preparing');
    const fail = (m) => {
        if (gen !== this.gen) return;
        this._killFetch();
        this.error = m;
        this.log('play ' + what + ': ' + m);
        this.setState('error');
    };
    let dir, child;
    try {
        dir = this._newPlay();
        child = this.spawnHelper('fetch');
    } catch (e) { return fail(e.message); }
    this.fetch = child;
    this.playDir = dir;
    let ended = false;
    // the fetch is over without its end: once playing, the play goes on with what is on disk
    const cut = (m) => {
        if (gen !== this.gen) return;
        if (!this.started || this.state === 'error') { fail(m); return; }
        this.fetch = null;
        this.fetchError = m;
        this.log('play ' + what + ': ' + m + '; playing on with the ' + Math.round(this.fetchedMs / 1000) + ' s fetched');
        this.checkBuffering();
    };
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => this.log('fetch: ' + String(d).trim().slice(0, 300)));
    child.on('error', (e) => { ended = true; fail('The fetch did not start: ' + e.message); });
    onLines(child.stdout, (line) => {
        let ev = null;
        try { ev = JSON.parse(line); } catch (e) { return; }
        if (gen !== this.gen) return;
        if (ev.ev === 'plan') {
            this.totalMs = (ev.seconds || 0) * 1000;
            this.log('play ' + what + ': ' + (ev.container || 'hls') + ' ' + (ev.w ? ev.w + 'x' + ev.h + ' ' : '') + (ev.kbps ? ev.kbps + ' kbit/s ' : '') + ev.seconds + ' s, ' + ev.segments + (ev.container === 'mp4' ? ' ranges' : ' segments') + ', audio ' + ev.audio);
        } else if (ev.ev === 'progress') {
            this.pct = ev.pct;
            // once the play is on, the fetch goes on behind it: its progress, not a state
            if (this.state === 'preparing') this.broadcast({ ev: 'state', state: 'preparing', pct: ev.pct, id: id, title: this.title });
            else this.broadcast({ ev: 'progress', pct: ev.pct });
        } else if (ev.ev === 'source') {
            if (ev.files) {
                this.log('play ' + what + ': ' + (ev.server ? 'server ' + ev.server + ', ' : '') + 'the player has ' + ev.audio + (ev.audio !== ev.asked ? ' (no ' + ev.asked + ')' : '') + ': ' + ev.files.join(', '));
                this.audioTrack = ev.audio;
                this.skip = Array.isArray(ev.skip) && ev.skip.length === 2 && ev.skip[1] > ev.skip[0] ? ev.skip : null;
                if (!this.totalMs && ev.seconds) this.totalMs = Math.round(ev.seconds * 1000);
                this.broadcast({ ev: 'state', state: this.state, pct: this.pct, id: id, title: this.title, audio: this.audioTrack, skip: this.skip, asked: ev.asked });
            } else this.log('play ' + what + ': ' + ev.provider + (ev.error ? ': ' + ev.error : (ev.quality ? ' ' + ev.quality : '') + (ev.bytes ? ', ' + Math.round(ev.bytes / 1048576) + ' MiB' : '')));
        } else if (ev.ev === 'subs') {
            if (Array.isArray(ev.cues) && ev.cues.length) {
                this.subs = { label: String(ev.label || 'Subtitles').slice(0, 40), cues: ev.cues.filter((c) => Array.isArray(c) && c.length === 3 && typeof c[2] === 'string').slice(0, 6000) };
                this.log('play ' + what + ': subtitles ' + this.subs.label + ', ' + this.subs.cues.length + (this.subs.cues.length === 1 ? ' line' : ' lines'));
                this.broadcast(Object.assign({ ev: 'subs', id: id }, this.subs));
            } else if (ev.error) this.log('play ' + what + ': no subtitles (' + ev.label + ': ' + ev.error + ')');
        } else if (ev.ev === 'net') {
            // the link of the fetch: gone (it waits), back, or transfers cut and resumed
            if (ev.cuts) this.log('play ' + what + ': download cut ' + ev.cuts + (ev.cuts === 1 ? ' time (' : ' times (') + ev.why + '), resumed where it stopped');
            else {
                this.netDown = ev.down ? String(ev.down).slice(0, 200) : null;
                this.log('play ' + what + ': ' + (ev.down ? 'the download waits: ' + this.netDown : 'the download goes on, after ' + ev.seconds + ' s'));
                this.broadcast({ ev: 'net', down: this.netDown });
            }
        } else if (ev.ev === 'renewed') {
            this.log('play ' + what + ': the video\'s signed address ran out, renewed');
        } else if (ev.ev === 'video') {
            this.fetchedMs = Number(ev.ms) || 0;
            this.checkGate();
            this.checkBuffering();
        } else if (ev.ev === 'audio_head') {
            const head = { file: /^audio\.head(-[0-9]{1,3})?\.m4a$/.test(ev.file) ? ev.file : 'audio.head.m4a', ms: Number(ev.ms) || 0 };
            this.log('play ' + what + ': sound head ' + head.file + ', ' + Math.round(head.ms / 1000) + ' s, the rest of the sound fetches on');
            if (!this.started || (this.noAudio && this.headFile === null)) {
                // not playing yet: the newest head is the one to start on
                if (this.headFile && this.headFile !== head.file) this._rmHead(this.headFile);
                this.headFile = head.file;
                this.headMs = head.ms;
                if (this.started) { this.noAudio = false; this.attachSound(path.join(dir, head.file)); } else this.checkGate();
            } else if (!this.fullAudio && this.headMs !== null && head.ms > this.headMs) {
                if (this.nextHead && this.nextHead.file !== head.file) this._rmHead(this.nextHead.file);
                this.nextHead = head;
                this.checkHop();
            } else this._rmHead(head.file);
        } else if (ev.ev === 'audio_ready') {
            this.onFullAudio();
        } else if (ev.ev === 'audio_none') {
            this.noAudio = true;
            this.log('play ' + what + ': no AAC sound in the stream, it plays without sound');
            this.checkGate();
        } else if (ev.ev === 'error') {
            ended = true;
            cut(String(ev.msg || 'The stream could not be fetched'));
        } else if (ev.ev === 'done') {
            ended = true;
            this.fetch = null;
            this.fetchedMs = Infinity;
            this.pct = 100;
            if (this.state !== 'preparing') this.broadcast({ ev: 'progress', pct: 100 });
            this.log('play ' + what + ': fetched, ' + ev.frames + ' frames ' + ev.w + 'x' + ev.h + ', ' + Math.round(ev.bytes / 1048576) + ' MiB' + (ev.audio ? '' : ', no sound'));
            if (!ev.audio) this.noAudio = true;   // not seen earlier (a container with no AAC frames)
            this.checkGate();
            this.checkBuffering();
        }
    });
    child.on('exit', (code, sig) => {
        if (this.fetch === child) this.fetch = null;
        if (!ended) {
            cut('The download stopped (' + (sig || 'exit ' + code) + ')');
        }
    });
    const req = url
        ? { url: url, dir: dir, maxHeight: this.cfg.maxHeight, title: this.title, lease: this.opts.leaseFile }
        : { episode: episode, audio: track, site: this.cfg.site, dir: dir, maxHeight: this.cfg.maxHeight, title: this.title, lease: this.opts.leaseFile };
    if (this.opts.chunk) req.chunk = this.opts.chunk;   // the tests: small files fetched in many ranges
    child.stdin.end(JSON.stringify(req));
    return undefined;
};

// ---------------------------------------------------------------- the control socket

// The app's uid from MainApp's registry; the last good one is kept (state/app-uid.json), so a failed
// read or a restart does not open the socket. 0: the app was known and is no longer installed (its old
// uid may go to another app): root only. null: never known.
Daemon.prototype.knownAppUid = function () {
    const o = this.opts, f = path.join(o.stateDir, 'app-uid.json');
    if (this.lastAppUid === undefined) {
        const k = Number((uids.readJson(f) || {}).uid);
        this.lastAppUid = k > 0 && k === Math.floor(k) && k <= uids.MAX_UID && k !== this.fetchUid ? k : null;
    }
    const u = uids.appUid(o, o.appId, this.fetchUid);
    if (u === 0) return this.lastAppUid === null ? null : 0;
    if (u === null) return this.lastAppUid;
    if (u !== this.lastAppUid) {
        this.lastAppUid = u;
        try {
            if (!fs.existsSync(o.stateDir)) { uids.mkdirp(path.dirname(o.stateDir)); fs.mkdirSync(o.stateDir, 0o700); }
            uids.writeIfChanged(f, JSON.stringify({ uid: u }) + '\n', 0o600);
        } catch (e) { this.log('app uid: ' + e.message); }
    }
    return u;
};
// ctl.sock belongs to the app's uid alone (<uid>:root 0600): no other app on the unit can drive the
// service. Shared with every app (0660 root:tm_oap_app) only while no app uid was ever known (the
// service installed before the app). Applied when it changes; a client connected before is dropped
// and reconnects under the new owner. A failed chown never leaves it shared.
Daemon.prototype.lockSocket = function () {
    if (this.opts.noSetuid || !this.server || !this.server.listening) return;
    const u = this.knownAppUid(), sock = this.sockPath, was = this.sockUid;
    if (u === was) return;
    try {
        if (u === null) { fs.chmodSync(sock, 0o660); fs.chownSync(sock, 0, this.opts.sockGid); }
        else { fs.chmodSync(sock, 0o600); fs.chownSync(sock, u, 0); }
        this.log(u === null ? 'ctl.sock: shared with every app (0660 root:tm_oap_app): no app uid known yet' : u === 0 ? 'ctl.sock: root only (0600): the app is not installed' : 'ctl.sock: app uid ' + u + ' only (0600)');
        this.sockUid = u;
    } catch (e) {
        try { fs.chmodSync(sock, 0o600); fs.chownSync(sock, 0, 0); } catch (e2) { /* as it was */ }
        this.sockUid = 0;
        this.log('ctl.sock: ' + e.message + ': root only (0600)');
    }
    if (this.sockUid !== was && was !== undefined) this.clients.slice().forEach((c) => c.destroy());
};

Daemon.prototype.listen = function (where, cb) {
    const sock = this.sockPath = where || this.opts.sock;
    try { uids.mkdirp(path.dirname(sock)); } catch (e) { /* exists */ }
    try { fs.unlinkSync(sock); } catch (e) { /* none */ }
    const server = this.server = net.createServer((s) => {
        this.clients.push(s);
        this.log('app connected (' + this.clients.length + ')' + this._where());
        let buf = '';
        s.setEncoding('utf8');
        s.on('data', (d) => {
            buf += d;
            if (buf.length > 65536 && buf.indexOf('\n') < 0) { s.destroy(); return; }
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (!line.trim()) continue;
                let msg = null;
                try { msg = JSON.parse(line); } catch (e) { this.broadcast({ ev: 'error', msg: 'bad line' }); continue; }
                try { this.onLine(msg); } catch (e) { this.log('fault: ' + (e && e.stack || e)); this._fail(e); }
            }
        });
        s.on('close', () => {
            this.clients = this.clients.filter((c) => c !== s);
            this.log('app disconnected (' + this.clients.length + ' left)' + this._where());
            // the app went away: nothing plays to nobody, and the title's files are not kept
            if (!this.clients.length && this.state !== 'idle') { this.log('client gone: stop'); this.stop(); }
        });
        s.on('error', () => {});
    });
    server.on('error', (e) => this.log('socket ' + sock + ': ' + e.message));
    // closed to everyone but root until lockSocket hands it to the app
    const mask = process.umask(0o177);
    server.listen(sock, () => {
        process.umask(mask);
        try { fs.chmodSync(sock, 0o600); } catch (e) { this.log('ctl.sock: ' + e.message); }
        this.sockUid = undefined;
        this.lockSocket();
        this.log('anifats-d ' + VERSION + ' listening on ' + sock);
        if (cb) cb();
    });
    return server;
};

Daemon.prototype.start = function () {
    const o = this.opts;
    try { uids.mkdirp(o.logDir); } catch (e) { /* logs to stderr */ }
    try { this._rmPlay(); } catch (e) { this.log('work folder: ' + e.message); }   // a title an earlier run left
    this.log('settings: catalog ' + this.cfg.site + ', ' + this.cfg.audio + ' first, at most ' + this.cfg.maxHeight + 'p' + (this.cfg.stream ? ', a fixed stream address' : ''));
    // the uplink learns the fetch uid at start (it rescans its drop-ins), before the app asks for anything
    try { this.uid(); } catch (e) { this.log(e.message); }
    this.listen();
    this.timers.push(setInterval(() => { try { this.lockSocket(); } catch (e) { this.log('ctl.sock: ' + e.message); } }, o.tickMs));   // a reinstall can change the app's uid
};

Daemon.prototype.close = function () {
    this.timers.forEach(clearInterval);
    this.gen++;
    this._killFetch();
    this._killDec();
    if (this.srv) { try { this.srv.kill('SIGKILL'); } catch (e) { /* gone */ } this.srv = null; }
    if (this.server) this.server.close();
    this.clients.slice().forEach((c) => c.destroy());
    return this.audio.stop().catch(() => {}).then(() => { try { this._rmPlay(); } catch (e) { /* next start */ } });
};

function main() {
    const d = new Daemon();
    process.on('uncaughtException', (e) => { d.log('fault: ' + (e && e.stack || e)); d.stop(); });
    process.on('unhandledRejection', (e) => { d.log('fault: ' + (e && e.stack || e)); });
    let exiting = false;
    ['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, () => {
        if (exiting) return;
        exiting = true;
        d.log(s + ': releasing audio');
        setTimeout(() => process.exit(0), 4000);   // TimeoutStopSec=5
        d.close().then(() => process.exit(0), () => process.exit(0));
    }));
    d.onRestart = () => {
        if (exiting) return;
        exiting = true;
        d.log('restart: releasing audio, systemd starts anifats-d again');
        setTimeout(() => process.exit(75), 4000);
        // a beat for the 'restarting' line to reach the app
        setTimeout(() => d.close().then(() => process.exit(75), () => process.exit(75)), 200);
    };
    d.start();
}

// afd.js --someip-gen <catalog> <out.json> <keys JSON>: what the unit's catalog says of the audio
// services, described by the firmware's own generator. The daemon's Audio asks for it in this child
// because the catalog is 5 MB of JSON and the generator lives inside MainApp's bundle.
function someipGen(catalog, out, keys) {
    let want = [];
    try { want = JSON.parse(keys) || []; } catch (e) { /* no keys */ }
    const r = { info: {}, descs: {} };
    try {
        const db = JSON.parse(fs.readFileSync(catalog, 'utf8'));
        const ifs = db.interfaces || {}, manifest = { proxies: {} };
        r.db = String(db.version);
        IFACES.forEach((i) => {
            const name = Object.keys(ifs).filter((n) => ifs[n] && ifs[n].serviceId === i.serviceId)[0];
            if (!name) return;
            r.info[i.key] = { name: name, serviceId: i.serviceId, version: ifs[name].version, instances: (db.instanceIDs || {})[name] || null };
            if (want.indexOf(i.key) >= 0) manifest.proxies[name] = i.proxy;
        });
        if (Object.keys(manifest.proxies).length) {
            const gen = require('./oapgen').load('IFConfigGenerator').generate(db, manifest);
            IFACES.forEach((i) => { if (r.info[i.key] && manifest.proxies[r.info[i.key].name]) r.descs[i.key] = gen[r.info[i.key].name] || null; });
        }
    } catch (e) {
        r.error = String((e && e.message) || e).slice(0, 200);
    }
    try {
        fs.writeFileSync(out, JSON.stringify(r), { mode: 0o600 });
    } catch (e) {
        r.error = 'out: ' + e.message;
        console.error('someip-gen: ' + r.error);
    }
}

if (require.main === module) {
    if (process.argv[2] === '--someip-gen' && process.argv[3]) someipGen(process.argv[3], process.argv[4], process.argv[5] || '[]');
    else main();
}

module.exports = { Daemon, mediaUrlOk, loadConfig, VERSION, SHM };
