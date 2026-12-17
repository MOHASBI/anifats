'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
process.env.ANIFATS_SILENT = '1';
const { Daemon } = require('../afd');

const WORK = path.join(__dirname, 'work', 'car');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function rmrf(p) {
    let st;
    try { st = fs.lstatSync(p); } catch (e) { return; }
    if (st.isDirectory()) { fs.readdirSync(p).forEach((n) => rmrf(path.join(p, n))); fs.rmdirSync(p); } else fs.unlinkSync(p);
}

// a daemon playing 10 s into a 30 s sound head, 60 s of picture fetched, the fetch going on
function playing(calls) {
    const d = new Daemon({ site: 'http://127.0.0.1:9', work: path.join(WORK, 'work'), logDir: WORK, stateDir: path.join(WORK, 'state'), quiet: true, noSetuid: true });
    const a = d.audio;
    a.mode = 'clock';
    a.play = async (file) => { calls.push('play ' + path.basename(file)); a.file = file; a.paused = false; a._note(0, 0); };
    a.stop = async () => { calls.push('stop'); a.paused = false; };
    a.replay = async (file) => { calls.push('replay ' + path.basename(file)); };
    a.seek = async (ms) => { calls.push('seek ' + ms); a._note(ms, a.total); };
    a.button = async (b) => { calls.push('button ' + b); };
    d.toDec = (l) => calls.push('dec ' + l);
    d.started = true;
    d.gen = d.playGen = 1;
    d.state = 'playing';
    d._what = 'test';
    d.playDir = WORK;
    d.totalMs = 120000;
    d.headMs = 30000;
    d.headFile = 'audio.head.m4a';
    d.fullAudio = false;
    d.fetchedMs = 60000;
    d.fetch = {};
    d.sawPlay = true;
    a._note(10000, 120000);
    a.paused = false;
    return d;
}
function mkdirp(p) { if (!fs.existsSync(p)) { mkdirp(path.dirname(p)); fs.mkdirSync(p); } }
const log = () => fs.readFileSync(path.join(WORK, 'anifats-d.log'), 'utf8');

async function main() {
    rmrf(WORK);
    mkdirp(WORK);

    // 1. a STOP mid-head (the phone took the sound): paused, not the wait for audio.m4a; the resume plays
    //    the head again where it was
    let c = [];
    let d = playing(c);
    d.onPlayerState('PLAYER_STATE_STOP');
    assert.strictEqual(d.state, 'paused');
    assert.strictEqual(d.headWait, false, 'a stop mid-head is not the head running out');
    assert.strictEqual(d.buffering, false);
    assert.ok(c.indexOf('dec pause') >= 0, c.join());
    d.resume();
    await sleep(50);
    assert.strictEqual(d.state, 'playing');
    assert.ok(c.indexOf('play audio.head.m4a') >= 0, 'the head again, not the missing audio.m4a: ' + c.join());
    assert.ok(c.some((x) => /^seek 10\d\d\d$/.test(x)), c.join());
    assert.ok(/the car player stopped by itself at 10\d\d\d ms, held as paused/.test(log()), log());

    // 2. a STOP at the head's end: the wait for the rest of the sound (buffering)
    c = [];
    d = playing(c);
    d.audio._note(28500, 120000);
    d.onPlayerState('PLAYER_STATE_STOP');
    assert.strictEqual(d.state, 'playing');
    assert.strictEqual(d.headWait, true);
    assert.strictEqual(d.buffering, true);

    // 3. a PAUSE by the car (another sound): paused; the car playing ours again goes on, with no new file
    c = [];
    d = playing(c);
    d.onPlayerState('PLAYER_STATE_PLAY');
    d.onPlayerState('PLAYER_STATE_PAUSE');
    assert.strictEqual(d.state, 'paused');
    assert.strictEqual(d.extPaused, true);
    d.onPlayerState('PLAYER_STATE_PLAY');
    assert.strictEqual(d.state, 'playing');
    assert.strictEqual(d.audio.paused, false);
    assert.ok(c.indexOf('dec resume') >= 0, c.join());
    assert.ok(!c.some((x) => /^play /.test(x)), c.join());

    // 4. a seek, the car passing through STOP and back to PLAY: nothing done
    c = [];
    d = playing(c);
    d.seek(20000);
    d.onPlayerState('PLAYER_STATE_STOP');
    await sleep(300);
    d.onPlayerState('PLAYER_STATE_PLAY');
    await sleep(2600);
    assert.strictEqual(d.state, 'playing');
    assert.strictEqual(d.headWait, false);
    assert.ok(!c.some((x) => /^play /.test(x)), c.join());

    // 5. a seek (Skip intro) after which the car stays stopped: the head again at the play's place
    c = [];
    d = playing(c);
    d.seek(15000);
    d.onPlayerState('PLAYER_STATE_STOP');
    assert.strictEqual(d.state, 'playing');
    await sleep(2900);
    assert.strictEqual(d.state, 'playing');
    assert.strictEqual(d.headWait, false);
    assert.ok(c.indexOf('play audio.head.m4a') >= 0, c.join());
    assert.ok(/stayed stop after our command, playing again at 1\d\d\d\d ms/.test(log()), log());

    // 6. our own pause: the car's PAUSE is ours, not held twice; the resume presses PLAY
    c = [];
    d = playing(c);
    d.pause();
    d.onPlayerState('PLAYER_STATE_PAUSE');
    assert.strictEqual(d.extPaused, false);
    d.resume();
    assert.strictEqual(d.state, 'playing');

    // 7. on audio.m4a, a stop mid-file: paused, the resume plays audio.m4a again there
    c = [];
    d = playing(c);
    d.headMs = null; d.headFile = null; d.fullAudio = true;
    d.audio._note(50000, 120000);
    d.onPlayerState('PLAYER_STATE_STOP');
    assert.strictEqual(d.state, 'paused');
    d.resume();
    await sleep(50);
    assert.ok(c.indexOf('play audio.m4a') >= 0, c.join());

    const PLAY = 'PLAYER_STATE_PLAY', PAUSE = 'PLAYER_STATE_PAUSE', STOP = 'PLAYER_STATE_STOP';
    const count = (x) => c.filter((y) => y === x).length;
    // 8. paused in the app, the car player plays on by itself 6 s later (the sound ran on under a paused
    //    picture): PAUSE again, still paused; a PLAY after it took that one is followed, picture and sound
    c = [];
    d = playing(c);
    d.onPlayerState(PLAY);
    d.pause();
    d.onPlayerState(PAUSE);
    d.quietUntil = 0;
    d.onPlayerState(PLAY);
    assert.strictEqual(d.state, 'paused');
    assert.strictEqual(count('button PAUSE'), 1, c.join());     // (the app's own goes past the stand-in)
    d.onPlayerState(PLAY);
    assert.strictEqual(d.state, 'paused', 'the same PLAY reported twice is nobody\'s');
    d.onPlayerState(PAUSE);
    await sleep(1700);
    assert.strictEqual(count('button STOP'), 0, 'it took the PAUSE');
    d.onPlayerState(PLAY);
    assert.strictEqual(d.state, 'playing', 'someone pressed play in the car');
    assert.ok(c.indexOf('dec resume') > c.lastIndexOf('dec pause') && !d.audio.paused, c.join());

    // 9. it does not take the second PAUSE: STOP, so it is silent; the resume plays the file again there
    c = [];
    d = playing(c);
    d.pause();
    d.quietUntil = 0;
    d.onPlayerState(PAUSE);
    d.onPlayerState(PLAY);
    d.audio._note(11000, 120000, true);
    await sleep(1700);
    assert.strictEqual(count('button STOP'), 1, c.join());
    assert.strictEqual(d.state, 'paused');
    d.onPlayerState(STOP);
    d.audio._note(0, 120000, true);
    assert.strictEqual(d.position(), 11000, 'a stopped player\'s 0 is not our place');
    d.resume();
    await sleep(50);
    assert.ok(c.indexOf('play audio.head.m4a') >= 0 && c.indexOf('seek 11000') >= 0, c.join());

    // 10. a PLAY still on its way when the app pauses: nothing pressed
    c = [];
    d = playing(c);
    d.pause();
    d.onPlayerState(PLAY);
    d.onPlayerState(PAUSE);
    await sleep(2800);
    assert.strictEqual(count('button PAUSE'), 0, c.join());

    // 11. the car player stopped while paused (the phone took it): the resume plays the file again there
    c = [];
    d = playing(c);
    d.pause();
    d.quietUntil = 0;
    d.onPlayerState(STOP);
    assert.strictEqual(d.playerStopped, true);
    d.resume();
    await sleep(50);
    assert.ok(c.indexOf('play audio.head.m4a') >= 0, c.join());

    // 12. waiting past the head, a late time from the car player: the play stays where it was asked to be;
    //     back inside the sound there is: on from there at once
    c = [];
    d = playing(c);
    d.seek(50000);
    assert.strictEqual(d.headWait, true);
    d.audio._note(4212, 120000, true);
    assert.strictEqual(d.position(), 50000);
    d.seek(20000);
    await sleep(50);
    assert.strictEqual(d.headWait, false);
    assert.ok(c.indexOf('play audio.head.m4a') >= 0 && c.indexOf('seek 20000') >= 0, c.join());
    assert.strictEqual(d.buffering, false);

    // 13. a seek, and a pause, in the middle of a switch of the sound file: both done after it
    c = [];
    d = playing(c);
    d.nextHead = { file: 'audio.head-2.m4a', ms: 58000 };
    let go = null;
    d.audio.replay = (f) => { c.push('replay ' + path.basename(f)); return new Promise((r) => { go = r; }); };
    d.hopHead('live');
    d.seek(40000);
    d.pause();
    go();
    await sleep(50);
    assert.ok(c.lastIndexOf('seek 40000') > c.findIndex((x) => /^seek 10/.test(x)), c.join());
    assert.strictEqual(d.state, 'paused');
    assert.ok(c.lastIndexOf('button PAUSE') > c.indexOf('replay audio.head-2.m4a'), 'the new file is paused: ' + c.join());
    assert.strictEqual(d.position(), 40000);

    // 14. a seek while the episode is still loading is done once it plays
    c = [];
    d = playing(c);
    d.state = 'preparing'; d.started = false; d.fetchedMs = 0;
    d._spawnDec = () => {};
    d.seek(20000);
    assert.strictEqual(c.join(), '');
    d.fetchedMs = 60000;
    d.checkGate();
    await sleep(50);
    assert.strictEqual(d.state, 'playing');
    assert.ok(c.indexOf('seek 20000') > c.indexOf('play audio.head.m4a') && d.position() >= 20000, c.join());

    // 15. the fetch failed for good: the play goes on with what is there, and ends with the reason
    c = [];
    d = playing(c);
    d.fetch = null; d.fetchError = 'no internet';
    d.checkBuffering();
    assert.strictEqual(d.state, 'playing');
    d.audio._note(29000, 120000);
    d.onPlayerState(STOP);
    assert.strictEqual(d.state, 'error');
    assert.strictEqual(d.error, 'no internet');

    // 16. the car player away for a moment ("Service unavailable"): asked again, until it plays
    c = [];
    d = playing(c);
    let n = 0;
    d.audio.play = async () => { if (++n < 3) throw new Error('the car player is not available'); return 'car'; };
    assert.strictEqual(await d.startAudio('/x/audio.head.m4a'), 'car');
    assert.strictEqual(n, 3);

    // the log has the car's states with where the play stood
    assert.ok(/car player: PLAYER_STATE_STOP \(playing, at 1\d\d\d\d ms, on audio\.head\.m4a \(30 s\), 60 s fetched/.test(log()), log());
    console.log('test_car ok');
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
