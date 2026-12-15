'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const anime = require('../anime');
const net = require('../get');
const { fetchStream } = require('../fetch');
const { StandIn, makeMp4, haveFfmpeg } = require('./standin');

const WORK = path.join(__dirname, 'work', 'anime');
const VTT = 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\n<b>Unforgivable&#8230;</b>\n\n00:03.000 --> 00:04.000 line:90%\n<i>Two</i>\nlines\n';
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }

// ---- pure parts
// subtitles: WebVTT and SRT times, cue ids, settings, tags, entities, what the fonts cannot draw; NOTE,
// STYLE and broken cues left out; in start order
assert.deepStrictEqual(anime.parseVtt('\ufeffWEBVTT\r\n\r\nNOTE a note\r\n\r\nSTYLE\r\n::cue { color: red }\r\n\r\n' +
    '7\r\n00:01:02.345 --> 00:01:04.000 align:start position:10%\r\n<i>Ça</i> &amp; <c.yellow>va</c>\r\n\r\n' +
    '00:00:01,500 --> 00:00:02,000\r\n\u266a La la \u266a\r\n\r\n00:05.000 --> 00:04.000\r\nbackwards\r\n\r\n1:00:00.000 --> 1:00:01.5\r\n\u65e5\u672c Hi \u2014 there\u2026\r\nsecond line\r\n'),
[[1500, 2000, '# La la #'], [62345, 64000, 'Ça & va'], [3600000, 3601500, 'Hi \u2014 there\u2026\nsecond line']]);
assert.deepStrictEqual(anime.parseVtt('<html>not subtitles</html>'), []);
// which subtitles go with a track: sub the full English, dub the forced (signs) only
const list = [{ label: 'English (Forced)', url: 'https://s/2.vtt' }, { label: 'English (CC)', url: 'https://s/3.vtt' }, { label: 'English', url: 'https://s/1.vtt', default: true }];
assert.deepStrictEqual(anime.pickSubs(list, 'sub'), { label: 'English', url: 'https://s/1.vtt' });
assert.deepStrictEqual(anime.pickSubs(list, 'dub'), { label: 'English (Forced)', url: 'https://s/2.vtt' });
assert.strictEqual(anime.pickSubs([{ label: 'English', url: 'https://s/1.vtt' }], 'dub'), null, 'a dub with no forced subtitles has none');
assert.strictEqual(anime.pickSubs([{ label: 'English', url: 'http://elsewhere/1.vtt' }, { label: 'English', url: 'javascript:x' }], 'sub'), null, 'https only');
assert.strictEqual(anime.pickSubs(undefined, 'sub'), null);
assert.strictEqual(anime.decode('Tom &amp; Jerry &#8211; &#8220;Hi&#8221; &#039;x&#039; &#x41; &hellip;'), 'Tom & Jerry - "Hi" \'x\' A ...');
assert.strictEqual(anime.decode('&bogus; &#0;'), '&bogus; &#0;');
const f = anime.pickFiles({ audios: { dub: { duration: 1420, skip: { intro: [50, 138] }, providers: [
    { type: 'r2', parts: [{ url: 'https://c/r2.mp4' }] },
    { type: 'blogger', parts: [{ url: 'https://b/base', q: { '720p': 'https://b/720', '360p': 'https://b/360' } }] },
    { type: 'drive', parts: [{ url: 'https://d/x' }] },
    { type: 'blogger', parts: [{ url: 'https://b/p1' }, { url: 'https://b/p2' }] }] } } }, 'sub', 1080);
assert.deepStrictEqual([f.audio, f.asked, f.seconds, f.skip], ['dub', 'sub', 1420, [50, 138]], 'no sub: the dub, and it says so');
assert.deepStrictEqual(f.files.map((x) => x.provider + ' ' + x.url), ['blogger https://b/720', 'r2 https://c/r2.mp4', 'drive https://d/x', 'blogger https://b/360'], 'blogger first, a file in parts left out');
assert.deepStrictEqual(anime.pickFiles({ audios: { sub: { providers: [{ type: 'blogger', parts: [{ url: 'https://b/base', q: { '720p': 'https://b/720', '360p': 'https://b/360' } }] }] } } }, 'sub', 480).files.map((x) => x.url), ['https://b/360'], 'below 720p: the 360p file');
assert.throws(() => anime.pickFiles({ audios: {} }, 'sub', 1080), (e) => e.noVideo && /no video yet/.test(e.message));
assert.throws(() => anime.pickFiles({ audios: { sub: { providers: [{ type: 'hls', parts: [{ url: 'x' }] }] } } }, 'sub', 1080), (e) => e.noVideo);
assert.deepStrictEqual(anime.sourceJsonOf('<iframe src="https://play.anihoshi.tv/embed/hv/44/12/dub"></iframe>'),
    { url: 'https://play.anihoshi.tv/embed/hv/44/12/source.json', page: 'https://play.anihoshi.tv/embed/hv/44/12/dub', audio: 'dub' });
assert.deepStrictEqual(anime.sourceJsonOf('{"u":"https:\\/\\/play.anihoshi.tv\\/embed\\/hv\\/9\\/3\\/sub"}').url, 'https://play.anihoshi.tv/embed/hv/9/3/source.json', 'escaped in a script too');
assert.strictEqual(anime.sourceJsonOf('<iframe src="https://elsewhere.example/e/abc"></iframe>'), null);
assert.strictEqual(anime.playerOf('<iframe src="${src}"></iframe><iframe width="1" src="https://x.example/player/?a=1&#038;b=2"></iframe>', 'https://s.example/ep/'), 'https://x.example/player/?a=1&b=2');
assert.strictEqual(anime.playerOf('<iframe src="http://evil.example/x"></iframe>', 'https://s.example/'), null, 'plain http is not followed');

async function main() {
    rmrf(WORK); mkdirp(WORK);
    const ff = haveFfmpeg();
    const fix = path.join(WORK, 'fix');
    mkdirp(fix);
    if (ff) {
        makeMp4(path.join(fix, 'ep1-sub.mp4'), 10);
        makeMp4(path.join(fix, 'ep1-dub.mp4'), 10);
        makeMp4(path.join(fix, 'ep1-mute.mp4'), 10, { noAudio: true });
        require('./standin').ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=46x68', '-frames:v', '1', 'poster.jpg'], fix);
        // megavid's kind of stream: HLS, H.264 + AAC in MPEG-TS
        mkdirp(path.join(fix, 'hls'));
        require('./standin').ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '6',
            '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '20', '-c:a', 'aac', '-b:a', '48k', '-ac', '2', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', 'index.m3u8'], path.join(fix, 'hls'));
    }
    const eps = [{ n: 1, id: 'test-show-episode-1-english-subbed', title: 'Episode 1' }, { n: 2, id: 'test-show-episode-2-english-subbed', title: 'The &#8220;Second&#8221; One' },
        { n: 3, id: 'test-show-episode-3-english-subbed', title: 'Episode 3' }];
    const MV = 'test-show-episode-4-english-subbed', NONE = 'test-show-episode-5-english-subbed', HOSHI2 = 'test-show-episode-6-english-subbed';
    const si = await new StandIn({
        shows: { 'test-show': { title: 'Test Show &amp; Co', episodes: eps }, 'other-show': { title: 'Other Show', episodes: [] } },
        episodes: {
            'test-show-episode-1-english-subbed': { player: 7, n: 1, seconds: 10, skip: [1, 3], subs: { sub: VTT, dub: VTT },
                sub: [{ type: 'blogger', file: 'ep1-sub.mp4' }, { type: 'r2', file: 'ep1-mute.mp4' }], dub: [{ type: 'blogger', file: 'ep1-dub.mp4' }] },
            'test-show-episode-2-english-subbed': { player: 7, n: 2, seconds: 10, sub: [{ type: 'blogger', file: 'missing.mp4' }, { type: 'r2', file: 'ep1-mute.mp4' }] },
            'test-show-episode-3-english-subbed': { player: 7, n: 3, seconds: 10, sub: [{ type: 'blogger', file: 'missing.mp4' }] },
            // the site's first server fails (HTTP 500), then one AniFats cannot read, then megavid
            [MV]: { mal: 63098, n: 4, servers: [{ label: 'Fast', audio: 'sub', kind: 'fast500' }, { label: 'HD-2', audio: 'sub', kind: 'none' },
                { label: 'MEGA', audio: 'sub', kind: 'megavid' }, { label: 'MEGA', audio: 'dub', kind: 'megavid' }], subs: { sub: VTT } },
            [NONE]: { n: 5, servers: [{ label: 'Fast', audio: 'sub', kind: 'fast500' }, { label: 'GOGO', audio: 'sub', kind: 'none' }] },
            // the anime player behind the second button
            [HOSHI2]: { player: 7, n: 6, seconds: 10, servers: [{ label: 'Fast', audio: 'sub', kind: 'fast500' }, { label: 'HD', audio: 'sub', kind: 'hoshi' }],
                sub: [{ type: 'blogger', file: 'ep1-sub.mp4' }] }
        },
        files: { 'ep1-sub.mp4': path.join(fix, 'ep1-sub.mp4'), 'ep1-dub.mp4': path.join(fix, 'ep1-dub.mp4'), 'ep1-mute.mp4': path.join(fix, 'ep1-mute.mp4') },
        poster: path.join(fix, 'poster.jpg'),
        hlsDir: path.join(fix, 'hls'),
        cap: 40000
    }).start();
    const text = (u, h) => net.fetchBody(u, { timeoutMs: 5000, maxBytes: 4 << 20, headers: h || {} }, 1).then((r) => r.body.toString('utf8'));
    const a = new anime.Anime(text, { site: si.site });
    try {
        // ---- the catalog
        let l = await a.list('update', 1);
        assert.deepStrictEqual(l.items.map((x) => [x.id, x.title, x.status, x.kind, x.sub, x.dub]), [['test-show', 'Test Show & Co', 'Ongoing', 'TV', true, false], ['other-show', 'Other Show', 'Ongoing', 'TV', true, false]]);
        assert.ok(l.more && l.page === 1 && l.items[0].poster === si.at + 'img/poster.jpg');
        assert.ok(si.hits.indexOf('/anime/') >= 0);
        l = await a.list('popular', 2);
        assert.ok(!l.more && l.items.length === 1 && si.hits.indexOf('/anime/page/2/') >= 0);
        l = await a.list('nonsense', 0);
        assert.strictEqual(l.page, 1, 'an unknown order is the newest episodes, page 1');
        assert.deepStrictEqual(await a.genres(), [{ id: 'action', title: 'Action' }, { id: 'comedy', title: 'Comedy' }, { id: 'slice-of-life', title: 'Slice of Life' }]);
        assert.strictEqual((await a.genre('action', 1)).items.length, 1);
        assert.ok(si.hits.indexOf('/genres/action/') >= 0);
        await a.genre('action', 3);
        assert.ok(si.hits.indexOf('/genres/action/page/3/') >= 0);
        let bad = null;
        try { await a.genre('../x', 1); } catch (e) { bad = e; }
        assert.ok(bad && /bad genre/.test(bad.message), 'a genre id is a slug');
        const s = await a.search('test');
        assert.deepStrictEqual(s.items.map((x) => x.id), ['test-show']);
        assert.deepStrictEqual((await a.search('nothing at all')).items, []);
        let err = null;
        try { await a.search('x'); } catch (e) { err = e; }
        assert.ok(err && /2 to 80/.test(err.message));
        const show = await a.series('test-show');
        assert.deepStrictEqual([show.title, show.status, show.genres, show.desc, show.poster], ['Test Show & Co', 'Completed', ['Action', 'Comedy'], 'A test show & its "story".', si.at + 'img/poster.jpg']);
        assert.deepStrictEqual(show.episodes.map((e) => [e.n, e.id, e.title]), [[1, eps[0].id, 'Episode 1'], [2, eps[1].id, 'The "Second" One'], [3, eps[2].id, 'Episode 3']], 'oldest first');
        assert.deepStrictEqual((await a.series('other-show')).episodes, []);

        // ---- an episode's video: the player page with the episode as referer, then source.json
        const r = await a.resolve(eps[0].id, 'sub', 1080);
        assert.deepStrictEqual([r.audio, r.seconds, r.skip, r.files.map((x) => x.provider)], ['sub', 10, [1, 3], ['blogger', 'r2', 'blogger']]);
        assert.strictEqual(r.page, si.at + 'embed/hv/7/1/dub', 'the page embeds the dub player, as the real one does; source.json has both');
        assert.ok(r.subs && r.subs.label === 'English' && /\/vtt\/7\/1\/sub\/full\.vtt/.test(r.subs.url), JSON.stringify(r.subs));
        const d = await a.resolve(eps[0].id, 'dub', 1080);
        assert.strictEqual(d.audio, 'dub');
        assert.ok(d.subs && d.subs.label === 'English (Forced)' && /\/dub\/forced\.vtt/.test(d.subs.url), JSON.stringify(d.subs));
        assert.strictEqual((await a.resolve(eps[1].id, 'sub', 1080)).subs, null, 'no subtitles listed: none');
        const nodub = await a.resolve(eps[1].id, 'dub', 1080);
        assert.deepStrictEqual([nodub.audio, nodub.asked], ['sub', 'dub'], 'no dub: the sub, and that it was not the one asked for');
        err = null;
        try { await a.resolve('no-such-episode', 'sub', 1080); } catch (e) { err = e; }
        assert.ok(err && /HTTP 404/.test(err.message), String(err));

        // ---- an episode with several servers: the broken ones passed over
        const m = await a.resolve(MV, 'sub', 1080);
        assert.deepStrictEqual([m.audio, m.asked, m.server, m.files.map((x) => x.provider + (x.hls ? ' hls' : ''))], ['sub', 'sub', 'MEGA', ['megavid hls']], JSON.stringify(m));
        assert.ok(m.subs && m.subs.label === 'English' && /\/vtt\/63098\/4\/sub\/full\.vtt$/.test(m.subs.url), JSON.stringify(m.subs));
        const md = await a.resolve(MV, 'dub', 1080);
        assert.deepStrictEqual([md.audio, md.server, md.subs, md.page], ['dub', 'MEGA', null, si.at + 'mal/63098/4/dub'], 'the dub button first when the dub is asked for');
        const h2 = await a.resolve(HOSHI2, 'sub', 1080);
        assert.deepStrictEqual([h2.server, h2.files.map((x) => x.provider)], ['HD', ['blogger', 'blogger']]);
        err = null;
        try { await a.resolve(NONE, 'sub', 1080); } catch (e) { err = e; }
        assert.ok(err && err.noVideo && /None of this episode's 2 servers/.test(err.message) && /Fast \(HTTP 500\)/.test(err.message), String(err));
        const sv = anime.serversOf('<span>SUB:</span><div class="server-buttons"><button onclick="loadMi({ value: \'' + Buffer.from('<iframe src="https://p.example/a?x=1&#038;y=2"></iframe>').toString('base64') +
            '\' })"><span>Fast</span></button></div><span>DUB:</span><div><button onclick="loadMi({ value: \'' + Buffer.from('<iframe src="http://evil.example/"></iframe>').toString('base64') + '\' })">X</button></div>', 'https://s.example/');
        assert.deepStrictEqual(sv, [{ audio: 'sub', label: 'Fast', url: 'https://p.example/a?x=1&y=2' }], 'plain http is not followed');
        assert.deepStrictEqual(anime.megavidOf('<iframe src="https://megavid.buzz/mal/20/3/dub">'), { url: 'https://megavid.buzz/mal/20/3/dub/source?noax=1', page: 'https://megavid.buzz/mal/20/3/dub', audio: 'dub' });
        assert.strictEqual(anime.megavidOf('<iframe src="https://evil.example/mal/20/3/dub">'), null);
        assert.throws(() => anime.megavidFiles({ status: 'ok', source: 'http://x/a.m3u8' }, 'sub', 'sub'), (e) => e.noVideo);

        if (!ff) { console.log('  the fetch part skipped: no ffmpeg'); return; }
        // ---- the poster, through the helper's thumb op
        const { thumb } = require('../fetch');
        const px = thumb(fs.readFileSync(path.join(fix, 'poster.jpg')), 16, 24);
        assert.ok(px.length === 16 * 24 * 4 && px[0] > 200 && px[1] < 60, 'the red poster, scaled');

        // ---- the episode, fetched as the daemon asks for it
        const go = async (ep, audio) => {
            const dir = path.join(WORK, 'out-' + ep.slice(-25) + '-' + audio);
            mkdirp(dir);
            const ev = [];
            const out = await fetchStream({ episode: ep, audio: audio, site: si.site, dir: dir, maxHeight: 1080, title: 'T', chunk: 65536 }, (e) => ev.push(e));
            return { out: out, ev: ev, dir: dir };
        };
        let g = await go(eps[0].id, 'sub');
        const src = g.ev.filter((e) => e.ev === 'source');
        assert.deepStrictEqual([src[0].audio, src[0].files, src[1].provider], ['sub', ['blogger 720p', 'r2', 'blogger 360p'], 'blogger']);
        assert.ok(g.out.audioMs > 9000 && g.out.frames === 100, JSON.stringify(g.out));
        assert.deepStrictEqual(fs.readdirSync(g.dir).sort(), ['audio.m4a', 'index.bin', 'video.h264']);
        // the subtitles, fetched beside the video
        const subsOf = async (gg) => { for (let i = 0; i < 100 && !gg.ev.some((e) => e.ev === 'subs'); i++) await new Promise((res) => setTimeout(res, 20)); return gg.ev.filter((e) => e.ev === 'subs')[0]; };
        assert.deepStrictEqual(await subsOf(g), { ev: 'subs', label: 'English', cues: [[1000, 2500, 'Unforgivable...'], [3000, 4000, 'Two\nlines']] });
        g = await go(eps[0].id, 'dub');
        assert.strictEqual(g.ev[0].audio, 'dub');
        assert.deepStrictEqual(await subsOf(g), { ev: 'subs', label: 'English (Forced)', cues: [[500, 1500, 'A SIGN ON THE WALL']] });
        // the blogger file is gone (404): the next provider plays, and with no sound in it, that is said
        g = await go(eps[1].id, 'sub');
        const ss = g.ev.filter((e) => e.ev === 'source');
        assert.ok(/HTTP 404/.test(ss[1].error) && ss[2].provider === 'r2', JSON.stringify(ss));
        assert.ok(g.ev.some((e) => e.ev === 'audio_none') && g.out.audioMs === 0);
        assert.deepStrictEqual(await subsOf(g), { ev: 'subs', none: true });
        // no provider that works: the last reason
        err = null;
        try { await go(eps[2].id, 'sub'); } catch (e) { err = e; }
        assert.ok(err && /HTTP 404/.test(err.message), String(err));
        // megavid's HLS stream, fetched through the episode
        g = await go(MV, 'sub');
        const ms = g.ev.filter((e) => e.ev === 'source');
        assert.deepStrictEqual([ms[0].server, ms[0].files, ms[1].provider, ms[1].quality], ['MEGA', ['megavid'], 'megavid', 'hls'], JSON.stringify(ms));
        assert.ok(g.out.audioMs > 5000 && g.out.frames === 60, JSON.stringify(g.out));
        assert.deepStrictEqual((await subsOf(g)).label, 'English');
    } finally {
        si.close();
    }
    rmrf(WORK);
    console.log('test_anime ok on Node ' + process.version);
}

main().catch((e) => { console.error(e); process.exit(1); });
