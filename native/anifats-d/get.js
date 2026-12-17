'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs');
const dns = require('dns');
const http = require('http');
const https = require('https');
const url = require('url');

const LEASE = '/run/mgu-uplink/lease.json';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
// the day this build was made: a head unit clock before it is wrong, and every certificate then looks not yet valid
const BUILT = '2026-12-07';

// jap-ridetube-d's uplinkLookup; a newer Node asks with {all: true}. The lease is read at every lookup:
// after the link was lost and came back its name servers can be others, and a fetch outlives that.
function lookupFor(leaseFile) {
    let was = '', r = null;
    return function (host, opts, cb) {
        if (typeof opts === 'function') { cb = opts; opts = {}; }
        let servers = [];
        try { servers = (JSON.parse(fs.readFileSync(leaseFile || LEASE, 'utf8')).dns || []).filter((x) => typeof x === 'string'); } catch (e) { /* no lease: the system resolver */ }
        if (!servers.length) { dns.lookup(host, opts, cb); return; }
        if (servers.join() !== was) {
            r = new dns.Resolver();
            r.setServers(servers);
            was = servers.join();
        }
        r.resolve4(host, (e, a) => (e ? cb(e) : opts && opts.all ? cb(null, a.map((address) => ({ address: address, family: 4 }))) : cb(null, a[0], 4)));
    };
}

function why(e) {
    const code = e && e.code;
    if (Date.now() < Date.parse(BUILT) && /CERT_NOT_YET_VALID|CERT_HAS_EXPIRED/.test(String(code))) {
        return 'the head unit\'s clock is wrong (' + new Date().toISOString().slice(0, 10) + '), so secure connections fail';
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ESERVFAIL' || code === 'ETIMEOUT' || code === 'ECONNREFUSED' && /:53$/.test(String(e.message))) return 'no internet (the name could not be looked up)';
    if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EPERM' || code === 'EACCES') return 'no internet on the car (' + code + ')';
    return e && e.message ? e.message : String(e);
}

// opts: {timeoutMs, stallMs (no byte for that long: cut, as if the server had), maxBytes, lookup, headers, range: {offset, length}, method, body (a Buffer or string)}
//   -> {status, headers, body, url}; a POST or DELETE follows no redirect. An answer the server cuts short
//   fails with e.partial: {status, headers, body: the bytes that came}, so the caller can ask for the rest.
function get(target, opts) {
    opts = opts || {};
    const deadline = Date.now() + (opts.timeoutMs || 15000);
    const once = (u, hops) => new Promise((resolve, reject) => {
        let p;
        try { p = new url.URL(u); } catch (e) { return reject(new Error('not an https address')); }
        const loop = p.protocol === 'http:' && /^(127\.0\.0\.1|localhost)$/.test(p.hostname);
        if (p.protocol !== 'https:' && !loop) return reject(new Error('not an https address'));
        const headers = Object.assign({ 'User-Agent': UA, Accept: '*/*' }, opts.headers || {});
        const method = opts.method || 'GET', body = opts.body == null ? null : Buffer.from(opts.body);
        if (body) { headers['Content-Length'] = String(body.length); if (!headers['Content-Type']) headers['Content-Type'] = 'text/plain; charset=utf-8'; }
        if (opts.range) headers.Range = 'bytes=' + opts.range.offset + '-' + (opts.range.offset + opts.range.length - 1);
        let done = false, timer = null, stall = null, req = null;
        const alive = () => {
            if (!opts.stallMs || done) return;
            clearTimeout(stall);
            stall = setTimeout(() => finish(new Error('stalled')), opts.stallMs);
        };
        let partial = null;
        const finish = (e, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            clearTimeout(stall);
            if (e) { try { req.abort(); } catch (x) { /* gone */ } reject(Object.assign(new Error(why(e)), { code: e.code, partial: partial ? partial() : null })); } else resolve(v);
        };
        req = (loop ? http : https).request({ hostname: p.hostname, port: p.port || undefined, path: p.pathname + p.search, method: method, headers: headers, lookup: loop ? undefined : opts.lookup }, (res) => {
            if (method === 'GET' && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                if (hops >= 5) return finish(new Error('too many redirects'));
                let next;
                try { next = new url.URL(res.headers.location, u).href; } catch (e) { return finish(new Error('bad redirect')); }
                done = true;
                clearTimeout(timer);
                clearTimeout(stall);
                return once(next, hops + 1).then(resolve, reject);
            }
            const chunks = [];
            let size = 0;
            partial = () => ({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
            res.on('data', (c) => {
                size += c.length;
                alive();
                if (size > (opts.maxBytes || 8 << 20)) { partial = null; return finish(new Error('answer too big')); }
                chunks.push(c);
                return undefined;
            });
            res.on('end', () => {
                // a body shorter than its Content-Length was cut (Node 8 may end, not fail, when the link drops)
                const want = Number(res.headers['content-length']);
                if (method !== 'HEAD' && want > 0 && size < want && res.statusCode < 300) return finish(new Error('aborted'));
                return finish(null, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: u });
            });
            res.on('aborted', () => finish(new Error('aborted')));
            res.on('error', finish);
            return undefined;
        });
        timer = setTimeout(() => finish(new Error('timeout')), Math.max(1, deadline - Date.now()));
        alive();
        req.on('error', finish);
        req.end(body || undefined);
        return undefined;
    });
    return once(target, 0);
}

// a body whose status is 200 (206 for a range); a few tries, for a link that drops while driving.
// opts.resume: an answer cut after some bytes fails at once (e.partial), so the caller asks for the rest
async function fetchBody(target, opts, tries) {
    let last = null;
    for (let i = 0; i < (tries || 1); i++) {
        if (i) await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, i - 1)));
        try {
            const r = await get(target, opts);
            if (r.status === 200 || r.status === 206) return r;
            last = new Error('HTTP ' + r.status);
            if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) break;
        } catch (e) {
            last = e;
            if (opts.resume && e.partial && e.partial.body.length && (e.partial.status === 200 || e.partial.status === 206)) break;
            if (/not an https address|clock is wrong/.test(e.message)) break;
        }
    }
    throw last;
}

// can asking again later help? Not for an answer the server means (HTTP 4xx), or one we refuse
function passing(e) {
    const m = String(e && e.message);
    if (e && (e.unplayable || e.noVideo)) return false;
    if (/^HTTP (408|429|5[0-9][0-9])$/.test(m)) return true;
    return !/^HTTP |not an https address|clock is wrong|answer too big|redirect/.test(m);
}

// The link of one fetch. keep(fn): fn again and again while the internet is away (a tunnel, a garage),
// up to giveUp() ms after it went; said once when it goes ({ev: 'net', down}) and when it is back
// ({ev: 'net', up}). cut(why): a transfer cut and resumed, counted and said at most every 10 s.
function Link(emit, giveUp) {
    this.emit = emit;
    this.giveUp = giveUp;
    this.since = 0;        // when the link went (0: it is there)
    this.cuts = 0;
    this.saidAt = 0;
}
Link.prototype.ok = function () {
    if (!this.since) return;
    this.emit({ ev: 'net', up: true, seconds: Math.round((Date.now() - this.since) / 1000) });
    this.since = 0;
};
Link.prototype.cut = function (why) {
    this.cuts++;
    if (Date.now() - this.saidAt < 10000) return;
    this.saidAt = Date.now();
    this.emit({ ev: 'net', cuts: this.cuts, why: why });
    this.cuts = 0;
};
Link.prototype.keep = async function (fn) {
    for (let wait = 2000; ; wait = Math.min(15000, wait * 2)) {
        try {
            const v = await fn();
            this.ok();
            return v;
        } catch (e) {
            if (e.partial && e.partial.body.length) { this.ok(); throw e; }   // bytes came: the link is there
            if (!passing(e)) throw e;
            if (!this.since) { this.since = Date.now(); this.emit({ ev: 'net', down: e.message }); }
            if (Date.now() - this.since > this.giveUp()) throw e;
            await new Promise((r) => setTimeout(r, Math.min(wait, this.giveUp())));
        }
    }
};

module.exports = { get, fetchBody, Link, passing, lookupFor, why, LEASE, BUILT };
