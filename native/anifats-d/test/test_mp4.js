'use strict';
// node test/test_mp4.js: one-file MP4s read as they download (mp4.js + fetch.js's MP4 path). ffmpeg
// makes the files here; the stand-in file server sends them in small ranges as the real one does.
// What is written is checked frame for frame against ffmpeg's own decode of the file:
//   faststart H.264 (B-frames) + AAC; moov at the end; a soundless file; an address that runs out
//   mid-download and is renewed; a server answer shorter than asked; a web page instead of a file.
// Skipped without ffmpeg.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const mp4 = require('../mp4');
const { fetchStream, fetchMp4, open } = require('../fetch');
const { StandIn, makeMp4, haveFfmpeg } = require('./standin');

const WORK = path.join(__dirname, 'work', 'mp4');
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const sha = (s) => require('crypto').createHash('sha256').update(s).digest('hex');

// the decoded frames' md5s, as ffmpeg sees them
function framemd5(file, stream) {
    const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:' + stream, '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout.split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split(',').pop().trim());
}
function probe(file) {
    const r = cp.spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,nb_read_packets,duration', '-of', 'json', file], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).streams;
}

async function run(q) {
    const ev = [];
    const out = await fetchStream(q, (e) => ev.push(e));
    return { out: out, ev: ev };
}

async function main() {
    if (!haveFfmpeg()) { console.log('test_mp4 skipped: no ffmpeg'); return; }
    rmrf(WORK); mkdirp(WORK);
    const fix = path.join(WORK, 'fix');
    mkdirp(fix);
    makeMp4(path.join(fix, 'fast.mp4'), 30, { size: '320x180' });
    makeMp4(path.join(fix, 'end.mp4'), 12, { atEnd: true });
    makeMp4(path.join(fix, 'mute.mp4'), 8, { noAudio: true });
    fs.writeFileSync(path.join(fix, 'page.mp4'), '<!DOCTYPE html><html><body>not a video</body></html>');

    // ---- the sample tables against ffprobe's count
    const whole = fs.readFileSync(path.join(fix, 'fast.mp4'));
    const moov = await mp4.findMoov(() => Promise.reject(new Error('faststart: the moov is in the head')), whole.length, whole.slice(0, 65536));
    const movie = new mp4.Movie(moov);
    const pr = probe(path.join(fix, 'fast.mp4'));
    const v = movie.tracks.filter((t) => t.kind === 'video')[0], a = movie.tracks.filter((t) => t.kind === 'audio')[0];
    assert.strictEqual(v.t.n, Number(pr.filter((s) => s.codec_type === 'video')[0].nb_read_packets), 'every picture is in the table');
    assert.strictEqual(a.t.n, Number(pr.filter((s) => s.codec_type === 'audio')[0].nb_read_packets), 'every sound frame is in the table');
    assert.ok(Math.abs(movie.seconds - 30) < 0.2, 'length ' + movie.seconds);
    assert.ok(movie.hasAudio && movie.first > moov.length && movie.last === whole.length);
    assert.ok(Array.prototype.some.call(v.t.cto, (x) => x > 0), 'the fixture has B-frames (composition offsets)');
    // the bytes in odd pieces give the same samples as all at once
    const seen = (pieces) => {
        const got = [];
        const r = movie.reader({ video: (au, pts, key) => got.push('v' + pts + (key ? 'k' : '') + sha(au).slice(0, 8)), audio: (f, pts) => got.push('a' + pts + sha(f).slice(0, 8)) });
        let at = movie.first;
        pieces.forEach((n) => { const b = whole.slice(at, Math.min(whole.length, at + n)); r.push(b, at); at += b.length; });
        if (at < whole.length) r.push(whole.slice(at), at);
        assert.ok(r.done());
        return got;
    };
    const all = seen([whole.length]);
    assert.deepStrictEqual(seen([1, 7, 333, 4096, 65536, 100000]), all, 'the pieces do not change what comes out');
    assert.strictEqual(all.length, v.t.n + a.t.n);
    assert.throws(() => movie.reader({ video: () => {}, audio: () => {} }).push(Buffer.alloc(4), movie.first + 1), /out of order/);
    let bad = null;
    try { await mp4.findMoov(() => Promise.resolve(Buffer.alloc(0)), 100, Buffer.from('<html><body>no</body></html>')); } catch (e) { bad = e; }
    assert.ok(bad && /not an MP4/.test(bad.message), String(bad));

    const si = await new StandIn({ files: { 'fast.mp4': path.join(fix, 'fast.mp4'), 'end.mp4': path.join(fix, 'end.mp4'), 'mute.mp4': path.join(fix, 'mute.mp4'), 'page.mp4': path.join(fix, 'page.mp4') }, cap: 50000 }).start();
    try {
        // ---- faststart, in 128 KiB ranges from a server that sends 50 000 bytes an answer
        let dir = path.join(WORK, 'out-fast');
        mkdirp(dir);
        let r = await run({ url: si.at + 'files/fast.mp4?sig=ok1', dir: dir, title: 'Fast', chunk: 65536 });
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['audio.m4a', 'index.bin', 'video.h264']);
        const plan = r.ev.filter((e) => e.ev === 'plan')[0];
        assert.deepStrictEqual([plan.container, plan.audio, plan.seconds], ['mp4', 'muxed', 30]);
        assert.ok(plan.segments >= 4, 'several ranges: ' + plan.segments);
        assert.deepStrictEqual(framemd5(path.join(dir, 'video.h264'), 'v'), framemd5(path.join(fix, 'fast.mp4'), 'v'), 'the picture decodes to the same frames');
        // the sound: the same samples after the encoder's priming frame, which the source hides with an
        // edit list and audio.m4a keeps (the picture's times are counted from it, so the two stay in step)
        const sameSound = (got, want) => assert.deepStrictEqual(got.slice(got.length - want.length), want, 'the sound decodes to the same samples');
        let gotA = framemd5(path.join(dir, 'audio.m4a'), 'a');
        const wantA = framemd5(path.join(fix, 'fast.mp4'), 'a');
        assert.strictEqual(gotA.length, wantA.length + 1);
        sameSound(gotA, wantA);
        assert.strictEqual(r.out.frames, v.t.n);
        assert.ok(Math.abs(r.out.audioMs - 30000) < 100, 'sound ' + r.out.audioMs);
        assert.ok(Math.abs(r.out.ms - 29900) < 150, 'picture ' + r.out.ms);
        // the index: times from 0 on the sound's clock, rising once reordered, the first a keyframe
        const idx = fs.readFileSync(path.join(dir, 'index.bin'));
        assert.strictEqual(idx.toString('latin1', 0, 4), 'MGYI');
        assert.deepStrictEqual([idx.readUInt16LE(6), idx.readUInt16LE(8), idx.readUInt16LE(10) / idx.readUInt16LE(12)], [320, 180, 10]);
        assert.strictEqual(idx.readUInt32LE(16), v.t.n);
        assert.strictEqual(idx[32 + 16], 1, 'the first picture is a keyframe');
        const times = [];
        for (let i = 0; i < v.t.n; i++) times.push(idx.readUInt32LE(32 + i * 17));
        assert.deepStrictEqual(times.slice().sort((x, y) => x - y).slice(0, 3), [23, 123, 223], 'the pictures at 10 fps, after the 1024-sample priming frame (23 ms) the sound starts with');
        // the events: the picture grows range by range, the sound head before the end, then whole
        const vids = r.ev.filter((e) => e.ev === 'video').map((e) => e.ms);
        assert.ok(vids.length >= 4 && vids[0] < 15000 && vids[vids.length - 1] > 29000, vids.join(','));
        for (let i = 1; i < vids.length; i++) assert.ok(vids[i] >= vids[i - 1]);
        const names = r.ev.map((e) => e.ev);
        assert.ok(names.indexOf('audio_ready') > names.lastIndexOf('video') && names[names.length - 1] === 'done', names.join(','));
        assert.ok(names.indexOf('audio_none') < 0);

        // ---- the moov after the mdat: found by walking the boxes
        dir = path.join(WORK, 'out-end');
        mkdirp(dir);
        r = await run({ url: si.at + 'files/end.mp4?sig=ok1', dir: dir, title: 'End', chunk: 65536 });
        assert.deepStrictEqual(framemd5(path.join(dir, 'video.h264'), 'v'), framemd5(path.join(fix, 'end.mp4'), 'v'));
        sameSound(framemd5(path.join(dir, 'audio.m4a'), 'a'), framemd5(path.join(fix, 'end.mp4'), 'a'));

        // ---- no sound track: said at once, the picture whole, no sound file
        dir = path.join(WORK, 'out-mute');
        mkdirp(dir);
        r = await run({ url: si.at + 'files/mute.mp4?sig=ok1', dir: dir, title: 'Mute', chunk: 65536 });
        assert.strictEqual(r.ev.filter((e) => e.ev === 'plan')[0].audio, 'none');
        assert.ok(r.ev.findIndex((e) => e.ev === 'audio_none') < r.ev.findIndex((e) => e.ev === 'video'), 'no sound is said before the picture comes');
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['index.bin', 'video.h264']);
        assert.strictEqual(r.out.audioMs, 0);
        assert.deepStrictEqual(framemd5(path.join(dir, 'video.h264'), 'v'), framemd5(path.join(fix, 'mute.mp4'), 'v'));

        // ---- the signed address runs out mid-download: renewed, the file goes on where it was
        dir = path.join(WORK, 'out-renew');
        mkdirp(dir);
        const o = await open(si.at + 'files/fast.mp4?sig=ok1', undefined, 65536);
        let n = 0;
        const ev = [];
        const q = { dir: dir, title: 'Renew', chunk: 65536 };
        const p = fetchMp4(q, o, (e) => { ev.push(e); if (e.ev === 'video' && ++n === 3) si.sig = 'ok2'; }, undefined, () => Promise.resolve(si.at + 'files/fast.mp4?sig=ok2'));
        await p;
        assert.ok(si.refused > 0 && ev.filter((e) => e.ev === 'renewed').length === 1, 'renewed once: ' + si.refused);
        assert.deepStrictEqual(framemd5(path.join(dir, 'video.h264'), 'v'), framemd5(path.join(fix, 'fast.mp4'), 'v'));
        // and one that cannot be renewed fails with that reason
        si.sig = 'ok3';
        let err = null;
        try { await fetchMp4({ dir: path.join(WORK, 'out-renew'), chunk: 65536 }, o, () => {}, undefined, null); } catch (e) { err = e; }
        assert.ok(err && /HTTP 403/.test(err.message), String(err));
        si.sig = 'ok1';

        // ---- a web page where the file should be: not taken for an MP4
        const pg = await open(si.at + 'files/page.mp4?sig=ok1', undefined, 65536);
        assert.ok(!pg.first && /not a video/.test(pg.text));
        err = null;
        try { await run({ url: si.at + 'files/page.mp4?sig=ok1', dir: path.join(WORK, 'out-page'), title: 'Page' }); } catch (e) { err = e; }
        assert.ok(err && err.unplayable && /neither an MP4 file nor an HLS playlist|web page/.test(err.message), String(err));

        // ---- limit: only the first ranges (the probe)
        dir = path.join(WORK, 'out-limit');
        mkdirp(dir);
        r = await run({ url: si.at + 'files/fast.mp4?sig=ok1', dir: dir, title: 'Limit', chunk: 65536, limit: 2 });
        assert.ok(r.out.ms > 0 && r.out.ms < 20000, 'a few seconds: ' + r.out.ms);
    } finally {
        si.close();
    }
    rmrf(WORK);
    console.log('test_mp4 ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
