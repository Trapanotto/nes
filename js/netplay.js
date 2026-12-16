// ============================================================================
// Netplay: two players in two browsers, peer to peer, without a server of our own.
//
//  * Transport: a WebRTC data channel (ordered, reliable). Signalling is manual: the
//    host's offer and the guest's answer are shown as text codes that the players send
//    each other themselves (chat, mail). ICE gathering is awaited, so one code holds all
//    candidates. A public STUN server helps finding addresses; there is no TURN relay,
//    so some networks (symmetric NAT, company / mobile networks) will not connect.
//  * Sync: deterministic lockstep with a fixed input delay D (frames). Before emulating
//    frame n each side sends its controller state for frame n + D; frame n is emulated
//    only when both inputs for it are known, otherwise the side waits. Frames 0..D-1 of
//    a session have no input. The host is player 1, the guest player 2. No rollback.
//  * Start: both sides compare the ROM hash (fnv1a32 of the ROM file, see main.js) and
//    refuse when they differ; then the host sends its full state (nes.saveState()), both
//    load it and start at session frame 0. The ROM itself is never sent.
//  * Desync check: every NETPLAY_HASH_INTERVAL frames both sides exchange a hash of the
//    CPU RAM and registers; a mismatch is reported, a resync resends the host's state.
//
// Protocol (JSON text messages; longer ones are split into 'c' chunks):
//   hello  {t, v, role, rom, name}      both, when the channel opens
//   state  {t, e, d, s}                 host -> guest: epoch, input delay, state payload
//   i      {t, e, f, b}                 input word of frame f (bits 0-7 buttons, 8+ flags)
//   h      {t, e, f, h}                 sync hash after frame f
//   resync {t}                          guest -> host: please resend the state
//   resume {t, f}                       resume after a synchronised pause at frame f
//   p      {t}                          keepalive (once a second without other traffic)
//   bye    {t, why}                     session ends ('rom', 'version', 'role', 'local', ...)
//   c      {t, i, n, d}                 chunk i of n of a longer message
// Flags in the input word act on both sides at the same frame: reset (before the frame),
// FDS disk change (before the frame) and pause (after the frame).
//
// Part 1 has no DOM (also used by tools/netplay-selftest.js); part 2 is the browser UI
// and uses the globals of js/main.js and js/dialogs.js.
// ============================================================================

const NETPLAY_VERSION = 1;
const NETPLAY_DEFAULT_DELAY = 2;
const NETPLAY_MIN_DELAY = 1;
const NETPLAY_MAX_DELAY = 8;
const NETPLAY_HASH_INTERVAL = 60;
const NETPLAY_CHUNK = 16000;              // characters per data channel message
const NETPLAY_PING_MS = 1000;
const NETPLAY_TIMEOUT_MS = 45000;          // no message for this long: the peer is gone
const NETPLAY_WAIT_OSD_MS = 250;           // waiting this long shows WARTE AUF MITSPIELER
const NETPLAY_ICE_TIMEOUT_MS = 5000;
const NETPLAY_FLAG_RESET = 0x100;
const NETPLAY_FLAG_PAUSE = 0x200;
const NETPLAY_FLAG_DISK = 0x400;
const NETPLAY_FLAGS = 0xF00;
const NETPLAY_RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const NETPLAY_CODE_PREFIX = 'NES1';

function clampNetplayDelay(d) {
    const n = parseInt(d, 10);
    if (!Number.isFinite(n)) return NETPLAY_DEFAULT_DELAY;
    return Math.min(NETPLAY_MAX_DELAY, Math.max(NETPLAY_MIN_DELAY, n));
}

// ---------------------------------------------------------------------------
// Hashes
// ---------------------------------------------------------------------------
function netplayFnv(bytes, h) {
    h = h === undefined ? 0x811c9dc5 : h;
    for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i] & 0xFF;
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

function netplayTextHash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i) & 0xFFFF;
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

// Cheap desync check: CPU RAM plus the CPU registers
function netplaySyncHash(nes) {
    const c = nes.cpu;
    const h = netplayFnv(nes.ram);
    return netplayFnv([c.A, c.X, c.Y, c.SP, c.PC & 0xFF, (c.PC >> 8) & 0xFF], h);
}

// ---------------------------------------------------------------------------
// Signalling codes: "NES1.<O|A>.<Z|R>.<base64url>.<check>"
// O = offer (host), A = answer (guest); Z = deflate-raw (CompressionStream), R = plain.
// ---------------------------------------------------------------------------
function netplayTextBytes(text) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xFF;
    return out;
}

function netplayBytesText(bytes) {
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
}

function netplayBase64url(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function netplayFromBase64url(text) {
    let s = text.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

// Runs bytes through a CompressionStream / DecompressionStream
async function netplayStreamBytes(stream, bytes) {
    const writer = stream.writable.getWriter();
    writer.write(bytes).catch(() => {});
    writer.close().catch(() => {});
    const reader = stream.readable.getReader();
    const parts = [];
    let length = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        length += value.length;
    }
    const out = new Uint8Array(length);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }
    return out;
}

function netplayHex8(n) {
    return (n >>> 0).toString(16).padStart(8, '0');
}

// kind: 'offer' | 'answer'; sdp: the session description text. opts.compression: a
// CompressionStream class or null (default: the browser's, if it has one)
async function encodeNetplayCode(kind, sdp, opts) {
    const CS = opts && 'compression' in opts ? opts.compression : (typeof CompressionStream !== 'undefined' ? CompressionStream : null);
    let bytes = netplayTextBytes(sdp);
    let mode = 'R';
    if (CS) {
        try {
            bytes = await netplayStreamBytes(new CS('deflate-raw'), bytes);
            mode = 'Z';
        } catch (err) {
            bytes = netplayTextBytes(sdp);
        }
    }
    const body = [NETPLAY_CODE_PREFIX, kind === 'offer' ? 'O' : 'A', mode, netplayBase64url(bytes)].join('.');
    return body + '.' + netplayHex8(netplayTextHash(body));
}

// Returns the SDP text of a code; throws an Error with a German message when the code is
// not a netplay code, is damaged / incomplete or of the wrong kind.
async function decodeNetplayCode(code, expectKind, opts) {
    const DS = opts && 'decompression' in opts ? opts.decompression : (typeof DecompressionStream !== 'undefined' ? DecompressionStream : null);
    const text = String(code || '').replace(/\s+/g, '');
    if (!text) throw new Error('Kein Code eingefügt.');
    const parts = text.split('.');
    if (parts[0] !== NETPLAY_CODE_PREFIX || parts.length !== 5) {
        throw new Error('Das ist kein Netplay-Code dieses Emulators (oder er ist unvollständig kopiert).');
    }
    const [, k, mode, payload, check] = parts;
    const body = parts.slice(0, 4).join('.');
    if (check.toLowerCase() !== netplayHex8(netplayTextHash(body))) {
        throw new Error('Der Code ist beschädigt oder unvollständig (Prüfsumme stimmt nicht). Bitte komplett neu kopieren.');
    }
    const kind = k === 'O' ? 'offer' : k === 'A' ? 'answer' : '';
    if (!kind || (mode !== 'Z' && mode !== 'R') || !/^[A-Za-z0-9_-]*$/.test(payload)) {
        throw new Error('Das ist kein gültiger Netplay-Code.');
    }
    if (expectKind && kind !== expectKind) {
        throw new Error(expectKind === 'offer' ?
            'Das ist ein Antwort-Code. Hier gehört der Code des Hosts hin.' :
            'Das ist der Code eines Hosts. Hier gehört der Antwort-Code des Mitspielers hin.');
    }
    let bytes;
    try {
        bytes = netplayFromBase64url(payload);
        if (mode === 'Z') {
            if (!DS) throw new Error('nodecomp');
            bytes = await netplayStreamBytes(new DS('deflate-raw'), bytes);
        }
    } catch (err) {
        if (err && err.message === 'nodecomp') throw new Error('Dieser Browser kann den gepackten Code nicht entpacken (DecompressionStream fehlt).');
        throw new Error('Der Code lässt sich nicht entpacken (beschädigt).');
    }
    const sdp = netplayBytesText(bytes);
    if (!/^v=0/.test(sdp)) throw new Error('Der Code enthält keine Verbindungsbeschreibung.');
    return sdp;
}

// ---------------------------------------------------------------------------
// Session (protocol and lockstep), transport independent.
// channel: { send(text), close(), isOpen, onopen, onmessage(text), onclose } - the session
// sets the three handlers.
// hooks: saveState() -> payload (JSON-able), loadState(payload, role), syncHash() -> uint32,
//        onStart(session, resync), onEnd(why, session), onDesync(frame, session),
//        onResume(frame, session), onStatus(text, session)
// ---------------------------------------------------------------------------
class NetplaySession {
    constructor(opts) {
        this.role = opts.role === 'guest' ? 'guest' : 'host';
        this.channel = opts.channel;
        this.romHash = opts.romHash;
        this.romName = opts.romName || '';
        this.delay = clampNetplayDelay(opts.delay === undefined ? NETPLAY_DEFAULT_DELAY : opts.delay);
        this.hooks = opts.hooks || {};
        this.hashInterval = opts.hashInterval || NETPLAY_HASH_INTERVAL;
        this.selfLoad = opts.selfLoad !== false;     // host loads its own sent state too (same start on both sides)
        this.now = opts.now || (() => Date.now());
        this.phase = 'connecting';                   // connecting -> handshake -> running -> ended
        this.endReason = '';
        this.peerName = '';
        this.epoch = 0;
        this.frame = 0;                              // next session frame to emulate
        this.sentUpTo = -1;                          // last frame whose local input was sent
        this.local = new Map();
        this.remote = new Map();
        this.localHashes = new Map();
        this.remoteHashes = new Map();
        this.pendingFlags = 0;
        this.pausedAt = -1;                          // frame after which the last synchronised pause happened
        this.resumedFrom = -1;                       // a pause flag at or before this frame is already over
        this.desyncFrame = -1;
        this.waitingSince = -1;
        this.chunks = [];
        this.stats = { waits: 0, sent: 0, received: 0, resyncs: 0 };
        this.lastRecv = this.now();
        this.lastSent = this.lastRecv;
        const ch = this.channel;
        ch.onopen = () => this.opened();
        ch.onmessage = (text) => this.receive(text);
        ch.onclose = () => this.end('closed');
        if (ch.isOpen) this.opened();
    }

    get running() { return this.phase === 'running'; }
    get ended() { return this.phase === 'ended'; }

    status(text) {
        if (this.hooks.onStatus) this.hooks.onStatus(text, this);
    }

    opened() {
        if (this.phase !== 'connecting') return;
        this.phase = 'handshake';
        this.lastRecv = this.now();
        this.send({ t: 'hello', v: NETPLAY_VERSION, role: this.role, rom: this.romHash, name: this.romName });
        this.status('Verbunden, prüfe das Spiel ...');
    }

    // ---- sending ----
    send(msg) {
        this.sendText(JSON.stringify(msg));
    }

    sendText(text) {
        if (this.phase === 'ended') return;
        try {
            if (text.length <= NETPLAY_CHUNK) {
                this.channel.send(text);
            } else {
                const n = Math.ceil(text.length / NETPLAY_CHUNK);
                for (let i = 0; i < n; i++) {
                    this.channel.send(JSON.stringify({ t: 'c', i, n, d: text.slice(i * NETPLAY_CHUNK, (i + 1) * NETPLAY_CHUNK) }));
                }
            }
            this.stats.sent++;
            this.lastSent = this.now();
        } catch (err) {
            this.end('closed');
        }
    }

    // ---- receiving ----
    receive(text) {
        if (this.phase === 'ended') return;
        if (this.phase === 'connecting') this.opened();
        this.lastRecv = this.now();
        let msg;
        try {
            msg = JSON.parse(text);
        } catch (err) {
            return;
        }
        if (!msg || typeof msg !== 'object') return;
        this.stats.received++;
        switch (msg.t) {
            case 'c':
                if (msg.i !== this.chunks.length) { this.chunks = []; return; }
                this.chunks.push(String(msg.d));
                if (this.chunks.length >= msg.n) {
                    const whole = this.chunks.join('');
                    this.chunks = [];
                    this.receive(whole);
                }
                return;
            case 'hello': this.onHello(msg); return;
            case 'state': if (this.role === 'guest') this.onState(msg); return;
            case 'i':
                if (this.running && msg.e === this.epoch && Number.isInteger(msg.f)) this.remote.set(msg.f, msg.b | 0);
                return;
            case 'h':
                if (this.running && msg.e === this.epoch) {
                    this.remoteHashes.set(msg.f, msg.h >>> 0);
                    this.compare(msg.f);
                }
                return;
            case 'resync':
                if (this.role === 'host' && this.running) this.sendState();
                return;
            case 'resume':
                this.resumedFrom = Math.max(this.resumedFrom, msg.f | 0);
                if (this.hooks.onResume) this.hooks.onResume(msg.f | 0, this);
                return;
            case 'bye':
                this.end(msg.why === 'rom' || msg.why === 'version' || msg.why === 'role' ? msg.why : 'peer', msg.name);
                return;
            default:
                return;                              // 'p' (keepalive) and unknown types
        }
    }

    onHello(msg) {
        if (this.phase !== 'handshake') return;
        this.peerName = String(msg.name || '');
        if (msg.v !== NETPLAY_VERSION) { this.close('version'); return; }
        if (msg.role === this.role) { this.close('role'); return; }
        if (msg.rom !== this.romHash) { this.close('rom'); return; }
        if (this.role === 'host') this.sendState();
        else this.status('Verbunden, warte auf den Spielstand des Hosts ...');
    }

    // Host: (re)starts the session from the current state
    sendState() {
        const resync = this.epoch > 0;
        this.epoch++;
        if (resync) this.stats.resyncs++;
        const text = JSON.stringify({ t: 'state', e: this.epoch, d: this.delay, s: this.hooks.saveState ? this.hooks.saveState() : null });
        this.sendText(text);
        if (this.phase === 'ended') return;
        if (this.selfLoad && this.hooks.loadState) this.hooks.loadState(JSON.parse(text).s, 'host');
        this.begin();
        if (this.hooks.onStart) this.hooks.onStart(this, resync);
    }

    onState(msg) {
        if (this.phase !== 'handshake' && this.phase !== 'running') return;
        const resync = this.phase === 'running';
        if (resync) this.stats.resyncs++;
        this.epoch = msg.e | 0;
        this.delay = clampNetplayDelay(msg.d);
        if (this.hooks.loadState) this.hooks.loadState(msg.s, 'guest');
        this.begin();
        if (this.hooks.onStart) this.hooks.onStart(this, resync);
    }

    begin() {
        this.phase = 'running';
        this.frame = 0;
        this.local.clear();
        this.remote.clear();
        for (let f = 0; f < this.delay; f++) {
            this.local.set(f, 0);
            this.remote.set(f, 0);
        }
        this.sentUpTo = this.delay - 1;
        this.localHashes.clear();
        this.remoteHashes.clear();
        this.pendingFlags = 0;
        this.pausedAt = -1;
        this.resumedFrom = -1;
        this.desyncFrame = -1;
        this.waitingSince = -1;
    }

    // ---- lockstep ----
    // Sends the local input for frame + delay (once) and returns the inputs of the next frame:
    // {frame, p1, p2, flags}, or null while the other player's input is still missing.
    nextInputs(buttons) {
        if (!this.running) return null;
        const target = this.frame + this.delay;
        while (this.sentUpTo < target) {
            const f = ++this.sentUpTo;
            const word = (buttons & 0xFF) | this.pendingFlags;
            this.pendingFlags = 0;
            this.local.set(f, word);
            this.send({ t: 'i', e: this.epoch, f, b: word });
            if (!this.running) return null;
        }
        const r = this.remote.get(this.frame);
        if (r === undefined) {
            if (this.waitingSince < 0) {
                this.waitingSince = this.now();
                this.stats.waits++;
            }
            return null;
        }
        this.waitingSince = -1;
        const l = this.local.get(this.frame) | 0;
        const host = this.role === 'host';
        return { frame: this.frame, p1: (host ? l : r) & 0xFF, p2: (host ? r : l) & 0xFF, flags: (l | r) & NETPLAY_FLAGS };
    }

    // Call after the frame returned by nextInputs() has been emulated
    frameDone() {
        const f = this.frame;
        this.local.delete(f);
        this.remote.delete(f);
        this.frame++;
        if ((f + 1) % this.hashInterval === 0 && this.hooks.syncHash && this.running) {
            const h = this.hooks.syncHash() >>> 0;
            this.localHashes.set(f, h);
            this.send({ t: 'h', e: this.epoch, f, h });
            this.compare(f);
        }
    }

    compare(f) {
        if (!this.localHashes.has(f) || !this.remoteHashes.has(f)) return;
        const same = this.localHashes.get(f) === this.remoteHashes.get(f);
        this.localHashes.delete(f);
        this.remoteHashes.delete(f);
        if (!same && this.desyncFrame < 0) {
            this.desyncFrame = f;
            if (this.hooks.onDesync) this.hooks.onDesync(f, this);
        }
    }

    // milliseconds the session has been waiting for the other player (0 = not waiting)
    waitingFor(now) {
        return this.running && this.waitingSince >= 0 ? Math.max(0, now - this.waitingSince) : 0;
    }

    requestFlag(flag) {
        this.pendingFlags |= flag & NETPLAY_FLAGS;
    }

    // A pause flag of `frame`: true unless a resume for this pause already arrived
    shouldPause(frame) {
        if (frame <= this.resumedFrom) return false;
        this.pausedAt = frame;
        return true;
    }

    resume() {
        const f = this.pausedAt;
        this.resumedFrom = Math.max(this.resumedFrom, f);
        this.send({ t: 'resume', f });
    }

    requestResync() {
        if (!this.running) return;
        if (this.role === 'host') this.sendState();
        else this.send({ t: 'resync' });
    }

    // Keepalive and timeout; call regularly (also while paused)
    poll(now) {
        if (this.phase !== 'handshake' && this.phase !== 'running') return;
        if (now - this.lastRecv > NETPLAY_TIMEOUT_MS) {
            this.close('timeout');
            return;
        }
        if (now - this.lastSent >= NETPLAY_PING_MS) this.send({ t: 'p' });
    }

    // Ends the session and tells the other side why
    close(why) {
        if (this.phase === 'ended') return;
        if (this.phase === 'handshake' || this.phase === 'running') this.send({ t: 'bye', why, name: this.romName });
        this.end(why);
    }

    end(why, peerName) {
        if (this.phase === 'ended') return;
        this.phase = 'ended';
        this.endReason = why;
        if (peerName !== undefined) this.peerName = String(peerName || '');
        try {
            this.channel.close();
        } catch (err) {
            // already closed
        }
        if (this.hooks.onEnd) this.hooks.onEnd(why, this);
    }
}

function netplayEndText(why, session) {
    const peer = session && session.peerName ? ` (beim Mitspieler: ${session.peerName})` : '';
    switch (why) {
        case 'rom': return 'Verschiedene Spiele' + peer + ': Beide müssen genau dieselbe ROM laden. Netplay abgelehnt.';
        case 'version': return 'Der Mitspieler hat eine andere Version dieses Emulators. Netplay abgelehnt.';
        case 'role': return 'Beide Seiten sind Host. Einer bietet das Spiel an, der andere tritt bei.';
        case 'timeout': return 'Keine Antwort vom Mitspieler (Zeitüberschreitung). Netplay beendet.';
        case 'closed': return 'Verbindung zum Mitspieler getrennt. Weiter als Einzelspieler.';
        case 'peer': return 'Der Mitspieler hat die Sitzung beendet. Weiter als Einzelspieler.';
        case 'romchange': return 'Spiel gewechselt, Netplay beendet.';
        default: return 'Netplay beendet.';
    }
}

// ---------------------------------------------------------------------------
// WebRTC transport (same interface as the channel above)
// ---------------------------------------------------------------------------
function netplayWaitIce(pc, ms) {
    return new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') { resolve(); return; }
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') finish(); });
        pc.addEventListener('icecandidate', (e) => { if (!e || !e.candidate) finish(); });
        setTimeout(finish, ms);
    });
}

class RtcLink {
    constructor(PC, config) {
        this.pc = new PC(config);
        this.dc = null;
        this.isOpen = false;
        this.closed = false;
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.pc.addEventListener('connectionstatechange', () => {
            const s = this.pc.connectionState;
            if (s === 'failed' || s === 'closed') this.lost();
        });
    }

    attach(dc) {
        this.dc = dc;
        dc.onopen = () => {
            if (this.closed || this.isOpen) return;
            this.isOpen = true;
            if (this.onopen) this.onopen();
        };
        dc.onmessage = (e) => {
            if (!this.closed && this.onmessage && typeof e.data === 'string') this.onmessage(e.data);
        };
        dc.onclose = () => this.lost();
        if (dc.readyState === 'open') dc.onopen();
    }

    // Host: the offer code (waits for ICE gathering so the code holds every candidate)
    async createOffer() {
        this.attach(this.pc.createDataChannel('nes-netplay', { ordered: true }));
        const offer = await this.pc.createOffer();
        await this.pc.setLocalDescription(offer);
        await netplayWaitIce(this.pc, NETPLAY_ICE_TIMEOUT_MS);
        return encodeNetplayCode('offer', this.pc.localDescription.sdp);
    }

    // Guest: takes the host's code, returns the answer code
    async createAnswer(offerCode) {
        const sdp = await decodeNetplayCode(offerCode, 'offer');
        this.pc.addEventListener('datachannel', (e) => this.attach(e.channel));
        await this.pc.setRemoteDescription({ type: 'offer', sdp });
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        await netplayWaitIce(this.pc, NETPLAY_ICE_TIMEOUT_MS);
        return encodeNetplayCode('answer', this.pc.localDescription.sdp);
    }

    // Host: the guest's answer code; the data channel opens when the connection stands
    async acceptAnswer(answerCode) {
        const sdp = await decodeNetplayCode(answerCode, 'answer');
        await this.pc.setRemoteDescription({ type: 'answer', sdp });
    }

    send(text) {
        if (!this.dc || this.dc.readyState !== 'open') throw new Error('Datenkanal ist nicht offen');
        this.dc.send(text);
    }

    // Closes the channel; queued messages (bye) are still sent, the connection goes a moment later
    close() {
        if (this.closed) return;
        this.closed = true;
        this.isOpen = false;
        try { if (this.dc) this.dc.close(); } catch (err) { /* closed */ }
        setTimeout(() => { try { this.pc.close(); } catch (err) { /* closed */ } }, 300);
    }

    lost() {
        if (this.closed) return;
        this.closed = true;
        this.isOpen = false;
        try { this.pc.close(); } catch (err) { /* closed */ }
        if (this.onclose) this.onclose();
    }
}

// ===========================================================================
// Part 2: browser UI (uses the globals of js/main.js and js/dialogs.js)
// ===========================================================================
let netplay = null;                   // NetplaySession while connecting or playing
let netplayPaused = false;            // paused by a synchronised pause (both sides stand at the same frame)
let netplayBatteryBlocked = false;    // guest: battery RAM / disk now belong to the host's state, not stored
let netplayStash = null;              // cheats and breakpoints set aside during a session
let netplayDelay = NETPLAY_DEFAULT_DELAY;
let netplaySilentEnd = false;

// Buttons that are disabled while a session runs (their actions would desync the two sides)
const NETPLAY_LOCKED_IDS = ['btn-rewind', 'btn-rewind-mobile', 'btn-ff', 'btn-ff-mobile', 'btn-load', 'btn-load-mobile',
    'btn-region', 'btn-cheats', 'btn-debug', 'btn-state-import'];

function netplaySupported() {
    return typeof RTCPeerConnection !== 'undefined';
}

function netplayActive() {
    return !!(netplay && netplay.running);
}

// true (and a message) when `what` is not allowed during a session
function netplayBlocked(what) {
    if (!netplayActive()) return false;
    setStatus(what + ' ist während einer Netplay-Sitzung gesperrt.', true);
    return true;
}

function initNetplayUi() {
    const ok = netplaySupported();
    for (const id of ['btn-netplay', 'btn-netplay-mobile']) {
        const btn = $(id);
        btn.addEventListener('click', () => openDialog('dlg-netplay'));
        if (!ok) {
            btn.disabled = true;
            btn.title = 'Netplay braucht WebRTC (RTCPeerConnection), das dieser Browser nicht anbietet.';
        }
    }
    if (!ok) $('btn-netplay').textContent = 'KEIN NETPLAY';
    $('btn-np-host').addEventListener('click', netplayHost);
    $('btn-np-connect').addEventListener('click', netplayConnect);
    $('btn-np-join').addEventListener('click', netplayJoin);
    $('btn-np-copy-offer').addEventListener('click', () => netplayCopy('np-offer'));
    $('btn-np-copy-answer').addEventListener('click', () => netplayCopy('np-answer'));
    $('btn-np-resync').addEventListener('click', netplayResync);
    $('btn-np-end').addEventListener('click', () => netplayStop(false));
    $('np-delay').addEventListener('change', (e) => {
        netplayDelay = clampNetplayDelay(e.target.value);
        if (netplay && !netplay.running && netplay.role === 'host') netplay.delay = netplayDelay;
    });
    if (typeof setInterval === 'function') setInterval(() => netplayPoll(performance.now()), NETPLAY_PING_MS);
    renderNetplayDialog();
}

function setNetplayStatus(text, isError) {
    const el = $('np-status');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
}

function netplayReadyToStart() {
    if (!netplaySupported()) {
        setNetplayStatus('Dieser Browser kann kein WebRTC (RTCPeerConnection fehlt).', true);
        return false;
    }
    if (!nes || !romHash) {
        setNetplayStatus('Zuerst das Spiel laden. Beide Spieler brauchen genau dieselbe ROM.', true);
        return false;
    }
    return true;
}

function netplayCreateSession(role, link) {
    netplay = new NetplaySession({
        role, channel: link, romHash, romName, delay: netplayDelay,
        now: () => performance.now(),
        hooks: {
            saveState: netplaySaveState,
            loadState: netplayLoadState,
            syncHash: () => netplaySyncHash(nes),
            onStart: netplayStarted,
            onEnd: netplayEnded,
            onDesync: netplayDesyncFound,
            onResume: netplayRemoteResume,
            onStatus: (text, s) => { if (s === netplay) setNetplayStatus(text); }
        }
    });
    return netplay;
}

async function netplayHost() {
    if (!netplayReadyToStart()) return;
    netplayStop(true);
    $('np-offer').value = '';
    $('np-answer').value = '';
    const link = new RtcLink(RTCPeerConnection, NETPLAY_RTC_CONFIG);
    const session = netplayCreateSession('host', link);
    renderNetplayDialog();
    setNetplayStatus('Code wird erzeugt (Netzwerkadressen werden gesammelt) ...');
    try {
        const code = await link.createOffer();
        if (netplay !== session) return;
        $('np-offer').value = code;
        setNetplayStatus('1. Diesen Code dem Mitspieler schicken. 2. Seinen Antwort-Code einfügen und VERBINDEN drücken.');
    } catch (err) {
        if (netplay !== session) return;
        netplayStop(true);
        setNetplayStatus('Code konnte nicht erzeugt werden: ' + (err && err.message), true);
    }
    renderNetplayDialog();
}

async function netplayConnect() {
    const session = netplay;
    if (!session || session.role !== 'host' || session.phase !== 'connecting') {
        setNetplayStatus('Zuerst SPIEL ANBIETEN drücken und den Code verschicken.', true);
        return;
    }
    try {
        await session.channel.acceptAnswer($('np-answer-in').value);
        if (netplay === session && session.phase === 'connecting') setNetplayStatus('Verbinde ...');
    } catch (err) {
        if (netplay === session) setNetplayStatus(err && err.message, true);
    }
}

async function netplayJoin() {
    if (!netplayReadyToStart()) return;
    const code = $('np-offer-in').value;
    try {
        await decodeNetplayCode(code, 'offer');       // a bad code gives its message before anything starts
    } catch (err) {
        setNetplayStatus(err.message, true);
        return;
    }
    netplayStop(true);
    $('np-answer').value = '';
    const link = new RtcLink(RTCPeerConnection, NETPLAY_RTC_CONFIG);
    const session = netplayCreateSession('guest', link);
    renderNetplayDialog();
    setNetplayStatus('Antwort-Code wird erzeugt ...');
    try {
        const answer = await link.createAnswer(code);
        if (netplay !== session) return;
        $('np-answer').value = answer;
        setNetplayStatus('Diesen Antwort-Code dem Host schicken. Die Verbindung startet, sobald er ihn eingefügt hat.');
    } catch (err) {
        if (netplay !== session) return;
        netplayStop(true);
        setNetplayStatus('Der Code passt nicht: ' + (err && err.message), true);
    }
    renderNetplayDialog();
}

function netplayCopy(id) {
    const field = $(id);
    const text = field.value;
    if (!text) return;
    const done = () => setNetplayStatus('Code kopiert. Jetzt dem Mitspieler schicken (Chat, Mail).');
    const manual = () => {
        if (field.select) field.select();
        setNetplayStatus('Bitte den Code markieren und selbst kopieren (Strg+C).', true);
    };
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, manual);
        return;
    }
    if (field.select) field.select();
    try {
        if (document.execCommand && document.execCommand('copy')) { done(); return; }
    } catch (err) {
        // fall through
    }
    manual();
}

// silent: no message (used before a new attempt)
function netplayStop(silent) {
    if (!netplay) return;
    netplaySilentEnd = !!silent;
    netplay.close('local');
    netplaySilentEnd = false;
}

function netplayResync() {
    if (!netplayActive()) return;
    netplay.requestResync();
    setNetplayStatus(netplay.role === 'host' ? 'Spielstand neu gesendet.' : 'Neuer Spielstand beim Host angefordert ...');
}

function netplayPoll(now) {
    if (netplay) netplay.poll(now);
}

// ---- hooks of the session ----
function netplaySaveState() {
    return { state: nes.saveState(), oam: !!(nes.ppu && nes.ppu.oamCorruption), name: romName };
}

function netplayLoadState(payload, role) {
    nes.loadState(payload.state);
    if (nes.ppu) nes.ppu.oamCorruption = !!payload.oam;    // the host's accuracy options for the session
    if (role === 'guest') netplayBatteryBlocked = true;     // the battery RAM is the host's now: never stored here
    refreshFrameMs();                                       // the state brings the host's region
    resetRewind();
    if (isFdsGame()) {
        diskTarget = nes.fdsCurrentSide();
        updateDiskButtons();
    }
}

function netplayStarted(session, resync) {
    if (session !== netplay) return;
    if (!netplayStash) netplaySetAside();
    ffToggled = false;
    updateSpeedState();
    netplayPaused = false;
    updateNetplayUi();
    const who = session.role === 'host' ? 'SPIELER 1 (HOST)' : 'SPIELER 2';
    if (resync) {
        setStatus('Netplay neu synchronisiert');
        showOsd('NEU SYNCHRONISIERT');
        setNetplayStatus('Neu synchronisiert, beide Seiten haben wieder denselben Stand.');
        return;
    }
    setStatus(`Netplay läuft: du bist ${who}, Eingabeverzögerung ${session.delay} Bilder`);
    setNetplayStatus(`Verbunden. Du bist ${who}.`);
    showOsd('NETPLAY: ' + who, 2500);
    // the debugger could step frames outside the lockstep, the cheats list is set aside: close them too
    for (const id of ['dlg-netplay', 'dlg-debug', 'dlg-cheats', 'dlg-more']) closeDialog(id);
}

function netplayEnded(why, session) {
    if (session !== netplay) return;
    const wasRunning = !!netplayStash;
    netplay = null;
    if (wasRunning) netplayRestore();
    if (netplayPaused) {
        netplayPaused = false;
        if (nes && nes.paused && !anyDialogOpen()) setPaused(false);
    }
    updateNetplayUi();
    if (netplaySilentEnd) return;
    let text = netplayEndText(why, session);
    if (wasRunning && session.role === 'guest') text += ' Der Batteriespeicher dieses Spielstands gehört dem Host und wird hier nicht gespeichert.';
    setStatus(text, why !== 'local');
    setNetplayStatus(text, why !== 'local');
    if (wasRunning) showOsd('NETPLAY BEENDET', 2500);
}

function netplayDesyncFound(frame, session) {
    if (session !== netplay) return;
    const text = `Desync: die beiden Spiele laufen seit Bild ${frame} auseinander. Im Netplay-Dialog NEU SYNCHRONISIEREN drücken.`;
    setStatus(text, true);
    setNetplayStatus(text, true);
    updateNetplayUi();
}

function netplayRemoteResume() {
    if (!netplayPaused) return;
    netplayPaused = false;
    if (anyDialogOpen()) dialogPaused = true;               // resumes when the dialog closes
    else if (document.hidden) autoPaused = true;            // resumes when the tab is visible again
    else {
        setPaused(false);
        setStatus('Running: ' + romName);
    }
}

// Cheats and breakpoints act on one side only: set aside for the session (not stored), back afterwards
function netplaySetAside() {
    netplayStash = { cheats: cheats.list, breakpoints: Array.from(dbg.breakpoints) };
    if (cheats.list.length) {
        cheats.list = [];
        cheats.rebuild();
        updateCheatsButton();
    }
    if (netplayStash.breakpoints.length) dbg.clearBreakpoints();
}

function netplayRestore() {
    const stash = netplayStash;
    netplayStash = null;
    if (!stash) return;
    if (stash.cheats.length) {
        cheats.list = stash.cheats;
        cheats.rebuild();
        updateCheatsButton();
    }
    for (const pc of stash.breakpoints) dbg.addBreakpoint(pc);
    applyAccuracyOptions();                                 // own CPU/PPU alignment and OAM option again
}

// ---- hooks of main.js ----
// One frame of a session (main.js advanceFrame): false while waiting for the other player
function netplayFrame() {
    const session = netplay;
    const inp = session.nextInputs(combinedButtons(P1));    // every player plays with his own player-1 controls
    if (!inp) return false;
    if (inp.flags & NETPLAY_FLAG_RESET) nes.reset();
    if ((inp.flags & NETPLAY_FLAG_DISK) && isFdsGame()) applyDiskCycle();
    nes.controller1.setButtons(inp.p1);
    nes.controller2.setButtons(inp.p2);
    nes.stepFrame();
    frameCount++;
    session.frameDone();
    if ((inp.flags & NETPLAY_FLAG_PAUSE) && netplay === session && session.shouldPause(inp.frame)) {
        netplayPaused = true;
        setPaused(true);
        setStatus('Pausiert (für beide Spieler). Weiter mit PAUSE.');
    }
    return true;
}

// PAUSE during a session: pauses both sides at the same frame; resuming resumes both
function netplayTogglePause() {
    if (nes.paused) {
        netplay.resume();
        netplayPaused = false;
        autoPaused = false;
        setPaused(false);
        setStatus('Running: ' + romName);
    } else {
        netplay.requestFlag(NETPLAY_FLAG_PAUSE);
        showOsd('PAUSE');
    }
}

function netplayRequestReset() {
    netplay.requestFlag(NETPLAY_FLAG_RESET);
    setStatus('Reset für beide Spieler');
}

function netplayRequestDisk() {
    netplay.requestFlag(NETPLAY_FLAG_DISK);
}

// A new ROM (or a restart of the game) ends the session
function netplayRomChanged() {
    if (netplay) netplay.close('romchange');
}

function netplayWaiting(now) {
    return !!(netplay && nes && !nes.paused && netplay.waitingFor(now) >= NETPLAY_WAIT_OSD_MS);
}

// ---- UI state ----
function updateNetplayUi() {
    const on = netplayActive();
    if (on) {
        for (const id of NETPLAY_LOCKED_IDS) $(id).disabled = true;
    } else {
        setRomButtonsEnabled(!!(nes && romHash));
        $('btn-state-import').disabled = !romHash;
    }
    renderSlots();
    const desync = on && netplay.desyncFrame >= 0;
    for (const id of ['btn-netplay', 'btn-netplay-mobile']) {
        $(id).classList.toggle('active', on && !desync);
        $(id).classList.toggle('warn', desync);
    }
    renderNetplayDialog();
}

function renderNetplayDialog() {
    const ok = netplaySupported();
    const on = netplayActive();
    const connecting = !!netplay && !on;
    $('np-game').textContent = romHash ? romName : 'Kein Spiel geladen - beide Spieler laden zuerst dieselbe ROM.';
    $('btn-np-host').disabled = !ok || !romHash || on;
    $('btn-np-join').disabled = !ok || !romHash || on;
    $('btn-np-connect').disabled = !(connecting && netplay.role === 'host');
    $('btn-np-resync').disabled = !on;
    $('btn-np-end').disabled = !netplay;
    $('np-delay').disabled = on;
    $('np-delay').value = String(on ? netplay.delay : netplayDelay);
    $('btn-np-copy-offer').disabled = !$('np-offer').value;
    $('btn-np-copy-answer').disabled = !$('np-answer').value;
}
