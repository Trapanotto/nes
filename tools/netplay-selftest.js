#!/usr/bin/env node
'use strict';
// ============================================================================
// Netplay self-test with two REAL emulator cores (js/netplay.js session logic, no browser,
// no WebRTC): two NES instances run a synthetic ROM whose RAM and picture depend on both
// controllers, joined by an in-memory channel with random latency (ordered, reliable).
// Each side presses its own random buttons and runs at its own frame rate. Checks:
//  - both sides emulate exactly the same inputs per frame and end with identical RAM,
//    CPU registers and frame buffer after several hundred frames
//  - the guest starts from the host's state (state transfer), not from its own
//  - a stalled peer makes the other wait (it never runs more than delay + 1 frames ahead)
//  - an altered RAM byte is detected by the hash exchange; a resync repairs it
//  - ROM hash mismatch is refused; a closed channel ends both sessions
//  - signalling codes round trip (deflate and plain), damaged codes are refused
// Also prints a determinism diagnosis of the core (same state + same inputs, with and
// without the host loading its own sent state).
// Usage: node tools/netplay-selftest.js        Exit code != 0 on failure.
// ============================================================================
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadJsSource, newNES } = require('./lib-load');

let checks = 0, failures = 0;
function ok(cond, msg) {
    checks++;
    if (!cond) {
        failures++;
        console.log('FAIL ' + msg);
    }
}
function eq(a, b, msg) { ok(a === b, `${msg}: got ${a}, expected ${b}`); }

// ---- js/netplay.js in its own context (part 1 needs no DOM) ----
function loadNetplay() {
    const sandbox = {
        console, setTimeout, clearTimeout, btoa, atob, TextEncoder, TextDecoder,
        CompressionStream: globalThis.CompressionStream, DecompressionStream: globalThis.DecompressionStream,
        Uint8Array, Map, Math, JSON, Number, String, Array, Object, Error, Promise
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'netplay.js'), 'utf8'), ctx, { filename: 'netplay.js' });
    return (expr) => vm.runInContext(expr, ctx);
}
const np = loadNetplay();
const NetplaySession = np('NetplaySession');
const netplaySyncHash = np('netplaySyncHash');
const FLAG_RESET = np('NETPLAY_FLAG_RESET');

// ---- synthetic ROM: NMI reads both pads, mixes them into RAM and the backdrop colour ----
function buildRom() {
    const prg = new Uint8Array(32768), chr = new Uint8Array(8192);
    const at = (addr, bytes) => prg.set(bytes, addr - 0x8000);
    // reset: SEI CLD LDX #$FF TXS; NMI on, rendering on; main loop mixes a counter
    at(0xE000, [0x78, 0xD8, 0xA2, 0xFF, 0x9A,
        0xA9, 0x80, 0x8D, 0x00, 0x20,        // LDA #$80 STA $2000
        0xA9, 0x1E, 0x8D, 0x01, 0x20,        // LDA #$1E STA $2001
        0xE6, 0x10, 0xA5, 0x10, 0x45, 0x22, 0x85, 0x12,   // loop: INC $10 LDA $10 EOR $22 STA $12
        0x4C, 0x0F, 0xE0]);                  // JMP loop
    const nmi = [
        0x48,                                // PHA
        0xA9, 0x01, 0x8D, 0x16, 0x40,        // strobe
        0xA9, 0x00, 0x8D, 0x16, 0x40,
        0xA2, 0x08,                          // LDX #8
        0xAD, 0x16, 0x40, 0x4A, 0x26, 0x20,  // rd: LDA $4016 LSR ROL $20
        0xAD, 0x17, 0x40, 0x4A, 0x26, 0x21,  //     LDA $4017 LSR ROL $21
        0xCA, 0xD0, 0xF1,                    //     DEX BNE rd
        0xA5, 0x20, 0x0A, 0x45, 0x21, 0x18, 0x65, 0x22, 0x85, 0x22,   // $22 += ($20 << 1) ^ $21
        0xA4, 0x23, 0x99, 0x00, 0x03, 0xE6, 0x23,                     // $0300[$23++] = A
        0xA5, 0x20, 0x45, 0x12, 0xA4, 0x23, 0x99, 0x00, 0x04,         // $0400[$23] = $20 ^ $12
        0xAD, 0x02, 0x20,                    // LDA $2002
        0xA9, 0x3F, 0x8D, 0x06, 0x20, 0xA9, 0x00, 0x8D, 0x06, 0x20,   // $2006 = $3F00
        0xA5, 0x22, 0x29, 0x3F, 0x8D, 0x07, 0x20,                     // backdrop = $22 & $3F
        0xA9, 0x00, 0x8D, 0x06, 0x20, 0x8D, 0x06, 0x20,               // $2006 = 0
        0x68, 0x40                           // PLA RTI
    ];
    at(0xE100, nmi);
    at(0xFFFA, [0x00, 0xE1, 0x00, 0xE0, 0x00, 0xE0]);
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set([0x4E, 0x45, 0x53, 0x1A, 2, 1, 0x00, 0x00]);
    rom.set(prg, 16);
    rom.set(chr, 16 + prg.length);
    return rom;
}

function fnv(bytes) {
    let h = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) { h ^= bytes[i] & 0xFF; h = Math.imul(h, 0x01000193); }
    return h >>> 0;
}
function fbHash(nes) { return fnv(new Uint8Array(nes.ppu.frameBuffer.buffer.slice(0))); }

// deterministic PRNG
function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

// ---- in-memory channel pair: ordered, reliable, latency from a function ----
function makeLink(latency) {
    let now = 0, seq = 0;
    const queue = [];
    const mk = () => ({ isOpen: false, onopen: null, onmessage: null, onclose: null, lastAt: 0, closed: false, sent: 0 });
    const a = mk(), b = mk();
    for (const [from, to] of [[a, b], [b, a]]) {
        from.send = (text) => {
            if (from.closed) throw new Error('closed');
            const at = Math.max(from.lastAt, now + latency());
            from.lastAt = at;
            from.sent++;
            queue.push({ at, seq: seq++, to, text });
        };
        from.close = () => {
            if (from.closed) return;
            from.closed = true;
            const at = Math.max(from.lastAt, now + latency());
            queue.push({ at, seq: seq++, to, close: true });
        };
    }
    return {
        a, b, queue,
        open() { a.isOpen = b.isOpen = true; if (a.onopen) a.onopen(); if (b.onopen) b.onopen(); },
        deliver(t) {
            now = t;
            queue.sort((x, y) => x.at - y.at || x.seq - y.seq);
            while (queue.length && queue[0].at <= t) {
                const m = queue.shift();
                if (m.close) {
                    if (!m.to.closed) { m.to.closed = true; if (m.to.onclose) m.to.onclose(); }
                } else if (!m.to.closed && m.to.onmessage) {
                    m.to.onmessage(m.text);
                }
            }
        },
        setNow(t) { now = t; }
    };
}

const CODE = loadJsSource();
const ROM = buildRom();
const ROM_HASH = fnv(ROM).toString(16);

function makeSide(name, role, link, opts) {
    const nes = newNES(CODE);
    nes.loadROM(ROM.buffer.slice(0), { name: 'netplay-test.nes' });
    const rand = rng(opts.seed);
    // some frames of solo play before the session (different on both sides)
    for (let i = 0; i < opts.soloFrames; i++) {
        nes.controller1.setButtons((rand() * 256) | 0);
        nes.stepFrame();
    }
    const side = { name, nes, rand, log: new Map(), starts: 0, ends: [], desyncs: [], loads: 0, resyncStarts: 0 };
    side.session = new NetplaySession({
        role, channel: role === 'host' ? link.a : link.b, romHash: opts.romHash || ROM_HASH, romName: 'netplay-test.nes',
        delay: opts.delay, selfLoad: opts.selfLoad !== false, now: () => side.now || 0,
        hooks: {
            saveState: () => ({ state: nes.saveState() }),
            loadState: (p) => { nes.loadState(p.state); side.loads++; side.log = new Map(); },
            syncHash: () => netplaySyncHash(nes),
            onStart: (s, resync) => { side.starts++; if (resync) side.resyncStarts++; },
            onEnd: (why) => side.ends.push(why),
            onDesync: (f) => side.desyncs.push(f)
        }
    });
    side.nextAt = 0;
    side.period = opts.period;
    side.stallUntil = -1;
    return side;
}

// One attempt to run a frame; returns true if a frame was emulated
function tryFrame(side) {
    const s = side.session;
    const buttons = (side.rand() * 256) | 0;
    const inp = s.nextInputs(buttons);
    if (!inp) return false;
    if (inp.flags & FLAG_RESET) side.nes.reset();
    side.nes.controller1.setButtons(inp.p1);
    side.nes.controller2.setButtons(inp.p2);
    side.nes.stepFrame();
    side.log.set(inp.frame, inp.p1 | (inp.p2 << 8));
    s.frameDone();
    return true;
}

// Runs both sides until each has emulated `frames` session frames (or `maxMs` simulated ms pass)
function simulate(link, sides, frames, opts = {}) {
    let t = opts.t0 || 0;
    const maxMs = (opts.maxMs || 60000) + t;
    let maxLead = 0;
    const [h, g] = sides;
    while (t < maxMs) {
        link.deliver(t);
        for (const side of sides) {
            side.now = t;
            if (opts.onTick) opts.onTick(t, side);
            if (side.session.frame >= frames || !side.session.running) continue;
            if (t < side.stallUntil) continue;
            if (t >= side.nextAt) {
                if (tryFrame(side)) side.nextAt += side.period + (side.rand() - 0.5) * 2;
            }
        }
        if (h.session.running && g.session.running && h.session.epoch === g.session.epoch) {
            maxLead = Math.max(maxLead, h.session.frame - g.session.frame, g.session.frame - h.session.frame);
        }
        if (sides.every((s) => (s.session.running && s.session.frame >= frames) || s.session.ended)) break;
        t += 1;
    }
    link.deliver(t + 1000);
    return { t, maxLead };
}

function connect(opts) {
    const lat = rng(opts.latSeed || 99);
    const link = makeLink(() => (opts.latency ? opts.latency(lat) : 0));
    const host = makeSide('host', 'host', link, { seed: 11, soloFrames: 100, period: 1000 / 60.0988, delay: opts.delay, selfLoad: opts.selfLoad });
    const guest = makeSide('guest', 'guest', link, { seed: 22, soloFrames: 37, period: 1000 / 59.5, delay: 7, romHash: opts.guestRomHash, selfLoad: opts.selfLoad });
    link.open();
    return { link, host, guest };
}

function sameLogs(a, b, frames) {
    for (let f = 0; f < frames; f++) {
        if (!a.log.has(f) || a.log.get(f) !== b.log.get(f)) return f;
    }
    return -1;
}

// ---------------------------------------------------------------------------
// 1. Lockstep with random latency and different random inputs
// ---------------------------------------------------------------------------
(function lockstep() {
    const FRAMES = 600;
    const { link, host, guest } = connect({ delay: 3, latency: (r) => r() * 60 });
    const guestBefore = netplaySyncHash(guest.nes);
    const run = simulate(link, [host, guest], FRAMES);
    eq(host.session.frame, FRAMES, 'host reached the frame count');
    eq(guest.session.frame, FRAMES, 'guest reached the frame count');
    eq(guest.session.delay, 3, 'the guest takes the host\'s input delay');
    eq(host.starts, 1, 'host started once');
    eq(guest.starts, 1, 'guest started once');
    eq(guest.loads, 1, 'guest loaded the host state once');
    eq(sameLogs(host, guest, FRAMES), -1, 'both sides emulated the same inputs per frame (first differing frame)');
    let p1Seen = 0, p2Seen = 0;
    for (const w of host.log.values()) { if (w & 0xFF) p1Seen++; if (w >> 8) p2Seen++; }
    ok(p1Seen > FRAMES / 2 && p2Seen > FRAMES / 2, `both players pressed buttons (${p1Seen}, ${p2Seen})`);
    eq(fnv(host.nes.ram), fnv(guest.nes.ram), 'identical RAM after ' + FRAMES + ' frames');
    eq(netplaySyncHash(host.nes), netplaySyncHash(guest.nes), 'identical RAM + CPU registers');
    eq(fbHash(host.nes), fbHash(guest.nes), 'identical frame buffer');
    eq(host.nes.cpu.cycles, guest.nes.cpu.cycles, 'identical CPU cycle count');
    ok(netplaySyncHash(guest.nes) !== guestBefore, 'the guest state changed');
    eq(host.desyncs.length + guest.desyncs.length, 0, 'no desync reported');
    ok(run.maxLead <= 3 + 1, `no side ran more than delay + 1 frames ahead (max lead ${run.maxLead})`);
    ok(host.session.stats.waits > 0 || guest.session.stats.waits > 0, 'the faster side had to wait sometimes');
    // inputs really matter: the RAM differs from a run with other inputs
    const other = newNES(CODE);
    other.loadROM(ROM.buffer.slice(0), { name: 'x.nes' });
    for (let i = 0; i < 700; i++) { other.controller1.setButtons(i & 0xFF); other.stepFrame(); }
    ok(fnv(other.ram) !== fnv(host.nes.ram), 'the test ROM\'s RAM depends on the inputs');
    ok(host.nes.ram[0x22] !== 0 || host.nes.ram[0x23] !== 0, 'the NMI handler ran');
})();

// ---------------------------------------------------------------------------
// 2. A stalled peer: the other side waits instead of running ahead
// ---------------------------------------------------------------------------
(function stall() {
    const { link, host, guest } = connect({ delay: 2, latency: () => 5 });
    let hostAtStall = -1, guestAtStall = -1, hostMaxDuringStall = -1;
    simulate(link, [host, guest], 400, {
        onTick(t, side) {
            if (side === guest && t === 2000) { guest.stallUntil = 3000; hostAtStall = host.session.frame; guestAtStall = guest.session.frame; }
            if (side === host && t > 2000 && t < 3000) hostMaxDuringStall = Math.max(hostMaxDuringStall, host.session.frame);
        }
    });
    ok(hostAtStall > 0, 'the stall started during the session');
    ok(hostMaxDuringStall <= guestAtStall + 2 + 1 && hostMaxDuringStall >= hostAtStall,
        `the host stopped at most delay + 1 frames ahead of the stalled guest (guest ${guestAtStall}, host at stall ${hostAtStall}, host max ${hostMaxDuringStall})`);
    ok(host.session.stats.waits > 0, 'the host waited');
    eq(host.session.frame, 400, 'host finished after the stall');
    eq(guest.session.frame, 400, 'guest finished after the stall');
    eq(sameLogs(host, guest, 400), -1, 'same inputs per frame with a stall');
    eq(netplaySyncHash(host.nes), netplaySyncHash(guest.nes), 'identical state after a stall');
})();

// ---------------------------------------------------------------------------
// 3. Desync detection and resync
// ---------------------------------------------------------------------------
(function desync() {
    const { link, host, guest } = connect({ delay: 2, latency: (r) => 10 + r() * 30 });
    let altered = false, resynced = false;
    simulate(link, [host, guest], 500, {
        onTick(t, side) {
            if (!altered && side === guest && guest.session.frame === 130) {
                guest.nes.ram[0x22] ^= 0x5A;              // read by the NMI handler every frame: it spreads
                altered = true;
            }
            if (altered && !resynced && side === guest && guest.desyncs.length) {
                guest.session.requestResync();          // the guest asks, the host resends its state
                resynced = true;
            }
        }
    });
    ok(altered, 'RAM was altered on the guest');
    ok(host.desyncs.length === 1 && guest.desyncs.length === 1, `both sides detected the desync (${host.desyncs}, ${guest.desyncs})`);
    eq(host.desyncs[0], 179, 'detected at the first hash frame after the change');
    eq(host.session.epoch, 2, 'the host restarted the session (epoch 2)');
    eq(guest.resyncStarts, 1, 'the guest loaded the resent state');
    eq(host.session.desyncFrame, -1, 'no desync after the resync (host)');
    eq(guest.session.desyncFrame, -1, 'no desync after the resync (guest)');
    eq(host.session.frame, 500, 'host ran on after the resync');
    eq(sameLogs(host, guest, 500), -1, 'same inputs per frame after the resync');
    eq(netplaySyncHash(host.nes), netplaySyncHash(guest.nes), 'identical state after the resync');
    eq(fbHash(host.nes), fbHash(guest.nes), 'identical picture after the resync');
})();

// ---------------------------------------------------------------------------
// 4. ROM mismatch, disconnect, synchronised reset
// ---------------------------------------------------------------------------
(function mismatch() {
    const { link, host, guest } = connect({ delay: 2, latency: () => 5, guestRomHash: 'deadbeef' });
    simulate(link, [host, guest], 10, { maxMs: 200 });
    eq(host.session.phase, 'ended', 'host session ended on a ROM mismatch');
    eq(guest.session.phase, 'ended', 'guest session ended on a ROM mismatch');
    eq(host.ends[0], 'rom', 'host reason');
    eq(guest.ends[0], 'rom', 'guest reason');
    eq(guest.loads, 0, 'no state was loaded');
    eq(host.starts + guest.starts, 0, 'nothing started');
})();

(function disconnect() {
    const { link, host, guest } = connect({ delay: 2, latency: () => 8 });
    simulate(link, [host, guest], 100);
    link.a.close();                                  // the host's channel goes away
    link.deliver(1e9);
    eq(guest.ends[0], 'closed', 'the guest noticed the closed channel');
    eq(guest.session.running, false, 'guest session no longer running');
    eq(guest.session.nextInputs(0), null, 'an ended session gives no inputs');
})();

(function reset() {
    const { link, host, guest } = connect({ delay: 2, latency: (r) => r() * 40 });
    simulate(link, [host, guest], 300, {
        onTick(t, side) { if (side === guest && guest.session.frame === 150 && !guest.asked) { guest.asked = true; guest.session.requestFlag(FLAG_RESET); } }
    });
    eq(sameLogs(host, guest, 300), -1, 'same inputs with a reset in between');
    eq(netplaySyncHash(host.nes), netplaySyncHash(guest.nes), 'identical state after a synchronised reset');
    eq(host.desyncs.length + guest.desyncs.length, 0, 'no desync with a reset');
})();

// ---------------------------------------------------------------------------
// 5. Determinism diagnosis: without the host loading its own state
// ---------------------------------------------------------------------------
(function determinism() {
    const { link, host, guest } = connect({ delay: 2, latency: (r) => r() * 30, selfLoad: false });
    simulate(link, [host, guest], 600);
    const same = netplaySyncHash(host.nes) === netplaySyncHash(guest.nes) && fbHash(host.nes) === fbHash(guest.nes);
    if (!same) {
        const a = JSON.parse(JSON.stringify(host.nes.saveState())), b = JSON.parse(JSON.stringify(guest.nes.saveState()));
        const diffs = [];
        for (const part of Object.keys(a)) {
            if (a[part] && typeof a[part] === 'object' && !Array.isArray(a[part])) {
                for (const k of Object.keys(a[part])) if (JSON.stringify(a[part][k]) !== JSON.stringify(b[part][k])) diffs.push(part + '.' + k);
            } else if (JSON.stringify(a[part]) !== JSON.stringify(b[part])) diffs.push(part);
        }
        console.log('NOTE core: live state vs. loaded copy of it diverge under the same inputs; differing state fields: ' + diffs.join(', '));
    }
    ok(same, 'core determinism: the host\'s live state and the guest\'s loaded copy stay identical under the same inputs');
    eq(host.desyncs.length + guest.desyncs.length, 0, 'no desync without self-load');
})();

// ---------------------------------------------------------------------------
// 6. Signalling codes
// ---------------------------------------------------------------------------
(async function codes() {
    const encode = np('encodeNetplayCode'), decode = np('decodeNetplayCode');
    const sdp = 'v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=group:BUNDLE 0\r\n' +
        'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=ice-ufrag:abcd\r\na=ice-pwd:0123456789abcdef01234567\r\n' +
        'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, (_, i) => ((i * 37) & 0xFF).toString(16).padStart(2, '0').toUpperCase()).join(':') + '\r\n' +
        'a=candidate:1 1 udp 2122260223 192.168.1.20 50000 typ host\r\na=candidate:2 1 udp 1686052607 203.0.113.7 50000 typ srflx raddr 192.168.1.20 rport 50000\r\n' +
        'a=setup:actpass\r\na=mid:0\r\na=sctp-port:5000\r\na=max-message-size:262144\r\n';
    const z = await encode('offer', sdp);
    ok(/^NES1\.O\.Z\./.test(z), 'offer code is compressed (' + z.length + ' chars for ' + sdp.length + ' bytes of SDP)');
    ok(z.length < sdp.length, 'the compressed code is shorter than the SDP');
    eq(await decode(z, 'offer'), sdp, 'compressed offer round trip');
    eq(await decode(z.replace(/(.{40})/g, '$1\n '), 'offer'), sdp, 'line breaks and spaces in a pasted code are ignored');
    const r = await encode('answer', sdp, { compression: null });
    ok(/^NES1\.A\.R\./.test(r), 'plain answer code without CompressionStream');
    eq(await decode(r, 'answer', { decompression: null }), sdp, 'plain answer round trip');
    const bad = async (code, kind, re, msg) => {
        try { await decode(code, kind); ok(false, msg + ': accepted'); } catch (err) { ok(re.test(err.message), msg + ': ' + err.message); }
    };
    await bad(z.slice(0, -10), 'offer', /beschädigt|unvollständig/, 'truncated code');
    await bad(z.replace(/\.Z\.(.)/, (m, c) => '.Z.' + (c === 'A' ? 'B' : 'A')), 'offer', /Prüfsumme/, 'changed character');
    await bad('hallo', 'offer', /kein Netplay-Code/, 'not a code');
    await bad(z, 'answer', /Code eines Hosts/, 'offer where an answer belongs');
    await bad(r, 'offer', /Antwort-Code/, 'answer where an offer belongs');
    await bad('', 'offer', /Kein Code/, 'empty code');

    console.log(`${checks} checks, ${failures} failures`);
    process.exitCode = failures ? 1 : 0;
})();
