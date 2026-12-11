#!/usr/bin/env node
// ============================================================================
// UI self-test for js/main.js (no browser needed).
// Runs main.js in a vm context with a stubbed DOM, localStorage, rAF clock and a
// fake NES, then checks frame pacing (incl. PAL), battery saves, per-ROM save
// states, keyboard handling for both players, gamepads, region choice,
// visibility pausing and error messages.
// Usage: node tools/ui-selftest.js
// ============================================================================
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MAIN_JS = path.join(__dirname, '..', 'js', 'main.js');
const SRAM_SIZE = 8192;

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

// Minimal FDS image: fwNES header + `sides` x 65500 bytes
function makeFds(seed, sides) {
    const bytes = new Uint8Array(16 + sides * 65500);
    bytes.set([0x46, 0x44, 0x53, 0x1a, sides]);
    for (let i = 16; i < bytes.length; i += 97) bytes[i] = (i * 13 + seed) & 0xff;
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
    for (let i = 0; i < 16; i++) buttons.push({ pressed: pressedButtons.includes(i) });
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
        this.ppu = { frameBuffer: new Uint32Array(256 * 240) };
        this.apu = {
            audioContext: null,
            initAudio() { this.initCalls = (this.initCalls || 0) + 1; },
            setMuted(m) { this.muted = m; }
        };
        this.controller1 = { buttons: 0, setButtons(b) { this.buttons = b; } };
        this.controller2 = { buttons: 0, setButtons(b) { this.buttons = b; } };
        this.mapper = null;
        this.writeSram = null;
        this.firstPrgByte = undefined;
    }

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

    loadROM(buffer, opts) {
        this.loadCalls.push(opts);
        const h = new Uint8Array(buffer.slice(0, 16));
        if (h[0] === 0x46 && h[1] === 0x44 && h[2] === 0x53 && h[3] === 0x1a) {
            if (!this.bios) {
                const err = new Error('FDS image needs the FDS BIOS (8 KB): call setFdsBios() first');
                err.code = 'FDS_BIOS_MISSING';
                throw err;
            }
            this.fds = { sides: h[4], side: 0, writes: 0, changes: null, restored: undefined, inserts: [], ejects: 0 };
            this.mapper = { battery: false, prgRam: new Uint8Array(32768) };
            this.applyRegion('ntsc');
            return { prgSize: 0, chrSize: 0, mapper: 20, mirroring: 'FDS', region: this.region, fds: true, sides: h[4] };
        }
        this.fds = null;
        if (h[0] !== 0x4e || h[1] !== 0x45 || h[2] !== 0x53 || h[3] !== 0x1a) {
            throw new Error('Invalid NES file');
        }
        this.mapper = { battery: !!(h[6] & 0x02), prgRam: new Uint8Array(8192) };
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

    saveState() { return { frames: this.frames, ram: [1, 2, 3] }; }
    loadState(state) { this.loaded = state; }
}
FakeNES.instances = 0;

class FakeFileReader {
    readAsArrayBuffer(file) {
        this.result = file.buffer;
        this.onload();
    }
}

function createEnv(preset = {}) {
    let now = 0;
    const rafQueue = [];

    function makeEl(id) {
        const listeners = {};
        const classes = new Set();
        return {
            id,
            tagName: 'BUTTON',
            textContent: '',
            disabled: false,
            isContentEditable: false,
            value: '',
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
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
            dispatch(type, ev) { for (const fn of listeners[type] || []) fn(ev); },
            listeners,
            setPointerCapture() {},
            getContext() {
                return {
                    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
                    putImageData() { this.puts = (this.puts || 0) + 1; }
                };
            },
            parentElement: null
        };
    }

    const elements = {};
    const el = (id) => elements[id] || (elements[id] = makeEl(id));

    const document = makeEl('document');
    Object.assign(document, {
        hidden: false,
        fullscreenElement: null,
        body: makeEl('body'),
        getElementById: el,
        querySelector: () => el('wrapper')
    });
    el('screen').parentElement = el('wrapper');

    const window = makeEl('window');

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
        FileReader: FakeFileReader,
        NES: FakeNES,
        btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        console,
        Math, Object, Array, Uint8Array, Uint32Array, Uint8ClampedArray, Set, Map, Error, JSON
    };
    const context = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(MAIN_JS, 'utf8'), context, { filename: 'main.js' });

    // Behave like the browser: run init() on DOMContentLoaded
    window.dispatch('DOMContentLoaded', {});

    const env = {
        context,
        document,
        window,
        localStorage,
        get: (expr) => vm.runInContext(expr, context),
        get now() { return now; },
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
        key(code, extra = {}) {
            const ev = Object.assign({ code, repeat: false, preventDefault() {}, target: { tagName: 'BODY' } }, extra);
            document.dispatch('keydown', ev);
        },
        keyUp(code) {
            document.dispatch('keyup', { code, preventDefault() {}, target: { tagName: 'BODY' } });
        },
        click(id) {
            document.getElementById(id).dispatch('click', {});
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

const results = [];
function test(name, fn) {
    try {
        fn();
        results.push({ name, ok: true });
    } catch (err) {
        results.push({ name, ok: false, err });
    }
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

test('save states are stored per ROM and refused for another ROM', () => {
    const romA = makeRom(4, false);
    const romB = makeRom(5, false);
    const hashA = fnv1a32(romA);
    const hashB = fnv1a32(romB);
    const env = createEnv();
    env.tick(0);

    env.load(romA, 'a.nes');
    env.key('F2', { preventDefault() {} });
    assert.ok(env.localStorage.getItem('nes_state_' + hashA), 'state saved under per-ROM key');
    assert.strictEqual(env.status().textContent, 'State saved');

    env.load(romB, 'b.nes');
    env.key('F4');
    assert.strictEqual(env.status().textContent, 'No save state for this game');
    assert.strictEqual(env.status().classList.contains('error'), true);
    assert.strictEqual(env.get('nes').loaded, undefined);

    // A state of game A placed under game B's key must be refused
    env.localStorage.setItem('nes_state_' + hashB, env.localStorage.getItem('nes_state_' + hashA));
    env.key('F4');
    assert.strictEqual(env.status().textContent, 'Save state belongs to another game');
    assert.strictEqual(env.get('nes').loaded, undefined);
});

test('state of the same ROM loads again', () => {
    const rom = makeRom(6, false);
    const env = createEnv();
    env.tick(0);
    env.load(rom);
    env.key('F2');
    env.key('F4');
    assert.strictEqual(env.status().textContent, 'State loaded');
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
    assert.strictEqual(env.status().textContent, 'Disk-Daten nicht gespeichert: browser storage is full');
    assert.strictEqual(env.status().classList.contains('error'), true);
});

test('FDS: loading a save state updates the disk side and stores its disk data', () => {
    const fds = makeFds(7, 2);
    const env = createEnv();
    env.tick(0);
    env.load(makeBios(), 'bios.bin');
    env.load(fds, 'st.fds');
    env.key('F2');
    const nes = env.get('nes');
    nes.fds.side = 1;                               // the state's side and disk contents
    nes.fds.changes = { v: 1, sides: [{ side: 1, len: 81920, runs: [[9, 'AA==']] }] };
    env.key('F4');
    assert.strictEqual(env.document.getElementById('btn-disk').textContent, 'DISK: 1B');
    assert.deepStrictEqual(JSON.parse(env.localStorage.getItem('nes_fds_disk_' + fnv1a32(fds))), nes.fds.changes);
});

// ----------------------------------------------------------------------------
let failed = 0;
for (const r of results) {
    if (r.ok) {
        console.log('ok   - ' + r.name);
    } else {
        failed++;
        console.log('FAIL - ' + r.name + '\n       ' + (r.err && r.err.message));
    }
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
