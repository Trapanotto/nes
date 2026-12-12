#!/usr/bin/env node
// ============================================================================
// UI self-test for the front end (js/input.js, js/storage.js, js/rewind.js,
// js/dialogs.js, js/main.js; no browser needed).
// Runs the scripts in a vm context with a stubbed DOM, localStorage, rAF clock
// and a fake NES, then checks frame pacing (incl. PAL and fast-forward), battery
// saves (incl. .sav export/import), save-state slots (incl. migration of the old
// single save, IndexedDB backend, files, import validation), keyboard handling
// and key / gamepad remapping for both players, gamepads, region choice,
// visibility pausing, rewind (ring buffer, restore order, memory bound), display
// options and error messages.
// Usage: node tools/ui-selftest.js
// ============================================================================
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FRONT_END = ['input', 'storage', 'rewind', 'dialogs', 'main'].map((f) => path.join(__dirname, '..', 'js', f + '.js'));
const SRAM_SIZE = 8192;
const INDEX_HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

// Same hash as main.js (FNV-1a 32-bit, 8 hex digits)
function fnv1a32(bytes) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash ^= bytes[i];
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

// Minimal iNES image: 1 x 16 KB PRG, 1 x 8 KB CHR, body filled from a seed
function makeRom(seed, battery) {
    const bytes = new Uint8Array(16 + 16384 + 8192);
    bytes.set([0x4e, 0x45, 0x53, 0x1a, 1, 1, battery ? 0x02 : 0x00, 0]);
    for (let i = 16; i < bytes.length; i++) bytes[i] = (i * 31 + seed * 7) & 0xff;
    return bytes;
}

// Minimal FDS image: fwNES header + `sides` x 65500 bytes, each side starting with a disk info block
function makeFds(seed, sides) {
    const bytes = new Uint8Array(16 + sides * 65500);
    bytes.set([0x46, 0x44, 0x53, 0x1a, sides]);
    for (let i = 16; i < bytes.length; i += 97) bytes[i] = (i * 13 + seed) & 0xff;
    for (let s = 0; s < sides; s++) {
        const o = 16 + s * 65500;
        bytes[o] = 0x01;
        bytes.set(Array.from('*NINTENDO-HVC*', (c) => c.charCodeAt(0)), o + 1);
        bytes.set([0x01, 0x41 + seed, 0x42, 0x43, 0x20, 0, s & 1, s >> 1], o + 0x0F);   // maker, name, type, ver, side, disk
    }
    return bytes;
}

// Stand-in for the user's FDS BIOS: 8 KB of our own bytes with a reset vector into $E000-$FFFF
function makeBios(resetVector = 0xE000) {
    const bytes = new Uint8Array(8192);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + 3) & 0xff;
    bytes[0x1FFC] = resetVector & 0xff;
    bytes[0x1FFD] = resetVector >> 8;
    return bytes;
}

const NTSC_FRAME_RATE = 60.0988;
const PAL_FRAME_RATE = 50.007;

// Minimal gamepad in the Gamepad API shape: pressed standard buttons and two axes
function makePad(pressedButtons = [], axes = [0, 0]) {
    const buttons = [];
    for (let i = 0; i < 17; i++) buttons.push({ pressed: pressedButtons.includes(i) });
    return { buttons, axes };
}

class FakeNES {
    constructor() {
        FakeNES.instances++;
        this.running = false;
        this.paused = false;
        this.frames = 0;
        this.region = 'ntsc';
        this.frameRate = NTSC_FRAME_RATE;
        this.loadCalls = [];          // opts of every loadROM call
        this.setRegionCalls = [];     // region of every setRegion call
        this.loadedFrames = [];       // `frames` of every loaded state (rewind order)
        this.ppu = { frameBuffer: new Uint32Array(256 * 240), oamCorruption: false };
        this.alignment = 0;
        this.apu = {
            audioContext: null,
            holdCalls: [],
            initAudio() { this.initCalls = (this.initCalls || 0) + 1; },
            setMuted(m) { this.muted = m; },
            setVolume(v) { this.volume = v; },
            holdOutput(on) { this.held = on; this.holdCalls.push(on); }
        };
        this.controller1 = { buttons: 0, setButtons(b) { this.buttons = b; } };
        this.controller2 = { buttons: 0, setButtons(b) { this.buttons = b; } };
        this.mapper = null;
        this.writeSram = null;
        this.firstPrgByte = undefined;
    }
    setAlignment(a) { this.alignment = a; }


    // ---- Famicom Disk System (same API as js/nes.js) ----
    setFdsBios(bytes) {
        if (bytes.length !== 8192) throw new Error('FDS BIOS must be 8192 bytes');
        this.bios = bytes;
    }
    isFDS() { return !!this.fds; }
    fdsSideCount() { return this.fds ? this.fds.sides : 0; }
    fdsCurrentSide() { return this.fds ? this.fds.side : -1; }
    fdsInsert(n) { this.fds.inserts.push(n); this.fds.side = n; return true; }
    fdsEject() { this.fds.ejects++; this.fds.side = -1; }
    fdsWriteCount() { return this.fds ? this.fds.writes : 0; }
    getDiskChanges() { return this.fds ? this.fds.changes : null; }
    setDiskChanges(d) { this.fds.restored = d; this.fds.changes = d; return true; }
    getDiskData() { return this.fds ? this.fds.image.slice() : null; }
    setDiskData(data) {
        if (!this.fds || data.length !== this.fds.image.length) return false;
        this.fds.image = new Uint8Array(data);
        this.fds.changes = { v: 1, sides: [{ side: 0, len: 1, runs: [[0, 'AA==']] }] };
        this.fds.writes++;
        return true;
    }

    loadROM(buffer, opts) {
        this.loadCalls.push(opts);
        const h = new Uint8Array(buffer.slice(0, 16));
        if (h[0] === 0x46 && h[1] === 0x44 && h[2] === 0x53 && h[3] === 0x1a) {
            if (!this.bios) {
                const err = new Error('FDS image needs the FDS BIOS (8 KB): call setFdsBios() first');
                err.code = 'FDS_BIOS_MISSING';
                throw err;
            }
            const image = new Uint8Array(buffer.slice(0));
            this.fds = { sides: h[4], side: 0, writes: 0, changes: null, restored: undefined, inserts: [], ejects: 0, image };
            this.mapper = { battery: false, prgRam: new Uint8Array(32768) };
            this.applyRegion('ntsc');
            return { prgSize: 0, chrSize: 0, mapper: 20, mirroring: 'FDS', region: this.region, fds: true, sides: h[4] };
        }
        this.fds = null;
        if (h[0] !== 0x4e || h[1] !== 0x45 || h[2] !== 0x53 || h[3] !== 0x1a) {
            throw new Error('Invalid NES file');
        }
        this.mapper = { battery: !!(h[6] & 0x02), prgRam: new Uint8Array(8192) };
        if ((h[6] >> 4) === 5) {                                  // MMC5: 64 KB battery RAM, prgRam = its first 8 KB
            const all = new Uint8Array(65536);
            this.mapper = { battery: !!(h[6] & 0x02), prgRam: all.subarray(0, 8192), batteryRam: all };
        }
        // Like the core today: 'auto' detects NTSC, explicit choices are used as given
        this.applyRegion(opts && opts.region === 'pal' ? 'pal' : 'ntsc');
        return { prgSize: h[4] * 16384, chrSize: h[5] * 8192, mapper: 0, mirroring: 'Horizontal', region: this.region };
    }

    applyRegion(region) {
        this.region = region;
        this.frameRate = region === 'pal' ? PAL_FRAME_RATE : NTSC_FRAME_RATE;
    }

    setRegion(region) {
        this.setRegionCalls.push(region);
        this.applyRegion(region);
    }

    reset() { this.resets = (this.resets || 0) + 1; }

    stepFrame() {
        if (this.firstPrgByte === undefined) this.firstPrgByte = this.mapper.prgRam[0];
        if (this.writeSram !== null) this.mapper.prgRam[0] = this.writeSram;
        this.frames++;
        return this.ppu.frameBuffer;
    }

    saveState() { return { frames: this.frames, ram: [1, 2, 3], cpu: { pc: 1 }, ppu: { v: 2 } }; }
    // Like the core: the same state with typed-array copies (frames also in the bytes, so deltas are not empty)
    saveSnapshot() {
        const ram = new Uint8Array(2048);
        ram[0] = this.frames & 0xff; ram[1] = this.frames >> 8; ram[100 + (this.frames % 50)] = 1;
        return { frames: this.frames, ram, cpu: { pc: 1 }, ppu: { v: 2, oam: new Uint16Array([this.frames, 7]) } };
    }
    loadState(state) {
        this.loaded = state;
        this.loadedFrames.push(state.frames);
    }
}
FakeNES.instances = 0;

class FakeFileReader {
    readAsArrayBuffer(file) {
        this.result = file.buffer;
        this.onload();
    }
}

// In-memory IndexedDB with the small part of the API storage.js uses (async like the real one)
function makeFakeIdb(options = {}) {
    const data = new Map();
    const later = (fn) => setImmediate(fn);
    const idb = {
        data,
        open() {
            const req = {};
            later(() => {
                if (options.failOpen) { req.onerror && req.onerror(); return; }
                const db = {
                    objectStoreNames: { contains: () => idb.created },
                    createObjectStore() { idb.created = true; },
                    close() {},
                    transaction() {
                        const tx = {};
                        let pending = 0;
                        const done = () => { if (--pending === 0) later(() => tx.oncomplete && tx.oncomplete()); };
                        const op = (fn) => {
                            const r = {};
                            pending++;
                            later(() => {
                                if (options.quota && fn.write) {
                                    const e = new Error('quota'); e.name = 'QuotaExceededError';
                                    tx.error = e;
                                    tx.onerror && tx.onerror();
                                    return;
                                }
                                r.result = fn();
                                r.onsuccess && r.onsuccess();
                                done();
                            });
                            return r;
                        };
                        const write = (fn) => { fn.write = true; return op(fn); };
                        tx.objectStore = () => ({
                            get: (k) => op(() => (data.has(k) ? JSON.parse(JSON.stringify(data.get(k))) : undefined)),
                            put: (v, k) => write(() => { data.set(k, JSON.parse(JSON.stringify(v))); return k; }),
                            delete: (k) => write(() => { data.delete(k); })
                        });
                        return tx;
                    }
                };
                req.result = db;
                if (!idb.created) req.onupgradeneeded && req.onupgradeneeded();
                req.onsuccess && req.onsuccess();
            });
            return req;
        }
    };
    return idb;
}

function createEnv(preset = {}, options = {}) {
    let now = 0;
    const rafQueue = [];
    const downloads = [];
    const elements = {};

    function makeEl(id, tag = 'BUTTON') {
        const listeners = {};
        const classes = new Set();
        const attrs = {};
        const el = {
            tagName: tag,
            textContent: '',
            disabled: false,
            isContentEditable: false,
            value: '',
            checked: false,
            open: false,
            children: [],
            clientWidth: 0,
            clientHeight: 0,
            style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
            classList: {
                add: (c) => classes.add(c),
                remove: (c) => classes.delete(c),
                toggle: (c, force) => {
                    const on = force === undefined ? !classes.has(c) : !!force;
                    if (on) classes.add(c); else classes.delete(c);
                    return on;
                },
                contains: (c) => classes.has(c)
            },
            set className(v) { classes.clear(); for (const c of String(v).split(/\s+/)) if (c) classes.add(c); },
            get className() { return Array.from(classes).join(' '); },
            setAttribute(k, v) { attrs[k] = String(v); },
            getAttribute(k) { return k in attrs ? attrs[k] : null; },
            removeAttribute(k) { delete attrs[k]; },
            appendChild(c) { this.children.push(c); c.parentElement = this; return c; },
            remove() {},
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
            dispatch(type, ev = {}) { for (const fn of listeners[type] || []) fn(ev); },
            listeners,
            setPointerCapture() {},
            focus() {},
            blur() { this.blurred = (this.blurred || 0) + 1; },
            click() {
                this.clicks = (this.clicks || 0) + 1;
                if (this.download !== undefined) downloads.push({ name: this.download, blob: blobs.get(this.href) });
                else this.dispatch('click', {});
            },
            showModal() { this.open = true; },
            close() { if (!this.open) return; this.open = false; this.dispatch('close', {}); },
            getContext() {
                return {
                    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                    putImageData(img, x, y) { this.puts = (this.puts || 0) + 1; this.lastY = y; }
                };
            },
            parentElement: null
        };
        let elId = id;
        Object.defineProperty(el, 'id', {
            get: () => elId,
            set: (v) => { elId = v; elements[v] = el; }
        });
        return el;
    }

    const el = (id) => elements[id] || (elements[id] = makeEl(id));
    // static texts of index.html the scripts read (key legend)
    for (const m of INDEX_HTML.matchAll(/<span class="key" id="([^"]+)">([^<]*)<\/span>/g)) el(m[1]).textContent = m[2];
    el('screen').height = 240;
    el('screen').width = 256;

    const blobs = new Map();
    let blobCount = 0;
    class FakeBlob {
        constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; }
    }

    const document = makeEl('document');
    Object.assign(document, {
        hidden: false,
        fullscreenElement: null,
        body: makeEl('body'),
        getElementById: el,
        querySelector: () => el('wrapper'),
        createElement: (tag) => makeEl(undefined, String(tag).toUpperCase())
    });

    const window = makeEl('window');
    window.devicePixelRatio = 1;

    const store = new Map(Object.entries(preset));   // localStorage content before the page starts
    const localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { localStorage.writes.push(k); store.set(k, String(v)); },
        removeItem: (k) => { localStorage.removed.push(k); store.delete(k); },
        writes: [],
        removed: []
    };

    let pads = [];                 // what navigator.getGamepads() returns
    const sandbox = {
        window,
        document,
        localStorage,
        navigator: { getGamepads: () => pads },
        performance: { now: () => now },
        requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
        setTimeout: (fn, ms) => (ms >= 1000 ? 0 : setTimeout(fn, ms)),   // long timers (URL revoke, IDB open timeout) never fire
        FileReader: FakeFileReader,
        Blob: FakeBlob,
        URL: {
            createObjectURL: (b) => { const u = 'blob:' + (++blobCount); blobs.set(u, b); return u; },
            revokeObjectURL: () => {}
        },
        TextDecoder,
        NES: FakeNES,
        // one realm like a browser page: objects and typed arrays created by the scripts and by the test compare equal
        Math, Object, Array, JSON, Error, Set, Map, Promise, Date, ArrayBuffer, DataView,
        Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        console
    };
    if (options.idb) sandbox.indexedDB = options.idb;
    const context = vm.createContext(sandbox);
    for (const file of FRONT_END) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: path.basename(file) });

    // Behave like the browser: run init() on DOMContentLoaded
    window.dispatch('DOMContentLoaded', {});

    const env = {
        context,
        document,
        window,
        localStorage,
        downloads,
        get: (expr) => vm.runInContext(expr, context),
        get now() { return now; },
        el,
        // Fire all rAF callbacks queued so far at timestamp t
        tick(t) {
            now = t;
            const callbacks = rafQueue.splice(0);
            for (const cb of callbacks) cb(t);
        },
        load(bytes, name = 'test.nes') {
            document.getElementById('rom-file').dispatch('change', {
                target: { files: [{ name, buffer: bytes.buffer }], value: 'x' }
            });
        },
        // a file chosen in one of the file inputs (rom-file, state-file, sav-file, disk-file)
        pick(inputId, bytes, name) {
            document.getElementById(inputId).dispatch('change', {
                target: { files: [{ name, buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }], value: 'x' }
            });
        },
        drop(bytes, name) {
            window.dispatch('drop', {
                dataTransfer: { types: ['Files'], files: [{ name, buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) }] },
                preventDefault() {}
            });
        },
        key(code, extra = {}) {
            const ev = Object.assign({ code, repeat: false, preventDefault() { this.prevented = true; }, target: { tagName: 'BODY' } }, extra);
            document.dispatch('keydown', ev);
            return ev;
        },
        keyUp(code) {
            document.dispatch('keyup', { code, preventDefault() {}, target: { tagName: 'BODY' } });
        },
        click(id) {
            document.getElementById(id).dispatch('click', {});
        },
        change(id, props) {
            const target = document.getElementById(id);
            Object.assign(target, props);
            target.dispatch('change', { target });
            target.dispatch('input', { target });
        },
        setPads(list) {
            pads = list;
        },
        status() {
            return document.getElementById('status-text');
        },
        // Advance the clock at a given refresh rate for `ms` milliseconds
        run(hz, ms) {
            const step = 1000 / hz;
            const start = now;
            const count = Math.round(ms / step);
            for (let i = 1; i <= count; i++) this.tick(start + i * step);
        }
    };
    return env;
}

// Lets pending promises (storage) and fake IndexedDB callbacks finish
async function settle(rounds = 6) {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

function textOf(blob) {
    return blob.parts.map((p) => (typeof p === 'string' ? p : Buffer.from(p).toString('latin1'))).join('');
}

const tests = [];
function test(name, fn) {
    tests.push({ name, fn });
}

// ----------------------------------------------------------------------------
test('frame pacing: ~60.1 emulated frames per second at 60/75/144/240 Hz', () => {
    for (const hz of [60, 75, 144, 240]) {
        const env = createEnv();
        env.tick(0);
        env.load(makeRom(1, false));
        env.run(hz, 2000);
        const frames = env.get('nes').frames;
        const expected = 2000 / (1000 / 60.0988);
        assert.ok(Math.abs(frames - expected) <= 1.5, `${hz} Hz: ${frames} frames, expected about ${expected.toFixed(1)}`);
    }
});

test('frame pacing: a stalled tab does not burst more than 3 frames per callback', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(1, false));
    env.tick(10000);   // 10 s stall, clamped to 100 ms
    const frames = env.get('nes').frames;
    assert.ok(frames <= 6, `stall produced ${frames} frames`);
});

test('one NES instance is reused for later ROM loads', () => {
    const before = FakeNES.instances;
    const env = createEnv();
    env.load(makeRom(1, false));
    env.load(makeRom(2, false), 'second.nes');
    assert.strictEqual(FakeNES.instances - before, 1);
});

test('battery RAM is restored before the first frame and persisted on change', () => {
    const rom = makeRom(3, true);
    const hash = fnv1a32(rom);
    const saved = new Uint8Array(SRAM_SIZE);
    saved[0] = 0x42;
    const env = createEnv();
    env.localStorage.setItem('nes_sram_' + hash, Buffer.from(saved).toString('base64'));
    env.tick(0);
    env.load(rom);
    env.tick(16.7);
    assert.strictEqual(env.get('nes').firstPrgByte, 0x42);

    env.get('nes').mapper.prgRam[0] = 0x99;   // the game writes to save RAM
    env.run(60, 2500);
    const stored = Buffer.from(env.localStorage.getItem('nes_sram_' + hash), 'base64');
    assert.strictEqual(stored[0], 0x99);

    const writesBefore = env.localStorage.writes.filter((k) => k.startsWith('nes_sram_')).length;
    env.run(60, 6000);   // no change: no further writes
    const writesAfter = env.localStorage.writes.filter((k) => k.startsWith('nes_sram_')).length;
    assert.strictEqual(writesAfter, writesBefore);
});

test('save states are stored per ROM and refused for another ROM', async () => {
    const romA = makeRom(4, false);
    const romB = makeRom(5, false);
    const hashA = fnv1a32(romA);
    const hashB = fnv1a32(romB);
    const env = createEnv();
    env.tick(0);
    await settle();

    env.load(romA, 'a.nes');
    env.key('F2', { preventDefault() {} });
    await settle();
    assert.ok(env.localStorage.getItem('nes_state_' + hashA), 'slot 1 saved under the old per-ROM key');
    assert.strictEqual(env.status().textContent, 'Slot 1 gespeichert');

    env.load(romB, 'b.nes');
    await settle();
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 1 ist leer (kein Spielstand für dieses Spiel)');
    assert.strictEqual(env.status().classList.contains('error'), true);
    assert.strictEqual(env.get('nes').loaded, undefined);

    // A state of game A placed under game B's key must be refused
    env.localStorage.setItem('nes_state_' + hashB, env.localStorage.getItem('nes_state_' + hashA));
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Der Spielstand gehört zu einem anderen Spiel');
    assert.strictEqual(env.get('nes').loaded, undefined);
});

test('state of the same ROM loads again', async () => {
    const rom = makeRom(6, false);
    const env = createEnv();
    env.tick(0);
    env.load(rom);
    env.key('F2');
    await settle();
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 1 geladen');
    assert.strictEqual(env.get('nes').loaded.frames, 0);
});

test('keyboard: P ignores key-repeat, Ctrl combos are ignored', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(7, false));
    env.key('KeyP', { repeat: true });
    assert.strictEqual(env.get('nes').paused, false);
    env.key('KeyP');
    assert.strictEqual(env.get('nes').paused, true);
    env.key('KeyP', { repeat: true });
    assert.strictEqual(env.get('nes').paused, true);
    env.key('KeyP');
    assert.strictEqual(env.get('nes').paused, false);

    env.key('KeyP', { ctrlKey: true });
    assert.strictEqual(env.get('nes').paused, false, 'Ctrl+P must not pause');
});

test('keyboard: typing into an input does not press game buttons', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(8, false));
    env.key('KeyX', { target: { tagName: 'INPUT' } });
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons & 1, 0);
});

test('d-pad: left and right together are cleared', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(9, false));
    env.key('ArrowLeft');
    env.key('ArrowRight');
    env.key('KeyX');
    env.tick(16.7);
    const buttons = env.get('nes').controller1.buttons;
    assert.strictEqual(buttons & ((1 << 6) | (1 << 7)), 0);
    assert.strictEqual(buttons & 1, 1, 'A is still pressed');
});

test('visibility: auto-pause when hidden, resume only if it was running', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(10, false));

    env.document.hidden = true;
    env.document.dispatch('visibilitychange', {});
    assert.strictEqual(env.get('nes').paused, true);
    env.document.hidden = false;
    env.document.dispatch('visibilitychange', {});
    assert.strictEqual(env.get('nes').paused, false);

    env.key('KeyP');                // user pauses manually
    env.document.hidden = true;
    env.document.dispatch('visibilitychange', {});
    env.document.hidden = false;
    env.document.dispatch('visibilitychange', {});
    assert.strictEqual(env.get('nes').paused, true, 'manual pause survives tab switch');
});

test('mute toggles on the APU when available', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(11, false));
    env.key('KeyM');
    assert.strictEqual(env.get('nes').apu.muted, true);
    assert.strictEqual(env.document.getElementById('btn-mute').textContent, 'UNMUTE');
});

test('invalid file shows a visible error in status-text', () => {
    const env = createEnv();
    env.load(new Uint8Array(Buffer.from('definitely not a rom padding padding padding')), 'bad.nes');
    assert.match(env.status().textContent, /^Could not load bad\.nes: Invalid NES file/);
    assert.strictEqual(env.status().classList.contains('error'), true);
});

test('ROM buttons are disabled until a ROM is loaded', () => {
    const env = createEnv();
    assert.strictEqual(env.document.getElementById('btn-pause').disabled, true);
    assert.strictEqual(env.document.getElementById('btn-save-mobile').disabled, true);
    env.load(makeRom(12, false));
    assert.strictEqual(env.document.getElementById('btn-pause').disabled, false);
    assert.strictEqual(env.document.getElementById('btn-load-mobile').disabled, false);
});

test('player 2 keys drive controller2 only', () => {
    const cases = [['KeyI', 4], ['KeyK', 5], ['KeyJ', 6], ['KeyL', 7], ['KeyH', 0], ['KeyG', 1], ['KeyY', 2], ['KeyT', 3]];
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(13, false));
    for (const [code, bit] of cases) {
        env.key(code);
        env.tick(env.now + 16.7);
        const nes = env.get('nes');
        assert.strictEqual(nes.controller2.buttons, 1 << bit, `${code} -> controller2`);
        assert.strictEqual(nes.controller1.buttons, 0, `${code} must not reach controller1`);
        env.keyUp(code);
        env.tick(env.now + 16.7);
    }
});

test('player 1 and player 2 keys are pressed at the same time', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(13, false));
    env.key('KeyX');
    env.key('KeyH');
    env.tick(16.7);
    const nes = env.get('nes');
    assert.strictEqual(nes.controller1.buttons, 1 << 0);
    assert.strictEqual(nes.controller2.buttons, 1 << 0);
});

test('d-pad: opposite directions are cleared per player', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(9, false));
    const LEFT = 1 << 6;
    const RIGHT = 1 << 7;

    env.key('ArrowLeft');
    env.key('KeyL');                 // player 2 right, player 1 left: not a conflict
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, LEFT);
    assert.strictEqual(env.get('nes').controller2.buttons, RIGHT);

    env.key('ArrowRight');           // player 1 left + right: both cleared
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 0);
    assert.strictEqual(env.get('nes').controller2.buttons, RIGHT);

    env.key('KeyJ');                 // player 2 left + right: both cleared
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('nes').controller2.buttons, 0);
});

test('gamepads: first pad is player 1, second pad is player 2', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(13, false));
    env.setPads([makePad([0]), makePad([2])]);   // A on pad 1, B on pad 2
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 1 << 0);
    assert.strictEqual(env.get('nes').controller2.buttons, 1 << 1);

    // A disconnected slot is skipped: the only connected pad is player 1
    env.setPads([null, makePad([0])]);
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 1 << 0);
    assert.strictEqual(env.get('nes').controller2.buttons, 0);
});

test('gamepads: stick of the second pad uses the dead zone and drives player 2', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(13, false));
    env.setPads([makePad([]), makePad([], [0.9, 0.2])]);   // right beyond the dead zone, y inside it
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 0);
    assert.strictEqual(env.get('nes').controller2.buttons, 1 << 7);
});

test('pacing: 50.007 fps region gives ~50 frames per second at 60 and 144 Hz', () => {
    for (const hz of [60, 144]) {
        const env = createEnv();
        env.tick(0);
        env.load(makeRom(14, false));
        env.click('btn-region');   // AUTO -> NTSC
        env.click('btn-region');   // NTSC -> PAL
        assert.strictEqual(env.get('nes').frameRate, PAL_FRAME_RATE);
        const before = env.get('nes').frames;
        env.run(hz, 2000);
        const frames = env.get('nes').frames - before;
        const expected = 2000 * PAL_FRAME_RATE / 1000;
        assert.ok(Math.abs(frames - expected) <= 1.5, `${hz} Hz: ${frames} frames, expected about ${expected.toFixed(1)}`);
    }
});

test('region button cycles AUTO -> NTSC -> PAL -> AUTO and reloads for AUTO', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(15, false));
    const label = () => env.document.getElementById('btn-region').textContent;
    const nes = () => env.get('nes');
    assert.strictEqual(label(), 'REGION: AUTO');
    assert.strictEqual(nes().loadCalls[0].region, 'auto');

    env.click('btn-region');
    assert.strictEqual(label(), 'REGION: NTSC');
    assert.deepStrictEqual(nes().setRegionCalls, ['ntsc']);
    assert.strictEqual(nes().resets, 1);

    env.click('btn-region');
    assert.strictEqual(label(), 'REGION: PAL');
    assert.deepStrictEqual(nes().setRegionCalls, ['ntsc', 'pal']);
    assert.strictEqual(nes().frameRate, PAL_FRAME_RATE);

    env.click('btn-region');   // back to AUTO: the ROM is loaded again with region 'auto'
    assert.strictEqual(label(), 'REGION: AUTO');
    assert.strictEqual(nes().loadCalls.length, 2);
    assert.strictEqual(nes().loadCalls[1].region, 'auto');
    assert.strictEqual(nes().frameRate, NTSC_FRAME_RATE);
});

test('region: explicit choice is passed to loadROM when a ROM is loaded', () => {
    const rom = makeRom(16, false);
    const env = createEnv();
    env.tick(0);
    env.load(rom, 'a.nes');
    env.click('btn-region');
    env.click('btn-region');   // PAL
    env.load(rom, 'a.nes');    // same ROM again
    const last = env.get('nes').loadCalls[env.get('nes').loadCalls.length - 1];
    assert.strictEqual(last.region, 'pal');
    assert.strictEqual(env.get('nes').frameRate, PAL_FRAME_RATE);
});

test('region choice is remembered per ROM and removed again on AUTO', () => {
    const romA = makeRom(17, false);
    const romB = makeRom(18, false);
    const hashA = fnv1a32(romA);
    const hashB = fnv1a32(romB);
    const env = createEnv();
    env.tick(0);
    const label = () => env.document.getElementById('btn-region').textContent;
    const lastRegion = () => {
        const calls = env.get('nes').loadCalls;
        return calls[calls.length - 1].region;
    };

    env.load(romA, 'a.nes');
    env.click('btn-region');
    env.click('btn-region');   // PAL
    assert.strictEqual(env.localStorage.getItem('nes_region_' + hashA), 'pal');

    env.load(romB, 'b.nes');   // another ROM starts on AUTO
    assert.strictEqual(label(), 'REGION: AUTO');
    assert.strictEqual(lastRegion(), 'auto');
    assert.strictEqual(env.localStorage.getItem('nes_region_' + hashB), null);

    env.load(romA, 'a.nes');   // back to ROM A: PAL again
    assert.strictEqual(label(), 'REGION: PAL');
    assert.strictEqual(lastRegion(), 'pal');
    assert.strictEqual(env.get('nes').frameRate, PAL_FRAME_RATE);

    env.click('btn-region');   // PAL -> AUTO: the stored choice is removed
    assert.strictEqual(env.localStorage.getItem('nes_region_' + hashA), null);
    assert.ok(env.localStorage.removed.includes('nes_region_' + hashA));
    env.load(romA, 'a.nes');
    assert.strictEqual(label(), 'REGION: AUTO');
});

test('region: storage errors do not stop a ROM from loading', () => {
    const env = createEnv();
    env.tick(0);
    env.localStorage.getItem = () => { throw new Error('storage disabled'); };
    env.localStorage.setItem = () => { throw new Error('storage disabled'); };
    env.load(makeRom(19, false));
    assert.strictEqual(env.get('nes').running, true);
    assert.match(env.status().textContent, /^Running: /);
    env.click('btn-region');   // choice is kept in memory even if it cannot be stored
    assert.strictEqual(env.document.getElementById('btn-region').textContent, 'REGION: NTSC');
});

// ---------------------------------------------------------------- Famicom Disk System
test('FDS: loading without BIOS shows a German error; dropping the BIOS stores it and starts the game', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeFds(1, 2), 'game.fds');
    assert.match(env.status().textContent, /^FDS-BIOS fehlt: game\.fds ist ein Famicom-Disk-System-Spiel/);
    assert.strictEqual(env.status().classList.contains('error'), true);
    assert.strictEqual(env.get('nes').running, false);
    assert.strictEqual(env.document.getElementById('btn-disk').classList.contains('hidden'), true);

    const bios = makeBios();
    env.load(bios, 'disksys.rom');                  // drag & drop / Load ROM of the 8 KB file
    assert.strictEqual(env.localStorage.getItem('nes_fds_bios'), Buffer.from(bios).toString('base64'));
    assert.match(env.status().textContent, /^Running: game\.fds \(FDS, 2 Diskseiten\)/);
    assert.strictEqual(env.get('nes').running, true);
    assert.strictEqual(env.get('nes').bios.length, 8192);
    assert.strictEqual(env.document.getElementById('btn-bios').textContent, 'FDS-BIOS OK');
    assert.strictEqual(env.document.getElementById('btn-bios').classList.contains('loaded'), true);
});

test('FDS: the stored BIOS is used on the next visit', () => {
    const bios = makeBios();
    // localStorage already holds the BIOS when the page starts
    const env2 = createEnv({ nes_fds_bios: Buffer.from(bios).toString('base64') });
    assert.strictEqual(env2.document.getElementById('btn-bios').textContent, 'FDS-BIOS OK');
    env2.tick(0);
    env2.load(makeFds(2, 1), 'one.fds');
    assert.match(env2.status().textContent, /^Running: one\.fds \(FDS, 1 Diskseite\)/);
    assert.deepStrictEqual(Array.from(env2.get('nes').bios.slice(0, 16)), Array.from(bios.slice(0, 16)));
});

test('FDS: the BIOS picker rejects wrong files and accepts an 8 KB BIOS', () => {
    const env = createEnv();
    const pick = (bytes, name) => env.document.getElementById('bios-file').dispatch('change', {
        target: { files: [{ name, buffer: bytes.buffer }], value: 'x' }
    });
    pick(new Uint8Array(4000), 'small.bin');
    assert.match(env.status().textContent, /^Keine FDS-BIOS-Datei: small\.bin hat 4000 Bytes, erwartet werden 8192/);
    assert.strictEqual(env.localStorage.getItem('nes_fds_bios'), null);
    pick(makeBios(0x1234), 'junk.bin');
    assert.match(env.status().textContent, /^Keine FDS-BIOS-Datei: junk\.bin/);
    assert.strictEqual(env.localStorage.getItem('nes_fds_bios'), null);
    pick(makeBios(), 'bios.bin');
    assert.ok(env.localStorage.getItem('nes_fds_bios'));
    assert.match(env.status().textContent, /^FDS-BIOS geladen \(bios\.bin\)/);
    assert.strictEqual(env.status().classList.contains('error'), false);
});

test('FDS: DISK button only for FDS games; cycles 1A -> 1B -> eject -> 1A', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(makeRom(30, false), 'cart.nes');
    const btn = env.document.getElementById('btn-disk');
    const mobile = env.document.getElementById('btn-disk-mobile');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden for cartridges');
    env.load(makeFds(3, 2), 'two.fds');
    assert.strictEqual(btn.classList.contains('hidden'), false);
    assert.strictEqual(mobile.classList.contains('hidden'), false);
    assert.strictEqual(btn.textContent, 'DISK: 1A');
    assert.strictEqual(mobile.textContent, '\u{1F4BE} 1A');
    env.click('btn-disk');
    assert.strictEqual(btn.textContent, 'DISK: 1B');
    assert.deepStrictEqual(env.get('nes').fds.inserts, [1]);
    assert.strictEqual(env.status().textContent, 'Disk eingelegt: Seite 1B');
    env.click('btn-disk-mobile');
    assert.strictEqual(btn.textContent, 'DISK: LEER');
    assert.strictEqual(env.get('nes').fds.ejects, 1);
    assert.strictEqual(env.status().textContent, 'Disk ausgeworfen');
    env.click('btn-disk');
    assert.strictEqual(btn.textContent, 'DISK: 1A');
    assert.deepStrictEqual(env.get('nes').fds.inserts, [1, 0]);
    env.load(makeRom(31, false), 'cart2.nes');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden again for the next cartridge');
});

test('FDS: disk writes are stored per game, only when written, and restored on the next load', () => {
    const fds = makeFds(4, 2);
    const hash = fnv1a32(fds);
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(fds, 'save.fds');
    env.run(60, 2500);
    assert.strictEqual(env.localStorage.getItem('nes_fds_disk_' + hash), null, 'nothing written yet');
    const changes = { v: 1, sides: [{ side: 0, len: 81920, runs: [[4000, 'AQID']] }] };
    const nes = env.get('nes');
    nes.fds.writes = 42;                            // the game saved to disk
    nes.fds.changes = changes;
    env.run(60, 2500);
    assert.deepStrictEqual(JSON.parse(env.localStorage.getItem('nes_fds_disk_' + hash)), changes);
    const count = env.localStorage.writes.filter((k) => k.startsWith('nes_fds_disk_')).length;
    env.run(60, 6000);
    assert.strictEqual(env.localStorage.writes.filter((k) => k.startsWith('nes_fds_disk_')).length, count, 'no rewrite without new disk writes');

    env.load(makeFds(5, 1), 'other.fds');             // another game: nothing restored
    assert.strictEqual(env.get('nes').fds.restored, undefined);
    env.load(fds, 'save.fds');                        // same game again: restored before the first frame
    assert.deepStrictEqual(env.get('nes').fds.restored, changes);
});

test('FDS: full storage while saving disk data shows a message', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(makeFds(6, 1), 'full.fds');
    env.localStorage.setItem = () => { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; };
    const nes = env.get('nes');
    nes.fds.writes = 1;
    nes.fds.changes = { v: 1, sides: [{ side: 0, len: 81920, runs: [[1, 'AA==']] }] };
    env.run(60, 2500);
    assert.strictEqual(env.status().textContent, 'Disk-Daten nicht gespeichert: der Browser-Speicher ist voll');
    assert.strictEqual(env.status().classList.contains('error'), true);
});

test('FDS: loading a save state updates the disk side and stores its disk data', async () => {
    const fds = makeFds(7, 2);
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(fds, 'st.fds');
    env.key('F2');
    await settle();
    const nes = env.get('nes');
    nes.fds.side = 1;                               // the state's side and disk contents
    nes.fds.changes = { v: 1, sides: [{ side: 1, len: 81920, runs: [[9, 'AA==']] }] };
    env.key('F4');
    await settle();
    assert.strictEqual(env.document.getElementById('btn-disk').textContent, 'DISK: 1B');
    assert.deepStrictEqual(JSON.parse(env.localStorage.getItem('nes_fds_disk_' + fnv1a32(fds))), nes.fds.changes);
});

// ---------------------------------------------------------------- save-state slots
test('slots: F2/F4 act on the chosen slot; slot n > 1 has its own key; the select shows date or LEER', async () => {
    const rom = makeRom(40, false);
    const hash = fnv1a32(rom);
    const env = createEnv();
    env.tick(0);
    env.load(rom, 'slots.nes');
    await settle();
    const select = env.el('slot-select');
    assert.strictEqual(select.children.length, 8);
    assert.strictEqual(select.children[2].textContent, 'SLOT 3 · LEER');

    env.change('slot-select', { value: '3' });
    assert.ok(select.blurred >= 1, 'select gives the keys back to the game');
    assert.strictEqual(env.localStorage.getItem('nes_slot'), '3');
    env.get('nes').frames = 77;
    env.key('F2');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 3 gespeichert');
    const rec = JSON.parse(env.localStorage.getItem(`nes_state_${hash}_3`));
    assert.strictEqual(rec.slot, 3);
    assert.strictEqual(rec.romHash, hash);
    assert.strictEqual(rec.state.frames, 77);
    assert.strictEqual(env.localStorage.getItem('nes_state_' + hash), null, 'slot 1 untouched');
    assert.match(select.children[2].textContent, /^SLOT 3 · \d\d\.\d\d\. \d\d:\d\d$/);
    assert.strictEqual(env.el('osd').textContent, 'SLOT 3 GESPEICHERT');

    env.key('Comma');                 // slot -
    assert.strictEqual(select.value, '2');
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 2 ist leer (kein Spielstand für dieses Spiel)');
    env.key('Period');                // slot +
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 3 geladen');
    assert.strictEqual(env.get('nes').loaded.frames, 77);

    env.change('slot-select', { value: '1' });
    env.key('Comma');                 // wraps around
    assert.strictEqual(select.value, '8');

    const env2 = createEnv({ nes_slot: env.localStorage.getItem('nes_slot') });   // the slot choice is remembered
    assert.strictEqual(env2.el('slot-select').value, '8');
});

test('slots: the old single save state is slot 1 (localStorage backend)', async () => {
    const rom = makeRom(41, false);
    const hash = fnv1a32(rom);
    const old = { frames: 5, ram: [1], cpu: { pc: 1 }, ppu: {}, romHash: hash };     // format of the old main.js
    const env = createEnv({ ['nes_state_' + hash]: JSON.stringify(old) });
    env.tick(0);
    env.load(rom, 'old.nes');
    await settle();
    assert.strictEqual(env.el('slot-select').children[0].textContent, 'SLOT 1 · ALTER STAND');
    env.key('F4');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 1 geladen');
    assert.strictEqual(env.get('nes').loaded.frames, 5);
});

test('slots: IndexedDB backend; the old save is moved into slot 1 once and removed from localStorage', async () => {
    const rom = makeRom(42, false);
    const hash = fnv1a32(rom);
    const old = { frames: 9, ram: [1], cpu: { pc: 1 }, ppu: {}, romHash: hash };
    const idb = makeFakeIdb();
    const env = createEnv({ ['nes_state_' + hash]: JSON.stringify(old) }, { idb });
    await settle();
    assert.strictEqual(env.get('stateStore.kind'), 'indexedDB');
    env.tick(0);
    env.load(rom, 'idb.nes');
    await settle(20);
    assert.strictEqual(env.localStorage.getItem('nes_state_' + hash), null, 'old key removed');
    assert.strictEqual(idb.data.get(hash + ':1').state.frames, 9);
    env.key('F4');
    await settle(20);
    assert.strictEqual(env.status().textContent, 'Slot 1 geladen');
    assert.strictEqual(env.get('nes').loaded.frames, 9);

    env.change('slot-select', { value: '2' });
    env.get('nes').frames = 33;
    env.key('F2');
    await settle(20);
    assert.strictEqual(idb.data.get(hash + ':2').state.frames, 33);
    assert.strictEqual(env.localStorage.writes.filter((k) => k.startsWith('nes_state_')).length, 0, 'nothing in localStorage');

    // a second migration does not overwrite slot 1
    env.localStorage.setItem('nes_state_' + hash, JSON.stringify(Object.assign({}, old, { frames: 1 })));
    env.load(rom, 'idb.nes');
    await settle(20);
    assert.strictEqual(idb.data.get(hash + ':1').state.frames, 9);
});

test('slots: IndexedDB that cannot be opened falls back to localStorage', async () => {
    const env = createEnv({}, { idb: makeFakeIdb({ failOpen: true }) });
    await settle();
    assert.strictEqual(env.get('stateStore.kind'), 'localStorage');
    const rom = makeRom(43, false);
    env.load(rom);
    env.key('F2');
    await settle();
    assert.ok(env.localStorage.getItem('nes_state_' + fnv1a32(rom)));
});

test('slots: full storage gives a German message (localStorage and IndexedDB)', async () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(44, false));
    await settle();
    env.localStorage.setItem = () => { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; };
    env.key('F2');
    await settle();
    assert.strictEqual(env.status().textContent, 'Slot 1 nicht gespeichert: der Browser-Speicher ist voll');
    assert.strictEqual(env.status().classList.contains('error'), true);

    const env2 = createEnv({}, { idb: makeFakeIdb({ quota: true }) });
    await settle();
    env2.load(makeRom(44, false));
    await settle(20);
    env2.key('F2');
    await settle(20);
    assert.strictEqual(env2.status().textContent, 'Slot 1 nicht gespeichert: der Browser-Speicher ist voll');
});

// ---------------------------------------------------------------- state files
test('state files: export downloads the slot; import checks the game and loads into the current slot', async () => {
    const romA = makeRom(45, false), romB = makeRom(46, false);
    const env = createEnv();
    env.tick(0);
    env.load(romA, 'Game A.nes');
    env.get('nes').frames = 12;
    env.key('F2');
    await settle();
    env.click('slot-export-1');
    await settle();
    assert.strictEqual(env.downloads.length, 1);
    assert.strictEqual(env.downloads[0].name, 'Game A - Slot 1.nesstate');
    const fileText = textOf(env.downloads[0].blob);
    const file = JSON.parse(fileText);
    assert.strictEqual(file.format, 'nes-js-savestate');
    assert.strictEqual(file.romHash, fnv1a32(romA));
    assert.strictEqual(file.state.frames, 12);

    env.click('slot-export-4');       // empty slot
    await settle();
    assert.strictEqual(env.downloads.length, 1);
    assert.strictEqual(env.status().textContent, 'Slot 4 ist leer, nichts zu exportieren');

    // import into slot 4 via the dialog's file input
    env.change('slot-select', { value: '4' });
    env.pick('state-file', Buffer.from(fileText), 'Game A - Slot 1.nesstate');
    await settle();
    assert.strictEqual(env.status().textContent, 'Spielstand importiert (Slot 4)');
    assert.strictEqual(env.get('nes').loaded.frames, 12);
    assert.strictEqual(JSON.parse(env.localStorage.getItem(`nes_state_${fnv1a32(romA)}_4`)).state.frames, 12);

    // the same file while another game runs: refused with a clear message, nothing loaded
    env.load(romB, 'Game B.nes');
    env.get('nes').loaded = undefined;
    env.drop(Buffer.from(fileText), 'Game A - Slot 1.nesstate');          // drag & drop
    await settle();
    assert.strictEqual(env.status().textContent,
        'Game A - Slot 1.nesstate: Der Spielstand gehört zu einem anderen Spiel (Game A.nes) und passt nicht zu Game B.nes.');
    assert.strictEqual(env.status().classList.contains('error'), true);
    assert.strictEqual(env.get('nes').loaded, undefined);

    env.pick('state-file', Buffer.from('{"something": "else"}'), 'x.json');
    await settle();
    assert.strictEqual(env.status().textContent, 'x.json: Keine Spielstand-Datei dieses Emulators.');
    env.pick('state-file', Buffer.from('{ broken'), 'y.nesstate');
    await settle();
    assert.strictEqual(env.status().textContent, 'y.nesstate: Keine Spielstand-Datei (kein gültiges JSON).');
});

test('state files: import without a loaded game asks for the game first', async () => {
    const env = createEnv();
    const file = JSON.stringify({ format: 'nes-js-savestate', v: 1, romHash: 'abcd1234', state: { cpu: {}, ppu: {} } });
    env.drop(Buffer.from(file), 's.nesstate');
    await settle();
    assert.strictEqual(env.status().textContent, 's.nesstate: Bitte zuerst das passende Spiel laden, dann den Spielstand importieren.');
});

// ---------------------------------------------------------------- battery saves (.sav)
test('.sav: export gives the raw 8 KB; import checks the size, stores and restarts the game', async () => {
    const rom = makeRom(47, true);
    const hash = fnv1a32(rom);
    const env = createEnv();
    env.tick(0);
    env.load(rom, 'Zelda.nes');
    env.get('nes').mapper.prgRam[5] = 0x55;
    env.click('btn-sav-export');
    assert.strictEqual(env.downloads.length, 1);
    assert.strictEqual(env.downloads[0].name, 'Zelda.sav');
    const exported = env.downloads[0].blob.parts[0];
    assert.strictEqual(exported.length, 8192);
    assert.strictEqual(exported[5], 0x55);

    env.pick('sav-file', new Uint8Array(100), 'short.sav');
    assert.strictEqual(env.status().textContent, 'short.sav hat 100 Bytes, erwartet werden 8192 Bytes (Batteriespeicher).');

    const sav = new Uint8Array(8192);
    sav[0] = 0x42; sav[8191] = 0x24;
    const loadsBefore = env.get('nes').loadCalls.length;
    env.drop(sav, 'other-emulator.sav');                         // drag & drop works too
    assert.strictEqual(env.status().textContent, 'Batteriespeicher importiert, Spiel neu gestartet');
    assert.strictEqual(env.get('nes').loadCalls.length, loadsBefore + 1, 'game restarted');
    const stored = Buffer.from(env.localStorage.getItem('nes_sram_' + hash), 'base64');
    assert.strictEqual(stored[0], 0x42);
    assert.strictEqual(stored[8191], 0x24);
    assert.strictEqual(env.get('nes').mapper.prgRam[0], 0x42, 'restored into the restarted game');

    env.load(makeRom(48, false), 'nobattery.nes');
    env.click('btn-sav-export');
    assert.strictEqual(env.status().textContent, 'Dieses Spiel hat keinen Batteriespeicher.');
    env.pick('sav-file', sav, 'x.sav');
    assert.strictEqual(env.status().textContent, 'nobattery.nes hat keinen Batteriespeicher, x.sav kann nicht importiert werden.');
});

test('.sav: a board with more battery RAM (MMC5) saves all of it and still takes smaller files', async () => {
    const rom = makeRom(49, true);
    rom[6] |= 0x50;                                             // mapper 5
    const hash = fnv1a32(rom);
    const env = createEnv();
    env.tick(0);
    // a save written when only the first 8 KB were kept
    const old = new Uint8Array(8192); old[3] = 0x31;
    env.localStorage.setItem('nes_sram_' + hash, Buffer.from(old).toString('base64'));
    env.load(rom, 'Koei.nes');
    const ram = () => env.get('nes').mapper.batteryRam;
    assert.strictEqual(ram().length, 65536);
    assert.strictEqual(ram()[3], 0x31, 'old 8 KB save restored into the front of the RAM');

    ram()[40000] = 0x66;                                        // the game writes to a higher RAM bank
    env.click('btn-sav-export');
    const exported = env.downloads[0].blob.parts[0];
    assert.strictEqual(exported.length, 65536, 'export holds the whole battery RAM');
    assert.strictEqual(exported[40000], 0x66);
    assert.strictEqual(exported[3], 0x31);

    env.pick('sav-file', new Uint8Array(100), 'short.sav');
    assert.strictEqual(env.status().textContent,
        'short.sav hat 100 Bytes, erwartet werden 65536 (oder weniger, in 8192er-Schritten) Bytes (Batteriespeicher).');

    const sav32 = new Uint8Array(32768); sav32[0] = 0x42; sav32[32767] = 0x24;
    env.pick('sav-file', sav32, 'other-emulator.sav');          // 32 KB as another emulator writes it for EWROM
    assert.strictEqual(env.status().textContent, 'Batteriespeicher importiert, Spiel neu gestartet');
    const stored = Buffer.from(env.localStorage.getItem('nes_sram_' + hash), 'base64');
    assert.strictEqual(stored.length, 65536, 'the whole RAM is stored');
    assert.strictEqual(stored[0], 0x42);
    assert.strictEqual(stored[32767], 0x24);
    assert.strictEqual(stored[40000], 0, 'the part behind a shorter file is cleared');
    assert.strictEqual(ram()[32767], 0x24, 'restored into the restarted game');

    const full = new Uint8Array(65536); full[65535] = 0x7E;
    env.pick('sav-file', full, 'full.sav');
    assert.strictEqual(ram()[65535], 0x7E, 'a full-size file is taken as is');
});

// ---------------------------------------------------------------- FDS disk files
test('FDS disk: export gives the .fds; import accepts the same game only and restarts', async () => {
    const fds = makeFds(8, 2);
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(fds, 'Zelda no Densetsu.fds');
    assert.strictEqual(env.el('disk-section').classList.contains('hidden'), false);
    env.click('btn-disk-export');
    assert.strictEqual(env.downloads[0].name, 'Zelda no Densetsu (gespeichert).fds');
    assert.strictEqual(env.downloads[0].blob.parts[0].length, fds.length);

    env.pick('disk-file', makeFds(9, 2), 'other.fds');
    assert.match(env.status().textContent, /^other\.fds ist eine Disk eines anderen Spiels/);
    env.pick('disk-file', makeFds(8, 1), 'one-side.fds');
    assert.match(env.status().textContent, /^one-side\.fds ist eine Disk eines anderen Spiels \(oder mit anderer Seitenzahl\)/);
    env.pick('disk-file', makeRom(1, false), 'cart.nes');
    assert.strictEqual(env.status().textContent, 'cart.nes ist keine FDS-Disk-Datei.');

    const written = makeFds(8, 2);
    written[16 + 3000] = 0x99;                      // the "saved" disk of the same game
    const loads = env.get('nes').loadCalls.length;
    env.pick('disk-file', written, 'saved.fds');
    assert.strictEqual(env.status().textContent, 'Disk importiert, Spiel neu gestartet');
    assert.strictEqual(env.get('nes').loadCalls.length, loads + 1);
    assert.ok(env.localStorage.getItem('nes_fds_disk_' + fnv1a32(fds)), 'disk changes stored for the game');
    assert.ok(env.get('nes').fds.restored, 'restored into the restarted game');
});

// ---------------------------------------------------------------- key / gamepad remapping
test('remapping: press-to-bind a key, conflicts move the key, persisted, Esc cancels, Entf clears, reset', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(50, false));
    env.click('btn-settings');
    assert.strictEqual(env.el('dlg-settings').open, true);
    assert.strictEqual(env.get('nes').paused, true, 'game paused while the dialog is open');
    assert.strictEqual(env.el('bind-key-p1.a').textContent, 'X');
    assert.strictEqual(env.el('bind-key-p1.select').textContent, 'SHIFT L / SHIFT R');

    env.click('bind-key-p1.a');
    assert.strictEqual(env.el('bind-key-p1.a').textContent, 'TASTE?');
    const ev = env.key('KeyQ');
    assert.strictEqual(ev.prevented, true);
    assert.strictEqual(env.el('bind-key-p1.a').textContent, 'Q');
    assert.strictEqual(env.el('bind-hint').textContent, 'SPIELER 1 A = Q.');

    // conflict: H (player 2 A) for player 1 B -> removed from player 2 A
    env.click('bind-key-p1.b');
    env.key('KeyH');
    assert.strictEqual(env.el('bind-key-p1.b').textContent, 'H');
    assert.strictEqual(env.el('bind-key-p2.a').textContent, '-');
    assert.strictEqual(env.el('bind-hint').textContent, 'SPIELER 1 B = H. Vorher belegt bei SPIELER 2 A - dort entfernt.');

    // a hotkey key (Tab) can be taken by a game button and the other way round
    env.click('bind-key-pause');
    env.key('KeyO');
    assert.strictEqual(env.el('bind-key-pause').textContent, 'O');

    env.click('bind-key-p1.start');
    env.key('Escape');
    assert.strictEqual(env.el('bind-key-p1.start').textContent, 'ENTER', 'Esc cancels');
    assert.strictEqual(env.el('dlg-settings').open, true, 'Esc during binding does not close the dialog');
    env.click('bind-pad-p1.start');
    env.key('Delete');
    assert.strictEqual(env.el('bind-pad-p1.start').textContent, '-', 'Entf clears');
    env.click('bind-key-p1.up');
    env.key('ControlLeft');
    assert.match(env.el('bind-hint').textContent, /^Strg, Alt/);
    env.key('Escape');

    const stored = JSON.parse(env.localStorage.getItem('nes_bindings'));
    assert.deepStrictEqual(stored.keys['p1.a'], ['KeyQ']);
    assert.deepStrictEqual(stored.keys['p2.a'], []);
    assert.deepStrictEqual(stored.pads['p1.start'], []);

    // sidebar legend follows
    assert.strictEqual(env.el('key-p1-ba').textContent, 'H / Q');
    assert.strictEqual(env.el('key-p1-dpad').textContent, 'ARROWS', 'unchanged rows keep their text');
    assert.strictEqual(env.el('key-pause').textContent, 'O');

    env.click('dlg-settings-close');
    assert.strictEqual(env.get('nes').paused, false, 'resumed after closing');

    // the new keys drive the game, the old ones do nothing
    env.key('KeyQ');
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 1 << 0);
    env.keyUp('KeyQ');
    env.key('KeyX');
    env.tick(33.4);
    assert.strictEqual(env.get('nes').controller1.buttons, 0);
    env.key('KeyP');
    assert.strictEqual(env.get('nes').paused, false, 'P is no longer pause');
    env.key('KeyO');
    assert.strictEqual(env.get('nes').paused, true, 'O is pause');

    // persisted: a new page uses them
    const env2 = createEnv({ nes_bindings: env.localStorage.getItem('nes_bindings') });
    env2.tick(0);
    env2.load(makeRom(50, false));
    env2.key('KeyH');
    env2.tick(16.7);
    assert.strictEqual(env2.get('nes').controller1.buttons, 1 << 1, 'H = player 1 B');
    assert.strictEqual(env2.get('nes').controller2.buttons, 0);

    env2.click('btn-settings');
    env2.click('btn-bind-reset');
    assert.strictEqual(env2.el('bind-key-p1.a').textContent, 'X');
    assert.strictEqual(env2.get('bindings.isDefault()'), true);
    assert.strictEqual(env2.el('key-p1-ba').textContent, 'Z / X');
});

test('remapping: unreadable stored bindings fall back to the defaults', () => {
    const env = createEnv({ nes_bindings: '{"v":1,"keys":{"p1.a":"nonsense","p1.b":[5]}}' });
    assert.strictEqual(env.get('bindings.keyText("p1.a")'), 'X');
    assert.strictEqual(env.get('bindings.keyText("p1.b")'), 'Z');
    const env2 = createEnv({ nes_bindings: '{broken' });
    assert.strictEqual(env2.get('bindings.isDefault()'), true);
});

test('remapping: gamepad buttons are bound by pressing them; held buttons do not count', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(51, false));
    env.setPads([makePad([0])]);                    // A already held when binding starts
    env.click('btn-settings');
    env.click('bind-pad-p1.b');
    env.tick(16.7);
    env.tick(33.4);
    assert.strictEqual(env.el('bind-pad-p1.b').textContent, 'PAD?', 'held button ignored');
    env.setPads([makePad([0, 3])]);                 // Y pressed
    env.tick(50);
    assert.strictEqual(env.el('bind-pad-p1.b').textContent, 'Y');
    // conflict: binding A (0) to player 1 B takes it from player 1 A, but not from player 2 A
    env.setPads([makePad([])]);
    env.click('bind-pad-p1.b');
    env.tick(60);
    env.setPads([makePad([0])]);
    env.tick(70);
    assert.strictEqual(env.el('bind-pad-p1.b').textContent, 'A');
    assert.strictEqual(env.el('bind-pad-p1.a').textContent, '-');
    assert.strictEqual(env.el('bind-pad-p2.a').textContent, 'A');
    env.click('dlg-settings-close');
    env.setPads([makePad([0]), makePad([0])]);
    env.tick(100);
    assert.strictEqual(env.get('nes').controller1.buttons, 1 << 1, 'pad 1 button A = player 1 B now');
    assert.strictEqual(env.get('nes').controller2.buttons, 1 << 0, 'pad 2 keeps A');
});

test('gamepad hotkeys: RB holds fast-forward, LB holds rewind (defaults)', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(52, false));
    env.setPads([makePad([5])]);
    env.run(60, 1000);
    const frames = env.get('nes').frames;
    assert.ok(frames > 200, `RB: ${frames} frames in 1 s at 4x`);
    env.setPads([makePad([4])]);
    env.tick(env.now + 16.7);
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), true);
    env.setPads([makePad([])]);
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), false);
});

// ---------------------------------------------------------------- fast-forward
test('fast-forward: holding Tab runs 4x, MAX runs a time budget per frame, release returns to 1x pacing', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(53, false));
    env.run(60, 1000);
    const normal = env.get('nes').frames;
    assert.ok(Math.abs(normal - 60.1) <= 1.5, `1x: ${normal}`);

    const ev = env.key('Tab');
    assert.strictEqual(ev.prevented, true, 'Tab does not move the focus');
    let before = env.get('nes').frames;
    env.run(60, 1000);
    let ff = env.get('nes').frames - before;
    assert.ok(Math.abs(ff - 4 * 60.1) <= 4, `4x: ${ff}`);
    assert.strictEqual(env.get('nes').apu.held, true, 'audio held while fast');
    assert.strictEqual(env.el('osd').textContent, '▶▶ 4x');
    // 144 Hz display: still 4x of the region rate
    before = env.get('nes').frames;
    env.run(144, 1000);
    ff = env.get('nes').frames - before;
    assert.ok(Math.abs(ff - 4 * 60.1) <= 4, `4x at 144 Hz: ${ff}`);

    env.keyUp('Tab');
    before = env.get('nes').frames;
    env.run(60, 1000);
    assert.ok(Math.abs(env.get('nes').frames - before - 60.1) <= 1.5, '1x again');
    assert.strictEqual(env.get('nes').apu.held, false, 'audio back');

    // toggle (V) with speed MAX: the fake clock does not advance inside a callback -> frame cap per callback
    env.get('setFastForwardSpeed')('max');
    env.key('KeyV');
    assert.strictEqual(env.el('btn-ff').classList.contains('active'), true);
    before = env.get('nes').frames;
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('nes').frames - before, 60);
    env.key('KeyV');
    before = env.get('nes').frames;
    env.run(60, 1000);
    assert.ok(Math.abs(env.get('nes').frames - before - 60.1) <= 1.5);
    assert.strictEqual(JSON.parse(env.localStorage.getItem('nes_options')).ffSpeed, 'max');
});

test('accuracy options: alignment and OAM corruption reach the core and are stored', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(54, false));
    assert.strictEqual(env.get('nes').alignment, 0);
    assert.strictEqual(env.get('nes').ppu.oamCorruption, false);
    env.click('btn-settings');
    env.change('opt-alignment', { value: '2' });
    env.change('opt-oamcorrupt', { checked: true });
    assert.strictEqual(env.get('nes').alignment, 2);
    assert.strictEqual(env.get('nes').ppu.oamCorruption, true);
    const o = JSON.parse(env.localStorage.getItem('nes_options'));
    assert.strictEqual(o.alignment, 2);
    assert.strictEqual(o.oamCorruption, true);
    env.change('opt-alignment', { value: '0' });
    assert.strictEqual(env.get('nes').alignment, 0);
});

test('fast-forward: speed setting 2x, stall clamp scales with the factor', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(54, false));
    env.click('btn-settings');
    env.change('opt-ff', { value: '2' });
    env.click('dlg-settings-close');
    env.click('btn-ff');                               // toggle via the button
    let before = env.get('nes').frames;
    env.run(60, 2000);
    const ff = env.get('nes').frames - before;
    assert.ok(Math.abs(ff - 2 * 120.2) <= 3, `2x: ${ff}`);
    before = env.get('nes').frames;
    env.tick(env.now + 10000);                         // stall: at most 3 x 2 frames
    assert.ok(env.get('nes').frames - before <= 6);
});

// ---------------------------------------------------------------- rewind
test('rewind buffer: ring keeps the newest entries, pops newest first, restores exact snapshots', () => {
    const env = createEnv();
    const RewindBuffer = env.get('RewindBuffer');
    const make = (i) => ({ frame: i, ram: new Uint8Array(4096).fill(i & 0xff), extra: new Int32Array([i, -i]), tag: 'x'.repeat(i % 7) });
    const buf = new RewindBuffer(10, 1e9);
    for (let i = 0; i < 25; i++) buf.push(make(i));
    assert.strictEqual(buf.count, 11, '10 ring entries + head');
    for (let i = 24; i >= 14; i--) {
        const s = buf.pop();
        assert.strictEqual(s.frame, i);
        assert.strictEqual(s.ram[4095], i & 0xff);
        assert.ok(s.ram instanceof Uint8Array);
        assert.deepStrictEqual(Array.from(s.extra), [i, -i]);
        assert.strictEqual(s.tag, 'x'.repeat(i % 7));
    }
    assert.strictEqual(buf.pop(), null);
    assert.strictEqual(buf.bytes, 0, 'byte count back to zero');

    // deltas are small for similar snapshots; blobs of another size are kept whole
    const b2 = new RewindBuffer(100, 1e9);
    const big = (i) => { const r = new Uint8Array(65536); r[i] = 1; return { r }; };
    b2.push(big(1));
    const one = b2.bytes;
    b2.push(big(2));
    assert.ok(b2.bytes - one < 200, `delta size ${b2.bytes - one}`);
    b2.push({ r: new Uint8Array(100) });
    assert.strictEqual(b2.pop().r.length, 100);
    assert.strictEqual(b2.pop().r[2], 1);
    assert.strictEqual(b2.pop().r[1], 1);
});

test('rewind buffer: memory bound drops the oldest entries', () => {
    const env = createEnv();
    const RewindBuffer = env.get('RewindBuffer');
    const buf = new RewindBuffer(10000, 200000);
    let seed = 1;
    const noise = () => { const r = new Uint8Array(20000); for (let i = 0; i < r.length; i++) { seed = (seed * 1103515245 + 12345) >>> 0; r[i] = seed >>> 24; } return { r }; };
    for (let i = 0; i < 60; i++) buf.push(noise());
    assert.ok(buf.bytes <= 200000, `bytes ${buf.bytes}`);
    assert.ok(buf.count >= 2 && buf.count < 20, `count ${buf.count}`);
});

test('rewind: holding Backspace steps back through the snapshots, newest first, audio held, stops at the oldest', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(55, false));
    env.run(60, 1000);                          // ~60 frames -> 30 snapshots (every 2nd frame)
    const nes = env.get('nes');
    const at = nes.frames;
    assert.strictEqual(env.get('rewindBuffer.count'), Math.floor(at / 2));

    const ev = env.key('Backspace');
    assert.strictEqual(ev.prevented, true, 'no browser back navigation');
    env.tick(env.now + 16.7);
    env.tick(env.now + 16.7);
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), true);
    assert.strictEqual(nes.apu.held, true);
    assert.deepStrictEqual(nes.loadedFrames.slice(0, 2), [at, at - 2].map((f) => f - (at % 2)));
    assert.strictEqual(env.el('osd').textContent, '◀◀ ZURÜCK');

    env.run(60, 2000);                          // longer than the buffer
    assert.strictEqual(env.el('osd').textContent, '◀◀ ANFANG ERREICHT');
    const last = nes.loadedFrames[nes.loadedFrames.length - 1];
    assert.strictEqual(last, 2, 'oldest snapshot (frame 2) stays');
    assert.strictEqual(env.get('rewindBuffer.count'), 1);

    env.keyUp('Backspace');
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), false);
    assert.strictEqual(nes.apu.held, false, 'audio released (and the core drops the stale samples)');
    const loads = nes.loadedFrames.length;
    env.run(60, 500);
    assert.strictEqual(nes.loadedFrames.length, loads, 'normal play again');
    assert.ok(env.get('rewindBuffer.count') > 1, 'snapshots again');
});

test('rewind: FDS disk side and disk data follow the rewound state', () => {
    const fds = makeFds(10, 2);
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(fds, 'rw.fds');
    env.run(60, 500);
    const nes = env.get('nes');
    nes.fds.side = 1;
    nes.fds.changes = { v: 1, sides: [{ side: 1, len: 1, runs: [[1, 'AA==']] }] };
    env.key('Backspace');
    env.run(60, 100);
    env.keyUp('Backspace');
    env.tick(env.now + 16.7);
    assert.strictEqual(env.el('btn-disk').textContent, 'DISK: 1B');
    assert.deepStrictEqual(JSON.parse(env.localStorage.getItem('nes_fds_disk_' + fnv1a32(fds))), nes.fds.changes);
});

test('rewind: the setting switches it off (no snapshots), and back on with another length', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(56, false));
    env.click('btn-settings');
    env.click('tab-options');
    assert.strictEqual(env.el('panel-options').classList.contains('hidden'), false);
    env.change('opt-rewind', { value: '0' });
    assert.strictEqual(env.el('rewind-info').textContent, 'Zurückspulen ist aus.');
    env.click('dlg-settings-close');
    env.run(60, 500);
    assert.strictEqual(env.get('rewindBuffer'), null);
    env.key('Backspace');
    env.run(60, 100);
    assert.strictEqual(env.get('rewinding'), false);
    assert.strictEqual(env.get('nes').loadedFrames.length, 0);
    env.keyUp('Backspace');
    assert.strictEqual(JSON.parse(env.localStorage.getItem('nes_options')).rewindSeconds, 0);

    const env2 = createEnv({ nes_options: JSON.stringify({ ffSpeed: '3', rewindSeconds: 10, volume: 0.5 }) });
    assert.strictEqual(env2.get('rewindBuffer.maxEntries'), Math.ceil(10 * 60.0988 / 2));
    assert.strictEqual(env2.get('ffSpeed'), '3');
});

test('rewind: a ROM load or region change clears the buffer; a failing snapshot disables rewind only', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(57, false));
    env.run(60, 500);
    assert.ok(env.get('rewindBuffer.count') > 0);
    env.load(makeRom(58, false));
    assert.strictEqual(env.get('rewindBuffer.count'), 0);
    env.run(60, 500);
    env.click('btn-region');
    assert.strictEqual(env.get('rewindBuffer.count'), 0);

    env.get('nes').saveSnapshot = () => { throw new Error('kaputt'); };
    env.run(60, 200);
    assert.strictEqual(env.get('rewindBuffer'), null);
    assert.match(env.status().textContent, /^Zurückspulen ist für dieses Spiel nicht verfügbar/);
    const frames = env.get('nes').frames;
    env.run(60, 200);
    assert.ok(env.get('nes').frames > frames, 'the game keeps running');
});

test('rewind: the on-screen ◀◀ button holds rewind with a pointer', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(59, false));
    env.run(60, 500);
    const btn = env.el('btn-rewind-mobile');
    btn.dispatch('pointerdown', { button: 0, pointerId: 3, preventDefault() {} });
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), true);
    btn.dispatch('pointerup', { pointerId: 3 });
    env.tick(env.now + 16.7);
    assert.strictEqual(env.get('rewinding'), false);
});

// ---------------------------------------------------------------- display options / volume
test('display: options are applied (canvas rows, aspect, classes) and persisted', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(60, false));
    const wrap = env.el('screen-wrapper');
    assert.strictEqual(wrap.style['--ar'], (256 / 240).toFixed(6));
    env.click('btn-settings');
    env.click('tab-display');
    env.change('opt-aspect', { value: 'tv' });
    assert.strictEqual(wrap.style['--ar'], (256 * 8 / 7 / 240).toFixed(6));
    env.change('opt-overscan', { checked: true });
    assert.strictEqual(env.el('screen').height, 224);
    assert.strictEqual(wrap.style['--rows'], '224');
    assert.strictEqual(wrap.style['--ar'], (256 * 8 / 7 / 224).toFixed(6));
    env.tick(16.7);
    env.tick(33.4);
    assert.strictEqual(env.get('ctx.lastY'), -8);
    assert.strictEqual(env.get('displayRowOffset()'), -8, 'frame drawn 8 rows up');
    env.change('opt-smooth', { checked: true });
    env.change('opt-scanlines', { checked: true });
    assert.strictEqual(env.el('screen').classList.contains('smooth'), true);
    assert.strictEqual(env.el('screen-box').classList.contains('scanlines'), true);

    // integer scaling: 700 x 500 px wrapper, 8:7 pixels, 224 rows -> 2x (448 px high)
    wrap.clientWidth = 700; wrap.clientHeight = 500;
    env.change('opt-integer', { checked: true });
    assert.strictEqual(env.el('screen-box').style.height, '448px');
    assert.strictEqual(parseFloat(env.el('screen-box').style.width).toFixed(2), (448 * 256 * 8 / 7 / 224).toFixed(2));
    env.window.devicePixelRatio = 1.5;               // 3 device pixels per row: 336 css px... 750/224 -> 3
    env.window.dispatch('resize', {});
    assert.strictEqual(env.el('screen-box').style.height, (3 * 224 / 1.5) + 'px');

    const stored = JSON.parse(env.localStorage.getItem('nes_display'));
    assert.deepStrictEqual(stored, { aspect: 'tv', integer: true, smooth: true, scanlines: true, overscan: true });
    const env2 = createEnv({ nes_display: JSON.stringify(stored) });
    assert.strictEqual(env2.el('screen').height, 224);
    assert.strictEqual(env2.el('screen').classList.contains('smooth'), true);
    env2.click('btn-settings');
    assert.strictEqual(env2.el('opt-aspect').value, 'tv');
    assert.strictEqual(env2.el('opt-scanlines').checked, true);

    const env3 = createEnv({ nes_display: '{"aspect":"wide","integer":"yes"}' });
    assert.strictEqual(env3.get('display.aspect'), 'square');
    assert.strictEqual(env3.get('display.integer'), false);
});

test('volume: slider sets the APU volume, both sliders stay in sync, persisted', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(61, false));
    env.change('volume', { value: '35' });
    assert.strictEqual(env.get('nes').apu.volume, 0.35);
    env.click('btn-settings');
    env.click('tab-options');
    assert.strictEqual(env.el('opt-volume').value, '35');
    env.change('opt-volume', { value: '80' });
    assert.strictEqual(env.el('volume').value, '80');
    assert.strictEqual(JSON.parse(env.localStorage.getItem('nes_options')).volume, 0.8);
    const env2 = createEnv({ nes_options: JSON.stringify({ volume: 0.2 }) });
    assert.strictEqual(env2.el('volume').value, '20');
    env2.load(makeRom(61, false));
    assert.strictEqual(env2.get('nes').apu.volume, 0.2, 'applied when a game starts');
});

test('dialogs: keys go to the dialog, not the game; the saves dialog shows game, slots and battery state', async () => {
    const env = createEnv();
    env.tick(0);
    env.click('btn-saves');
    assert.strictEqual(env.el('saves-game').textContent, 'Kein Spiel geladen - Spielstände gehören immer zum geladenen Spiel.');
    assert.strictEqual(env.el('slot-save-1').disabled, true);
    env.click('dlg-saves-close');
    env.load(makeRom(62, true), 'Battery.nes');
    env.click('btn-saves-mobile');
    await settle();
    assert.strictEqual(env.el('saves-game').textContent, 'Battery.nes');
    assert.strictEqual(env.el('btn-sav-export').disabled, false);
    assert.strictEqual(env.el('slot-load-1').disabled, true, 'empty slot cannot be loaded');
    env.key('KeyP');
    assert.strictEqual(env.get('nes').paused, true, 'paused by the dialog');
    env.key('KeyX');
    env.click('slot-save-2');
    await settle();
    assert.strictEqual(env.el('slot-select').value, '2');
    assert.strictEqual(env.el('slot-load-2').disabled, false);
    assert.strictEqual(env.el('slot-row-2').classList.contains('current'), true);
    assert.strictEqual(env.el('saves-msg').textContent, 'Slot 2 gespeichert');
    env.el('dlg-saves').close();                      // Esc closes a <dialog> natively
    assert.strictEqual(env.get('nes').paused, false);
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons, 0, 'X pressed in the dialog did not reach the game');
});

// ----------------------------------------------------------------------------
(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log('ok   - ' + t.name);
        } catch (err) {
            failed++;
            console.log('FAIL - ' + t.name + '\n       ' + (err && (err.stack || err.message)));
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} passed`);
    process.exitCode = failed ? 1 : 0;
})();
