'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// A progressive (whole-file) MP4, read as it downloads: the moov's sample tables say where every
// picture and sound frame lies in the file, so each one is handed on the moment the bytes under it are
// in, in file order. This is what makes the sliding window work for one-file episodes: the play starts
// after the first seconds, the rest keeps coming in behind it.
//
//   parseMovie(buf)        buf holds the whole moov box (at any offset) -> Movie
//   Movie.reader(h)        -> Reader; push(bytes, at) the file's bytes in order, h.video / h.audio fire
//   findMoov(read, total, head)  the moov's bytes, at the start (faststart) or after the mdat
//
// The H.264 goes out as Annex-B with SPS/PPS before each IDR and the AAC as raw frames, exactly as
// demux.js's fragmented MP4 gives them, so fetch.js's Sink takes both unchanged. Node 8: no ?. / ??.
const dm = require('./demux');

const MAX_SAMPLES = 4000000;

// one track's sample table: offsets, sizes, decode times, composition offsets, keys, durations
function table(b, stbl) {
    const box = (t) => dm.kid(b, stbl.s, stbl.e, t);
    const stsz = box('stsz'), stco = box('stco') || box('co64'), stsc = box('stsc'), stts = box('stts');
    if (!stsz || !stco || !stsc || !stts) throw new Error('the MP4\'s sample table is incomplete');
    const co64 = !box('stco');
    const fixed = b.readUInt32BE(stsz.s + 4), n = b.readUInt32BE(stsz.s + 8);
    if (n > MAX_SAMPLES) throw new Error('the MP4 lists too many samples');
    const t = {
        n: n,
        off: new Float64Array(n), size: new Uint32Array(n), dts: new Float64Array(n),
        cto: new Int32Array(n), key: new Uint8Array(n), dur: new Uint32Array(n)
    };
    for (let i = 0; i < n; i++) t.size[i] = fixed || b.readUInt32BE(stsz.s + 12 + 4 * i);
    // chunks: stsc runs of (first chunk, samples per chunk), the chunks' offsets from stco / co64
    const chunks = b.readUInt32BE(stco.s + 4), runs = b.readUInt32BE(stsc.s + 4);
    const chunkAt = (c) => (co64 ? b.readUInt32BE(stco.s + 8 + 8 * c) * 4294967296 + b.readUInt32BE(stco.s + 12 + 8 * c) : b.readUInt32BE(stco.s + 8 + 4 * c));
    let s = 0;
    for (let r = 0; r < runs && s < n; r++) {
        const first = b.readUInt32BE(stsc.s + 8 + 12 * r) - 1, per = b.readUInt32BE(stsc.s + 12 + 12 * r);
        const last = r + 1 < runs ? b.readUInt32BE(stsc.s + 8 + 12 * (r + 1)) - 1 : chunks;
        for (let c = first; c < last && c < chunks && s < n; c++) {
            let o = chunkAt(c);
            for (let k = 0; k < per && s < n; k++, s++) { t.off[s] = o; o += t.size[s]; }
        }
    }
    if (s < n) throw new Error('the MP4\'s chunk table covers ' + s + ' of ' + n + ' samples');
    // decode times
    let d = 0;
    s = 0;
    for (let e = 0, ne = b.readUInt32BE(stts.s + 4); e < ne && s < n; e++) {
        const c = b.readUInt32BE(stts.s + 8 + 8 * e), dl = b.readUInt32BE(stts.s + 12 + 8 * e);
        for (let k = 0; k < c && s < n; k++, s++) { t.dts[s] = d; t.dur[s] = dl; d += dl; }
    }
    for (; s < n; s++) { t.dts[s] = d; t.dur[s] = s ? t.dur[s - 1] : 0; d += t.dur[s]; }
    // composition offsets (B-frames)
    const ctts = box('ctts');
    if (ctts) {
        const v1 = b[ctts.s] === 1;
        s = 0;
        for (let e = 0, ne = b.readUInt32BE(ctts.s + 4); e < ne && s < n; e++) {
            const c = b.readUInt32BE(ctts.s + 8 + 8 * e);
            const o = v1 ? b.readInt32BE(ctts.s + 12 + 8 * e) : b.readUInt32BE(ctts.s + 12 + 8 * e);
            for (let k = 0; k < c && s < n; k++, s++) t.cto[s] = o;
        }
    }
    // keyframes: stss lists them; without one every sample is a key (all sound, intra-only video)
    const stss = box('stss');
    if (stss) {
        for (let e = 0, ne = b.readUInt32BE(stss.s + 4); e < ne; e++) {
            const k = b.readUInt32BE(stss.s + 8 + 4 * e) - 1;
            if (k >= 0 && k < n) t.key[k] = 1;
        }
    } else t.key.fill(1);
    t.end = d;
    return t;
}

// the moov -> {tracks: [{kind, ts, shift, conv | stsd, t}], hasAudio, seconds, w, h, first, last}
function Movie(b) {
    const top = dm.boxes(b).filter((x) => x.type === 'moov')[0];
    if (!top) throw new Error('no moov in the MP4');
    const fm = new dm.Fmp4({ video: () => {}, audio: () => {} }, { audio: true });
    fm.init(b.slice(top.at, top.e));
    const moov = { s: top.s - top.at, e: top.e - top.at };
    const mb = b.slice(top.at, top.e);
    this.tracks = [];
    dm.boxes(mb, moov.s, moov.e).filter((x) => x.type === 'trak').forEach((tk) => {
        const tkhd = dm.kid(mb, tk.s, tk.e, 'tkhd');
        const stbl = dm.kid(mb, tk.s, tk.e, 'mdia', 'minf', 'stbl');
        if (!tkhd || !stbl) return;
        const id = mb.readUInt32BE(tkhd.s + (mb[tkhd.s] ? 20 : 12));
        const f = fm.tracks[id];
        if (!f) return;
        const t = table(mb, stbl);
        if (!t.n) return;
        this.tracks.push({ kind: f.kind, ts: f.ts, shift: f.shift, conv: f.conv || null, stsd: f.stsd || null, t: t });
    });
    if (!this.tracks.some((x) => x.kind === 'video')) throw dm.unplayable('This video has no H.264 picture in it.');
    this.hasAudio = this.tracks.some((x) => x.kind === 'audio');
    this.seconds = Math.max.apply(null, this.tracks.map((x) => x.t.end / x.ts));
    // every sample of every track in file order: [track, index] packed as track * 2^26 + index
    let total = 0;
    this.tracks.forEach((x) => { total += x.t.n; });
    const order = new Float64Array(total);
    let k = 0;
    this.tracks.forEach((x, ti) => { for (let i = 0; i < x.t.n; i++) order[k++] = ti * 67108864 + i; });
    const at = (v) => { const x = this.tracks[Math.floor(v / 67108864)]; return x.t.off[v % 67108864]; };
    const sorted = Array.prototype.slice.call(order).sort((p, q) => at(p) - at(q));
    this.order = sorted;
    this.first = sorted.length ? at(sorted[0]) : 0;
    const lastV = sorted[sorted.length - 1];
    const lx = this.tracks[Math.floor(lastV / 67108864)];
    this.last = lx.t.off[lastV % 67108864] + lx.t.size[lastV % 67108864];   // one past the last byte any sample needs
}

Movie.prototype.reader = function (h) { return new Reader(this, h); };

// The file's bytes in order from movie.first: each sample is handed on once all of it is in.
function Reader(movie, h) {
    this.m = movie;
    this.h = h;
    this.k = 0;               // the next sample in file order
    this.buf = Buffer.alloc(0);
    this.bufAt = movie.first; // the file offset of buf[0]
    this.end = movie.first;   // one past the last byte pushed
}
Reader.prototype.push = function (bytes, at) {
    if (at !== this.end) throw new Error('MP4 bytes out of order (' + at + ', expected ' + this.end + ')');
    this.buf = this.buf.length ? Buffer.concat([this.buf, bytes]) : bytes;
    this.end += bytes.length;
    const order = this.m.order, tracks = this.m.tracks;
    while (this.k < order.length) {
        const v = order[this.k], x = tracks[Math.floor(v / 67108864)], i = v % 67108864, t = x.t;
        const o = t.off[i], sz = t.size[i];
        if (o + sz > this.end) break;
        this.k++;
        if (o < this.bufAt) continue;   // overlapping or out-of-range sample: nothing sane to hand on
        const data = this.buf.slice(o - this.bufAt, o - this.bufAt + sz);
        if (x.kind === 'video') {
            const pts = Math.round((t.dts[i] + t.cto[i]) * 90000 / x.ts - x.shift);
            this.h.video(x.conv.convert(data), pts, !!t.key[i]);
        } else {
            const pts = Math.round(t.dts[i] * 90000 / x.ts - x.shift);
            this.h.audio(data, pts, { stsd: x.stsd, timescale: x.ts, dur: t.dur[i] });
        }
    }
    // keep only what the next sample still needs
    let keep = this.end;
    if (this.k < order.length) {
        const v = order[this.k], x = tracks[Math.floor(v / 67108864)];
        keep = Math.min(this.end, Math.max(this.bufAt, x.t.off[v % 67108864]));
    }
    if (keep > this.bufAt) {
        this.buf = this.buf.slice(keep - this.bufAt);
        this.bufAt = keep;
    }
};
Reader.prototype.done = function () { return this.k >= this.m.order.length; };

// The moov box's bytes. read(offset, length) -> Promise<Buffer>; head: the file's first bytes. A
// faststart file has the moov right after ftyp, inside head; otherwise the top-level boxes are walked
// (one small read each) to the moov after the mdat.
async function findMoov(read, total, head) {
    if (!isMp4(head)) throw new Error('not an MP4 file');
    let pos = 0, buf = head, bufAt = 0;
    while (pos + 8 <= total) {
        if (pos + 16 > bufAt + buf.length) { buf = await read(pos, Math.min(16, total - pos)); bufAt = pos; }
        const o = pos - bufAt;
        let size = buf.readUInt32BE(o);
        const type = buf.toString('latin1', o + 4, o + 8);
        if (size === 1) size = buf.readUInt32BE(o + 8) * 4294967296 + buf.readUInt32BE(o + 12);
        else if (size === 0) size = total - pos;
        if (size < 8 || !/^[\x20-\x7e]{4}$/.test(type)) throw new Error('not an MP4 file');
        if (type === 'moov') {
            if (size > (64 << 20)) throw new Error('the MP4\'s moov is too big');
            if (pos + size <= bufAt + buf.length) return buf.slice(o, o + size);
            return read(pos, size);
        }
        pos += size;
    }
    throw new Error('the MP4 has no moov');
}

// does this look like an MP4 file (ftyp first)?
function isMp4(head) {
    return head.length >= 8 && /^(ftyp|moov|free|skip|wide|mdat)$/.test(head.toString('latin1', 4, 8));
}

module.exports = { Movie, Reader, findMoov, isMp4, table, parseMovie: (b) => new Movie(b) };
