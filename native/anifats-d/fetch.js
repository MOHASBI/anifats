'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const hls = require('./hls');
const dm = require('./demux');
const m4a = require('./m4a');
const net = require('./get');
const mp4 = require('./mp4');
const anime = require('./anime');

const unplayable = dm.unplayable;
const FPS = [[24000, 1001], [24, 1], [25, 1], [30000, 1001], [30, 1], [50, 1], [60000, 1001], [60, 1]];

// ---------------------------------------------------------------- what viddec and the player read

// a picture playback can start at. MP4 says so itself; in MPEG-TS it is an IDR, or (an open GOP) the
// picture that comes with an SPS
function isKey(f, info) { return f.key === undefined ? info.idr || (!!info.sps && info.slice) : !!f.key; }

function Sink(dir, title) {
    this.dir = dir;
    this.title = title || '';
    this.vfd = fs.openSync(path.join(dir, 'video.h264.part'), 'w', 0o644);
    this.ifd = fs.openSync(path.join(dir, 'index.bin'), 'w', 0o644);
    this.afd = null;
    this.mode = 'muxed';      // 'muxed' | 'separate' (the audio is another playlist, read alongside) | 'none'
    this.head = null;         // {w, h, num, den} once the index header is written
    this.count = 0;
    this.pos = 0;
    this.maxMs = 0;
    this.wait = [];           // access units held until the header and their time base are known
    this.vbuf = [];
    this.ibuf = [];
    this.abuf = [];
    this.audio = { stsd: null, timescale: 0, sizes: [], runs: [], ticks: 0, key: null };
    this.audioDiskN = 0;     // frames of the sound on audio.raw.part (the last endSegment's flush)
    this.audioDone = false;  // audio.m4a written
    this.audioTotalMs = 0;   // audio.m4a's length in ms, once it is written
    this.headMs = null;      // audio.head.m4a's length in ms, once it is written
    // a stretch of the stream with one clock: its time `ms` on the audio's clock lies at `base` (90 kHz).
    // The audio is the clock the car plays by, so a picture's time is counted from the audio's first frame
    this.era = null;
    this.eras = [];           // 'separate': one per stretch of the audio playlist
    this.eraAt = 0;
    this.audioNew = true;
    this.audioEnd = false;    // 'separate': the audio playlist is read to its end, or has no sound in it
    this.eraWaits = [];       // [n, resolve]: the video reader, held until the audio has opened stretch n
}
// 'separate': the picture's times are counted on the audio's stretches, so the video reader does not
// start a stretch before the audio reader has opened it (or is done)
Sink.prototype.waitEra = function (n) {
    if (this.mode !== 'separate' || this.eras.length > n || this.audioEnd) return Promise.resolve();
    return new Promise((r) => this.eraWaits.push([n, r]));
};
Sink.prototype.wakeEras = function () {
    this.eraWaits = this.eraWaits.filter((w) => {
        if (this.eras.length > w[0] || this.audioEnd) { w[1](); return false; }
        return true;
    });
};
Sink.prototype.endAudio = function () {
    this.audioEnd = true;
    this.wakeEras();
};
Sink.prototype.audioMs = function () { return this.audio.timescale ? this.audio.ticks * 1000 / this.audio.timescale : 0; };
Sink.prototype.onAudio = function (frame, pts, cfg) {
    const a = this.audio;
    const key = cfg.stsd ? cfg.stsd.toString('hex') : cfg.objectType + '/' + cfg.sfi + '/' + cfg.channels;
    if (a.key === null) {
        a.key = key;
        a.stsd = cfg.stsd || m4a.stsdAac(cfg);
        a.timescale = cfg.stsd ? cfg.timescale : cfg.rate;
        this.afd = fs.openSync(path.join(this.dir, 'audio.raw.part'), 'w', 0o644);
    } else if (key !== a.key) throw unplayable('The sound format changes partway through this stream.');
    if (this.mode === 'separate') {
        if (this.audioNew) { this.eras.push({ base: pts, ms: this.audioMs() }); this.audioNew = false; this.wakeEras(); }
    } else if (!this.era) this.era = { base: pts, ms: this.audioMs() };
    const dur = cfg.stsd ? cfg.dur : 1024;
    const last = a.runs[a.runs.length - 1];
    if (last && last[1] === dur) last[0]++; else a.runs.push([1, dur]);
    a.ticks += dur;
    a.sizes.push(frame.length);
    this.abuf.push(frame);
};
Sink.prototype.onVideo = function (au, pts, key) {
    this.wait.push({ au: au, pts: pts, key: key });
    if (this.head && this.era) this.drain(false);
};
Sink.prototype.start = function (final) {
    // the first picture must be one a decoder can start at: a keyframe that carries its SPS
    let info = null;
    while (this.wait.length) {
        const f = this.wait[0];
        info = dm.auInfo(f.au);
        if (isKey(f, info) && info.sps) break;
        this.wait.shift();
        info = null;
    }
    if (!info || (this.wait.length < 24 && !final)) return false;
    const s = dm.spsInfo(info.sps);
    if (s.depth > 8) throw unplayable('This stream is ' + s.depth + '-bit H.264, which the head unit cannot decode.');
    if (s.w > 2048 || s.h > 2048 || s.w < 16 || s.h < 16) throw unplayable('This stream is ' + s.w + 'x' + s.h + ', which the decoder cannot take.');
    const ts = this.wait.slice(0, 48).map((f) => f.pts).sort((a, b) => a - b);
    const ds = [];
    for (let i = 1; i < ts.length; i++) if (ts[i] > ts[i - 1]) ds.push(ts[i] - ts[i - 1]);
    ds.sort((a, b) => a - b);
    const fps = ds.length ? 90000 / ds[ds.length >> 1] : 25;
    let rate = FPS.filter((r) => Math.abs(r[0] / r[1] - fps) / fps < 0.005)[0];
    if (!rate) rate = [Math.max(1, Math.min(65535, Math.round(fps * 1000))), 1000];
    this.head = { w: s.w, h: s.h, num: rate[0], den: rate[1], frameMs: 1000 / fps };
    const h = Buffer.alloc(32);
    h.write('MGYI', 0, 'latin1');
    h.writeUInt16LE(1, 4); h.writeUInt16LE(s.w, 6); h.writeUInt16LE(s.h, 8); h.writeUInt16LE(rate[0], 10); h.writeUInt16LE(rate[1], 12);
    fs.writeSync(this.ifd, h, 0, 32, 0);
    return true;
};
Sink.prototype.drain = function (final) {
    if (!this.wait.length) return;
    if (!this.era) {
        // no sound to count from (or none came): the picture's own first time
        if (this.mode !== 'none' && !final && this.wait.length < 3000) return;
        this.era = { base: this.wait[0].pts, ms: this.count ? this.maxMs + this.head.frameMs : 0, own: true };
    }
    if (!this.head && !this.start(final)) return;
    if (this.era.own && !this.count) this.era.base = this.wait[0].pts;
    for (let i = 0; i < this.wait.length; i++) {
        const f = this.wait[i];
        const key = f.key === undefined ? isKey(f, dm.auInfo(f.au)) : f.key;
        const ms = Math.max(0, Math.round((f.pts - this.era.base) / 90 + this.era.ms));
        const rec = Buffer.alloc(17);
        rec.writeUInt32LE(ms >>> 0, 0);
        rec.writeUInt32LE(this.pos % 4294967296, 4);
        rec.writeUInt32LE(Math.floor(this.pos / 4294967296), 8);
        rec.writeUInt32LE(f.au.length, 12);
        rec[16] = key ? 1 : 0;
        this.vbuf.push(f.au);
        this.ibuf.push(rec);
        this.pos += f.au.length;
        this.count++;
        if (ms > this.maxMs) this.maxMs = ms;
    }
    this.wait = [];
};
// a break in the stream's clock (EXT-X-DISCONTINUITY) in the video or the audio playlist
Sink.prototype.discontinuity = function (role) {
    if (role === 'audio') { this.audioNew = true; return; }
    this.drain(true);
    if (this.mode === 'separate') { this.eraAt++; this.era = this.eras[this.eraAt] || this.era; }
    else this.era = null;
};
// the reader's order: the bytes, then their records, then the count
Sink.prototype.endSegment = function (final) {
    if (this.mode === 'separate' && !this.era && this.eras.length) this.era = this.eras[Math.min(this.eraAt, this.eras.length - 1)];
    this.drain(!!final);
    if (this.vbuf.length) {
        fs.writeSync(this.vfd, Buffer.concat(this.vbuf));
        fs.writeSync(this.ifd, Buffer.concat(this.ibuf), 0, this.ibuf.length * 17, 32 + (this.count - this.ibuf.length) * 17);
        const c = Buffer.alloc(4);
        c.writeUInt32LE(this.count, 0);
        fs.writeSync(this.ifd, c, 0, 4, 16);
        this.vbuf = [];
        this.ibuf = [];
    }
    if (this.abuf.length) {
        fs.writeSync(this.afd, Buffer.concat(this.abuf));
        this.abuf = [];
        this.audioDiskN = this.audio.sizes.length;
    }
};

// the sound's time on disk, in ms (its frames, counted on the stream's own clock)
Sink.prototype.audioMsOnDisk = function () {
    const a = this.audio;
    if (!a.timescale) return 0;
    let t = 0;
    let left = this.audioDiskN;
    for (let i = 0; i < a.runs.length && left > 0; i++) {
        const c = a.runs[i][0];
        if (c <= left) { t += c * a.runs[i][1]; left -= c; }
        else { t += left * a.runs[i][1]; left = 0; }
    }
    return Math.floor(t * 1000 / a.timescale);
};

// the first n frames of the sound, as a table for m4a.write (its runs cut at the frame)
Sink.prototype.audioPrefix = function (n) {
    const a = this.audio;
    const runs = [];
    let left = n;
    for (let i = 0; i < a.runs.length && left > 0; i++) {
        const c = a.runs[i][0], d = a.runs[i][1];
        if (c <= left) { runs.push([c, d]); left -= c; }
        else { runs.push([left, d]); left = 0; }
    }
    return { timescale: a.timescale, stsd: a.stsd, sizes: a.sizes.slice(0, n), runs: runs };
};

// A sound head: a complete MP4 of the sound fetched so far, under `name` - the file the car player gets
// while the rest downloads (it plays a finished file, however short, never a file that grows). The
// fetch writes ever longer ones (Heads), the daemon hops to the newest before the one playing ends,
// and to audio.m4a once the sound is whole. Returns the head's length in ms, or 0.
Sink.prototype.writeHead = function (name) {
    if (this.afd === null || this.audioDiskN < 200) return 0;
    const t = this.audioPrefix(this.audioDiskN);
    const tmp = path.join(this.dir, name + '.part');
    try {
        const got = m4a.write(path.join(this.dir, 'audio.raw.part'), tmp, t, this.title);
        fs.renameSync(tmp, path.join(this.dir, name));
        if (this.headMs === null) this.headMs = got;
        return got;
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch (e2) { /* not there */ }
        return 0;
    }
};

// audio.m4a from the frames on disk. The separate audio playlist calls it once its segments are in,
// so the file is whole long before the picture; the muxed one's finish() does it at the end.
Sink.prototype.finishAudio = function () {
    if (this.audioDone || this.afd === null) return 0;
    this.audioDone = true;
    fs.closeSync(this.afd);
    this.afd = null;
    const raw = path.join(this.dir, 'audio.raw.part'), tmp = path.join(this.dir, 'audio.m4a.part');
    this.audioTotalMs = m4a.write(raw, tmp, this.audio, this.title);
    fs.renameSync(tmp, path.join(this.dir, 'audio.m4a'));
    fs.unlinkSync(raw);
    return this.audioTotalMs;
};

Sink.prototype.finish = function () {
    this.endSegment(true);
    fs.closeSync(this.vfd);
    fs.closeSync(this.ifd);
    if (!this.count) throw new Error('the stream had no video frames');
    if (!this.audioDone) this.finishAudio();
    // last: under its final name the video is complete (viddec's eof)
    fs.renameSync(path.join(this.dir, 'video.h264.part'), path.join(this.dir, 'video.h264'));
    return { frames: this.count, ms: this.maxMs, audioMs: this.audioTotalMs, w: this.head.w, h: this.head.h, fps: this.head.num / this.head.den, bytes: this.pos };
};

// ---------------------------------------------------------------- the stream

function check(pl, what) {
    if (!pl.segments.length) throw new Error('the ' + what + ' playlist lists no segments');
    if (!pl.endlist) throw unplayable('Live streams cannot be played yet.');
    pl.segments.forEach((s) => {
        if (s.key && (s.key.method !== 'AES-128' || s.key.format !== 'identity' || !s.key.url)) throw unplayable('This stream is copy-protected (' + pl.encrypted + ') and cannot be played.');
    });
}

function freeKiB(dir) {
    try {
        const r = cp.spawnSync('/bin/df', ['-Pk', dir], { encoding: 'utf8', timeout: 5000 });
        const f = String(r.stdout || '').trim().split('\n').pop().split(/\s+/);
        const n = Number(f[3]);
        return n > 0 || f[3] === '0' ? n : null;
    } catch (e) { return null; }
}

// a transfer that brings no byte for this long is cut and asked for again from where it stopped (some
// servers leave a connection hanging: one held an episode at its first 12 s for a minute)
const STALL_MS = 10000;
// the internet gone: how long a fetch waits for it, before the play has started and once it is on
const GIVE_UP_START = 40000, GIVE_UP_ON = 15 * 60000;
const linkFor = (q, sink, emit) => new net.Link(emit, () => q.giveUpMs || (sink.maxMs >= 6000 ? GIVE_UP_ON : GIVE_UP_START));

// One playlist's segments, in order, a few downloads ahead. role: 'video' (with the sound inside unless
// it is its own playlist) or 'audio'.
function Reader(pl, role, sink, o) {
    this.pl = pl;
    this.role = role;
    this.sink = sink;
    this.o = o;
    this.keys = {};
    this.maps = {};
    this.demux = null;
    this.kind = null;
    this.map = null;
    this.sawNoAudio = false;   // the demux has seen this stream's track list: no audio track in it
    const wantAudio = role === 'audio' || sink.mode !== 'separate';
    this.h = {
        video: (au, pts, key) => { if (role === 'video') sink.onVideo(au, pts, key); },
        audio: (frame, pts, cfg) => { if (wantAudio) sink.onAudio(frame, pts, cfg); }
    };
    this.opts = { audio: wantAudio };
}
// a segment (or its byte range). Some servers (megavid) cut a transfer after about 8 s: the rest is asked
// for from where it stopped, as long as each try brings bytes.
Reader.prototype.body = async function (u, range, maxBytes) {
    const opts = { lookup: this.o.lookup, timeoutMs: 60000, stallMs: this.o.stallMs || STALL_MS, resume: true, maxBytes: maxBytes, headers: this.o.headers || {} };
    const parts = [];
    let got = 0, total = range ? range.length : null;
    for (let cut = 0; ; cut++) {
        const from = (range ? range.offset : 0) + got;
        const want = got ? { offset: from, length: total - got } : range;
        let r;
        try {
            r = await this.o.link.keep(() => net.fetchBody(u, Object.assign({ range: want }, opts), got ? 2 : 4));
        } catch (e) {
            const pt = e.partial;
            const okStatus = pt && (pt.status === 206 || (pt.status === 200 && !got && !range));
            if (!okStatus || !pt.body.length || cut >= 40) throw e;
            if (total === null) total = Number(pt.headers['content-length']) || null;
            if (!total) throw e;
            parts.push(pt.body);
            got += pt.body.length;
            this.o.link.cut(e.message);
            if (got >= total) return Buffer.concat(parts);
            continue;
        }
        let body = r.body;
        if (r.status === 200 && (range || got)) body = body.slice(from, from + (got ? total - got : range.length));   // the server ignored the range
        if (!got) return body;
        parts.push(body);
        return Buffer.concat(parts);
    }
};
Reader.prototype.once = function (cache, key, make) {
    if (!cache[key]) cache[key] = make();
    return cache[key];
};
Reader.prototype.load = async function (seg) {
    let data = await this.body(seg.url, seg.range, 96 << 20);
    if (seg.key) {
        const key = await this.once(this.keys, seg.key.url, () => this.body(seg.key.url, null, 4096));
        if (key.length !== 16) throw new Error('the stream\'s key is not 16 bytes');
        let iv = Buffer.alloc(16);
        if (seg.key.iv) {
            const hex = seg.key.iv.replace(/^0x/i, '');
            iv = Buffer.from(('0'.repeat(32) + hex).slice(-32), 'hex');
        } else iv.writeUInt32BE(seg.seq >>> 0, 12);
        const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
        data = Buffer.concat([d.update(data), d.final()]);
    }
    return data;
};
Reader.prototype.segment = async function (data, seg, i) {
    const breaks = seg.discontinuity && i > 0;
    if (this.role === 'video') await this.sink.waitEra(breaks ? this.sink.eraAt + 1 : this.sink.eraAt);
    if (breaks) {
        if (this.demux) this.demux.flush();
        this.sink.discontinuity(this.role);
        this.demux = null;
    }
    const kind = dm.container(data, !!seg.map);
    if (!kind) throw new Error('segment ' + (i + 1) + ' is not MPEG-TS, MP4 or AAC (a web page or an error text?)');
    if (!this.demux || kind !== this.kind) {
        this.kind = kind;
        this.map = null;
        this.demux = kind === 'ts' ? new dm.TsDemux(this.h, this.opts) : kind === 'mp4' ? new dm.Fmp4(this.h, this.opts) : new dm.PackedAac(this.h);
    }
    if (kind === 'mp4') {
        if (!seg.map) throw new Error('the playlist names no init segment (EXT-X-MAP) for its MP4 segments');
        const id = seg.map.url + (seg.map.range ? '#' + seg.map.range.offset + '+' + seg.map.range.length : '');
        if (id !== this.map) {
            this.demux.init(await this.once(this.maps, id, () => this.body(seg.map.url, seg.map.range, 4 << 20)));
            this.map = id;
        }
    }
    this.demux.push(data);
    this.demux.flush();
    if (this.role === 'video' && this.sink.mode === 'muxed' && this.demux.hasAudio === false) this.sink.mode = 'none';
    // the demux has seen the track list (the PMT, the init segment): no audio track in it, so the
    // play can start without a sound file and the daemon says the stream is soundless
    if (this.opts.audio && this.demux.hasAudio === false) this.sawNoAudio = true;
    if (this.role === 'audio' && this.sawNoAudio) this.sink.endAudio();
    this.sink.endSegment(false);
};
const HLS_AHEAD = 5;
Reader.prototype.run = async function (limit, onDone) {
    const segs = limit ? this.pl.segments.slice(0, limit) : this.pl.segments, jobs = {};
    // segments under way at once: megavid gives each connection only ~1 Mbit/s
    const ahead = (i) => {
        for (let j = i; j < Math.min(segs.length, i + HLS_AHEAD); j++) {
            if (!jobs[j]) { jobs[j] = this.load(segs[j]); jobs[j].catch(() => {}); }
        }
    };
    for (let i = 0; i < segs.length; i++) {
        ahead(i);
        const data = await jobs[i];
        delete jobs[i];
        await this.segment(data, segs[i], i);
        onDone(segs[i]);
    }
};

// ---------------------------------------------------------------- a one-file MP4, a few ranges ahead

const CHUNK = 2 << 20;   // the anime player's file server sends at most 2 MiB an answer
const AHEAD = 3;         // ranges under way at once (one connection there runs ~0.6 MB/s)

// The sound heads, as the sound comes in: the first once FIRST_HEAD_MS of it is on disk (the play can
// start on it), then a longer one each time the sound on disk has grown by the last head's length (at
// least a minute more): 30 s, 90 s, 180 s, 360 s... So a play that started after a few seconds never
// waits long at a head's end, whatever the link: the daemon hops to the newest head before the one it
// plays runs out, and to audio.m4a when the sound is whole. A head is rewritten from the start (a
// finished MP4 each), so all of them together cost about two copies of the sound.
const FIRST_HEAD_MS = 30000;
function Heads(sink, totalAudioMs, emit) {
    this.sink = sink;
    this.total = totalAudioMs;
    this.emit = emit;
    this.n = 0;
    this.last = 0;
}
Heads.prototype.check = function () {
    const s = this.sink;
    if (s.afd === null || s.audioDone) return;
    const disk = s.audioMsOnDisk();
    if (this.total > 0 && disk >= this.total * 0.97) return;     // nearly whole: audio.m4a is next
    if (disk < (this.n ? this.last + Math.max(60000, this.last) : FIRST_HEAD_MS)) return;
    const name = this.n ? 'audio.head-' + (this.n + 1) + '.m4a' : 'audio.head.m4a';
    const ms = s.writeHead(name);
    if (!ms) return;
    this.n++;
    this.last = ms;
    this.emit({ ev: 'audio_head', ms: ms, file: name });
};

// the fetch fails for good: all the sound on disk as one last head, so what was fetched can be played
Heads.prototype.last_ = function () {
    const s = this.sink;
    try {
        if (s.afd === null || s.audioDone) return;
        s.endSegment(false);
        this.emit({ ev: 'video', ms: s.maxMs });
        if (s.audioMsOnDisk() < this.last + 2000) return;
        const name = this.n ? 'audio.head-' + (this.n + 1) + '.m4a' : 'audio.head.m4a';
        const ms = s.writeHead(name);
        if (ms) { this.n++; this.last = ms; this.emit({ ev: 'audio_head', ms: ms, file: name }); }
    } catch (e) { /* the heads before it stay */ }
};

// the range size: 2 MiB, or the tests' smaller one
const chunkOf = (q) => (q.chunk >= 65536 && q.chunk <= (8 << 20) ? Math.floor(q.chunk) : CHUNK);

// the first bytes of an address: {first, total} when it is an MP4 file sent in parts, else {text}
async function open(url, lookup, ch) {
    ch = ch || CHUNK;
    let r;
    try {
        r = await net.fetchBody(url, { lookup: lookup, timeoutMs: 30000, maxBytes: ch + 65536, range: { offset: 0, length: ch } }, 3);
    } catch (e) {
        if (e.message === 'answer too big') throw unplayable('The video server does not send the file in parts, so it cannot be streamed.');
        throw e;
    }
    if (!mp4.isMp4(r.body)) return { text: r.body.toString('utf8'), url: r.url };
    const cr = /\/([0-9]+)\s*$/.exec(String(r.headers['content-range'] || ''));
    const total = r.status === 206 && cr ? Number(cr[1]) : r.status === 200 ? r.body.length : 0;
    if (!total) throw unplayable('The video server does not say how big the file is.');
    return { first: r.body, total: total, url: url };
}

// f: {url, first, total} from open(); refresh() -> a new address of the same file (a signed one runs out)
async function fetchMp4(q, f, emit, lookup, refresh) {
    const CH = chunkOf(q);
    const sink = new Sink(q.dir, q.title);
    const link = linkFor(q, sink, emit);
    let url = f.url, renewing = null, renewed = 0;
    const total = f.total;
    const renew = () => {
        if (!renewing) {
            if (!refresh || renewed >= 5) return Promise.reject(new Error('the video\'s address ran out'));
            renewed++;
            renewing = link.keep(refresh).then((u) => { url = u; renewing = null; emit({ ev: 'renewed' }); }, (e) => { renewing = null; throw e; });
        }
        return renewing;
    };
    // a range, whole: a server may answer less than asked, the rest is asked again
    const read = async (off, len) => {
        const parts = [];
        let got = 0, cuts = 0;
        while (got < len) {
            let r;
            if (renewing) await renewing;
            const used = url;
            try {
                r = await link.keep(() => net.fetchBody(used, { lookup: lookup, timeoutMs: 60000, stallMs: q.stallMs || STALL_MS, resume: true, maxBytes: len - got + 65536, range: { offset: off + got, length: len - got } }, 4));
            } catch (e) {
                // cut or stalled partway: what came is kept, the rest asked for again
                if (e.partial && e.partial.status === 206 && e.partial.body.length && (cuts += 1) <= 40) {
                    link.cut(e.message);
                    r = { status: 206, headers: e.partial.headers, body: e.partial.body };
                } else if (/^HTTP (401|403|410)$/.test(e.message) && refresh) {
                    // run out: renewed once for all the ranges under way (one that set out with the old
                    // address just asks again with the new one)
                    if (url === used) await renew();
                    continue;
                } else throw e;
            }
            const cr = /bytes\s+([0-9]+)-([0-9]+)\/([0-9]+)/.exec(String(r.headers['content-range'] || ''));
            let body = r.body;
            if (r.status === 200) body = body.slice(off + got, off + len);
            else if (!cr || Number(cr[1]) !== off + got || Number(cr[3]) !== total) throw new Error('the video server sent another part of the file than asked');
            if (!body.length) throw new Error('the video server sent nothing');
            parts.push(body);
            got += body.length;
        }
        const b = Buffer.concat(parts);
        return b.length > len ? b.slice(0, len) : b;
    };
    const movie = new mp4.Movie(await mp4.findMoov(read, total, f.first));
    const start = movie.first;
    const end = q.limit ? Math.min(movie.last, start + q.limit * CH) : movie.last;
    const plan = {
        ev: 'plan', container: 'mp4', audio: movie.hasAudio ? 'muxed' : 'none', seconds: Math.round(movie.seconds),
        segments: Math.ceil((end - start) / CH), kbps: Math.round(total * 8 / Math.max(1, movie.seconds) / 1000), bytes: total
    };
    if (!q.limit) {
        const free = freeKiB(q.dir), need = Math.ceil((movie.last - start) * 1.1 / 1024);
        if (free !== null && free < need + 65536) throw unplayable('Not enough free space on the head unit: this episode needs about ' + Math.ceil(need / 1024) + ' MB, ' + Math.floor(free / 1024) + ' MB are free.');
    }
    emit(plan);
    let saidNoAudio = false;
    if (!movie.hasAudio) { sink.mode = 'none'; saidNoAudio = true; emit({ ev: 'audio_none' }); }
    const reader = movie.reader({
        video: (au, pts, key) => sink.onVideo(au, pts, key),
        audio: (frame, pts, cfg) => sink.onAudio(frame, pts, cfg)
    });
    const heads = new Heads(sink, Math.round(movie.seconds * 1000), emit);
    let said = -1;
    const after = (pos) => {
        sink.endSegment(false);
        const pct = Math.min(99, Math.floor(100 * (pos - start) / Math.max(1, end - start)));
        if (pct !== said) { said = pct; emit({ ev: 'progress', pct: pct, ms: sink.maxMs, bytes: pos }); }
        emit({ ev: 'video', ms: sink.maxMs });
        if (!saidNoAudio && sink.audio.sizes.length === 0 && sink.maxMs > 20000) {
            // 20 s of picture and not one sound frame: the track list promised sound that is not there
            saidNoAudio = true;
            sink.mode = 'none';
            emit({ ev: 'audio_none' });
        }
        heads.check();
    };
    let pos = start;
    if (start < f.first.length) {
        const b = f.first.slice(start, Math.min(f.first.length, end));
        reader.push(b, start);
        pos += b.length;
        after(pos);
    }
    const offs = [];
    for (let o = pos; o < end; o += CH) offs.push(o);
    const jobs = {};
    const ahead = (i) => {
        for (let j = i; j < Math.min(offs.length, i + AHEAD); j++) {
            if (!jobs[j]) { jobs[j] = read(offs[j], Math.min(CH, end - offs[j])); jobs[j].catch(() => {}); }
        }
    };
    try {
        for (let i = 0; i < offs.length; i++) {
            ahead(i);
            const data = await jobs[i];
            delete jobs[i];
            reader.push(data, offs[i]);
            pos = offs[i] + data.length;
            after(pos);
        }
    } catch (e) { heads.last_(); throw e; }
    const out = sink.finish();
    if (out.audioMs > 0) emit({ ev: 'audio_ready' });
    emit(Object.assign({ ev: 'done', audio: out.audioMs > 0 }, out));
    return out;
}

// ---------------------------------------------------------------- an episode, or an address

// an episode: the anime player's files, best first; the first that opens as an MP4 is played
async function fetchEpisode(q, emit, lookup) {
    const text = (u, h) => net.fetchBody(u, { lookup: lookup, timeoutMs: 20000, maxBytes: 8 << 20, headers: h || {} }, 2).then((r) => r.body.toString('utf8'));
    const an = new anime.Anime(text, { site: q.site });
    let found;
    try {
        found = await an.resolve(q.episode, q.audio, q.maxHeight);
    } catch (e) {
        if (e.noVideo) throw e;
        throw new Error('The episode could not be found (' + e.message + ')');
    }
    emit({ ev: 'source', audio: found.audio, asked: found.asked, seconds: found.seconds, skip: found.skip, server: found.server || '', files: found.files.map((f) => f.provider + (f.quality ? ' ' + f.quality : '')) });
    // the subtitles: a file of their own, fetched beside the video (never holding it up)
    if (found.subs) {
        text(found.subs.url, { Referer: found.page || '' }).then((t) => {
            const cues = anime.parseVtt(t);
            emit(cues.length ? { ev: 'subs', label: found.subs.label, cues: cues } : { ev: 'subs', label: found.subs.label, error: 'no subtitles in the file' });
        }, (e) => emit({ ev: 'subs', label: found.subs.label, error: e.message }));
    } else emit({ ev: 'subs', none: true });
    let last = null;
    for (let i = 0; i < found.files.length; i++) {
        const f = found.files[i];
        if (f.hls) {
            // megavid: an HLS stream, H.264 + AAC in MPEG-TS
            emit({ ev: 'source', provider: f.provider, quality: 'hls' });
            // at most 720p: megavid's 1080p runs about 12 Mbit/s, too much for the car's link (the anime player's best is 720p)
            return fetchHls(Object.assign({}, q, { url: f.url, referer: f.referer || '', maxHeight: Math.min(q.maxHeight || 1080, 720) }), emit, lookup);
        }
        let o;
        try {
            o = await open(f.url, lookup, chunkOf(q));
            if (!o.first) throw new Error('not an MP4 file');
        } catch (e) {
            last = e;
            emit({ ev: 'source', provider: f.provider, error: e.message });
            continue;
        }
        emit({ ev: 'source', provider: f.provider, quality: f.quality, bytes: o.total });
        // the signed address can run out during a slow download: the player is asked again for the same file
        const refresh = async () => {
            const g = (await an.resolve(q.episode, found.audio, q.maxHeight)).files.filter((x) => x.provider === f.provider && x.quality === f.quality)[0];
            if (!g) throw new Error('the video\'s address could not be renewed');
            return g.url;
        };
        return fetchMp4(q, o, emit, lookup, refresh);
    }
    if (last && !last.unplayable && !last.noVideo) throw new Error('The episode\'s video could not be opened (' + last.message + ')');
    throw last || new Error('no video');
}

// q: {episode, audio, site} | {url}; and {dir, maxHeight, title, lease, limit}; emit(event)
async function fetchStream(q, emit) {
    const lookup = net.lookupFor(q.lease);
    if (q.episode) return fetchEpisode(q, emit, lookup);
    if (!q.url) throw new Error('no stream address');
    const o = await open(q.url, lookup, chunkOf(q));
    if (o.first) return fetchMp4(q, o, emit, lookup, null);
    return fetchHls(q, emit, lookup);
}

// an HLS playlist (an address in the config, or a source that gives one)
async function fetchHls(q, emit, lookup) {
    // megavid's playlists answer 403 without its player as the referer
    const headers = q.referer ? { Referer: q.referer } : {};
    const text = async (u) => {
        const r = await net.fetchBody(u, { lookup: lookup, timeoutMs: 15000, maxBytes: 4 << 20, headers: headers }, 3);
        return { text: r.body.toString('utf8'), url: r.url };
    };
    const url = q.url;
    let r = await text(url);
    const kind = hls.kind(r.text);
    if (kind === 'html') throw unplayable('The stream address answered with a web page, not a video stream.');
    if (kind === 'dash') throw unplayable('This stream is MPEG-DASH, which AniFats cannot play.');
    if (kind === 'unknown') throw unplayable('The address answered with neither an MP4 file nor an HLS playlist.');
    const plan = { ev: 'plan', audio: 'muxed' };
    let video = null, audio = null;
    if (kind === 'master') {
        const master = hls.parseMaster(r.text, r.url);
        if (!master.variants.length) throw new Error('the playlist lists no streams');
        plan.offered = master.variants.map((v) => (v.height ? v.height + 'p' : '?') + ' ' + (v.codecs.video || '?') + '+' + (v.codecs.audio || '?'));
        const pick = hls.choose(master, q.maxHeight);
        plan.w = pick.variant.width; plan.h = pick.variant.height; plan.kbps = Math.round(pick.variant.bandwidth / 1000);
        r = await text(pick.variant.url);
        video = hls.parseMedia(r.text, r.url);
        if (pick.audio) {
            r = await text(pick.audio.url);
            audio = hls.parseMedia(r.text, r.url);
            plan.audio = 'separate';
        }
    } else video = hls.parseMedia(r.text, r.url);
    check(video, 'video');
    if (audio) check(audio, 'audio');
    plan.seconds = Math.round(video.duration);
    plan.segments = video.segments.length + (audio ? audio.segments.length : 0);
    plan.encrypted = !!(video.encrypted || (audio && audio.encrypted));
    if (plan.kbps && !q.limit) {
        const free = freeKiB(q.dir), need = Math.ceil(plan.kbps * 1000 / 8 * video.duration * 1.15 / 1024);
        if (free !== null && free < need + 65536) throw unplayable('Not enough free space on the head unit: this title needs about ' + Math.ceil(need / 1024) + ' MB, ' + Math.floor(free / 1024) + ' MB are free.');
    }
    emit(plan);
    const sink = new Sink(q.dir, q.title);
    const link = linkFor(q, sink, emit);
    if (audio) sink.mode = 'separate';
    const total = (q.limit ? Math.min(q.limit, video.segments.length) : video.segments.length) + (audio ? (q.limit ? Math.min(q.limit, audio.segments.length) : audio.segments.length) : 0);
    let done = 0, said = -1;
    const tick = () => {
        done++;
        const pct = Math.min(99, Math.floor(100 * done / total));
        if (pct !== said) { said = pct; emit({ ev: 'progress', pct: pct, ms: sink.maxMs, bytes: sink.pos }); }
    };
    // the sound heads (Heads): the play starts on the first, the daemon hops on to longer ones
    const heads = new Heads(sink, Math.round((audio ? audio.duration : video.duration) * 1000), emit);
    const ro = { lookup: lookup, headers: headers, link: link, stallMs: q.stallMs };
    const vR = new Reader(video, 'video', sink, ro);
    const aR = audio ? new Reader(audio, 'audio', sink, ro) : null;
    let saidNoAudio = false, fullSaid = false;
    // what the daemon gets after every segment: how much picture is on disk, the sound head as it
    // grows ready, the sound whole or absent
    const onSeg = (r) => (seg) => {
        tick();
        if (r === vR) emit({ ev: 'video', ms: sink.maxMs });
        if (!saidNoAudio && sink.audio.sizes.length === 0 && (aR ? aR : vR).sawNoAudio) {
            saidNoAudio = true;
            emit({ ev: 'audio_none' });
        }
        heads.check();
    };
    // a separate audio playlist fetches alongside the picture, and its m4a is whole the moment it is
    // fetched (on a long title, long before the picture is)
    const audioP = aR ? aR.run(q.limit, onSeg(aR)).then(() => {
        sink.endAudio();
        if (sink.finishAudio() > 0) { fullSaid = true; emit({ ev: 'audio_ready' }); }
    }) : Promise.resolve();
    const videoP = vR.run(q.limit, onSeg(vR));
    try { await Promise.all([audioP, videoP]); } catch (e) { heads.last_(); throw e; }
    const out = sink.finish();
    if (!fullSaid && out.audioMs > 0) emit({ ev: 'audio_ready' });
    emit(Object.assign({ ev: 'done', audio: out.audioMs > 0 }, out));
    return out;
}

// ---------------------------------------------------------------- serve: the catalog and posters

function thumb(jpeg, w, h) {
    const pic = require('./vendor/jpeg-js/decoder.js')(jpeg, { useTArray: true, maxMemoryUsageInMB: 64 });
    const out = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) {
        const sy = Math.min(pic.height - 1, (y * pic.height / h) | 0);
        for (let x = 0; x < w; x++) {
            const si = (sy * pic.width + Math.min(pic.width - 1, (x * pic.width / w) | 0)) * 4, di = (y * w + x) * 4;
            out[di] = pic.data[si]; out[di + 1] = pic.data[si + 1]; out[di + 2] = pic.data[si + 2]; out[di + 3] = 255;
        }
    }
    return out;
}

const PASTE = 'https://paste.rs';   // where Export sends the log, unless config.json's pasteSite says

// one upload -> its link; fails with a short reason (never the site's error page)
async function paste(site, text, lookup) {
    const r = await net.get(site, { method: 'POST', body: text, lookup: lookup, timeoutMs: 20000, maxBytes: 65536 });
    const link = r.body.toString('utf8').trim();
    if (r.status !== 201 && r.status !== 200 && r.status !== 206) throw new Error('HTTP ' + r.status);
    if (!/^https?:\/\/[!-~]{1,100}$/.test(link) || link.indexOf(site.replace(/^https?:\/\//, '').split('/')[0]) < 0) throw new Error('no link in its answer');
    return link;
}
// dpaste.com's way: a form; the text expires by itself after a day, and cannot be deleted before
async function dpaste(site, text, lookup) {
    let t = text;
    if (t.length > 240000) t = t.slice(0, t.indexOf('\n') + 1) + t.slice(t.indexOf('\n', t.length - 239000) + 1);   // its size limit: the head line and the newest
    const r = await net.get(site + '/api/v2/', {
        method: 'POST', body: 'expiry_days=1&syntax=text&title=AniFats%20log&content=' + encodeURIComponent(t), lookup: lookup, timeoutMs: 25000, maxBytes: 65536,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    const link = r.body.toString('utf8').trim().replace(/^"|"$/g, '');
    if (r.status !== 201 && r.status !== 200) throw new Error('HTTP ' + r.status);
    if (link.indexOf(site + '/') !== 0 || !/^[!-~]{1,100}$/.test(link)) throw new Error('no link in its answer');
    return link + '.txt';
}

// one catalog per helper: the genre list is kept between requests
let catalog = null;
const WHAT = ['list', 'genres', 'genre', 'search', 'series'];

async function answer(q) {
    const lookup = net.lookupFor(q.lease);
    if (q.op === 'anime') {
        if (WHAT.indexOf(q.what) < 0) throw new Error('unknown catalog request');
        if (!catalog || catalog.base !== String(q.site || anime.SITE).replace(/\/+$/, '')) {
            const text = (u, h) => net.fetchBody(u, { lookup: lookup, timeoutMs: 20000, maxBytes: 12 << 20, headers: h || {} }, 2).then((r) => r.body.toString('utf8'));
            catalog = new anime.Anime(text, { site: q.site });
        }
        const args = Array.isArray(q.args) ? q.args.slice(0, 3) : [];
        return { result: await catalog[q.what].apply(catalog, args) };
    }
    if (q.op === 'thumb') {
        const w = Math.max(16, Math.min(640, q.w | 0)), h = Math.max(16, Math.min(640, q.h | 0));
        const r = await net.fetchBody(q.url, { lookup: lookup, timeoutMs: q.timeoutMs || 12000, maxBytes: 3 << 20 }, 1);
        if (r.body[0] !== 0xff || r.body[1] !== 0xd8) throw new Error('not a JPEG');
        return { w: w, h: h, rgba: thumb(r.body, w, h).toString('base64') };
    }
    if (q.op === 'paste') {
        // the log, to the paste site the owner chose (paste.rs: POST the text, the answer is its link)
        const site = String(q.site || PASTE).replace(/\/+$/, '') + '/';
        // it fails at times: once more, then the fallback the daemon names (none for a site of the owner's own)
        const text = String(q.text || ''), host = (s) => s.replace(/^https?:\/\//, '').split('/')[0];
        let why = '';
        for (let i = 0; i < 2; i++) {
            if (i) await new Promise((r) => setTimeout(r, 1500));
            try { return { url: await paste(site, text, lookup), failed: why }; } catch (e) { why = host(site) + ': ' + e.message; }
        }
        if (!q.fallback) throw new Error(why);
        try { return { url: await dpaste(String(q.fallback), text, lookup), keeps: '1 day', failed: why }; } catch (e) { throw new Error(why + '; ' + host(q.fallback) + ': ' + e.message); }
    }
    if (q.op === 'unpaste') {
        const r = await net.get(String(q.url), { method: 'DELETE', lookup: lookup, timeoutMs: 15000, maxBytes: 4096 });
        if (r.status >= 300 && r.status !== 404) throw new Error('the paste site said HTTP ' + r.status);
        return { gone: true };
    }
    throw new Error('unknown op');
}

function serve() {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let q = null;
            try { q = JSON.parse(line); } catch (e) { continue; }
            answer(q).then((a) => Object.assign({ n: q.n }, a), (e) => ({ n: q.n, error: e.message }))
                .then((a) => process.stdout.write(JSON.stringify(a) + '\n'));
        }
    });
    process.stdin.on('end', () => process.exit(0));
}

function readStdin() {
    return new Promise((resolve) => {
        let s = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (d) => { s += d; });
        process.stdin.on('end', () => resolve(s));
    });
}

async function main(argv) {
    process.umask(0o022);
    process.stdout.on('error', () => process.exit(0));   // the daemon went away: nobody is listening
    const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');
    // exits at once: downloads still running for later segments must not keep it alive
    const fail = (e) => {
        const line = JSON.stringify({ ev: 'error', msg: e && e.message ? e.message : String(e), unplayable: !!(e && e.unplayable) }) + '\n';
        process.stdout.write(line, () => process.exit(1));
    };
    if (argv[0] === 'serve') return serve();
    if (argv[0] === 'fetch') {
        let q;
        try { q = JSON.parse(await readStdin()); } catch (e) { return fail(new Error('bad request')); }
        return fetchStream(q, say).catch(fail);
    }
    if (argv[0] === 'probe' && argv[1]) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anifats-probe-'));
        const clean = () => { try { fs.readdirSync(dir).forEach((f) => fs.unlinkSync(path.join(dir, f))); fs.rmdirSync(dir); } catch (e) { /* left in tmp */ } };
        const q = /^https?:/.test(argv[1]) ? { url: argv[1] } : { episode: argv[1], audio: argv[2] === 'dub' ? 'dub' : 'sub' };
        return fetchStream(Object.assign(q, { dir: dir, maxHeight: 1080, limit: 3 }), say).then(clean, (e) => { clean(); fail(e); });
    }
    process.stderr.write('usage: fetch.js fetch | serve | probe <https address of an MP4 or .m3u8 | an episode id> [sub|dub]\n');
    process.exitCode = 2;
    return undefined;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { Sink, fetchStream, fetchMp4, open, thumb, CHUNK };
