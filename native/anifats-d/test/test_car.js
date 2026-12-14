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

    // the log has the car's states with where the play stood
    assert.ok(/car player: PLAYER_STATE_STOP \(playing, at 1\d\d\d\d ms, on audio\.head\.m4a \(30 s\), 60 s fetched/.test(log()), log());
    console.log('test_car ok');
}

main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
