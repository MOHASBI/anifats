'use strict';
// node test/test_daemon.js: the daemon over its control socket, as the app drives it. The internet
// helper is the real one (a child process); the anime site, its player and the file server are the
// stand-in (test/standin.js); viddec is a stand-in that writes down what it is told. Nothing is played
// aloud. The playback part needs ffmpeg (the fixture episode).
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
process.env.ANIFATS_SILENT = '1';
delete process.env.ANIFATS_STREAM;
delete process.env.ANIFATS_SITE;
const { Daemon, mediaUrlOk, loadConfig, VERSION } = require('../afd');
const { StandIn, makeMp4, ffmpeg, haveFfmpeg } = require('./standin');

const WORK = path.join(__dirname, 'work', 'daemon');
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- pure parts
assert.strictEqual(mediaUrlOk('https://cdn.example/a/video.mp4?exp=1&sig=x'), true);
assert.strictEqual(mediaUrlOk('http://cdn.example/a.mp4'), false);
assert.strictEqual(mediaUrlOk('http://127.0.0.1:8080/a.mp4'), false);
assert.strictEqual(mediaUrlOk('http://127.0.0.1:8080/a.mp4', true), true);
assert.strictEqual(mediaUrlOk('https://cdn.example/a.mp4\n'), false);
assert.strictEqual(mediaUrlOk('file:///tmp/a.mp4'), false);
assert.strictEqual(VERSION, JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'component.json'), 'utf8')).version, 'VERSION is component.json\'s');

async function main() {
    rmrf(WORK); mkdirp(WORK);
    // settings: the first file that exists, the shipped one after the owner's
    const own = path.join(WORK, 'config.json'), shipped = path.join(__dirname, '..', 'config.json');
    assert.deepStrictEqual(loadConfig({ configFiles: [own, shipped] }), { site: 'https://4anime.com.ro', audio: 'sub', maxHeight: 1080, stream: '' }, 'the shipped config.json');
    fs.writeFileSync(own, JSON.stringify({ site: 'https://mirror.example/', audio: 'dub', maxHeight: 360, stream: ' https://h.example/x.mp4 ' }));
    assert.deepStrictEqual(loadConfig({ configFiles: [own, shipped] }), { site: 'https://mirror.example', audio: 'dub', maxHeight: 360, stream: 'https://h.example/x.mp4' });
    fs.writeFileSync(own, JSON.stringify({ site: 'http://plain.example', audio: 'klingon', maxHeight: 99999 }));
    assert.deepStrictEqual(loadConfig({ configFiles: [own, shipped] }), { site: 'https://4anime.com.ro', audio: 'sub', maxHeight: 1080, stream: '' }, 'bad values fall back');

    const ff = haveFfmpeg();
    const fix = path.join(WORK, 'fix');
    mkdirp(fix);
    if (ff) {
        makeMp4(path.join(fix, 'ep1.mp4'), 6, { size: '640x360', rate: 25, gop: 25 });
        ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=46x68', '-frames:v', '1', 'poster.jpg'], fix);
    }
    fs.writeFileSync(path.join(fix, 'page.mp4'), '<html><body>a player page</body></html>');
    const eps = [{ n: 1, id: 'demo-episode-1-english-subbed', title: 'Episode 1' }, { n: 2, id: 'demo-episode-2-english-subbed', title: 'Episode 2' }];
    const si = await new StandIn({
        shows: { demo: { title: 'Demo Show', episodes: eps } },
        episodes: {
            'demo-episode-1-english-subbed': { player: 5, n: 1, seconds: 6, skip: [1, 2], subs: { dub: 'WEBVTT\n\n00:02.000 --> 00:03.000\nnot this one\n' }, sub: [{ type: 'blogger', file: 'ep1.mp4' }], dub: [{ type: 'blogger', file: 'ep1.mp4' }] },
            'demo-episode-2-english-subbed': { player: 5, n: 2, seconds: 6, sub: [{ type: 'blogger', file: 'page.mp4' }] }
        },
        files: { 'ep1.mp4': path.join(fix, 'ep1.mp4'), 'page.mp4': path.join(fix, 'page.mp4') },
        poster: ff ? path.join(fix, 'poster.jpg') : null,
        cap: 65536
    }).start();

    // viddec's stand-in: says ready, writes each stdin line to a file
    const fake = path.join(WORK, 'viddec');
    const told = path.join(WORK, 'viddec.told');
    fs.writeFileSync(fake, '#!/usr/bin/env node\nconst fs = require("fs");\nfs.appendFileSync(' + JSON.stringify(told) + ', "args " + process.argv.slice(2).join(" ") + "\\n");\n' +
        'console.log(JSON.stringify({ev: "ready", w: 640, h: 360, fps: 25}));\nprocess.stdin.setEncoding("utf8");\nprocess.stdin.on("data", (d) => fs.appendFileSync(' + JSON.stringify(told) + ', d));\nprocess.stdin.on("end", () => process.exit(0));\n');
    fs.chmodSync(fake, 0o755);

    const sock = path.join(WORK, 'ctl.sock');
    mkdirp(path.join(WORK, 'log'));
    const d = new Daemon({ site: si.site, stream: '', chunk: 65536, work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'), viddec: fake, loopback: true, quiet: true, noSetuid: true });
    const got = [];
    await new Promise((r) => d.listen(sock, r));
    assert.strictEqual(fs.statSync(sock).mode & 0o777, 0o600, 'ctl.sock is closed to other users from the start');
    const c = net.createConnection(sock);
    c.setEncoding('utf8');
    let buf = '';
    c.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
    });
    await new Promise((r) => c.on('connect', r));
    const send = (o) => c.write(JSON.stringify(o) + '\n');
    const until = async (what, test, ms) => {
        for (const end = Date.now() + (ms || 5000); Date.now() < end;) {
            const hit = got.filter(test)[0];
            if (hit) return hit;
            await sleep(20);
        }
        throw new Error('no ' + what + ' in: ' + got.map((m) => m.ev + (m.state ? ':' + m.state : '') + (m.msg ? ':' + m.msg : '')).join(' | '));
    };
    const logText = () => fs.readFileSync(path.join(WORK, 'log', 'anifats-d.log'), 'utf8');
    try {
        send({ cmd: 'hello' });
        const hello = await until('hello', (m) => m.ev === 'hello');
        assert.deepStrictEqual([hello.service, hello.internet, hello.rect, hello.audio, hello.shm], [VERSION, true, '1920x1080', 'sub', '/dev/shm/mgu-video-vidfats']);
        assert.deepStrictEqual(hello.caps, ['anime', 'mp4', 'hls', 'h264', 'aac', 'subdub', 'early'], 'hello names only what the service does');

        // ---- the catalog, through the helper
        got.length = 0;
        send({ cmd: 'list', order: 'popular', page: 1 });
        let l = await until('the list', (m) => m.ev === 'list');
        assert.deepStrictEqual([l.which, l.order, l.page, l.more, l.items.map((x) => x.id)], ['list', 'popular', 1, true, ['demo']]);
        got.length = 0;
        send({ cmd: 'list', order: 'nonsense', page: 2 });
        l = await until('page 2', (m) => m.ev === 'list');
        assert.deepStrictEqual([l.page, l.more], [2, false]);
        got.length = 0;
        send({ cmd: 'genres' });
        const g = await until('genres', (m) => m.ev === 'genres');
        assert.deepStrictEqual(g.items.map((x) => x.id), ['action', 'comedy', 'slice-of-life']);
        got.length = 0;
        send({ cmd: 'genre', id: 'action', page: 1 });
        l = await until('a genre', (m) => m.ev === 'list');
        assert.deepStrictEqual([l.which, l.genre, l.items.length], ['genre', 'action', 1]);
        got.length = 0;
        send({ cmd: 'genre', id: '../etc' });
        await until('a bad genre refused', (m) => m.ev === 'error' && /bad genre id/.test(m.msg));
        got.length = 0;
        send({ cmd: 'search', q: 'demo' });
        l = await until('the results', (m) => m.ev === 'list');
        assert.deepStrictEqual([l.which, l.q, l.items.map((x) => x.title)], ['search', 'demo', ['Demo Show']]);
        got.length = 0;
        send({ cmd: 'search', q: 'x' });
        await until('a short search refused', (m) => m.ev === 'error' && /2 to 80/.test(m.msg));
        got.length = 0;
        send({ cmd: 'series', id: 'demo' });
        const show = await until('the show', (m) => m.ev === 'series');
        assert.deepStrictEqual([show.id, show.title, show.episodes.map((e) => e.n)], ['demo', 'Demo Show', [1, 2]]);
        got.length = 0;
        send({ cmd: 'series', id: 'nope' });
        await until('a missing show', (m) => m.ev === 'error' && /The show could not be loaded: HTTP 404/.test(m.msg));
        if (ff) {
            got.length = 0;
            send({ cmd: 'thumb', id: 'demo', poster: si.at + 'img/poster.jpg' });
            const t = await until('the poster', (m) => m.ev === 'thumb');
            assert.deepStrictEqual([t.id, t.w, t.h, Buffer.from(t.rgba, 'base64').length], ['demo', 160, 240, 160 * 240 * 4]);
        }
        got.length = 0;
        send({ cmd: 'thumb', id: 'x', poster: 'file:///etc/passwd' });
        await sleep(200);
        assert.ok(!got.some((m) => m.ev === 'thumb'), 'only web posters');

        // ---- an episode whose file is a web page: the reason reaches the app
        got.length = 0;
        send({ cmd: 'play', episode: 'demo-episode-2-english-subbed', title: 'Demo E2' });
        const refused = await until('the refusal', (m) => m.ev === 'state' && m.state === 'error', 10000);
        assert.ok(/not an MP4 file/.test(refused.msg), refused.msg);
        got.length = 0;
        send({ cmd: 'play', episode: 'Bad Id' });
        await until('a bad episode id refused', (m) => m.ev === 'error' && /play needs an episode/.test(m.msg));

        if (ff) {
            got.length = 0;
            send({ cmd: 'play', episode: 'demo-episode-1-english-subbed', audio: 'dub', title: 'Demo Show E1', rect: '1280x720' });
            await until('preparing', (m) => m.ev === 'state' && m.state === 'preparing');
            const named = await until('the sound track named', (m) => m.ev === 'state' && m.audio === 'dub');
            assert.deepStrictEqual(named.skip, [1, 2], 'the opening, as the player knows it');
            // the dub's subtitles: the forced ones (the signs), sent to the app with the episode's id
            const subs = await until('the subtitles', (m) => m.ev === 'subs', 10000);
            assert.deepStrictEqual(subs, { ev: 'subs', id: 'demo-episode-1-english-subbed', label: 'English (Forced)', cues: [[500, 1500, 'A SIGN ON THE WALL']] });
            await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
            await until('ready', (m) => m.ev === 'ready' && m.w === 640);
            const play = path.join(WORK, 'work', 'play');
            await until('the fetch done', (m) => (m.ev === 'progress' && m.pct === 100) || (m.ev === 'state' && m.pct === 100), 10000);
            assert.deepStrictEqual(fs.readdirSync(play).sort(), ['audio.m4a', 'index.bin', 'video.h264']);
            assert.strictEqual(fs.readFileSync(path.join(play, 'index.bin')).readUInt32LE(16), 150, '6 s at 25 fps');
            const time = await until('time', (m) => m.ev === 'time' && m.elapsed > 0 && m.total === 6000);
            assert.ok(time.elapsed < 6000);
            send({ cmd: 'status' });
            got.length = 0;
            send({ cmd: 'status' });
            await until('the status names the track', (m) => m.ev === 'state' && m.state === 'playing' && m.audio === 'dub' && m.id === 'demo-episode-1-english-subbed');
            await until('the status sends the subtitles again (an app that came back)', (m) => m.ev === 'subs' && m.cues.length === 1);
            assert.ok(/subtitles English \(Forced\), 1 line/.test(fs.readFileSync(path.join(WORK, 'log', 'anifats-d.log'), 'utf8')));
            send({ cmd: 'pause' });
            await until('paused', (m) => m.ev === 'state' && m.state === 'paused');
            send({ cmd: 'seek', ms: 999999 });
            await until('the seek, held inside the episode', (m) => m.ev === 'time' && m.elapsed === 5000);
            send({ cmd: 'resume' });
            await until('playing again', (m) => m.ev === 'state' && m.state === 'playing' && got.indexOf(m) > got.findIndex((x) => x.state === 'paused'));
            await sleep(450);
            send({ cmd: 'stop' });
            await until('idle', (m) => m.ev === 'state' && m.state === 'idle');
            await sleep(200);
            assert.ok(!fs.existsSync(play), 'the episode\'s files are removed at stop');
            const lines = fs.readFileSync(told, 'utf8').split('\n');
            assert.strictEqual(lines[0], 'args --dir ' + play + ' --rect 1280x720');
            assert.ok(lines.some((l2) => /^clock \d+ \d+$/.test(l2)), 'viddec is given the clock');
            assert.ok(lines.indexOf('pause') > 0 && lines.indexOf('seek 5000') > lines.indexOf('pause') && lines.indexOf('resume') > lines.indexOf('seek 5000'), lines.join(' / '));
            assert.ok(lines.slice(lines.indexOf('resume')).some((l2) => /^clock 5\d\d\d \d+$/.test(l2)), 'the clock goes on from the seek');
            assert.ok(/play demo-episode-1-english-subbed \(dub\): the anime player has dub: blogger 720p/.test(logText()), 'the log names the episode and track');

            // the app goes away mid-episode: playback stops
            got.length = 0;
            send({ cmd: 'play', episode: 'demo-episode-1-english-subbed', title: 'Demo Show E1' });
            await until('playing', (m) => m.ev === 'state' && m.state === 'playing', 20000);
            assert.ok(/play demo-episode-1-english-subbed \(sub\)/.test(logText()), 'the configured track when none is asked for');
            c.destroy();
            for (const end = Date.now() + 3000; Date.now() < end && d.state !== 'idle';) await sleep(20);
            assert.strictEqual(d.state, 'idle', 'stopped when the last client left');
            assert.ok(!fs.existsSync(play));
        } else console.log('  playback part skipped: no ffmpeg');
        const log = logText();
        assert.ok(!/127\.0\.0\.1:\d+\//.test(log), 'no address is written to the log');
        assert.ok(!/sig=/.test(log), 'no signature is written to the log');
    } finally {
        c.destroy();
        si.close();
        await d.close();
    }
    rmrf(WORK);
    console.log('test_daemon ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
