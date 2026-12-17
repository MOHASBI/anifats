'use strict';
// a link that stalls, cuts and goes away: the fetch goes on from where it was; the log's upload with its fallback
const assert = require('assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const net = require('../get');
const { fetchStream } = require('../fetch');
const { makeMp4, ffmpeg, haveFfmpeg } = require('./standin');

const WORK = path.join(__dirname, 'work', 'net');
const FETCH = path.join(__dirname, '..', 'fetch.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const sums = (dir) => ['audio.m4a', 'index.bin', 'video.h264'].map((f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'));

// files by name, in ranges; bad(name, hit) -> 'stall' | 'cut' | null for the nth request of all
function server(dir, port, o) {
    const socks = [];
    const s = http.createServer((req, res) => {
        const f = path.join(dir, req.url.split('?')[0]);
        if (!fs.existsSync(f)) { res.statusCode = 404; return res.end('no'); }
        o.hits++;
        const size = fs.statSync(f).size, m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
        const a = m ? Number(m[1]) : 0, b = m && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
        const body = fs.readFileSync(f).slice(a, b + 1), bad = o.bad(path.basename(f), o.hits);
        const h = { 'Content-Length': body.length };
        if (m) h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + size;
        res.writeHead(m ? 206 : 200, h);
        if (!bad) return res.end(body);
        res.write(body.slice(0, body.length >> 1));
        if (bad === 'cut') setTimeout(() => req.socket.destroy(), 50);
        return undefined;                       // a stall: no more bytes, the connection left open
    });
    s.on('connection', (c) => socks.push(c));
    return new Promise((r) => s.listen(port, '127.0.0.1', () => r({ port: s.address().port, down: () => new Promise((q) => { s.close(q); socks.forEach((c) => c.destroy()); }) })));
}

async function links() {
    const fix = path.join(WORK, 'fix');
    mkdirp(path.join(fix, 'hls'));
    makeMp4(path.join(fix, 'ep.mp4'), 60);
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '60', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '20',
        '-c:a', 'aac', '-ac', '2', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8'], path.join(fix, 'hls'));
    await Promise.all(['ep.mp4', 'hls/index.m3u8'].map(async (name, k) => {
        const o = { hits: 0, bad: () => null };
        let s = await server(fix, 0, o);
        const run = async (what, onEvent, opts) => {
            const dir = path.join(WORK, 'out' + k);
            rmrf(dir); mkdirp(dir);
            const ev = [];
            let err = null;
            o.hits = 0;
            try {
                await fetchStream(Object.assign({ url: 'http://127.0.0.1:' + s.port + '/' + name, dir: dir, maxHeight: 1080, title: 't', lease: '/none', chunk: 65536, stallMs: 400 }, opts), (e) => { ev.push(e); if (onEvent) onEvent(e); });
            } catch (e) { err = e; }
            return { ev: ev, err: err, dir: dir, sums: err ? null : sums(dir) };
        };
        const clean = await run('clean');
        assert.ifError(clean.err);
        // every 4th answer stalls, every 5th is cut: the same files, byte for byte
        o.bad = (f, n) => (/m3u8/.test(f) || n < 3 ? null : n % 4 === 0 ? 'stall' : n % 5 === 0 ? 'cut' : null);
        const rough = await run('rough');
        assert.ifError(rough.err);
        assert.deepStrictEqual(rough.sums, clean.sums, name + ': not the same files after the cuts');
        assert.ok(rough.ev.some((e) => e.ev === 'net' && e.cuts > 0), 'the cuts are said');
        // the server gone for 5 s once 6 s of the picture are in: waited for, then the same files
        o.bad = () => null;
        let gone = null;
        const away = await run('away', (e) => {
            if (gone || e.ev !== 'video' || e.ms < 6000) return;
            gone = s.down().then(() => sleep(8000)).then(() => server(fix, s.port, o)).then((x) => { s = x; });
        });
        assert.ifError(away.err);
        assert.deepStrictEqual(away.sums, clean.sums, name + ': not the same files after the link was away');
        assert.strictEqual(away.ev.filter((e) => e.ev === 'net' && e.down).length, 1, JSON.stringify(away.ev.filter((e) => e.ev === 'net')));
        assert.ok(away.ev.some((e) => e.ev === 'net' && e.up));
        // gone for good: the fetch gives up, all the sound it has left as a last head
        gone = null;
        const lost = await run('lost', (e) => { if (!gone && e.ev === 'video' && e.ms >= 6000) gone = s.down(); }, { giveUpMs: 500 });
        assert.ok(lost.err, 'it gives up');
        const head = lost.ev.filter((e) => e.ev === 'audio_head').pop(), pic = lost.ev.filter((e) => e.ev === 'video').pop();
        assert.ok(head && pic.ms - head.ms < 4000 && fs.existsSync(path.join(lost.dir, head.file)), JSON.stringify([head, pic]));
        console.log('  ' + name + ': cuts, stalls and 8 s away give the same files');
    }));
}

// the helper's upload: paste.rs's way twice, then dpaste.com's
async function pastes() {
    let fail = 2, forms = [];
    const s = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8'), at = 'http://' + req.headers.host;
            if (req.url === '/api/v2/') { forms.push(new (require('url').URLSearchParams)(body)); res.statusCode = 201; return res.end(at + '/ABC\n'); }
            if (fail-- > 0) { res.statusCode = 400; return res.end('<!DOCTYPE html><html>' + 'x'.repeat(9000)); }
            res.statusCode = 201;
            return res.end(at + '/p1');
        });
    });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const at = 'http://127.0.0.1:' + s.address().port;
    const child = cp.spawn(process.execPath, [FETCH, 'serve'], { stdio: ['pipe', 'pipe', 'inherit'] });
    child.stdout.setEncoding('utf8');
    const ask = (q) => new Promise((r) => { child.stdout.once('data', (d) => r(JSON.parse(d))); child.stdin.write(JSON.stringify(Object.assign({ n: 1, lease: '/none', op: 'paste', site: at }, q)) + '\n'); });
    try {
        const big = 'AniFats log\n' + 'a line & more = 100%\n'.repeat(20000);
        let a = await ask({ text: big, fallback: at });
        assert.strictEqual(a.url, at + '/ABC.txt', JSON.stringify(a));
        assert.strictEqual(a.keeps, '1 day');
        assert.ok(/HTTP 400$/.test(a.failed), 'a short reason: ' + a.failed);
        const t = forms[0].get('content');
        assert.ok(t.length <= 240000 && t.indexOf('AniFats log\na line & more = 100%\n') === 0 && /100%\n$/.test(t), 'whole lines, the newest: ' + t.length);
        assert.strictEqual(forms[0].get('expiry_days'), '1');
        fail = 1;                                  // once is made good by the second try
        a = await ask({ text: 'x', fallback: at });
        assert.strictEqual(a.url, at + '/p1');
        assert.strictEqual(a.keeps, undefined);
        fail = 9;                                  // a site of the owner's own: no fallback
        a = await ask({ text: 'x' });
        assert.ok(/^127\.0\.0\.1:\d+: HTTP 400$/.test(a.error), a.error);
    } finally { child.kill(); s.close(); }
}

async function main() {
    rmrf(WORK); mkdirp(WORK);
    assert.strictEqual(net.passing(new Error('HTTP 404')), false);
    assert.strictEqual(net.passing(new Error('HTTP 503')), true);
    assert.strictEqual(net.passing(new Error('no internet (the name could not be looked up)')), true);
    const jobs = [pastes()];
    if (haveFfmpeg()) jobs.push(links()); else console.log('  the links: skipped, no ffmpeg');
    await Promise.all(jobs);
    rmrf(WORK);
    console.log('test_net ok on Node ' + process.version);
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
