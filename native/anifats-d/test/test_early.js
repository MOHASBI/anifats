'use strict';
// node test/test_early.js: the play starts before the fetch is over (the sliding window). A 2-minute
// episode whose bytes from 100 s on are held back by the server until the test lets them go:
//   an episode (one MP4, as the anime player serves it, in ranges): the play starts on the first sound
//          head (audio.head.m4a, ~30 s); a longer one follows (audio.head-2.m4a) and a seek past the
//          first's end hops to it; a seek past the last head's end waits (buffering) for audio.m4a,
//          and the switch to audio.m4a once the fetch is in
//   an HLS address with a separate audio playlist: the play starts on audio.m4a (whole early);
//          playing up to the picture fetched holds the sound and viddec (buffering), then goes on
// Nothing is played aloud (the clock). Skipped without ffmpeg.
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
process.env.ANIFATS_SILENT = '1';
const { Daemon } = require('../afd');
const mp4 = require('../mp4');
const { StandIn, makeMp4 } = require('./standin');

const WORK = path.join(__dirname, 'work', 'early');
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ffmpeg(args, cwd) {
    const r = cp.spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { cwd: cwd, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
}

const SRC = ['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '120'];
const X264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '20', '-sc_threshold', '0'];
const AAC = ['-c:a', 'aac', '-b:a', '48k', '-ac', '1'];
const HLS = ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod'];
const BLOCK = 35;   // segments from here on (70 s) wait for the test

async function main() {
    if (cp.spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) { console.log('test_early skipped: no ffmpeg'); return; }
    rmrf(WORK); mkdirp(WORK);
    const fix = path.join(WORK, 'fix');
    mkdirp(path.join(fix, 'sep', 'video')); mkdirp(path.join(fix, 'sep', 'audio'));
    makeMp4(path.join(fix, 'ep.mp4'), 120);
    // where 100 s lies in the file: the first sample at or past it, in file order
    const whole = fs.readFileSync(path.join(fix, 'ep.mp4'));
    const movie = new mp4.Movie(await mp4.findMoov(null, whole.length, whole.slice(0, 1 << 20)));
    let from = whole.length;
    movie.tracks.forEach((t) => { for (let i = 0; i < t.t.n; i++) if (t.t.dts[i] / t.ts >= 100 && t.t.off[i] < from) from = t.t.off[i]; });
    const si = await new StandIn({
        episodes: { 'show-episode-1': { player: 3, n: 1, seconds: 120, sub: [{ type: 'blogger', file: 'ep.mp4' }] } },
        files: { 'ep.mp4': path.join(fix, 'ep.mp4') }, cap: 65536
    }).start();
    ffmpeg(SRC.concat(X264, ['-an'], HLS, ['index.m3u8']), path.join(fix, 'sep', 'video'));
    ffmpeg(SRC.concat(['-vn'], AAC, HLS, ['index.m3u8']), path.join(fix, 'sep', 'audio'));
    fs.writeFileSync(path.join(fix, 'sep', 'master.m3u8'), [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=160x90,FRAME-RATE=10.000,CODECS="avc1.64000c,mp4a.40.2",AUDIO="a"',
        'video/index.m3u8', ''].join('\n'));

    // the server: the playlists by the daemon's template, the segments; held ones wait for let()
    let held = [], holding = null;   // holding: a path prefix whose segments >= BLOCK wait
    const server = http.createServer((req, res) => {
        const u = req.url.split('?')[0];
        const to = { '/movie-2.m3u8': '/sep/master.m3u8' }[u];
        if (to) { res.writeHead(302, { Location: to }); return res.end(); }
        const name = u.slice(1);
        const f = path.join(fix, name);
        if (f.indexOf(fix) !== 0 || !fs.existsSync(f)) { res.statusCode = 404; return res.end('no'); }
        const send = () => fs.createReadStream(f).pipe(res);
        const n = /index(\d+)\.ts$/.exec(name);
        if (n && holding && name.indexOf(holding) === 0 && Number(n[1]) >= BLOCK) return held.push(send);
        return send();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + server.address().port + '/';
    const letGo = () => { const h = held; held = []; holding = null; h.forEach((s) => s()); };

    // viddec's stand-in: says ready, writes each stdin line to a file
    const fake = path.join(WORK, 'viddec'), told = path.join(WORK, 'viddec.told');
    fs.writeFileSync(fake, '#!/usr/bin/env node\nconst fs = require("fs");\nfs.appendFileSync(' + JSON.stringify(told) + ', "args " + process.argv.slice(2).join(" ") + "\\n");\n' +
        'console.log(JSON.stringify({ev: "ready", w: 160, h: 90, fps: 10}));\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (d) => fs.appendFileSync(' + JSON.stringify(told) + ', d));\nprocess.stdin.on("end", () => process.exit(0));\n');
    fs.chmodSync(fake, 0o755);
    const toldLines = () => (fs.existsSync(told) ? fs.readFileSync(told, 'utf8') : '').split('\n');

    mkdirp(path.join(WORK, 'log'));
    const logFile = path.join(WORK, 'log', 'anifats-d.log');
    const log = () => fs.readFileSync(logFile, 'utf8');
    const d = new Daemon({ site: si.site, stream: '', chunk: 65536, work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'), viddec: fake, loopback: true, quiet: true, noSetuid: true });
    const sock = path.join(WORK, 'ctl.sock');
    await new Promise((r) => d.listen(sock, r));
    const c = net.createConnection(sock);
    c.setEncoding('utf8');
    const got = [];
    let buf = '';
    c.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    });
    await new Promise((r) => c.on('connect', r));
    const send = (o) => c.write(JSON.stringify(o) + '\n');
    const until = async (what, test, ms) => {
        for (const end = Date.now() + (ms || 10000); Date.now() < end;) {
            const hit = got.filter(test)[0];
            if (hit) return hit;
            await sleep(20);
        }
        throw new Error('no ' + what + ' in: ' + got.map((m) => m.ev + (m.state ? ':' + m.state : '') + (m.buffering ? '+buf' : '') + (m.msg ? ':' + m.msg : '')).join(' | ') + '\n' + log());
    };
    const play = path.join(WORK, 'work', 'play');
    try {
        // ---- an episode: on the head file, the head wait, the switch
        got.length = 0;
        si.holdAt = { file: 'ep.mp4', from: from };
        send({ cmd: 'play', episode: 'show-episode-1', audio: 'sub', title: 'Show E1' });
        await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
        assert.ok(/playing with audio\.head\.m4a/.test(log()), log());
        const headS = Number((/sound head audio\.head\.m4a, (\d+) s/.exec(log()) || [])[1]);
        assert.ok(headS >= 30 && headS <= 40, 'the first head is half a minute and a bit: ' + headS);
        assert.ok(fs.existsSync(path.join(play, 'audio.head.m4a')) && !fs.existsSync(path.join(play, 'audio.m4a')) && fs.existsSync(path.join(play, 'video.h264.part')));
        assert.ok(d.fetchedMs > 6000 && d.fetchedMs < 101000, 'started with part of the episode in: ' + d.fetchedMs);
        assert.ok(/the anime player has sub: blogger 720p/.test(log()) && /mp4 .*120 s, \d+ ranges, audio muxed/.test(log()), log());
        await sleep(300);
        assert.ok(!got.some((m) => m.buffering), 'not buffering with the picture ahead');
        // a longer head as the sound comes in; the play stays on the first until near its end
        for (const end = Date.now() + 10000; Date.now() < end && !d.nextHead;) await sleep(20);
        assert.ok(d.nextHead && d.nextHead.file === 'audio.head-2.m4a' && d.nextHead.ms >= 90000 && d.nextHead.ms <= 101000, JSON.stringify(d.nextHead) + '\n' + log());
        assert.ok(si.held.length > 0, 'the fetch waits for the held bytes');
        assert.strictEqual(d.headFile, 'audio.head.m4a');
        // a seek past the first head's end: on the longer one at once, no wait
        send({ cmd: 'seek', ms: 50000 });
        for (const end = Date.now() + 5000; Date.now() < end && d.headFile !== 'audio.head-2.m4a';) await sleep(20);
        assert.ok(/sound audio\.head\.m4a -> audio\.head-2\.m4a at 50000 ms \(seek\)/.test(log()), log());
        for (const end = Date.now() + 3000; Date.now() < end && fs.existsSync(path.join(play, 'audio.head.m4a'));) await sleep(20);
        assert.ok(!fs.existsSync(path.join(play, 'audio.head.m4a')) && fs.existsSync(path.join(play, 'audio.head-2.m4a')), 'the old head is gone');
        assert.ok(!/past the sound head at 50000/.test(log()), 'no wait on the hop');
        // past the last head: the wait for audio.m4a (buffering), viddec stopped there
        const last = Math.floor((d.headMs - 600) / 1000) * 1000;
        send({ cmd: 'seek', ms: last });
        await until('buffering in the head wait', (m) => m.ev === 'state' && m.state === 'playing' && m.buffering);
        assert.ok(new RegExp('past the sound head at ' + last + ' ms').test(log()), log());
        await sleep(500);
        const waiting = got.filter((m) => m.ev === 'time').pop();
        assert.strictEqual(waiting.elapsed, last, 'the time stands in the head wait');
        si.letGo();
        const back = await until('playing on after the switch', (m) => m.ev === 'state' && m.state === 'playing' && !m.buffering && got.indexOf(m) > got.findIndex((x) => x.buffering), 20000);
        assert.ok(back);
        assert.ok(new RegExp('sound head -> full at ' + last + ' ms \\(waiting\\)').test(log()), log());
        const on = got.findIndex((m) => m.ev === 'state' && m.state === 'playing');
        assert.ok(!got.slice(on).some((m) => m.ev === 'state' && m.state === 'preparing'), 'the fetch behind the play is no state of its own');
        await until('the download progress behind the play', (m) => m.ev === 'progress' && m.pct === 100, 5000);
        await until('the time on from the seek', (m) => m.ev === 'time' && m.elapsed > last + 200, 5000);
        assert.ok(fs.existsSync(path.join(play, 'audio.m4a')) && fs.readdirSync(play).every((n) => !/^audio\.head/.test(n)), 'the heads are gone once audio.m4a plays: ' + fs.readdirSync(play));
        let lines = toldLines();
        assert.ok(lines.indexOf('seek ' + last) > 0 && lines.lastIndexOf('resume') > lines.indexOf('seek ' + last), lines.join(' / '));
        send({ cmd: 'stop' });
        await until('idle', (m) => m.ev === 'state' && m.state === 'idle');

        // ---- separate audio: the sound whole early, the hold at the picture's end
        fs.writeFileSync(told, '');
        got.length = 0;
        holding = 'sep/video/';
        send({ cmd: 'play', url: at + 'movie-2.m3u8', title: 'Separate' });
        await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
        // the sound's own playlist is whole long before the picture: the play is on audio.m4a soon,
        // from the start or by the live switch from the head
        const second = log().split('play stream:').slice(1).join('play stream:');
        assert.ok(/playing with audio\.(head\.)?m4a/.test(second), second);
        for (const end = Date.now() + 10000; Date.now() < end && fs.existsSync(path.join(play, 'audio.head.m4a'));) await sleep(20);
        assert.ok(fs.existsSync(path.join(play, 'audio.m4a')) && !fs.existsSync(path.join(play, 'audio.head.m4a')), 'on audio.m4a');
        assert.ok(d.fullAudio && d.headMs === null);
        for (const end = Date.now() + 10000; Date.now() < end && !held.length;) await sleep(20);
        assert.ok(held.length > 0, 'the picture waits for the held segments');
        assert.strictEqual(d.fetchedMs >= 60000 && d.fetchedMs <= 71000, true, 'fetched ' + d.fetchedMs);
        // a seek past what this viddec knew at its start: a new one there
        const seekTo = d.fetchedMs - 2000;
        send({ cmd: 'seek', ms: seekTo });
        await until('buffering at the picture\'s end', (m) => m.ev === 'state' && m.state === 'playing' && m.buffering, 8000);
        assert.ok(/short of picture at \d+ ms/.test(log()), log());
        lines = toldLines();
        assert.ok(lines.filter((l) => /^args /.test(l)).length >= 1 && lines.lastIndexOf('pause') > lines.indexOf('seek ' + seekTo), lines.join(' / '));
        await sleep(400);
        const t1 = got.filter((m) => m.ev === 'time').pop().elapsed;
        await sleep(600);
        const t2 = got.filter((m) => m.ev === 'time').pop().elapsed;
        assert.strictEqual(t1, t2, 'the time stands while held');
        letGo();
        await until('playing on after the hold', (m) => m.ev === 'state' && m.state === 'playing' && !m.buffering && got.indexOf(m) > got.findIndex((x) => x.buffering), 20000);
        assert.ok(/going on at \d+ ms/.test(log()), log());
        lines = toldLines();
        assert.ok(lines.lastIndexOf('resume') > lines.lastIndexOf('pause'), lines.join(' / '));
        send({ cmd: 'stop' });
        await until('idle after the second', (m) => m.ev === 'state' && m.state === 'idle' && got.some((x) => x.buffering));
    } finally {
        letGo();
        si.close();
        c.destroy();
        server.close();
        await d.close();
    }
    rmrf(WORK);
    console.log('test_early ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
