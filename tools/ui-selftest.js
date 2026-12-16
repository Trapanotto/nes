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

const FRONT_END = ['input', 'storage', 'rewind', 'cheats', 'recorder', 'debugger', 'netplay', 'dialogs', 'main'].map((f) => path.join(__dirname, '..', 'js', f + '.js'));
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

// iNES image of another mapper (header nibbles), body as makeRom
function makeMapperRom(mapper, seed) {
    const bytes = makeRom(seed, false);
    bytes[6] = (mapper & 0x0F) << 4;
    bytes[7] = mapper & 0xF0;
    return bytes;
}

// Stand-in for a uPD7756C sample ROM: the header the chip reads (last sample, 5A A5 69 55), then our own bytes
function makeSpeechRom(size = 64) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 11 + 5) & 0xff;
    bytes.set([2, 0x5A, 0xA5, 0x69, 0x55]);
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

// Walks PC through 0x8000, 0x8001, ... (one byte per step) like a tiny program
class FakeCPU {
    constructor() { this.PC = 0x8000; this.A = 0; this.X = 0; this.Y = 0; this.SP = 0xFD; this.cycles = 0; this.romSideEffects = false; this.steps = 0; }
    step() { this.steps++; this.PC = 0x8000 + (this.steps % 8); this.cycles += 2; return 2; }
    getFlags() { return 0x24; }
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
        this.ppu = {
            frameBuffer: new Uint32Array(256 * 240), oamCorruption: false, frameReady: false,
            palette: new Uint8Array(32), oam: new Uint8Array(256), ctrl: 0, mask: 0, v: 0, scanline: 0,
            ppuRead() { return 0; }
        };
        this.ram = new Uint8Array(2048);
        this.cpu = new FakeCPU();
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
    // ---- speech chip of mappers 18 / 86 (same API as js/nes.js) ----
    hasSpeechChip() { return this.speechChip === true; }
    setSpeechRom(bytes) {
        if (!this.hasSpeechChip()) return false;
        this.speechRom = bytes ? new Uint8Array(bytes) : null;
        return true;
    }
    // ---- Datach barcode reader of mapper 157 (same API as js/nes.js) ----
    hasBarcodeReader() { return this.barcodeReader === true; }
    inputBarcode(digits, kind) {
        if (!this.hasBarcodeReader()) return false;
        this.barcodes.push(String(digits) + (kind === 'upce' ? ' upce' : ''));
        return true;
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
            this.speechChip = false; this.speechRom = null; this.barcodeReader = false;
            this.mapper = { battery: false, prgRam: new Uint8Array(32768), cpuRead: (addr) => (addr * 3) & 0xFF };
            this.applyRegion('ntsc');
            return { prgSize: 0, chrSize: 0, mapper: 20, mirroring: 'FDS', region: this.region, fds: true, sides: h[4] };
        }
        this.fds = null;
        if (h[0] !== 0x4e || h[1] !== 0x45 || h[2] !== 0x53 || h[3] !== 0x1a) {
            throw new Error('Invalid NES file');
        }
        // speech chip boards (mappers 18 / 86): the sample ROM comes with the load options
        const id = (h[6] >> 4) | (h[7] & 0xF0);
        this.speechChip = id === 18 || id === 72 || id === 86 || id === 92;
        this.barcodeReader = id === 157;
        this.barcodes = [];
        this.speechRom = this.speechChip && opts && opts.speechRom ? new Uint8Array(opts.speechRom) : null;
        this.mapper = { battery: !!(h[6] & 0x02), prgRam: new Uint8Array(8192), cpuRead: (addr) => (addr * 3) & 0xFF };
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
        this.ppu.frameReady = false;
        let n = 0;
        while (!this.ppu.frameReady && n++ < 4) this.cpu.step();    // four 'instructions' per frame
        this.ppu.frameReady = false;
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
    if (options.setup) options.setup(sandbox, el);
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

// ---------------------------------------------------------------- speech chip (mappers 18 / 86)
test('speech ROM: SPRACH-ROM only for mapper 18 / 86 games; a picked sample ROM is attached and stored per game', () => {
    const env = createEnv();
    env.tick(0);
    const btn = env.document.getElementById('btn-speech');
    const remove = env.document.getElementById('btn-speech-remove');
    env.load(makeRom(1, false), 'plain.nes');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden for other boards');
    assert.strictEqual(remove.classList.contains('hidden'), true);

    const game = makeMapperRom(18, 4);
    env.load(game, 'moepro.nes');
    assert.strictEqual(btn.classList.contains('hidden'), false, 'shown for mapper 18');
    assert.strictEqual(btn.textContent, 'SPRACH-ROM');
    assert.strictEqual(remove.classList.contains('hidden'), true, 'nothing to remove yet');
    assert.strictEqual(env.get('nes').speechRom, null);
    assert.strictEqual(env.get('nes').loadCalls.at(-1).speechRom, null, 'loaded without sample ROM');

    const voice = makeSpeechRom();
    env.pick('speech-file', voice, 'voice.bin');
    assert.deepStrictEqual(Array.from(env.get('nes').speechRom), Array.from(voice), 'attached to the running game');
    assert.strictEqual(env.localStorage.getItem('nes_speech_' + fnv1a32(game)), Buffer.from(voice).toString('base64'));
    assert.match(env.status().textContent, /^Sprach-ROM geladen \(voice\.bin\) und für dieses Spiel gespeichert/);
    assert.strictEqual(env.status().classList.contains('error'), false);
    assert.strictEqual(btn.textContent, 'SPRACH-ROM OK');
    assert.strictEqual(btn.classList.contains('loaded'), true);
    assert.strictEqual(remove.classList.contains('hidden'), false);

    env.load(makeMapperRom(86, 9), 'jf13.nes');          // another game: its own (empty) entry
    assert.strictEqual(btn.classList.contains('hidden'), false, 'shown for mapper 86');
    assert.strictEqual(btn.textContent, 'SPRACH-ROM');
    assert.strictEqual(env.get('nes').speechRom, null);
    env.load(game, 'moepro.nes');                         // back: attached again at load
    assert.deepStrictEqual(Array.from(env.get('nes').loadCalls.at(-1).speechRom), Array.from(voice));
    assert.strictEqual(btn.textContent, 'SPRACH-ROM OK');
    env.load(makeRom(2, false), 'plain2.nes');
    assert.strictEqual(btn.classList.contains('hidden'), true);
    assert.strictEqual(remove.classList.contains('hidden'), true);
});

test('speech ROM: wrong files are rejected; a stored ROM is used on the next visit', () => {
    const env = createEnv();
    env.tick(0);
    const game = makeMapperRom(86, 6);
    env.load(game, 'jf13.nes');
    env.pick('speech-file', game, 'jf13.nes');            // the game itself is no sample ROM
    assert.match(env.status().textContent, /^Kein Sprach-ROM: jf13\.nes/);
    assert.strictEqual(env.status().classList.contains('error'), true);
    env.pick('speech-file', makeSpeechRom(131073), 'big.bin');
    assert.match(env.status().textContent, /^Kein Sprach-ROM: big\.bin/);
    assert.strictEqual(env.localStorage.getItem('nes_speech_' + fnv1a32(game)), null);
    assert.strictEqual(env.get('nes').speechRom, null);
    assert.strictEqual(env.document.getElementById('btn-speech').textContent, 'SPRACH-ROM');

    const voice = makeSpeechRom(32768);
    const env2 = createEnv({ ['nes_speech_' + fnv1a32(game)]: Buffer.from(voice).toString('base64') });
    env2.tick(0);
    env2.load(game, 'jf13.nes');
    assert.deepStrictEqual(Array.from(env2.get('nes').loadCalls.at(-1).speechRom), Array.from(voice), 'stored ROM passed to loadROM');
    assert.strictEqual(env2.get('nes').speechRom.length, 32768);
    assert.strictEqual(env2.document.getElementById('btn-speech').textContent, 'SPRACH-ROM OK');
    assert.strictEqual(env2.document.getElementById('btn-speech-remove').classList.contains('hidden'), false);
});

test('speech ROM: the remove button detaches it and deletes it from the browser', () => {
    const game = makeMapperRom(18, 7);
    const key = 'nes_speech_' + fnv1a32(game);
    const env = createEnv({ [key]: Buffer.from(makeSpeechRom()).toString('base64') });
    env.tick(0);
    env.load(game, 'moepro.nes');
    assert.ok(env.get('nes').speechRom);
    env.click('btn-speech-remove');
    assert.strictEqual(env.get('nes').speechRom, null, 'detached from the running game');
    assert.strictEqual(env.localStorage.getItem(key), null);
    assert.ok(env.localStorage.removed.includes(key));
    assert.match(env.status().textContent, /^Sprach-ROM für dieses Spiel entfernt/);
    assert.strictEqual(env.document.getElementById('btn-speech').textContent, 'SPRACH-ROM');
    assert.strictEqual(env.document.getElementById('btn-speech-remove').classList.contains('hidden'), true);
    env.load(game, 'moepro.nes');
    assert.strictEqual(env.get('nes').loadCalls.at(-1).speechRom, null, 'not attached at the next load');
});

test('speech ROM: SPRACH-ROM also for the JF-17 / JF-19 boards (mappers 72 / 92)', () => {
    const env = createEnv();
    env.tick(0);
    const btn = env.document.getElementById('btn-speech');
    for (const id of [72, 92]) {
        env.load(makeMapperRom(id, id), `m${id}.nes`);
        assert.strictEqual(btn.classList.contains('hidden'), false, `shown for mapper ${id}`);
        env.load(makeRom(3, false), 'plain.nes');
        assert.strictEqual(btn.classList.contains('hidden'), true);
    }
});

// ---------------------------------------------------------------- Datach barcode reader (mapper 157)
test('barcode: STRICHCODE only for mapper 157; the dialog validates length, digits and check digit', () => {
    const env = createEnv();
    env.tick(0);
    const btn = env.document.getElementById('btn-barcode');
    const dlg = env.el('dlg-barcode');
    const input = env.el('barcode-digits');
    const msg = env.el('barcode-msg');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden before a game is loaded');
    env.load(makeRom(1, false), 'plain.nes');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden for other boards');
    env.click('btn-barcode');
    assert.strictEqual(dlg.open, false, 'no dialog without a reader');

    env.load(makeMapperRom(157, 5), 'datach.nes');
    assert.strictEqual(btn.classList.contains('hidden'), false, 'shown for mapper 157');
    env.click('btn-barcode');
    assert.strictEqual(dlg.open, true, 'dialog opened');
    assert.strictEqual(env.get('anyDialogOpen()'), true, 'counts as an open dialog (game keys off, game paused)');
    const nes = env.get('nes');
    const tryCode = (text) => { input.value = text; env.click('btn-barcode-scan'); return msg.textContent; };
    assert.match(tryCode(''), /^Bitte die Ziffern/);
    assert.match(tryCode('49012A4567894'), /^Nur Ziffern/);
    assert.match(tryCode('123456789'), /^13, 12 oder 8 Ziffern nötig, eingegeben: 9/);
    assert.match(tryCode('4006381333932'), /^Prüfziffer falsch: die letzte Ziffer müsste 1 sein/);
    assert.match(tryCode('96385075'), /^Prüfziffer falsch: die letzte Ziffer müsste 4 sein/);
    assert.strictEqual(msg.classList.contains('error'), true);
    assert.deepStrictEqual(nes.barcodes, [], 'nothing reached the reader');
    assert.strictEqual(dlg.open, true, 'still open after errors');

    input.value = '4 006381 333931';                     // EAN-13 as printed, with spaces
    env.click('btn-barcode-scan');
    assert.deepStrictEqual(nes.barcodes, ['4006381333931'], 'digits passed to the core');
    assert.strictEqual(dlg.open, false, 'closed after a valid code');
    assert.strictEqual(input.value, '');
    assert.match(env.status().textContent, /^Strichcode 4006381333931 eingelesen/);

    env.click('btn-barcode');
    assert.strictEqual(msg.textContent, '', 'old message cleared when reopened');
    input.value = '9638-5074';                           // EAN-8 with Enter
    const ev = { code: 'Enter', prevented: false, preventDefault() { this.prevented = true; } };
    input.dispatch('keydown', ev);
    assert.strictEqual(ev.prevented, true);
    assert.deepStrictEqual(nes.barcodes, ['4006381333931', '96385074']);
    assert.strictEqual(dlg.open, false);

    // UPC-A (12 digits) and UPC-E (8 digits, own choice in the list)
    env.click('btn-barcode');
    input.value = '0 42100 00526 4';
    env.click('btn-barcode-scan');
    env.click('btn-barcode');
    env.el('barcode-kind').value = 'upce';
    assert.match(tryCode('0425261'), /^UPC-E: 8 Ziffern nötig, eingegeben: 7/);
    assert.match(tryCode('94252614'), /^UPC-E beginnt mit 0 oder 1/);
    assert.match(tryCode('04252615'), /^Prüfziffer falsch: die letzte Ziffer müsste 4 sein/);
    input.value = '0 425261 4';
    env.click('btn-barcode-scan');
    assert.deepStrictEqual(nes.barcodes.slice(2), ['042100005264', '04252614 upce']);
    assert.strictEqual(dlg.open, false);

    env.load(makeRom(2, false), 'plain2.nes');
    assert.strictEqual(btn.classList.contains('hidden'), true, 'hidden again for the next game');
});

test('mobile: MEHR offers cheats, debugger, screenshot, recording and the board buttons', () => {
    const env = createEnv();
    env.tick(0);
    env.click('btn-more-mobile');
    assert.strictEqual(env.el('dlg-more').open, true);
    assert.strictEqual(env.el('btn-cheats-mobile').disabled, true, 'disabled without a game, like the sidebar button');
    assert.strictEqual(env.el('btn-barcode-mobile').classList.contains('hidden'), true);
    env.click('dlg-more-close');
    env.load(makeMapperRom(157, 5), 'datach.nes');
    for (const [id, dlg] of [['btn-cheats', 'dlg-cheats'], ['btn-debug', 'dlg-debug'], ['btn-barcode', 'dlg-barcode']]) {
        env.click('btn-more-mobile');
        assert.strictEqual(env.el(id + '-mobile').disabled, false);
        assert.strictEqual(env.el(id + '-mobile').classList.contains('hidden'), false);
        env.click(id + '-mobile');
        assert.strictEqual(env.el('dlg-more').open, false, id + ': MEHR closed');
        assert.strictEqual(env.el(dlg).open, true, id + ': ' + dlg + ' opened');
        env.click(dlg + '-close');
    }
    let shots = 0, records = 0;
    env.el('btn-screenshot').addEventListener('click', () => shots++);
    env.el('btn-record').addEventListener('click', () => records++);
    env.click('btn-more-mobile');
    assert.strictEqual(env.el('btn-record-mobile').textContent, env.el('btn-record').textContent);
    env.click('btn-screenshot-mobile');
    env.click('btn-more-mobile');
    assert.strictEqual(env.el('btn-speech-mobile').classList.contains('hidden'), true, 'no speech chip on this board');
    env.click('dlg-more-close');
    assert.deepStrictEqual([shots, records], [1, 0]);
});

test('barcode: typing digits in the dialog does not press game buttons; ESC-style close resumes', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeMapperRom(157, 6), 'datach.nes');
    env.run(60, 200);
    env.click('btn-barcode');
    const framesOpen = env.get('nes').frames;
    env.key('KeyX', { target: { tagName: 'INPUT' } });
    assert.strictEqual(env.get('nes').controller1.buttons, 0, 'no game button from the text field');
    env.run(60, 300);
    assert.strictEqual(env.get('nes').frames, framesOpen, 'game paused while the dialog is open');
    env.click('dlg-barcode-close');
    assert.strictEqual(env.el('dlg-barcode').open, false);
    env.run(60, 300);
    assert.ok(env.get('nes').frames > framesOpen, 'game runs again after closing');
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

// ============================================================================
// Cheats, recording, debugger, second player
// ============================================================================
const libLoad = require('./lib-load');
const readJs = (name) => fs.readFileSync(path.join(__dirname, '..', 'js', name + '.js'), 'utf8');

// The real core (js/cpu.js ... js/nes.js) plus js/cheats.js and js/debugger.js in one vm context, with the
// helpers the tests need exported
function loadCoreTools() {
    const core = libLoad.loadJsSource().replace(/;globalThis\.__NES = NES;\s*$/, '');
    const code = core + '\n;' + readJs('cheats') + '\n;' + readJs('debugger') + `
;globalThis.__T = { NES, CheatEngine, decodeGameGenie, parseRamCheat, parseCheatCode, Debugger, disassemble, disassembleAround,
    peekCpu, hexDumpLines, renderPatternTable, renderNametables, oamLines, DBG_OPCODES, paletteColorAbgr, flagsText, registerText, PALETTE };`;
    const ctx = libLoad.makeContext();
    vm.runInContext(code, ctx, { filename: 'core-with-tools.js' });
    return ctx.__T;
}

// Program at $8000 (NROM-256):  8000 LDA $91D9 | 8003 STA $10 | 8005 LDA #$05 | 8007 STA $11 | 8009 JMP $8000
// $91D9 holds $11. CHR: tile 0 row 0 = lo $FF / hi $00 (colour index 1 over 8 pixels), tile 1 row 0 = $FF / $FF (index 3)
function makeProgramRom() {
    const bytes = new Uint8Array(16 + 32768 + 8192);
    bytes.set([0x4e, 0x45, 0x53, 0x1a, 2, 1, 0, 0]);
    bytes.set([0xAD, 0xD9, 0x91, 0x85, 0x10, 0xA9, 0x05, 0x85, 0x11, 0x4C, 0x00, 0x80], 16);
    bytes[16 + 0x11D9] = 0x11;
    bytes[16 + 0x7FFC] = 0x00;
    bytes[16 + 0x7FFD] = 0x80;
    bytes[16 + 32768 + 0] = 0xFF;
    bytes[16 + 32768 + 16 + 0] = 0xFF;
    bytes[16 + 32768 + 16 + 8] = 0xFF;
    return bytes.buffer;
}

// Independent encoder written from the Game Genie hardware bit layout (decoder test by round trip)
function encodeGameGenie(addr, value, compare) {
    const a = addr & 0x7FFF;
    const n = new Array(compare === null || compare === undefined ? 6 : 8).fill(0);
    n[0] = (value & 7) | ((value >> 4) & 8);
    n[1] = ((value >> 4) & 7) | ((a >> 4) & 8);
    n[2] = ((a >> 4) & 7) | (n.length === 8 ? 8 : 0);
    n[3] = ((a >> 12) & 7) | (a & 8);
    n[4] = (a & 7) | ((a >> 8) & 8);
    n[5] = ((a >> 8) & 7);
    if (n.length === 6) {
        n[5] |= value & 8;
    } else {
        n[5] |= compare & 8;
        n[6] = (compare & 7) | ((compare >> 4) & 8);
        n[7] = ((compare >> 4) & 7) | (value & 8);
    }
    return n.map((v) => 'APZLGITYEOXUKSVN'[v]).join('');
}

function fakeStorage(preset = {}) {
    const map = new Map(Object.entries(preset));
    return {
        map,
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => { map.set(k, String(v)); },
        removeItem: (k) => { map.delete(k); }
    };
}

test('Game Genie: SXIOPO decodes to $91D9 = $AD; letters are case and dash tolerant; bad codes give German errors', () => {
    const T = loadCoreTools();
    const c = T.decodeGameGenie('SXIOPO');
    assert.strictEqual(c.addr, 0x91D9);
    assert.strictEqual(c.value, 0xAD);
    assert.strictEqual(c.compare, null);
    assert.strictEqual(c.code, 'SXIOPO');
    assert.strictEqual(T.decodeGameGenie('sx-iopo').addr, 0x91D9);
    assert.match(T.decodeGameGenie('SXIOP').error, /6 oder 8 Buchstaben/);
    assert.match(T.decodeGameGenie('SXIOPB').error, /"B" kommt in Game-Genie-Codes nicht vor/);
    assert.match(T.parseCheatCode('').error, /6 oder 8/);
});

test('Game Genie: 6 and 8 letter codes round trip through an independent encoder (address, value, compare)', () => {
    const T = loadCoreTools();
    let seed = 12345;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const cases = [[0x8000, 0x00, null], [0xFFFF, 0xFF, null], [0x91D9, 0xAD, null], [0x8000, 0x00, 0x00], [0xFFFF, 0xFF, 0xFF], [0xC123, 0x5A, 0xA5]];
    for (let i = 0; i < 300; i++) cases.push([0x8000 + rnd(0x8000), rnd(256), i % 2 ? rnd(256) : null]);
    for (const [addr, value, compare] of cases) {
        const code = encodeGameGenie(addr, value, compare);
        assert.strictEqual(code.length, compare === null ? 6 : 8);
        const d = T.decodeGameGenie(code);
        assert.deepStrictEqual([d.addr, d.value, d.compare], [addr, value, compare], code);
    }
    assert.strictEqual(encodeGameGenie(0x91D9, 0xAD, null), 'SXIOPO', 'the encoder agrees with the known code');
});

test('RAM cheats: AAAA:VV parses, normalises, and rejects addresses above $07FF', () => {
    const T = loadCoreTools();
    const r = T.parseRamCheat('75:9');
    assert.deepStrictEqual([r.kind, r.addr, r.value, r.code], ['ram', 0x75, 9, '0075:09']);
    assert.strictEqual(T.parseCheatCode('07ff:ff').code, '07FF:FF');
    assert.strictEqual(T.parseCheatCode('$0010 : $0A').code, '0010:0A');
    assert.match(T.parseRamCheat('0800:01').error, /0000 bis 07FF/);
    assert.match(T.parseRamCheat('XYZ:1').error, /AAAA:VV/);
    assert.match(T.parseRamCheat('0010:100').error, /AAAA:VV/);
});

test('Game Genie in the real core: data, operand and opcode reads are replaced; compare codes only on a match', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    const engine = new T.CheatEngine();
    engine.setGame(nes, 'h1', null);
    const frame = () => { nes.stepFrame(); };

    frame();
    assert.strictEqual(nes.ram[0x10], 0x11, 'no cheat: the ROM byte');
    assert.strictEqual(nes.ram[0x11], 0x05);

    assert.strictEqual(engine.add('SXIOPO', 'Daten').ok, true);          // $91D9 = $AD (data read of LDA abs)
    frame();
    assert.strictEqual(nes.ram[0x10], 0xAD);

    engine.add(encodeGameGenie(0x8006, 0x09, null), 'Operand');          // LDA #$05 -> LDA #$09
    frame();
    assert.strictEqual(nes.ram[0x11], 0x09);

    // compare: only if the ROM byte is $05 (match) / $06 (no match)
    engine.remove(1);
    engine.add(encodeGameGenie(0x8006, 0x0C, 0x06), 'falsch');
    frame();
    assert.strictEqual(nes.ram[0x11], 0x05, 'compare does not match: unchanged');
    engine.add(encodeGameGenie(0x8006, 0x0D, 0x05), 'passt');
    frame();
    assert.strictEqual(nes.ram[0x11], 0x0D, 'compare matches: replaced');

    // opcode fetch: LDA #$05 (A9) -> LDX #$05 (A2), so STA $11 stores the old A ($AD from the cheat above)
    engine.remove(2);
    engine.remove(1);
    engine.add(encodeGameGenie(0x8005, 0xA2, null), 'Opcode');
    nes.ram[0x11] = 0;
    frame();
    assert.strictEqual(nes.ram[0x11], 0xAD, 'opcode read patched');
});

test('Game Genie: no wrapper on the mapper without an enabled code; switching codes off or loading another ROM removes / moves it', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    const wrapped = () => Object.prototype.hasOwnProperty.call(nes.mapper, 'cpuRead');
    const engine = new T.CheatEngine();
    engine.setGame(nes, 'h2', null);
    assert.strictEqual(wrapped(), false, 'nothing active: mapper untouched');
    engine.add('0010:07', 'RAM');
    assert.strictEqual(wrapped(), false, 'RAM codes need no ROM wrapper');
    engine.add('SXIOPO', 'GG');
    assert.strictEqual(wrapped(), true);
    engine.setEnabled(1, false);
    assert.strictEqual(wrapped(), false, 'disabled: wrapper gone, original read back');
    assert.strictEqual(nes.mapper.cpuRead(0x91D9), 0x11);
    engine.setEnabled(1, true);
    assert.strictEqual(nes.mapper.cpuRead(0x91D9), 0xAD);

    nes.loadROM(makeProgramRom(), { region: 'ntsc' });                  // new mapper object
    assert.strictEqual(wrapped(), false);
    engine.setGame(nes, 'h2', fakeStorage());                            // (list is empty with this storage)
    assert.strictEqual(wrapped(), false);
    engine.add('SXIOPO', '');
    assert.strictEqual(nes.mapper.cpuRead(0x91D9), 0xAD);
    engine.remove(0);
    assert.strictEqual(wrapped(), false);
    assert.strictEqual(nes.mapper.cpuRead(0x91D9), 0x11);
});

test('RAM cheats: written at once and after every frame; the list is kept per ROM in localStorage', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    const storage = fakeStorage();
    const engine = new T.CheatEngine();
    engine.setGame(nes, 'aaaa1111', storage);
    assert.strictEqual(engine.add('0050:63', 'Leben').ok, true);
    assert.strictEqual(nes.ram[0x50], 0x63, 'applied when added');
    assert.strictEqual(engine.add('0050:63', 'doppelt').ok, false, 'duplicate refused');
    nes.ram[0x50] = 0;
    assert.strictEqual(engine.hasRam, true);
    nes.stepFrame();
    engine.applyFrame();
    assert.strictEqual(nes.ram[0x50], 0x63, 'held every frame');
    engine.setEnabled(0, false);
    nes.ram[0x50] = 1;
    engine.applyFrame();
    assert.strictEqual(nes.ram[0x50], 1, 'disabled: no longer written');
    engine.setEnabled(0, true);
    engine.add('SXIOPO', 'Mario');

    const stored = JSON.parse(storage.getItem('nes_cheats_aaaa1111'));
    assert.strictEqual(stored.v, 1);
    assert.deepStrictEqual(stored.list.map((c) => [c.code, c.desc, c.on]), [['0050:63', 'Leben', true], ['SXIOPO', 'Mario', true]]);

    const other = new T.CheatEngine();
    other.setGame(nes, 'aaaa1111', storage);
    assert.deepStrictEqual(Array.from(other.list.map((c) => c.code)), ['0050:63', 'SXIOPO'], 'same ROM: restored');
    assert.strictEqual(other.activeCount, 2);
    other.setGame(nes, 'bbbb2222', storage);
    assert.strictEqual(other.list.length, 0, 'other ROM: its own (empty) list');
    const again = new T.CheatEngine();
    again.setGame(nes, 'aaaa1111', storage);
    again.remove(0);
    again.remove(0);
    assert.strictEqual(storage.getItem('nes_cheats_aaaa1111'), null, 'empty list removes the key');

    storage.setItem('nes_cheats_cccc3333', '{not json');
    other.setGame(nes, 'cccc3333', storage);
    assert.strictEqual(other.list.length, 0, 'unreadable data is ignored');
    storage.setItem('nes_cheats_cccc3333', JSON.stringify({ v: 1, list: [{ code: 'SXIOPO', on: false }, { code: 'QQ' }, { nope: 1 }, { code: '0900:01' }] }));
    other.setGame(nes, 'cccc3333', storage);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(other.list.map((c) => [c.code, c.on]))), [['SXIOPO', false]], 'invalid entries are dropped, the disabled flag is kept');
});

test('cheats are not part of save states', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    nes.stepFrame();
    const before = JSON.stringify(nes.saveState());
    const engine = new T.CheatEngine();
    engine.setGame(nes, 'h3', null);
    engine.add('SXIOPO', '');
    engine.add('0060:01', '');
    const after = JSON.stringify(nes.saveState());
    const noRam = (t) => t.replace(/"ram":\[[^\]]*\]/, '');
    assert.strictEqual(noRam(after), noRam(before), 'only the RAM byte of the RAM code differs');
    assert.deepStrictEqual(Object.keys(nes.saveState()), ['ram', 'cpu', 'ppu', 'apu', 'mapper', 'timing']);
    nes.loadState(JSON.parse(before));                                  // loading an old state keeps the wrapper in place
    assert.strictEqual(nes.mapper.cpuRead(0x91D9), 0xAD);
});

test('cheats dialog: add (button and Enter), toggle, delete, per ROM, restored on the next visit', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(70, false), 'cheat.nes');
    const hash = fnv1a32(makeRom(70, false));
    assert.strictEqual(env.el('btn-cheats').disabled, false);
    env.click('btn-cheats');
    assert.strictEqual(env.el('dlg-cheats').open, true);
    assert.strictEqual(env.get('nes').paused, true, 'game paused while the dialog is open');
    assert.strictEqual(env.el('cheats-game').textContent, 'cheat.nes');

    env.el('cheat-code').value = 'sxiopo';
    env.el('cheat-desc').value = 'Mehr Kraft';
    env.click('btn-cheat-add');
    assert.strictEqual(env.get('cheats.list.length'), 1);
    assert.strictEqual(env.el('cheat-code').value, '', 'form cleared');
    assert.strictEqual(env.el('cheats-msg').textContent, 'Code hinzugefügt und eingeschaltet.');
    assert.strictEqual(env.el('btn-cheats').textContent, 'CHEATS (1)');
    assert.match(env.el('cheat-list').children[0].children[0].children[1].textContent, /^SXIOPO {2}- Mehr Kraft {2}\[ROM \$91D9 = \$AD\]$/);
    assert.strictEqual(env.get('nes').mapper.cpuRead(0x91D9), 0xAD, 'active in the cartridge');
    assert.ok(env.localStorage.getItem('nes_cheats_' + hash), 'stored under the ROM hash');

    env.el('cheat-code').value = 'SXIOPO';
    env.click('btn-cheat-add');
    assert.strictEqual(env.el('cheats-msg').textContent, 'Dieser Code steht schon in der Liste.');
    assert.strictEqual(env.el('cheats-msg').classList.contains('error'), true);
    env.el('cheat-code').value = 'HELLO!';
    env.click('btn-cheat-add');
    assert.match(env.el('cheats-msg').textContent, /kommt in Game-Genie-Codes nicht vor/);
    assert.strictEqual(env.get('cheats.list.length'), 1);

    env.el('cheat-code').value = '0010:7F';
    env.el('cheat-code').dispatch('keydown', { code: 'Enter', preventDefault() {} });   // Enter adds, too
    assert.strictEqual(env.get('cheats.list.length'), 2);
    assert.strictEqual(env.el('btn-cheats').textContent, 'CHEATS (2)');
    assert.strictEqual(env.get('nes').ram[0x10], 0x7F, 'RAM code applied at once');

    env.el('cheat-on-0').dispatch('change', { target: { checked: false } });
    assert.strictEqual(env.get('cheats.list[0].on'), false);
    assert.strictEqual(env.get('nes').mapper.cpuRead(0x91D9), (0x91D9 * 3) & 0xFF, 'disabled: the ROM byte again');
    assert.strictEqual(env.el('btn-cheats').textContent, 'CHEATS (1)');

    env.el('dlg-cheats').close();
    assert.strictEqual(env.get('nes').paused, false, 'game resumes');
    env.get('nes').ram[0x10] = 0;
    env.tick(env.now + 17);
    env.tick(env.now + 17);
    assert.strictEqual(env.get('nes').ram[0x10], 0x7F, 'RAM code held while the game runs');

    // next visit: the list comes back for this ROM only
    const env2 = createEnv({ ['nes_cheats_' + hash]: env.localStorage.getItem('nes_cheats_' + hash) });
    env2.tick(0);
    env2.load(makeRom(70, false), 'cheat.nes');
    assert.deepStrictEqual(JSON.parse(env2.get('JSON.stringify(cheats.list)')).map((c) => [c.code, c.on]), [['SXIOPO', false], ['0010:7F', true]]);
    assert.strictEqual(env2.el('btn-cheats').textContent, 'CHEATS (1)');
    env2.load(makeRom(71, false), 'other.nes');
    assert.strictEqual(env2.get('cheats.list.length'), 0);
    assert.strictEqual(env2.el('btn-cheats').textContent, 'CHEATS');
    env2.load(makeRom(70, false), 'cheat.nes');
    env2.click('btn-cheats');
    env2.click('cheat-del-1');
    env2.click('cheat-del-0');
    assert.strictEqual(env2.get('cheats.list.length'), 0);
    assert.strictEqual(env2.localStorage.getItem('nes_cheats_' + hash), null);
});

test('cheats dialog: without a game nothing can be added; typing a code does not press game buttons', () => {
    const env = createEnv();
    env.tick(0);
    env.click('btn-cheats');                         // (the button is disabled in the page; the handler must still cope)
    assert.strictEqual(env.el('btn-cheat-add').disabled, true);
    env.el('cheat-code').value = 'SXIOPO';
    env.click('btn-cheat-add');
    assert.match(env.el('cheats-msg').textContent, /Zuerst ein Spiel laden/);
    env.el('dlg-cheats').close();
    env.load(makeRom(72, false));
    env.key('KeyX', { target: { tagName: 'INPUT' } });
    env.tick(16.7);
    assert.strictEqual(env.get('nes').controller1.buttons & 1, 0);
});

test('RAM cheats apply after every frame of the running game', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(73, false));
    env.get('cheats.add("0020:55", "")');
    const nes = env.get('nes');
    for (let i = 0; i < 5; i++) {
        nes.ram[0x20] = 0;                           // the game overwrites it
        env.tick(env.now + 17);
        assert.strictEqual(nes.ram[0x20], 0x55, 'frame ' + i);
    }
});

test('debugger: disassembler knows all 151 official opcodes and shows the others as .db', () => {
    const T = loadCoreTools();
    assert.strictEqual(T.DBG_OPCODES.filter(Boolean).length, 151);
    const dis = (bytes, addr = 0x8000) => {
        const mem = new Map(bytes.map((b, i) => [addr + i, b]));
        const d = T.disassemble((a) => (mem.has(a) ? mem.get(a) : 0), addr);
        return d.text + '|' + d.len;
    };
    assert.strictEqual(dis([0xAD, 0xD9, 0x91]), 'LDA $91D9|3');
    assert.strictEqual(dis([0xA9, 0x05]), 'LDA #$05|2');
    assert.strictEqual(dis([0x85, 0x10]), 'STA $10|2');
    assert.strictEqual(dis([0xB5, 0x10]), 'LDA $10,X|2');
    assert.strictEqual(dis([0xB6, 0x10]), 'LDX $10,Y|2');
    assert.strictEqual(dis([0xBD, 0x00, 0x02]), 'LDA $0200,X|3');
    assert.strictEqual(dis([0xB9, 0x00, 0x02]), 'LDA $0200,Y|3');
    assert.strictEqual(dis([0xA1, 0x20]), 'LDA ($20,X)|2');
    assert.strictEqual(dis([0xB1, 0x20]), 'LDA ($20),Y|2');
    assert.strictEqual(dis([0x6C, 0xFC, 0xFF]), 'JMP ($FFFC)|3');
    assert.strictEqual(dis([0x4C, 0x00, 0x80]), 'JMP $8000|3');
    assert.strictEqual(dis([0x20, 0x34, 0x12]), 'JSR $1234|3');
    assert.strictEqual(dis([0x0A]), 'ASL A|1');
    assert.strictEqual(dis([0xEA]), 'NOP|1');
    assert.strictEqual(dis([0x00]), 'BRK|1');
    assert.strictEqual(dis([0xD0, 0xFE]), 'BNE $8000|2', 'branch to itself');
    assert.strictEqual(dis([0xF0, 0x05], 0x8010), 'BEQ $8017|2');
    assert.strictEqual(dis([0x10, 0x80], 0x8100), 'BPL $8082|2', 'negative offset');
    assert.strictEqual(dis([0x8D, 0x00, 0x20]), 'STA $2000|3');
    assert.strictEqual(dis([0x9D, 0x00, 0x03]), 'STA $0300,X|3');
    assert.strictEqual(dis([0xE9, 0xFF]), 'SBC #$FF|2');
    assert.strictEqual(dis([0xA7, 0x10]), '.db $A7|1', 'unofficial LAX');
    assert.strictEqual(dis([0x1A]), '.db $1A|1', 'unofficial NOP');
    assert.strictEqual(dis([0x02]), '.db $02|1', 'KIL');
    // wrap-around at $FFFF and unreadable bytes
    assert.strictEqual(T.disassemble((a) => (a === 0xFFFF ? 0xAD : a === 0 ? 0x34 : 0x12), 0xFFFF).text, 'LDA $1234');
    assert.strictEqual(T.disassemble(() => -1, 0x2000).text, '???');
    assert.strictEqual(T.disassemble((a) => (a === 0x2000 ? 0xAD : -1), 0x2000).text, 'LDA $??');
});

test('debugger: disassembly around PC starts on instruction boundaries and ends exactly on PC', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    const rd = (a) => T.peekCpu(nes, a);
    const lines = T.disassembleAround(rd, 0x8007, 3, 3);
    assert.deepStrictEqual(Array.from(lines.map((d) => d.addr.toString(16) + ' ' + d.text)),
        ['8000 LDA $91D9', '8003 STA $10', '8005 LDA #$05', '8007 STA $11', '8009 JMP $8000', '800c BRK', '800d BRK']);
    const near = T.disassembleAround(rd, 0x8005, 6, 0);
    assert.strictEqual(near[near.length - 1].addr, 0x8005);
    assert.strictEqual(near[near.length - 2].addr, 0x8003, 'the line before PC is a whole instruction');
});

test('debugger: memory is read without side effects ($2000-$5FFF are "--"), RAM and ROM are shown', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    nes.ram[0x0123] = 0x7E;
    assert.strictEqual(T.peekCpu(nes, 0x0123), 0x7E);
    assert.strictEqual(T.peekCpu(nes, 0x0923), 0x7E, 'RAM mirror');
    assert.strictEqual(T.peekCpu(nes, 0x8000), 0xAD);
    assert.strictEqual(T.peekCpu(nes, 0x91D9), 0x11);
    for (const a of [0x2002, 0x2007, 0x3FFF, 0x4015, 0x4016, 0x4017, 0x4020, 0x5204, 0x5FFF]) assert.strictEqual(T.peekCpu(nes, a), -1, 'peek $' + a.toString(16));
    nes.cpu.romSideEffects = true;
    assert.strictEqual(T.peekCpu(nes, 0x8000), -1, 'ROM with read side effects');
    nes.cpu.romSideEffects = false;

    // reading $2002 / $4016 would change the PPU / controller state: neither may change while dumping
    const ppuBefore = JSON.stringify(nes.ppu.saveState());
    const strobe = nes.controller1.index;
    const lines = T.hexDumpLines(nes, 0x2000, 2);
    assert.strictEqual(lines.length, 2);
    assert.match(lines[0], /^2000: -- -- -- -- -- -- -- --  -- -- -- -- -- -- -- -- \|\.{16}\|$/);
    T.hexDumpLines(nes, 0x4000, 4);
    assert.strictEqual(JSON.stringify(nes.ppu.saveState()), ppuBefore);
    assert.strictEqual(nes.controller1.index, strobe);
    assert.match(T.hexDumpLines(nes, 0x0120, 1)[0], /^0120: 00 00 00 7E 00/);
    assert.match(T.hexDumpLines(nes, 0x8000, 1)[0], /^8000: AD D9 91 85 10 A9 05 85  11 4C 00 80/);
});

test('debugger: a breakpoint stops stepFrame before its instruction; continuing runs through it once', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    const dbg = new T.Debugger();
    dbg.attach(nes);
    const own = () => Object.prototype.hasOwnProperty.call(nes.cpu, 'step');
    assert.strictEqual(own(), false, 'no breakpoints: the CPU is untouched');
    const hits = [];
    dbg.onBreak = (pc) => hits.push(pc);
    dbg.addBreakpoint(0x8005);
    assert.strictEqual(own(), true);

    nes.stepFrame();
    assert.deepStrictEqual(hits, [0x8005]);
    assert.strictEqual(nes.cpu.PC, 0x8005, 'stopped at the breakpoint address');
    assert.strictEqual(nes.ram[0x10], 0x11, 'instructions before it ran');
    assert.strictEqual(nes.ram[0x11], 0, 'the instruction at the stop address did not');
    assert.strictEqual(dbg.hitPc, 0x8005);

    dbg.prepareResume();
    nes.stepFrame();                                  // runs LDA #$05 .. JMP, then stops at the next lap
    assert.deepStrictEqual(hits, [0x8005, 0x8005]);
    assert.strictEqual(nes.ram[0x11], 0x05);
    assert.strictEqual(nes.cpu.PC, 0x8005);

    // single steps ignore breakpoints
    dbg.stepInstruction();
    assert.strictEqual(nes.cpu.PC, 0x8007);
    assert.strictEqual(nes.cpu.A, 0x05);
    dbg.removeBreakpoint(0x8005);
    assert.strictEqual(own(), false, 'last breakpoint removed: the CPU is untouched again');
    nes.stepFrame();
    assert.strictEqual(hits.length, 2);
});

test('debugger: a breakpoint that is never hit does not change emulation; single steps follow the program', () => {
    const T = loadCoreTools();
    const run = (withBp) => {
        const nes = new T.NES();
        nes.loadROM(makeProgramRom(), { region: 'ntsc' });
        const dbg = new T.Debugger();
        dbg.attach(nes);
        if (withBp) dbg.addBreakpoint(0x1234);
        for (let i = 0; i < 20; i++) nes.stepFrame();
        return [nes.cpu.cycles, nes.cpu.PC, nes.ppu.dotClock];
    };
    assert.deepStrictEqual(run(true), run(false));

    const a = new T.NES(); a.loadROM(makeProgramRom(), { region: 'ntsc' });
    const dbgA = new T.Debugger(); dbgA.attach(a);
    for (let i = 0; i < 4; i++) dbgA.stepInstruction();
    assert.strictEqual(a.cpu.PC, 0x8009);
    assert.strictEqual(a.ram[0x10], 0x11);
    assert.strictEqual(a.ram[0x11], 0x05);
    assert.match(T.registerText(a), /A:05 {2}X:00 {2}Y:00 {2}SP:FD {2}PC:8009/);
});

test('debugger: PPU views draw the pattern tables, nametables (with attributes), palettes and the sprite list', () => {
    const T = loadCoreTools();
    const nes = new T.NES();
    nes.loadROM(makeProgramRom(), { region: 'ntsc' });
    nes.ppu.palette.set([0x0F, 0x16, 0x2A, 0x12, 0, 0x21, 0x22, 0x23]);        // BG palette 0 and 1
    const abgr = (i) => T.paletteColorAbgr(nes, i);
    const rgb = T.PALETTE[0x16];
    assert.strictEqual(abgr(1), (0xFF000000 | ((rgb & 0xFF) << 16) | (rgb & 0xFF00) | (rgb >> 16)) >>> 0, 'ABGR byte order of the canvas');

    const pt = new Uint32Array(128 * 128);
    T.renderPatternTable(nes, 0, 0, pt);
    assert.strictEqual(pt[0], abgr(1), 'tile 0 row 0: colour index 1');
    assert.strictEqual(pt[7], abgr(1));
    assert.strictEqual(pt[128], abgr(0), 'tile 0 row 1 is empty: backdrop');
    assert.strictEqual(pt[8], abgr(3), 'tile 1 row 0: index 3 of palette 0');
    T.renderPatternTable(nes, 0, 1, pt);
    assert.strictEqual(pt[0], abgr(5), 'palette 1 shows entry 5');

    const nt = new Uint32Array(512 * 480);
    nes.ppu.ppuWrite(0x2001, 1);                       // tile 1 at column 1 of the first nametable
    nes.ppu.ppuWrite(0x23C0, 0x01);                    // attribute: palette 1 for the top-left 32x32 pixels
    T.renderNametables(nes, nt);
    assert.strictEqual(nt[0], abgr(5), 'tile 0 with palette 1 (attribute)');
    assert.strictEqual(nt[8], abgr(7), 'tile 1 (index 3) with palette 1');
    assert.strictEqual(nt[32], abgr(1), 'beyond the attribute block: palette 0');

    nes.ppu.oam.set([0x20, 0xA4, 0x62, 0x10], 4);
    const lines = T.oamLines(nes);
    assert.strictEqual(lines.length, 64);
    assert.match(lines[1], /^01 {2}X:10 Y:20 {2}T:A4 {2}PAL:2 {2}H \. HINTEN$/);
});

test('debugger dialog: opens on the paused game, shows registers and disassembly, steps, sets and clears breakpoints', () => {
    const env = createEnv();
    env.tick(0);
    env.click('btn-debug');                            // no game: nothing to show
    assert.strictEqual(env.el('btn-dbg-step').disabled, true);
    assert.strictEqual(env.el('dbg-regs').textContent, 'Kein Spiel geladen.');
    env.el('dlg-debug').close();

    env.load(makeRom(74, false));
    env.tick(16.7);
    env.click('btn-debug');
    assert.strictEqual(env.el('dlg-debug').open, true);
    assert.strictEqual(env.get('nes').paused, true);
    assert.match(env.el('dbg-regs').textContent, /^A:00 {2}X:00 {2}Y:00 {2}SP:FD {2}PC:80/);
    assert.ok(env.el('dbg-disasm').children.length >= 10);
    const pcRow = env.el('dbg-disasm').children.find((r) => r.classList.contains('pc'));
    assert.ok(pcRow && /^ > 80/.test(pcRow.textContent), pcRow && pcRow.textContent);

    const steps = env.get('nes').cpu.steps;
    env.click('btn-dbg-step');
    assert.strictEqual(env.get('nes').cpu.steps, steps + 1);
    env.el('dlg-debug').dispatch('keydown', { code: 'KeyS', preventDefault() {}, target: { tagName: 'DIV' } });
    assert.strictEqual(env.get('nes').cpu.steps, steps + 2, 'S steps');
    const frames = env.get('nes').frames;
    env.click('btn-dbg-frame');
    assert.strictEqual(env.get('nes').frames, frames + 1, 'BILD runs one frame');
    env.el('dlg-debug').dispatch('keydown', { code: 'KeyN', preventDefault() {}, target: { tagName: 'DIV' } });
    assert.strictEqual(env.get('nes').frames, frames + 2);
    const stepsNow = env.get('nes').cpu.steps;
    env.el('dlg-debug').dispatch('keydown', { code: 'KeyS', preventDefault() {}, target: { tagName: 'INPUT' } });
    assert.strictEqual(env.get('nes').cpu.steps, stepsNow, 'typing S in a field does not step');

    env.el('dbg-bp-input').value = 'zzzz';
    env.click('btn-dbg-bp-add');
    assert.match(env.el('dbg-msg').textContent, /Adresse als Hex/);
    env.el('dbg-bp-input').value = '$8003';
    env.click('btn-dbg-bp-add');
    assert.deepStrictEqual(Array.from(env.get('dbg.breakpoints')), [0x8003]);
    assert.ok(env.el('dbg-bp-8003'));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(env.get('nes.cpu'), 'step'), true);
    env.click('dbg-bp-8003');
    assert.strictEqual(env.get('dbg.breakpoints.size'), 0);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(env.get('nes.cpu'), 'step'), false);
    env.click('btn-dbg-bp-clear');

    // memory and PPU tabs
    env.click('tab-dbg-mem');
    assert.match(env.el('dbg-mem').textContent, /^0000: /);
    env.change('dbg-mem-addr', { value: '2000' });
    assert.match(env.el('dbg-mem').textContent, /^2000: -- --/);
    env.click('btn-dbg-mem-next');
    assert.strictEqual(env.el('dbg-mem-addr').value, '2100');
    env.click('tab-dbg-ppu');
    assert.strictEqual(env.el('dbg-oam').textContent.split('\n').length, 64);
    assert.ok(env.el('dbg-nt').getContext);
    env.el('dlg-debug').close();
    assert.strictEqual(env.get('nes').paused, false, 'closing resumes the game');
});

test('debugger: a breakpoint hit during play pauses and opens the panel; WEITER runs on and stops at the next pass', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(75, false));
    env.get('dbg.addBreakpoint(0x8003)');
    env.run(60, 200);
    const nes = env.get('nes');
    assert.strictEqual(nes.paused, true, 'breakpoint pauses the game');
    assert.strictEqual(env.el('dlg-debug').open, true, 'panel opens');
    assert.strictEqual(nes.cpu.PC, 0x8003);
    assert.match(env.el('dbg-msg').textContent, /^Gestoppt bei Breakpoint \$8003/);
    assert.match(env.status().textContent, /^Breakpoint bei \$8003/);
    assert.match(env.el('dbg-regs').textContent, /PC:8003/);
    const frames = nes.frames;
    env.run(60, 200);
    assert.strictEqual(nes.frames, frames, 'nothing runs while stopped');

    env.click('btn-dbg-continue');
    assert.strictEqual(env.el('dlg-debug').open, false);
    env.run(60, 200);
    assert.ok(nes.frames > frames, 'ran on');
    assert.strictEqual(nes.paused, true, 'stopped at the same address on the next pass');
    assert.strictEqual(env.el('dlg-debug').open, true);

    // removing the breakpoint and continuing: the game runs freely
    env.click('dbg-bp-8003');
    env.click('btn-dbg-continue');
    const f2 = nes.frames;
    env.run(60, 200);
    assert.ok(nes.frames > f2 + 5);
    assert.strictEqual(nes.paused, false);
});

test('debugger: F6 opens it for a loaded game only; a new ROM clears the breakpoints', () => {
    const env = createEnv();
    env.tick(0);
    env.key('F6');
    assert.strictEqual(env.el('dlg-debug').open, false, 'no game: nothing opens');
    env.load(makeRom(76, false));
    env.key('F6');
    assert.strictEqual(env.el('dlg-debug').open, true);
    env.el('dlg-debug').close();
    env.get('dbg.addBreakpoint(0x8001)');
    env.load(makeRom(77, false), 'next.nes');
    assert.strictEqual(env.get('dbg.breakpoints.size'), 0);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(env.get('nes.cpu'), 'step'), false);
});

// ---- recording ----
function recorderSetup(opts = {}) {
    const log = { tracks: [], connects: 0, disconnects: 0, recorders: [], streams: [] };
    return {
        log,
        setup(sandbox, el) {
            if (opts.screenshot !== false) {
                el('screen').toBlob = (cb, type) => cb(opts.nullBlob ? null : { size: 8, type, parts: ['PNG'] });
            }
            if (!opts.noRecorder) {
                el('screen').captureStream = (fps) => {
                    const stream = {
                        fps, tracks: [], stopped: 0,
                        addTrack(t) { this.tracks.push(t); log.tracks.push(t); },
                        getTracks() { return [{ stop: () => { stream.stopped++; } }]; }
                    };
                    log.streams.push(stream);
                    return stream;
                };
                sandbox.MediaRecorder = class {
                    static isTypeSupported(m) { return m === 'video/webm;codecs=vp8,opus' || m === 'video/webm'; }
                    constructor(stream, options) { this.stream = stream; this.options = options; this.state = 'inactive'; log.recorders.push(this); }
                    start(slice) { this.state = 'recording'; this.slice = slice; }
                    stop() {
                        this.state = 'inactive';
                        if (this.ondataavailable) this.ondataavailable({ data: { size: 1000 } });
                        setImmediate(() => this.onstop());
                    }
                };
            }
            if (!opts.noAudio) {
                sandbox.NesAudioOutput = {
                    shared: {
                        ctx: { createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [{ kind: 'audio' }] } }) },
                        gain: { connect() { log.connects++; }, disconnect() { log.disconnects++; } }
                    }
                };
            }
        }
    };
}

test('recorder: feature detection disables the button with a hint where MediaRecorder or captureStream is missing', () => {
    let env = createEnv();                                  // no MediaRecorder at all
    assert.strictEqual(env.el('btn-record').disabled, true);
    assert.match(env.el('btn-record').title, /MediaRecorder/);
    assert.strictEqual(env.el('btn-record').textContent, 'KEINE AUFNAHME');
    env.load(makeRom(80, false));
    assert.strictEqual(env.el('btn-record').disabled, true, 'a ROM load does not enable it');
    env.key('F8');
    assert.match(env.status().textContent, /MediaRecorder/);
    assert.strictEqual(env.get('videoRecorder.active'), false);

    const noCapture = recorderSetup();
    env = createEnv({}, { setup(sandbox, el) { noCapture.setup(sandbox, el); delete el('screen').captureStream; } });
    assert.strictEqual(env.el('btn-record').disabled, true);
    assert.match(env.el('btn-record').title, /captureStream/);

    const ok = recorderSetup();
    env = createEnv({}, ok);
    assert.strictEqual(env.el('btn-record').disabled, false);
    assert.strictEqual(env.el('btn-record').textContent, '● AUFNAHME');
    assert.strictEqual(env.get('recorderSupport(null, null).ok'), false);
    assert.strictEqual(env.get('chooseRecordingMime({isTypeSupported: (m) => m === "video/webm"})'), 'video/webm');
    assert.strictEqual(env.get('chooseRecordingMime(null)'), '');
});

test('recorder: start shows the indicator and adds the audio track, stop downloads a .webm and cleans up', async () => {
    const ok = recorderSetup();
    const env = createEnv({}, ok);
    env.tick(0);
    env.click('btn-record');
    assert.match(env.status().textContent, /Load a ROM first/, 'a game is needed');
    env.load(makeRom(81, false), 'Rec Game.nes');
    env.tick(16.7);
    env.click('btn-record');
    assert.strictEqual(env.get('videoRecorder.active'), true);
    assert.strictEqual(ok.log.recorders.length, 1);
    assert.strictEqual(ok.log.recorders[0].options.mimeType, 'video/webm;codecs=vp8,opus', 'best supported type');
    assert.strictEqual(ok.log.recorders[0].state, 'recording');
    assert.strictEqual(ok.log.streams[0].fps, 60);
    assert.strictEqual(ok.log.tracks.length, 1, 'emulator audio added to the stream');
    assert.strictEqual(ok.log.connects, 1);
    assert.strictEqual(env.el('rec-indicator').classList.contains('hidden'), false);
    assert.strictEqual(env.el('btn-record').classList.contains('recording'), true);
    assert.strictEqual(env.el('btn-record').textContent, '■ STOPP');
    assert.match(env.status().textContent, /Bild und Ton/);
    env.tick(16.7 + 5200);
    assert.strictEqual(env.el('rec-indicator').textContent, '● REC 0:05');

    env.key('F8');                                          // the hotkey stops it
    assert.strictEqual(env.el('rec-indicator').classList.contains('hidden'), true);
    await settle();
    assert.strictEqual(env.downloads.length, 1);
    assert.match(env.downloads[0].name, /^Rec Game - \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.webm$/);
    assert.strictEqual(env.downloads[0].blob.parts[0].type, 'video/webm');
    assert.strictEqual(ok.log.disconnects, 1, 'audio tap disconnected');
    assert.strictEqual(ok.log.streams[0].stopped, 1, 'tracks stopped');
    assert.strictEqual(env.get('videoRecorder.active'), false);
    assert.strictEqual(env.el('btn-record').textContent, '● AUFNAHME');
    assert.match(env.status().textContent, /^Aufnahme gespeichert: Rec Game - /);
});

test('recorder: without an audio graph the video is recorded alone; a failing MediaRecorder gives a message', async () => {
    const ok = recorderSetup({ noAudio: true });
    const env = createEnv({}, ok);
    env.tick(0);
    env.load(makeRom(82, false));
    env.click('btn-record');
    assert.match(env.status().textContent, /nur Bild/);
    env.click('btn-record');
    await settle();
    assert.strictEqual(env.downloads.length, 1);

    const bad = recorderSetup();
    const env2 = createEnv({}, { setup(sandbox, el) { bad.setup(sandbox, el); sandbox.MediaRecorder = class { static isTypeSupported() { return true; } constructor() { throw new Error('boom'); } }; } });
    env2.tick(0);
    env2.load(makeRom(82, false));
    env2.click('btn-record');
    assert.strictEqual(env2.status().textContent, 'Aufnahme nicht möglich: boom');
    assert.strictEqual(env2.status().classList.contains('error'), true);
    assert.strictEqual(env2.get('videoRecorder.active'), false);
});

test('screenshot: the canvas is saved as PNG (also via F9); it needs a game', () => {
    const rec = recorderSetup();
    const env = createEnv({}, rec);
    env.tick(0);
    env.click('btn-screenshot');
    assert.match(env.status().textContent, /Load a ROM first/);
    assert.strictEqual(env.downloads.length, 0);
    env.load(makeRom(83, false), 'Shot.nes');
    assert.strictEqual(env.el('btn-screenshot').disabled, false);
    env.tick(16.7);
    env.click('btn-screenshot');
    env.key('F9');
    assert.strictEqual(env.downloads.length, 2);
    assert.match(env.downloads[0].name, /^Shot - \d{4}-\d\d-\d\d \d\d-\d\d-\d\d\.png$/);
    assert.strictEqual(env.downloads[0].blob.parts[0].type, 'image/png');
    assert.match(env.status().textContent, /^Screenshot gespeichert: Shot - /);
    assert.strictEqual(env.el('screen').width, 256);
    assert.strictEqual(env.el('screen').height, 240, 'native size');
    env.change('opt-overscan', { checked: true });
    assert.strictEqual(env.el('screen').height, 224, 'with overscan hidden the canvas (and so the PNG) has 224 rows');

    const none = recorderSetup({ nullBlob: true });
    const env2 = createEnv({}, none);
    env2.tick(0);
    env2.load(makeRom(83, false));
    env2.click('btn-screenshot');
    assert.strictEqual(env2.status().textContent, 'Screenshot fehlgeschlagen.');
    assert.strictEqual(env2.downloads.length, 0);
});

test('hotkeys for screenshot, recording and debugger are in the binding table and can be rebound', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(84, false));
    env.click('btn-settings');
    assert.strictEqual(env.el('bind-key-screenshot').textContent, 'F9');
    assert.strictEqual(env.el('bind-key-record').textContent, 'F8');
    assert.strictEqual(env.el('bind-key-debugger').textContent, 'F6');
    env.click('bind-key-debugger');
    env.key('KeyB');
    assert.strictEqual(env.el('bind-key-debugger').textContent, 'B');
    env.el('dlg-settings').close();
    env.key('KeyB');
    assert.strictEqual(env.el('dlg-debug').open, true, 'rebound hotkey works');
    env.el('dlg-debug').close();
    env.key('F6');
    assert.strictEqual(env.el('dlg-debug').open, false, 'the old key is free');
});

// ---- second player ----
test('player 2: keyboard keys can be rebound and then drive controller 2 only; the legend follows', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(90, false));
    env.click('btn-settings');
    for (const id of ['up', 'down', 'left', 'right', 'b', 'a', 'select', 'start']) {
        assert.ok(env.el(`bind-key-p2.${id}`).textContent.length > 0, 'p2.' + id + ' in the binding table');
        assert.ok(env.el(`bind-pad-p2.${id}`).textContent.length > 0);
    }
    env.click('bind-key-p2.a');
    env.key('KeyN');
    assert.strictEqual(env.el('bind-key-p2.a').textContent, 'N');
    assert.strictEqual(env.el('bind-hint').textContent, 'SPIELER 2 A = N.');
    assert.strictEqual(env.el('key-p2-ba').textContent, 'G / N', 'sidebar legend shows the new key');
    assert.deepStrictEqual(JSON.parse(env.localStorage.getItem('nes_bindings')).keys['p2.a'], ['KeyN']);
    env.click('dlg-settings-close');

    env.key('KeyN');
    env.tick(env.now + 17);
    assert.strictEqual(env.get('nes').controller2.buttons, 1);
    assert.strictEqual(env.get('nes').controller1.buttons, 0);
    env.keyUp('KeyN');
    env.key('KeyH');                                           // the old key does nothing now
    env.tick(env.now + 17);
    assert.strictEqual(env.get('nes').controller2.buttons, 0);

    // the binding survives a reload of the page
    const env2 = createEnv({ nes_bindings: env.localStorage.getItem('nes_bindings') });
    env2.tick(0);
    env2.load(makeRom(90, false));
    env2.key('KeyN');
    env2.tick(17);
    assert.strictEqual(env2.get('nes').controller2.buttons, 1);
});

test('player 2: the second gamepad drives controller 2 with its own bindings; one pad leaves player 2 to the keyboard', () => {
    const env = createEnv();
    env.tick(0);
    env.load(makeRom(91, false));
    env.setPads([makePad([0, 15])]);                           // only one pad: player 1
    env.tick(17);
    assert.strictEqual(env.get('nes').controller1.buttons, (1 << 0) | (1 << 7));
    assert.strictEqual(env.get('nes').controller2.buttons, 0);
    env.key('KeyH');                                           // keyboard for player 2 still works
    env.tick(34);
    assert.strictEqual(env.get('nes').controller2.buttons, 1);
    env.keyUp('KeyH');

    // bind pad button Y (3) of the second pad to player 2 A
    env.setPads([makePad(), makePad()]);
    env.click('btn-settings');
    env.click('bind-pad-p2.a');
    env.tick(51);
    env.setPads([makePad(), makePad([3])]);                    // Y on pad 2
    env.tick(68);
    assert.strictEqual(env.el('bind-pad-p2.a').textContent, 'Y');
    assert.match(env.el('bind-hint').textContent, /^SPIELER 2 A = Gamepad Y\./);
    env.click('dlg-settings-close');
    env.setPads([makePad([3]), makePad([3])]);
    env.tick(85);
    assert.strictEqual(env.get('nes').controller1.buttons, 0, 'Y on pad 1 is not player 1 A');
    assert.strictEqual(env.get('nes').controller2.buttons, 1, 'Y on pad 2 is player 2 A');
    env.setPads([makePad([0]), makePad([0])]);                 // A (the old binding) no longer drives player 2
    env.tick(102);
    assert.strictEqual(env.get('nes').controller1.buttons, 1);
    assert.strictEqual(env.get('nes').controller2.buttons, 0);
    // a stick: the second pad's stick is player 2's d-pad, the first pad's is player 1's
    env.setPads([makePad([], [0.9, 0]), makePad([], [0, -0.9])]);
    env.tick(119);
    assert.strictEqual(env.get('nes').controller1.buttons, 1 << 7, 'pad 1 stick right');
    assert.strictEqual(env.get('nes').controller2.buttons, 1 << 4, 'pad 2 stick up');
    // an empty first slot (null) does not leave a hole: the only connected pad plays player 1
    env.setPads([null, makePad([0])]);
    env.tick(136);
    assert.strictEqual(env.get('nes').controller1.buttons, 1);
    assert.strictEqual(env.get('nes').controller2.buttons, 0);
});

test('player 2: all default keys are different from each other (players and hotkeys)', () => {
    const env = createEnv();
    const keys = JSON.parse(env.get('JSON.stringify(DEFAULT_KEY_BINDINGS)'));
    const seen = new Map();
    for (const [id, list] of Object.entries(keys)) {
        for (const code of list) {
            assert.ok(!seen.has(code), `${code} used by ${id} and ${seen.get(code)}`);
            seen.set(code, id);
        }
    }
    for (const id of ['p2.up', 'p2.down', 'p2.left', 'p2.right', 'p2.b', 'p2.a', 'p2.select', 'p2.start']) assert.strictEqual(keys[id].length, 1);
});

test('every id the front end looks up with $(...) exists in index.html; the new scripts load before main.js', () => {
    const ids = new Set();
    for (const f of ['main', 'dialogs', 'cheats', 'recorder', 'debugger', 'netplay']) {
        for (const m of readJs(f).matchAll(/\$\('([a-zA-Z0-9_-]+)'\)/g)) ids.add(m[1]);
    }
    for (const m of readJs('debugger').matchAll(/debugCanvas\('([a-z0-9-]+)',/g)) ids.add(m[1]);
    ids.add('dbg-pt0');
    ids.add('dbg-pt1');
    const missing = Array.from(ids).filter((id) => !new RegExp(`id="${id}"`).test(INDEX_HTML));
    assert.deepStrictEqual(missing, []);
    const order = Array.from(INDEX_HTML.matchAll(/<script src="js\/([a-z0-9]+)\.js">/g)).map((m) => m[1]);
    const at = (n) => order.indexOf(n);
    for (const n of ['cheats', 'recorder', 'debugger', 'netplay']) assert.ok(at(n) > at('nes') && at(n) < at('main'), n);
});

// ----------------------------------------------------------------------------
// Netplay (js/netplay.js): two pages joined by a fake WebRTC (RTCPeerConnection + data channel)
// with configurable latency; the players' codes are copied from one page into the other.
// ----------------------------------------------------------------------------

// Fake WebRTC shared by two environments: the offer names its peer connection, setting the answer
// connects the two data channels. Messages arrive in order after world.latency() ms of the shared
// clock (world.deliver(t)).
let rtcAnswers = 0;      // answers applied by any fake peer connection (the connect click decodes its code asynchronously)
function makeRtcWorld() {
    const world = { pcs: [], queue: [], seq: 0, now: 0, latency: () => 0 };
    class FakeChannel {
        constructor(pc, label, opts) {
            this.pc = pc; this.label = label; this.opts = opts; this.readyState = 'connecting';
            this.peer = null; this.lastAt = 0; this.sent = [];
            this.onopen = null; this.onmessage = null; this.onclose = null;
        }
        send(data) {
            if (this.readyState !== 'open') throw new Error('InvalidStateError');
            this.sent.push(data);
            world.push(this, { data });
        }
        close() {
            if (this.readyState === 'closed') return;
            this.readyState = 'closed';
            if (this.peer) world.push(this, { close: true });
        }
    }
    world.push = (from, item) => {
        const at = Math.max(from.lastAt, world.now + world.latency());
        from.lastAt = at;
        world.queue.push(Object.assign({ at, seq: world.seq++, to: from.peer }, item));
    };
    world.deliver = (t) => {
        world.now = t;
        world.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
        while (world.queue.length && world.queue[0].at <= t) {
            const m = world.queue.shift();
            const to = m.to;
            if (m.close) {
                if (to.readyState !== 'closed') { to.readyState = 'closed'; if (to.onclose) to.onclose({}); }
            } else if (to.readyState === 'open' && to.onmessage) {
                to.onmessage({ data: m.data });
            }
        }
    };
    // the network goes away: both channels close without a goodbye
    world.drop = () => {
        world.queue.length = 0;
        for (const pc of world.pcs) {
            const ch = pc.channel;
            if (ch && ch.readyState === 'open') { ch.readyState = 'closed'; if (ch.onclose) ch.onclose({}); }
        }
    };
    class FakePC {
        constructor(config) {
            this.config = config; this.id = world.pcs.length + 1; world.pcs.push(this);
            this.listeners = {}; this.iceGatheringState = 'new'; this.connectionState = 'new';
            this.localDescription = null; this.remoteDescription = null; this.channel = null; this.closed = false;
        }
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
        fire(type, ev) { for (const fn of this.listeners[type] || []) fn(ev); }
        createDataChannel(label, opts) { this.channel = new FakeChannel(this, label, opts); return this.channel; }
        sdp(kind) {
            return `v=0\r\no=- ${1000 + this.id} 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=fake-peer:${this.id}\r\na=fake-kind:${kind}\r\n` +
                'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\nc=IN IP4 0.0.0.0\r\na=sctp-port:5000\r\n';
        }
        async createOffer() { return { type: 'offer', sdp: this.sdp('offer') }; }
        async createAnswer() {
            if (!this.remoteDescription) throw new Error('no remote description');
            return { type: 'answer', sdp: this.sdp('answer') };
        }
        async setLocalDescription(d) {
            this.localDescription = { type: d.type, sdp: d.sdp };
            this.iceGatheringState = 'gathering';
            setImmediate(() => {          // candidates arrive later; the code must wait for them
                this.localDescription = { type: d.type, sdp: d.sdp + `a=candidate:1 1 udp 2122260223 192.0.2.${this.id} 5000 typ host\r\n` };
                this.fire('icecandidate', { candidate: { candidate: 'candidate:1' } });
                this.iceGatheringState = 'complete';
                this.fire('icegatheringstatechange', {});
                this.fire('icecandidate', { candidate: null });
            });
        }
        async setRemoteDescription(d) {
            const m = /a=fake-peer:(\d+)/.exec(d.sdp);
            if (!m || !/a=candidate:/.test(d.sdp)) throw new Error('bad remote description');
            this.remoteDescription = d;
            if (d.type === 'answer') { world.connect(this, world.pcs[Number(m[1]) - 1]); rtcAnswers++; }
        }
        close() {
            this.closed = true;
            this.connectionState = 'closed';
            if (this.channel) this.channel.close();
        }
    }
    world.connect = (host, guest) => {
        setImmediate(() => {
            const hc = host.channel;
            const gc = new FakeChannel(guest, hc.label, hc.opts);
            guest.channel = gc;
            hc.peer = gc;
            gc.peer = hc;
            guest.fire('datachannel', { channel: gc });
            hc.readyState = gc.readyState = 'open';
            host.connectionState = guest.connectionState = 'connected';
            if (hc.onopen) hc.onopen({});
            if (gc.onopen) gc.onopen({});
        });
    };
    world.FakePC = FakePC;
    return world;
}

// FakeNES whose RAM depends on both controllers and whose state round-trips; logs the inputs of every frame
class NetFakeNES extends FakeNES {
    constructor() {
        super();
        this.inputLog = new Map();      // frames -> [controller 1, controller 2]
        this.stateLoads = 0;
    }
    stepFrame() {
        const a = this.controller1.buttons, b = this.controller2.buttons;
        this.inputLog.set(this.frames, [a, b]);
        this.ram[this.frames & 0x3FF] = (a ^ (b << 1) ^ this.frames) & 0xFF;
        this.ram[0x7FF] = (this.ram[0x7FF] * 31 + a + 7 * b) & 0xFF;
        return super.stepFrame();
    }
    saveState() {
        return { netfake: 1, frames: this.frames, ram: Array.from(this.ram), steps: this.cpu.steps, pc: this.cpu.PC, region: this.region };
    }
    loadState(s) {
        super.loadState(s);
        if (!s || !s.netfake) return;
        this.ram.set(s.ram);
        this.cpu.steps = s.steps;
        this.cpu.PC = s.pc;
        this.frames = s.frames;
        this.applyRegion(s.region);
        this.inputLog = new Map();
        this.stateLoads++;
    }
    reset() {
        super.reset();
        this.cpu.steps = 0;
        this.cpu.PC = 0x8000;
    }
}

// Two pages with a game each; host and guest tick at different refresh rates on a shared clock
function netplayPages(opts = {}) {
    const world = makeRtcWorld();
    world.latency = opts.latency || (() => 20);
    const copied = [];
    const setup = (sandbox) => {
        sandbox.RTCPeerConnection = world.FakePC;
        sandbox.NES = NetFakeNES;
        sandbox.navigator.clipboard = { writeText: (text) => { copied.push(text); return Promise.resolve(); } };
        if (opts.compression) {
            sandbox.CompressionStream = CompressionStream;
            sandbox.DecompressionStream = DecompressionStream;
        }
    };
    const host = createEnv(opts.preset || {}, { setup });
    const guest = createEnv(opts.preset || {}, { setup });
    let t = 0;
    const pages = {
        world, host, guest, copied,
        stalled: { host: false, guest: false },
        get t() { return t; },
        run(ms) {
            const end = t + ms;
            while (t < end) {
                t += 2;
                if (t % 4 === 0 && !pages.stalled.host) host.tick(t);
                if (t % 6 === 0 && !pages.stalled.guest) guest.tick(t);
                world.deliver(t);
            }
        }
    };
    host.tick(0);
    guest.tick(0);
    host.load(opts.hostRom || makeRom(60, false), opts.name || 'duo.nes');
    guest.load(opts.guestRom || makeRom(60, false), opts.name || 'duo.nes');
    pages.run(300);
    return pages;
}

// Waits (real time) until cond() holds: codes are made asynchronously (ICE gathering, CompressionStream)
async function waitUntil(cond, what) {
    for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 2));
    assert.ok(cond(), 'timed out waiting for ' + what);
    await settle();
}

// Host offers, guest joins with the host's code, host connects with the guest's answer
async function netplayConnect(p, opts = {}) {
    const { host, guest } = p;
    host.click('btn-netplay');
    if (opts.delay) host.change('np-delay', { value: String(opts.delay) });
    host.click('btn-np-host');
    await waitUntil(() => host.el('np-offer').value, 'the offer code');
    const offer = host.el('np-offer').value;
    guest.click('btn-netplay');
    guest.el('np-offer-in').value = offer;
    guest.click('btn-np-join');
    await waitUntil(() => guest.el('np-answer').value, 'the answer code');
    const answer = guest.el('np-answer').value;
    host.el('np-answer-in').value = answer;
    { var answersBefore = rtcAnswers; } host.click('btn-np-connect');
    await waitUntil(() => rtcAnswers > answersBefore, 'the answer to be applied');
    await settle(20);
    p.run(opts.ms || 400);
    return { offer, answer };
}

// Synchronised pause from the host; returns when both stand still
function pauseBoth(p) {
    p.host.key('KeyP');
    p.run(300);
    assert.strictEqual(p.host.get('nes.paused'), true, 'host paused');
    assert.strictEqual(p.guest.get('nes.paused'), true, 'guest paused');
}

function sameInputs(p) {
    const a = p.host.get('nes'), b = p.guest.get('nes');
    assert.strictEqual(a.frames, b.frames, 'both stand at the same frame');
    assert.ok(a.inputLog.size > 30, 'frames were logged: ' + a.inputLog.size);
    assert.deepStrictEqual(Array.from(a.inputLog.entries()), Array.from(b.inputLog.entries()), 'same inputs per frame');
    assert.deepStrictEqual(Array.from(a.ram), Array.from(b.ram), 'same RAM');
}

test('netplay: feature detection disables the NETPLAY buttons with a hint where RTCPeerConnection is missing', () => {
    let env = createEnv();
    assert.strictEqual(env.el('btn-netplay').disabled, true);
    assert.strictEqual(env.el('btn-netplay-mobile').disabled, true);
    assert.strictEqual(env.el('btn-netplay').textContent, 'KEIN NETPLAY');
    assert.match(env.el('btn-netplay').title, /RTCPeerConnection/);
    env.load(makeRom(61, false));
    assert.strictEqual(env.el('btn-netplay').disabled, true, 'a ROM load does not enable it');
    env.get('netplayHost()');
    assert.strictEqual(env.get('netplay'), null);
    assert.match(env.el('np-status').textContent, /WebRTC/);

    const world = makeRtcWorld();
    env = createEnv({}, { setup: (sb) => { sb.RTCPeerConnection = world.FakePC; } });
    assert.strictEqual(env.el('btn-netplay').disabled, false);
    env.click('btn-netplay');
    assert.strictEqual(env.el('dlg-netplay').open, true);
    assert.strictEqual(env.el('btn-np-host').disabled, true, 'no game: nothing to offer');
    env.get('netplayHost()');
    assert.match(env.el('np-status').textContent, /Zuerst das Spiel laden/);
    assert.strictEqual(env.get('netplay'), null);
});

test('netplay: offer / answer codes round trip (deflate and plain); malformed, damaged and wrong-kind codes are refused', async () => {
    const env = createEnv({}, { setup: (sb) => { sb.CompressionStream = CompressionStream; sb.DecompressionStream = DecompressionStream; } });
    const sdp = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n' + 'a=candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host\r\n'.repeat(4);
    env.context.__sdp = sdp;
    const z = await env.get('encodeNetplayCode("offer", __sdp)');
    assert.match(z, /^NES1\.O\.Z\.[A-Za-z0-9_-]+\.[0-9a-f]{8}$/);
    assert.ok(z.length < sdp.length, `compressed: ${z.length} < ${sdp.length}`);
    assert.strictEqual(await env.get('decodeNetplayCode("' + z + '", "offer")'), sdp);
    env.context.__wrapped = '  ' + z.replace(/(.{30})/g, '$1\r\n') + '\n';
    assert.strictEqual(await env.get('decodeNetplayCode(__wrapped, "offer")'), sdp, 'line breaks of a chat client are ignored');
    const r = await env.get('encodeNetplayCode("answer", __sdp, {compression: null})');
    assert.match(r, /^NES1\.A\.R\./);
    assert.strictEqual(await env.get('decodeNetplayCode("' + r + '", "answer")'), sdp);
    const refused = async (code, kind) => {
        env.context.__code = code;
        try {
            await env.get(`decodeNetplayCode(__code, "${kind}")`);
        } catch (err) {
            return err.message;
        }
        throw new Error('accepted: ' + code);
    };
    assert.match(await refused(z.slice(0, z.length - 12), 'offer'), /unvollständig/);
    assert.match(await refused(z.slice(0, 20) + z.slice(32), 'offer'), /beschädigt oder unvollständig/);
    const i = z.indexOf('.Z.') + 5;
    assert.match(await refused(z.slice(0, i) + (z[i] === 'Q' ? 'R' : 'Q') + z.slice(i + 1), 'offer'), /Prüfsumme/);
    assert.match(await refused('Hallo, hier ist mein Code', 'offer'), /kein Netplay-Code/);
    assert.match(await refused(z, 'answer'), /Code eines Hosts/);
    assert.match(await refused(r, 'offer'), /Antwort-Code/);
    assert.match(await refused('', 'offer'), /Kein Code/);
    const noInflate = createEnv();
    noInflate.context.__code = z;
    await assert.rejects(noInflate.get('decodeNetplayCode(__code, "offer")'), /DecompressionStream/);

    // in the dialog: a bad code gives the message and starts nothing
    const p = netplayPages();
    p.guest.click('btn-netplay');
    p.guest.el('np-offer-in').value = 'NES1.O.R.abc';
    p.guest.click('btn-np-join');
    await settle(10);
    assert.match(p.guest.el('np-status').textContent, /kein Netplay-Code/);
    assert.strictEqual(p.guest.el('np-status').classList.contains('error'), true);
    assert.strictEqual(p.guest.get('netplay'), null);
    p.host.click('btn-netplay');
    p.host.click('btn-np-host');
    await settle(20);
    p.host.el('np-answer-in').value = p.host.el('np-offer').value;        // own code pasted by mistake
    p.host.click('btn-np-connect');
    await settle(10);
    assert.match(p.host.el('np-status').textContent, /Code eines Hosts/);
    assert.strictEqual(p.host.get('netplay.phase'), 'connecting');
});

test('netplay: two pages connect with the codes; the guest gets the host state; both emulate the same inputs per frame', async () => {
    const p = netplayPages({ compression: true, latency: () => 25 });
    const { host, guest } = p;
    assert.ok(host.get('nes.frames') > 10 && guest.get('nes.frames') > 10, 'both played alone first');
    host.click('btn-netplay');
    host.change('np-delay', { value: '3' });
    host.click('btn-np-host');
    await waitUntil(() => host.el('np-offer').value, 'the offer code');
    const offer = host.el('np-offer').value;
    assert.match(offer, /^NES1\.O\.Z\./, 'compressed offer code');
    assert.match(host.el('np-status').textContent, /Code dem Mitspieler schicken/);
    host.click('btn-np-copy-offer');
    await settle(2);
    assert.deepStrictEqual(p.copied, [offer], 'copied to the clipboard');
    assert.match(host.el('np-status').textContent, /kopiert/);
    assert.strictEqual(host.get('netplayActive()'), false, 'not active before the answer');

    guest.click('btn-netplay');
    guest.el('np-offer-in').value = offer;
    guest.click('btn-np-join');
    await waitUntil(() => guest.el('np-answer').value, 'the answer code');
    const answer = guest.el('np-answer').value;
    assert.match(answer, /^NES1\.A\.Z\./);
    guest.click('btn-np-copy-answer');
    await settle(2);
    assert.deepStrictEqual(p.copied, [offer, answer]);
    host.el('np-answer-in').value = answer;
    { var answersBefore = rtcAnswers; } host.click('btn-np-connect');
    await waitUntil(() => rtcAnswers > answersBefore, 'the answer to be applied');
    await settle(20);
    p.run(400);

    assert.strictEqual(host.get('netplayActive()'), true, 'host in a session');
    assert.strictEqual(guest.get('netplayActive()'), true, 'guest in a session');
    assert.strictEqual(host.get('netplay.role'), 'host');
    assert.strictEqual(guest.get('netplay.delay'), 3, 'the host\'s input delay');
    assert.strictEqual(guest.get('nes.stateLoads'), 1, 'the guest loaded the host state');
    assert.strictEqual(host.get('nes.stateLoads'), 1, 'the host started from the same (sent) state');
    assert.strictEqual(host.el('dlg-netplay').open, false, 'dialog closed on the host');
    assert.strictEqual(guest.el('dlg-netplay').open, false, 'dialog closed on the guest');
    assert.match(host.status().textContent, /Netplay läuft: du bist SPIELER 1/);
    assert.match(guest.status().textContent, /Netplay läuft: du bist SPIELER 2/);
    assert.strictEqual(host.el('btn-netplay').classList.contains('active'), true);
    const sent = JSON.parse(p.world.pcs[0].channel.sent.find((m) => m.includes('"state"')));
    assert.strictEqual(sent.s.state.netfake, 1, 'the state went over the channel');
    assert.ok(!JSON.stringify(sent).includes('"prg'), 'no ROM data in the state message');

    // both press their player-1 keys; the guest's become controller 2
    host.key('KeyX');
    guest.key('ArrowLeft');
    p.run(1000);
    host.keyUp('KeyX');
    host.key('ArrowDown');
    guest.keyUp('ArrowLeft');
    guest.key('KeyZ');
    p.run(1000);
    pauseBoth(p);
    sameInputs(p);
    const log = Array.from(host.get('nes').inputLog.values());
    assert.ok(log.some(([a, b]) => a === 1 && b === 1 << 6), 'host A + guest LEFT in one frame');
    assert.ok(log.some(([a, b]) => a === 1 << 5 && b === 1 << 1), 'host DOWN + guest B in one frame');
    assert.ok(log.every(([a, b]) => (a & ~0xFF) === 0 && (b & ~0xFF) === 0), 'only button bits reach the controllers');
    assert.ok(host.get('nes.frames') - host.get('netplay.frame') >= 0);
    assert.strictEqual(host.get('netplay.desyncFrame'), -1, 'no desync');
    assert.strictEqual(guest.get('netplay.desyncFrame'), -1, 'no desync');
    assert.ok(host.get('netplay.frame') >= 120, 'at least two hash checks: ' + host.get('netplay.frame'));
    // resume from the guest resumes both
    guest.key('KeyP');
    p.run(300);
    assert.strictEqual(host.get('nes.paused'), false, 'host resumed');
    assert.strictEqual(guest.get('nes.paused'), false, 'guest resumed');
    pauseBoth(p);
    sameInputs(p);
});

test('netplay: a late peer makes the other wait (WARTE AUF MITSPIELER) instead of running ahead', async () => {
    const p = netplayPages({ latency: () => 15 });
    await netplayConnect(p, { delay: 2 });
    const { host, guest } = p;
    assert.strictEqual(host.get('netplayActive()') && guest.get('netplayActive()'), true);
    p.run(300);
    p.stalled.guest = true;                                 // the guest's page stops (slow machine, frozen tab)
    const guestFrame = guest.get('netplay.frame');
    const hostFrame = host.get('netplay.frame');
    p.run(1000);
    const ahead = host.get('netplay.frame') - guestFrame;
    assert.ok(ahead <= 3, `host ran ${ahead} frames ahead of the stalled guest (delay 2)`);
    assert.ok(host.get('netplay.frame') - hostFrame <= 3, 'the host stopped');
    assert.strictEqual(host.el('osd').textContent, 'WARTE AUF MITSPIELER');
    assert.strictEqual(host.el('osd').classList.contains('hidden'), false);
    assert.strictEqual(host.get('nes.paused'), false, 'waiting is not pausing');
    p.stalled.guest = false;
    p.run(1000);
    assert.ok(host.get('netplay.frame') > hostFrame + 30, 'the host runs again');
    assert.notStrictEqual(host.el('osd').textContent, 'WARTE AUF MITSPIELER');
    // the host's page alone running faster cannot pull ahead either
    for (let i = 0; i < 30; i++) {
        p.run(50);
        const d = host.get('netplay.frame') - guest.get('netplay.frame');
        assert.ok(Math.abs(d) <= 3, 'lead ' + d);
    }
    pauseBoth(p);
    sameInputs(p);
});

test('netplay: different ROMs are refused on both sides; nothing is loaded', async () => {
    const p = netplayPages({ guestRom: makeRom(62, false) });
    await netplayConnect(p);
    for (const env of [p.host, p.guest]) {
        assert.strictEqual(env.get('netplay'), null);
        assert.match(env.el('np-status').textContent, /Verschiedene Spiele/);
        assert.match(env.status().textContent, /dieselbe ROM/);
        assert.strictEqual(env.status().classList.contains('error'), true);
        assert.strictEqual(env.get('nes.stateLoads'), 0, 'no state loaded');
        assert.strictEqual(env.el('btn-rewind').disabled, false, 'nothing locked');
    }
    assert.match(p.guest.el('np-status').textContent, /beim Mitspieler: duo\.nes/);
    const frames = p.guest.get('nes.frames');
    p.guest.el('dlg-netplay').close();
    p.run(200);
    assert.ok(p.guest.get('nes.frames') > frames, 'the game runs on alone');
});

test('netplay: altered RAM on one side is detected as desync; NEU SYNCHRONISIEREN repairs it', async () => {
    const p = netplayPages({ latency: () => 10 });
    await netplayConnect(p);
    const { host, guest } = p;
    p.run(300);
    guest.get('nes').ram[0x7FF] ^= 0x55;                    // mixed into every later frame
    p.run(1500);
    for (const env of [host, guest]) {
        assert.ok(env.get('netplay.desyncFrame') >= 0, 'desync detected');
        assert.match(env.status().textContent, /Desync/);
        assert.match(env.status().textContent, /NEU SYNCHRONISIEREN/);
        assert.strictEqual(env.el('btn-netplay').classList.contains('warn'), true);
        assert.strictEqual(env.get('netplayActive()'), true, 'the session goes on');
    }
    assert.strictEqual(host.get('netplay.desyncFrame') % 60, 59, 'found at a hash frame');
    guest.click('btn-netplay');
    assert.strictEqual(guest.el('btn-np-resync').disabled, false);
    guest.click('btn-np-resync');                            // the guest asks, the host resends
    assert.match(guest.el('np-status').textContent, /angefordert/);
    guest.el('dlg-netplay').close();
    p.run(300);
    assert.strictEqual(host.get('netplay.epoch'), 2);
    assert.strictEqual(guest.get('nes.stateLoads'), 2, 'the guest loaded the state again');
    for (const env of [host, guest]) {
        assert.strictEqual(env.get('netplay.desyncFrame'), -1);
        assert.strictEqual(env.el('btn-netplay').classList.contains('warn'), false);
        assert.match(env.status().textContent, /neu synchronisiert/);
    }
    p.run(1500);
    assert.strictEqual(host.get('netplay.desyncFrame'), -1, 'no new desync');
    pauseBoth(p);
    sameInputs(p);
});

test('netplay: TRENNEN and a lost connection return to single player with the game running', async () => {
    let p = netplayPages();
    await netplayConnect(p);
    assert.strictEqual(p.guest.get('netplayActive()'), true);
    p.run(300);
    p.host.click('btn-netplay');
    p.host.click('btn-np-end');
    p.host.el('dlg-netplay').close();
    p.run(200);
    assert.strictEqual(p.host.get('netplay'), null);
    assert.strictEqual(p.guest.get('netplay'), null);
    assert.match(p.guest.status().textContent, /Mitspieler hat die Sitzung beendet/);
    assert.match(p.guest.status().textContent, /Batteriespeicher/);
    assert.match(p.host.status().textContent, /Netplay beendet/);
    for (const env of [p.host, p.guest]) {
        assert.strictEqual(env.el('btn-rewind').disabled, false, 'rewind available again');
        assert.strictEqual(env.el('btn-netplay').classList.contains('active'), false);
        const frames = env.get('nes.frames');
        p.run(200);
        assert.ok(env.get('nes.frames') > frames + 5, 'running alone');
        assert.strictEqual(env.get('nes.paused'), false);
    }

    p = netplayPages();
    await netplayConnect(p);
    p.host.key('KeyP');                                      // paused together, then the line drops
    p.run(300);
    assert.strictEqual(p.guest.get('nes.paused'), true);
    p.world.drop();
    for (const env of [p.host, p.guest]) {
        assert.strictEqual(env.get('netplay'), null);
        assert.match(env.status().textContent, /Verbindung zum Mitspieler getrennt/);
        assert.strictEqual(env.get('nes.paused'), false, 'a synchronised pause ends with the session');
        assert.strictEqual(env.el('osd').textContent !== 'WARTE AUF MITSPIELER', true);
    }
    const frames = p.guest.get('nes.frames');
    p.run(300);
    assert.ok(p.guest.get('nes.frames') > frames + 5, 'the guest plays on alone');

    // a silent peer times out
    p = netplayPages();
    await netplayConnect(p);
    p.stalled.guest = true;
    p.world.latency = () => 1e9;                             // nothing arrives any more
    p.run(46000);
    assert.strictEqual(p.host.get('netplay'), null);
    assert.match(p.host.status().textContent, /Zeitüberschreitung/);
});

test('netplay: rewind, fast-forward, loading states, cheats, region, debugger and accuracy options are blocked; pause / reset / disk are shared', async () => {
    const p = netplayPages();
    const { host, guest } = p;
    await host.get('saveState(1)');
    await settle();
    assert.strictEqual(host.el('slot-load-1').disabled, false, 'slot 1 can be loaded alone');
    host.get('cheats.add("0020:55", "")');
    host.get('dbg.addBreakpoint(0x9000)');
    await netplayConnect(p);
    assert.strictEqual(host.get('netplayActive()'), true);

    for (const id of ['btn-rewind', 'btn-rewind-mobile', 'btn-ff', 'btn-ff-mobile', 'btn-load', 'btn-load-mobile', 'btn-region',
        'btn-cheats', 'btn-debug', 'btn-state-import', 'slot-load-1']) {
        assert.strictEqual(host.el(id).disabled, true, id + ' disabled');
    }
    for (const id of ['btn-pause', 'btn-reset', 'btn-save', 'btn-screenshot', 'btn-mute']) assert.strictEqual(host.el(id).disabled, false, id + ' stays');
    assert.strictEqual(host.get('cheats.list.length'), 0, 'cheats set aside');
    assert.strictEqual(host.get('cheats.activeCount'), 0);
    assert.strictEqual(host.get('dbg.breakpoints.size'), 0, 'breakpoints set aside');
    assert.ok(host.localStorage.getItem('nes_cheats_' + fnv1a32(makeRom(60, false))), 'the stored cheat list is kept');

    // rewind (held key) and fast-forward (hold and toggle)
    host.key('Backspace');
    host.key('Tab');
    p.run(300);
    assert.strictEqual(host.get('rewinding'), false);
    assert.strictEqual(host.get('ffActive'), false);
    host.keyUp('Backspace');
    host.keyUp('Tab');
    host.key('KeyV');
    assert.match(host.status().textContent, /Schnellvorlauf ist während einer Netplay-Sitzung gesperrt/);
    assert.strictEqual(host.get('ffToggled'), false);
    // loading a state (F4, file import)
    const loads = host.get('nes.loadedFrames.length');
    host.key('F4');
    await settle();
    assert.match(host.status().textContent, /Spielstand laden ist während/);
    assert.strictEqual(host.get('nes.loadedFrames.length'), loads, 'no state loaded');
    // region, debugger, accuracy options
    host.get('cycleRegion()');
    assert.match(host.status().textContent, /Regionswechsel/);
    assert.deepStrictEqual(Array.from(host.get('nes.setRegionCalls')), []);
    host.key('F6');
    assert.strictEqual(host.el('dlg-debug').open, false);
    assert.match(host.status().textContent, /Debugger/);
    host.get('setCpuPpuAlignment(2)');
    assert.strictEqual(host.get('nes.alignment'), 0, 'alignment waits for the end of the session');

    // reset: both at the same frame
    guest.key('KeyR');
    p.run(300);
    assert.strictEqual(host.get('nes.resets'), 1, 'host reset');
    assert.strictEqual(guest.get('nes.resets'), 1, 'guest reset');
    // pause from the guest pauses both at the same frame
    guest.key('KeyP');
    p.run(300);
    assert.strictEqual(host.get('nes.paused'), true);
    assert.strictEqual(host.get('nes.frames'), guest.get('nes.frames'), 'paused at the same frame');
    host.key('KeyP');
    p.run(300);
    assert.strictEqual(guest.get('nes.paused'), false);
    pauseBoth(p);
    sameInputs(p);
    assert.strictEqual(host.get('netplay.desyncFrame'), -1);

    // a new ROM ends the session and brings everything back
    host.load(makeRom(60, false), 'duo.nes');
    p.run(200);
    assert.strictEqual(host.get('netplay'), null);
    assert.strictEqual(guest.get('netplay'), null, 'the guest is told');
    assert.match(host.status().textContent, /Running: duo\.nes/);
    assert.match(guest.status().textContent, /Mitspieler hat die Sitzung beendet/);
    assert.strictEqual(host.get('cheats.list.length'), 1, 'cheats are back');
    assert.strictEqual(host.get('dbg.breakpoints.size'), 0, 'a new ROM clears breakpoints as always');
    assert.strictEqual(host.get('nes.alignment'), 2, 'the alignment chosen meanwhile is applied');
    assert.strictEqual(guest.get('dbg.breakpoints.size'), 0);
    for (const id of ['btn-rewind', 'btn-ff', 'btn-load', 'btn-region', 'btn-cheats', 'btn-debug']) {
        assert.strictEqual(host.el(id).disabled, false, id + ' enabled again');
        assert.strictEqual(guest.el(id).disabled, false, id + ' enabled again (guest)');
    }
});

test('netplay: guest battery RAM is not stored while it holds the host state; breakpoints come back after TRENNEN', async () => {
    const p = netplayPages({ hostRom: makeRom(63, true), guestRom: makeRom(63, true) });
    const { host, guest } = p;
    const key = 'nes_sram_' + fnv1a32(makeRom(63, true));
    guest.get('dbg.addBreakpoint(0x9000)');
    guest.get('nes').mapper.prgRam[1] = 0x11;
    p.run(2100);                                             // stored alone
    assert.strictEqual(Buffer.from(guest.localStorage.getItem(key), 'base64')[1], 0x11);
    await netplayConnect(p);
    assert.strictEqual(guest.get('netplayBatteryBlocked'), true);
    assert.strictEqual(host.get('netplayBatteryBlocked'), false);
    guest.get('nes').mapper.prgRam[1] = 0x22;
    p.run(2500);
    assert.strictEqual(Buffer.from(guest.localStorage.getItem(key), 'base64')[1], 0x11, 'guest kept its own save');
    guest.click('btn-netplay');
    guest.click('btn-np-end');
    guest.el('dlg-netplay').close();
    p.run(2500);
    assert.strictEqual(Buffer.from(guest.localStorage.getItem(key), 'base64')[1], 0x11, 'still not stored after the session');
    assert.strictEqual(guest.get('dbg.breakpoints.size'), 1, 'breakpoint restored');
    assert.match(host.status().textContent, /Mitspieler hat die Sitzung beendet/);
    guest.load(makeRom(63, true), 'duo.nes');               // the next game load stores again
    assert.strictEqual(guest.get('netplayBatteryBlocked'), false);
});

test('netplay: the FDS disk button changes the disk on both sides at the same frame; an open debugger closes at the start', async () => {
    const bios = Buffer.from(makeBios()).toString('base64');
    const p = netplayPages({ preset: { nes_fds_bios: bios }, hostRom: makeFds(5, 2), guestRom: makeFds(5, 2), name: 'disk.fds' });
    const { host, guest } = p;
    assert.strictEqual(guest.get('isFdsGame()'), true);
    // the guest looks into the debugger while the host connects
    host.click('btn-netplay');
    host.click('btn-np-host');
    await waitUntil(() => host.el('np-offer').value, 'the offer code');
    guest.click('btn-netplay');
    guest.el('np-offer-in').value = host.el('np-offer').value;
    guest.click('btn-np-join');
    await waitUntil(() => guest.el('np-answer').value, 'the answer code');
    guest.el('dlg-netplay').close();
    guest.key('F6');
    assert.strictEqual(guest.el('dlg-debug').open, true);
    host.el('np-answer-in').value = guest.el('np-answer').value;
    { var answersBefore = rtcAnswers; } host.click('btn-np-connect');
    await waitUntil(() => rtcAnswers > answersBefore, 'the answer to be applied');
    await settle(20);
    p.run(400);
    assert.strictEqual(guest.get('netplayActive()'), true);
    assert.strictEqual(guest.el('dlg-debug').open, false, 'debugger closed (its steps would leave the lockstep)');
    p.run(200);
    guest.click('btn-disk');                                // 1A -> 1B, requested by the guest
    p.run(300);
    host.click('btn-disk');                                 // 1B -> eject, requested by the host
    p.run(300);
    for (const env of [host, guest]) {
        assert.deepStrictEqual(Array.from(env.get('nes.fds.inserts')), [1], 'side 1B inserted');
        assert.strictEqual(env.get('nes.fds.ejects'), 1, 'ejected once');
        assert.strictEqual(env.el('btn-disk').textContent, 'DISK: LEER');
    }
    pauseBoth(p);
    sameInputs(p);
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
