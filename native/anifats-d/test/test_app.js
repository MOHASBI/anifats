'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.ANIFATS_SILENT = '1';
delete process.env.ANIFATS_STREAM;
delete process.env.ANIFATS_SITE;
const { Daemon } = require('../afd');
const { StandIn, ffmpeg, haveFfmpeg } = require('./standin');

const ROOT = path.join(__dirname, '..', '..', '..');
const STAGE = path.join(ROOT, 'dist', 'anifats');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'anifats-app-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}

async function main() {
    assert.ok(fs.existsSync(path.join(STAGE, 'source', 'javascript', 'app.js')), 'build the app first: python3 kit/tools/build.py anifats');
    const ff = haveFfmpeg();
    if (ff) ffmpeg(['-f', 'lavfi', '-i', 'color=c=0x8a5cff:s=46x68', '-frames:v', '1', 'poster.jpg'], WORK);
    // twelve shows (the grid's first page and more), one with a long name and 30 episodes
    const names = ['Overgeared', 'One Piece', 'Black Clover', 'Naruto Shippuden', 'Attack on Titan', 'Jujutsu Kaisen: The Culling Game Part 1',
        'That Time I Got Reincarnated as a Slime Season 4', 'Mushoku Tensei: Jobless Reincarnation Season 3', 'Dandadan', 'Frieren', 'Kaiju No. 8', 'Spy x Family'];
    const shows = {};
    names.forEach((n, i) => {
        const slug = n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
        const eps = [];
        for (let k = 1; k <= (i === 0 ? 30 : 3); k++) eps.push({ n: k, id: slug + '-episode-' + k + '-english-subbed', title: k === 2 ? 'The Blacksmith&#8217;s Hammer' : 'Episode ' + k });
        shows[slug] = { title: n, episodes: eps };
    });
    const si = await new StandIn({ shows: shows, episodes: {}, files: {}, poster: ff ? path.join(WORK, 'poster.jpg') : null }).start();
    const sock = path.join(WORK, 'ctl.sock');
    fs.mkdirSync(path.join(WORK, 'log'));
    const d = new Daemon({
        site: si.site, stream: '', work: path.join(WORK, 'work'), logDir: path.join(WORK, 'log'), stateDir: path.join(WORK, 'state'),
        loopback: true, quiet: true, noSetuid: true
    });
    d.cfg.pasteSite = si.site.replace(/\/*$/, '/') + 'paste';
    await new Promise((r) => d.listen(sock, r));
    const plays = [], play = d.play.bind(d);
    d.play = (m) => { plays.push(m); return play(m); };      // what the app asks to be played

    // the app, on the kit's stand-in head unit; every frame's texts and targets are kept
    process.env.ANIFATS_SOCKET = sock;
    const quiet = { info() {}, warn() {}, error(a, b) { console.error('app:', a, b || ''); }, debug() {} };
    const say = console.log;
    console.log = () => {};                       // the stand-in prints each ui call
    process.env.ANIFATS_VIDEO = path.join(WORK, 'video');
    const { headUnit } = require(path.join(ROOT, 'kit', 'tools', 'hu-stub.js'));
    const shotDir = process.env.ANIFATS_SHOTS;
    let shot = null;
    const hu = headUnit(STAGE, { dataDir: path.join(WORK, 'data'), image: (n, im) => { shot = im; }, fresh: true, log: quiet });
    const snap = async (name) => {
        if (!shotDir) return;
        await sleep(400);                          // the posters fade in
        await frame();
        if (shot && typeof shot.png === 'function') fs.writeFileSync(path.join(shotDir, name + '.png'), shot.png());
    };
    fs.mkdirSync(path.join(WORK, 'data'));
    let texts = [], cv = null, onScreen = false, box = null;
    const canvas = hu.ctx.canvas;
    hu.ctx.canvas = (w, h) => {
        cv = canvas(w, h);
        cv.own = true;                            // as where mgu-render shows the page: its targets are live
        cv.place = onScreen ? { x: 0, y: 0, w: 1920, h: 720, scale: 1.2, ox: 0, oy: 0, full: true } : null;
        cv.extra = onScreen ? 80 : 0;
        cv.video = (id, x, y, w, h) => { box = [x, y, w, h]; return cv; };
        if (!cv.text.spy) {
            const text = cv.text;
            cv.text = function (s) { texts.push(String(s)); return text.apply(this, arguments); };
            cv.text.spy = true;
        }
        return cv;
    };
    hu.start();
    const frame = async () => { texts = []; await hu.loopFn(); return texts; };
    const shows_ = async (what, test, ms) => {
        for (const end = Date.now() + (ms || 8000); Date.now() < end; await sleep(30)) {
            const t = await frame();
            if (test(t)) return t;
        }
        throw new Error('the page never showed ' + what + ': ' + texts.join(' | '));
    };
    const has = (s) => (t) => t.indexOf(s) >= 0;
    const tap = async (key) => {
        await frame();
        const t = cv.targets.filter((x) => x.key === key)[0];
        assert.ok(t, 'no target ' + key + ' among ' + cv.targets.map((x) => x.key).join(' '));
        t.run();
    };
    const played = async (n) => { for (const end = Date.now() + 5000; Date.now() < end && plays.length < n;) await sleep(20); return plays[n - 1]; };

    try {
        // ---- New: the poster grid, the first page; scrolled to its end, the next page joins it
        let t = await shows_('the grid', (x) => has('New episodes')(x) && has('Overgeared')(x));
        assert.ok(has('Black')(t) || has('Black Clover')(t), t.join(' | '));
        const tiles = () => cv.targets.filter((x) => /^tile:/.test(x.key)).map((x) => x.key.slice(5));
        assert.ok(tiles().length >= 8 && tiles()[0] === 'overgeared', tiles().join(' '));
        assert.ok(t.some((s) => /^Jujutsu Kaisen: The/.test(s)), 'a long name in two lines: ' + t.join(' | '));
        await snap('home');
        for (let i = 0; i < 20 && hu.ctx.scroll; i++) hu.ctx.scroll(200);
        for (const end = Date.now() + 3000; Date.now() < end && !si.hits.some((h) => h === '/anime/page/2/');) { await frame(); await sleep(30); }
        assert.ok(si.hits.indexOf('/anime/page/2/') >= 0, 'the next page is asked for at the end: ' + si.hits.join(' '));

        // ---- a show: its episodes, oldest first; Play E1 / Latest; the sound track toggle
        await tap('rail:update');
        await frame();
        await tap('tile:overgeared');
        t = await shows_('the show', (x) => has('Play E1')(x) && has('Latest: E30')(x));
        assert.ok(has('Overgeared')(t) && has('The Blacksmith\'s Hammer')(t) && has('Completed   -   Action, Comedy   -   30 episodes')(t), t.join(' | '));
        assert.ok(has('in Japanese with subtitles')(t));
        assert.strictEqual(plays.length, 0, 'a show itself is not played');
        await snap('show');
        await tap('audio:sub');
        t = await frame();
        assert.ok(has('in English dub')(t), 'the toggle: ' + t.join(' | '));
        await tap('ep:overgeared-episode-2-english-subbed');
        t = await shows_('the player', (x) => x.some((s) => /Overgeared E2: The Blacksmith's Hammer/.test(s)));
        assert.deepStrictEqual(await played(1), { cmd: 'play', episode: 'overgeared-episode-2-english-subbed', audio: 'dub', title: 'Overgeared E2: The Blacksmith\'s Hammer', rect: '1920x1080' });
        // the stand-in has no player for it: the reason is on the page, with the other track to try
        t = await shows_('the refusal', (x) => has('Try the sub')(x));
        assert.ok(t.some((s) => /no player|no video|HTTP 404|not one AniFats can read/i.test(s)), t.join(' | '));
        await snap('player-error');
        await tap('play:other');
        assert.strictEqual((await played(2)).audio, 'sub');
        // Back: the show again, then the grid it was opened from
        assert.strictEqual(hu.display.onBack(false), true);
        t = await shows_('the show again', has('Latest: E30'));
        assert.strictEqual(hu.display.onBack(false), true);
        t = await shows_('the grid again', (x) => has('New episodes')(x));
        await tap('tile:overgeared');
        await shows_('the show', has('Play E1'));
        // Go to episode: the number typed, its name shown; one that is not there says the range
        await tap('show:goto');
        await shows_('the number pad', has('Go to episode'));
        for (const k of ['4', '0']) await tap('pick:' + k);
        await shows_('no episode 40', has('No episode 40. Episodes 1 to 30'));
        await tap('pick:del');
        await tap('pick:del');
        await tap('pick:2');
        t = await shows_('episode 2', has('The Blacksmith\'s Hammer   December 1, 2026'));
        await tap('pick:7');
        await shows_('episode 27', has('Play E27'));
        await tap('pick:show');
        await shows_('the list again', (x) => has('Play E1')(x) && !has('Show in list')(x));
        const e27 = () => cv.targets.filter((x) => x.key === 'ep:overgeared-episode-27-english-subbed')[0];
        await shows_('episode 27 in view, the list glided there', () => { const q = e27(); return q && q.y >= 84 && q.y + q.h <= 520; });
        await snap('goto-list');
        await tap('show:goto');
        for (const k of ['1', '2']) await tap('pick:' + k);
        await snap('goto');
        await tap('pick:play');
        assert.strictEqual((await played(3)).episode, 'overgeared-episode-12-english-subbed');
        await tap('pl:back');
        await shows_('the show after the player', has('Play E1'));
        await tap('play:latest');
        assert.strictEqual((await played(4)).episode, 'overgeared-episode-30-english-subbed');
        await tap('pl:back');
        await shows_('the show after the player', has('Play E1'));

        // the bar under the page (-10 s, Play, +10 s) is gone on every page where the kit runs the screen
        assert.deepStrictEqual(Array.from(hu.ctx.display.ownHidden).sort(), ['BTN_PLAY', 'BTN_PP', 'BTN_RW']);
        // Full screen: the picture as wide as the 1920 x 720 screen, its top and bottom cut; kept for the next time
        await tap('play:latest');
        await played(5);
        await shows_('the refusal again', has('Try the sub'));
        fs.writeFileSync(process.env.ANIFATS_VIDEO, 'x');
        hu.ctx.display.gpu = { ready: true, native: true, touch: true, screen: { w: 1920, h: 720 }, video() {}, dropVideo() {}, show() {}, claim() {}, frame() {}, place() {} };
        onScreen = true;
        assert.deepStrictEqual([hu.ctx.display.ownable(), hu.ctx.display.buttons().length, hu.ctx.display.barH()], [true, 0, 0], 'no bar under the page');
        d.broadcast({ ev: 'state', state: 'playing', pct: 50 });
        await shows_('the player over the picture', has('Full screen'));
        assert.deepStrictEqual(box, [320, 0, 1280, 720]);
        await tap('pl:full');
        await shows_('full screen', has('Fit picture'));
        assert.deepStrictEqual(box, [0, -180, 1920, 1080]);
        assert.strictEqual(hu.ctx.settings.get('fullScreen'), true);
        d.broadcast({ ev: 'net', down: 'no internet' });
        d.broadcast({ ev: 'state', state: 'playing', pct: 50, buffering: true });
        await shows_('the lost connection', has('No connection, waiting for it to come back...'));
        await tap('pl:full');
        await shows_('the whole picture again', has('Full screen'));
        onScreen = false;
        hu.ctx.display.gpu = null;
        await tap('pl:back');
        await shows_('the show after the player', has('Play E1'));

        // ---- Genres, and one genre's shows
        await tap('rail:genres');
        t = await shows_('the genres', (x) => has('Slice of Life')(x) && has('Action')(x));
        await snap('genres');
        await tap('genre:action');
        t = await shows_('a genre', (x) => has('Action')(x) && has('Genre')(x) && has('Overgeared')(x));
        assert.strictEqual(hu.display.onBack(false), true);
        await shows_('the genres again', has('Slice of Life'));

        // ---- Search with the keys
        await tap('rail:search');
        await shows_('the keys', has('Search for a show'));
        for (const ch of 'FRIE') await tap('key:' + ch);
        await tap('key:del');
        await tap('key:E');
        t = await frame();
        assert.ok(has('frie')(t), t.join(' | '));
        await snap('search');
        await tap('key:go');
        t = await shows_('the results', (x) => has('"frie"')(x) && has('Frieren')(x));
        assert.deepStrictEqual(tiles(), ['frieren']);
        await snap('results');
        assert.strictEqual(hu.display.onBack(false), true);
        t = await shows_('the keys again', has('Last search'));
        await tap('search:last');
        await shows_('the results again', has('Frieren'));
        // the service's log, from the rail: the plays above are in it, newest first
        await tap('rail:log');
        await shows_('the log', (x) => x.some((s) => s.indexOf('app: play') >= 0));
        await snap('log');
        // Export: the log to the paste site, its link as a QR code; Delete takes it off
        await tap('log:export');
        t = await shows_('the QR code', has('Scan with your phone'));
        const link = t.filter((x) => x.indexOf('/paste/p') >= 0)[0];
        assert.ok(link && Object.keys(si.pastes).length === 1, t.join(' | '));
        const text = si.pastes[link.split('/').pop()];
        assert.ok(/^AniFats log, anifats-d /.test(text) && /app: play/.test(text), text.slice(0, 300));
        await snap('export');
        await tap('export:delete');
        await shows_('the paste deleted', has('The uploaded log was deleted.'));
        assert.strictEqual(Object.keys(si.pastes).length, 0);
        await tap('export:close');
        await tap('log:refresh');
        assert.strictEqual(hu.display.onBack(false), true);
        await shows_('back from the log', has('New'));
        // Refresh: one tap arms it, the second restarts the service; the grid comes back from scratch
        await tap('rail:refresh');
        await shows_('the refresh armed', has('Sure?'));
        await tap('rail:refresh');
        await shows_('the restart', has('Restarting AniFats...'));
        await snap('restarting');
        await shows_('the grid after the restart', (x) => has('New episodes')(x) && has('Overgeared')(x), 15000);
        assert.ok(/app: restart/.test(fs.readFileSync(path.join(WORK, 'log', 'anifats-d.log'), 'utf8')), 'the restart is in the log');
    } finally {
        console.log = say;
        si.close();
        await d.close();
        if (!process.env.KEEP) rmrf(WORK);
    }
    console.log('test_app ok on Node ' + process.version);
    process.exit(0);                               // the app's timers would keep the process
}

main().catch((e) => { console.error(e); process.exit(1); });
