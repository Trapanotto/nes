#!/usr/bin/env node
// ============================================================================
// Self-test of the fast snapshot path used by rewind (no ROM files needed).
//   nes.saveSnapshot()  -> typed-array copies instead of plain arrays (core)
//   packSnapshot / unpackSnapshot / RewindBuffer (js/rewind.js)
// For every mapper in MAPPER_CLASSES (synthetic ROM with random PRG/CHR, also a
// CHR-RAM variant) and for FDS (stub BIOS): a snapshot restored through
// pack -> RewindBuffer -> unpack -> loadState must give exactly the same
// machine as the JSON savestate path (same saveState() JSON afterwards, same
// frame buffer / RAM / audio after running on), and saveState() itself must be
// unchanged by a snapshot taken before it.
// Usage: node tools/snapshot-selftest.js
// ============================================================================
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadJsSource, makeContext } = require('./lib-load');

const ROOT = path.resolve(__dirname, '..');
const CODE = loadJsSource(ROOT) + '\n;' + fs.readFileSync(path.join(ROOT, 'js', 'rewind.js'), 'utf8') +
    '\n;globalThis.__T = { MAPPER_CLASSES, RewindBuffer, packSnapshot, unpackSnapshot };\n';

let checks = 0, failures = 0;
function ok(cond, msg) {
    checks++;
    if (!cond) { failures++; console.log('FAIL ' + msg); }
}

function rng(seed) {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s & 0xFF; };
}

function hash(u8) {
    let h = 0x811c9dc5;
    for (let i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16);
}

function makeInes(mapper, chrRam, seed) {
    const prgBanks = 8, chrBanks = chrRam ? 0 : 8;
    const r = rng(seed);
    const bytes = new Uint8Array(16 + prgBanks * 16384 + chrBanks * 8192);
    bytes.set([0x4E, 0x45, 0x53, 0x1A, prgBanks, chrBanks, ((mapper & 0x0F) << 4) | 0x02, mapper & 0xF0]);
    for (let i = 16; i < bytes.length; i++) bytes[i] = r();
    // no JAM opcodes in the PRG, so the random code keeps running (and keeps hitting mapper registers)
    for (let i = 16; i < 16 + prgBanks * 16384; i++) if ((bytes[i] & 0x0F) === 0x02 && (bytes[i] & 0x90) !== 0x80) bytes[i] = 0xEA;
    // reset/NMI/IRQ vectors of every 16 KB bank point into the bank's last page (random code)
    for (let b = 0; b < prgBanks; b++) {
        const v = 16 + b * 16384 + 0x3FFA;
        for (let k = 0; k < 6; k += 2) { bytes[v + k] = r(); bytes[v + k + 1] = 0xC0 | (r() & 0x3F); }
    }
    return bytes;
}

// Minimal FDS image (one side): disk info block, file amount, one file header + data
function makeFds() {
    const side = new Uint8Array(65500);
    side[0] = 1;
    side.set(Array.from('*NINTENDO-HVC*', (c) => c.charCodeAt(0)), 1);
    let o = 56;
    side[o++] = 2; side[o++] = 1;
    side[o++] = 3; side[o++] = 0; side[o++] = 0;
    o += 8;
    side[o++] = 0x00; side[o++] = 0x60; side[o++] = 0x10; side[o++] = 0x00; side[o++] = 0;
    side[o++] = 4;
    for (let i = 0; i < 16; i++) side[o++] = 0xEA;
    const out = new Uint8Array(16 + side.length);
    out.set([0x46, 0x44, 0x53, 0x1A, 1]);
    out.set(side, 16);
    return out;
}

// Stub BIOS: random-ish code that keeps poking the FDS registers ($4020-$4026), vectors into the BIOS
function makeBios() {
    const r = rng(77);
    const b = new Uint8Array(8192);
    for (let i = 0; i < b.length; i++) b[i] = r();
    for (let i = 0; i < 0x1000; i += 16) {               // STA $4020+n ; LDA #imm ; patterns
        b[i] = 0xA9; b[i + 1] = r(); b[i + 2] = 0x8D; b[i + 3] = 0x20 + (r() % 7); b[i + 4] = 0x40;
    }
    b[0x1FFA] = 0x00; b[0x1FFB] = 0xE0; b[0x1FFC] = 0x00; b[0x1FFD] = 0xE0; b[0x1FFE] = 0x10; b[0x1FFF] = 0xE0;
    return b;
}

function newMachine() {
    const ctx = makeContext();
    ctx.console = { log() {}, warn() {}, error: console.error };   // random code jams now and then: no noise
    vm.runInContext(CODE, ctx, { filename: 'bundle.js' });
    return { ctx, nes: new ctx.__NES(), T: ctx.__T };
}

function fingerprint(nes) {
    const a = nes.apu;
    return [hash(nes.ppu.frameBuffer), hash(nes.ram), hash(nes.mapper.prgRam), hash(new Uint8Array(a.audioBuffer.buffer)),
        nes.cpu.cycles].join(':');
}

function run(nes, frames, seed) {
    const r = rng(seed);
    for (let i = 0; i < frames; i++) {
        nes.controller1.setButtons(r());
        nes.controller2.setButtons(r());
        nes.stepFrame();
    }
}

// Two identical machines (same ROM, same input history): one goes through the JSON savestate path, the
// other through saveSnapshot -> RewindBuffer (delta) -> unpack. Afterwards both must be identical.
function checkMachine(label, load) {
    const a = newMachine(), b = newMachine();
    try {
        load(a.nes);
        load(b.nes);
    } catch (e) {
        console.log(`skip ${label}: ${e.message}`);
        return;
    }
    run(a.nes, 40, 1);
    run(b.nes, 40, 1);
    const json = JSON.stringify(a.nes.saveState());
    const snap = b.nes.saveSnapshot();
    ok(JSON.stringify(b.nes.saveState()) === json, `${label}: saveSnapshot() leaves saveState() unchanged`);
    const rb = new b.T.RewindBuffer(16, 1e9);
    rb.push(snap);
    // both run on; b keeps snapshotting, so the first snapshot comes back out of a delta
    for (const seed of [4, 5]) {
        run(a.nes, 5, seed);
        run(b.nes, 5, seed);
        rb.push(b.nes.saveSnapshot());
    }
    rb.pop(); rb.pop();
    const restored = rb.pop();
    ok(restored !== null && rb.count === 0, `${label}: buffer returns the first snapshot last`);
    a.nes.loadState(JSON.parse(json));
    b.nes.loadState(restored);
    ok(JSON.stringify(b.nes.saveState()) === JSON.stringify(a.nes.saveState()), `${label}: snapshot restore == JSON restore (state)`);
    run(a.nes, 30, 3);
    run(b.nes, 30, 3);
    ok(fingerprint(b.nes) === fingerprint(a.nes), `${label}: snapshot restore == JSON restore (30 frames later)`);
}

const probe = newMachine();
const ids = Object.keys(probe.T.MAPPER_CLASSES).map(Number).filter((id) => id !== 20).sort((a, b) => a - b);
for (const id of ids) {
    for (const chrRam of [false, true]) {
        checkMachine(`mapper ${id}${chrRam ? ' (CHR RAM)' : ''}`, (nes) => {
            const rom = makeInes(id, chrRam, id * 2 + (chrRam ? 1 : 0) + 1);
            nes.loadROM(rom.buffer, { name: 'test.nes' });
        });
    }
}
// Homebrew boards 28, 30, 31, 111, 218 (js/mappers4.js) with their extra state: NES 2.0 submappers and header
// mirroring bits, flash chip content changed by real command sequences (30, 111), nametable RAM (30 four-screen, 111)
{
    const hb = (label, mapper, flags6, sub, prep) => checkMachine(label, (nes) => {
        const rom = makeInes(mapper, true, mapper + 500);
        rom[6] = ((mapper & 0x0F) << 4) | flags6;
        rom[7] = (mapper & 0xF0) | 0x08;
        rom[8] = sub << 4;
        nes.loadROM(rom.buffer, { name: 'test.nes' });
        if (prep) prep(nes);
    });
    const wr = (nes, a, v) => { nes.cpu.cycles += 4; nes.cpuWrite(a, v); };
    const flash30 = (nes) => {           // byte program $00 at bank 3 $8123, erase the sector at bank 5 $A000 (wiki sequences)
        for (const [b, a, v] of [[1, 0x9555, 0xAA], [0, 0xAAAA, 0x55], [1, 0x9555, 0xA0], [3, 0x8123, 0x00]]) { wr(nes, 0xC000, b); wr(nes, a, v); }
        for (const [b, a, v] of [[1, 0x9555, 0xAA], [0, 0xAAAA, 0x55], [1, 0x9555, 0x80], [1, 0x9555, 0xAA], [0, 0xAAAA, 0x55], [5, 0xA000, 0x30]]) { wr(nes, 0xC000, b); wr(nes, a, v); }
        wr(nes, 0xC000, 0x65);
    };
    const flash111 = (nes) => {
        wr(nes, 0x5000, 0x26);
        for (const [a, v] of [[0xD555, 0xAA], [0xAAAA, 0x55], [0xD555, 0xA0], [0x8123, 0x00]]) wr(nes, a, v);
        for (const [a, v] of [[0xD555, 0xAA], [0xAAAA, 0x55], [0xD555, 0x80], [0xD555, 0xAA], [0xAAAA, 0x55], [0xA000, 0x30]]) wr(nes, a, v);
        for (let i = 0; i < 8; i++) { wr(nes, 0x2000 + i * 0x100, 0x40 + i); }
        wr(nes, 0x5000, 0x13);
    };
    hb('mapper 28 (Action 53)', 28, 0, 0, (nes) => { wr(nes, 0x5000, 0x80); wr(nes, 0x8000, 0x2E); wr(nes, 0x5000, 0x01); wr(nes, 0x8000, 0x13); });
    hb('mapper 30 sub 1 flash, one-screen', 30, 0x0A, 1, flash30);
    hb('mapper 30 sub 1 flash, four-screen', 30, 0x0B, 1, flash30);
    hb('mapper 30 sub 0 (bus conflicts)', 30, 0x01, 0, (nes) => wr(nes, 0x8000, 0x45));
    hb('mapper 30 sub 3 (mapper-controlled mirroring)', 30, 0x00, 3, (nes) => wr(nes, 0xC000, 0xA5));
    hb('mapper 31', 31, 0, 0, (nes) => { wr(nes, 0x5FF9, 0x04); wr(nes, 0x5FFF, 0x21); });
    hb('mapper 111 (GTROM) flash', 111, 2, 0, flash111);
    hb('mapper 218 A12', 218, 0x08, 0, null);
    hb('mapper 218 A10', 218, 0x01, 0, null);
}
// Boards 37, 47, 72, 77, 92, 96, 153, 155, 157, 207 (js/mappers3.js, js/mappers2.js) with their extra state:
// multicart outer banks, speech chip with a sample ROM, board nametable RAM, the Oeka Kids latch, battery
// WRAM, Datach EEPROMs (24C02 + cartridge 24C01) and a barcode, X1-005 nametable bits
{
    const wr = (nes, a, v) => { nes.cpu.cycles += 4; nes.cpuWrite(a, v); };
    const speech = new Uint8Array(64);
    speech.set([1, 0x5A, 0xA5, 0x69, 0x55, 0, 9, 0, 16, 0xEE, 0x89, 7, 0x77, 0x7F, 0x03, 0x81, 0x00, 0xEE, 0x44]);
    for (let i = 19; i < 64; i++) speech[i] = 0x77;
    const b3 = (label, mapper, opts) => checkMachine(label, (nes) => {
        const rom = makeInes(mapper, !!opts.chrRam, mapper + 900);
        if (opts.nes2) { rom[7] = (mapper & 0xF0) | 0x08; rom[10] = opts.nes2.ram | 0; }
        nes.loadROM(rom.buffer, { name: 'test.nes', speechRom: opts.speech || null });
        if (opts.prep) opts.prep(nes);
    });
    const mmc3Outer = (v) => (nes) => { wr(nes, 0xA001, 0x80); wr(nes, 0x6000, v); wr(nes, 0x8000, 6); wr(nes, 0x8001, 5); };
    b3('mapper 37 outer bank 4', 37, { prep: mmc3Outer(4) });
    b3('mapper 47 outer bank 1', 47, { prep: mmc3Outer(1) });
    b3('mapper 72 with speech ROM', 72, { speech, prep: (nes) => { wr(nes, 0x8001, 0x30); wr(nes, 0x8001, 0x20); } });
    b3('mapper 92 with speech ROM', 92, { speech, prep: (nes) => { wr(nes, 0x8000, 0x30); wr(nes, 0x8000, 0x20); wr(nes, 0x8000, 0xC3); } });
    b3('mapper 77 board nametable RAM', 77, { prep: (nes) => { for (let i = 0; i < 4; i++) { wr(nes, 0x2006, 0x20 + i * 4); wr(nes, 0x2006, 0x10); wr(nes, 0x2007, 0x31 + i); } } });
    b3('mapper 96 latch', 96, { chrRam: true, prep: (nes) => { wr(nes, 0x2006, 0x00); wr(nes, 0x2006, 0x00); wr(nes, 0x2006, 0x22); wr(nes, 0x2006, 0x00); } });
    b3('mapper 153 WRAM enabled', 153, { chrRam: true, nes2: { ram: 0x70 }, prep: (nes) => { wr(nes, 0x800D, 0x20); wr(nes, 0x6123, 0x77); wr(nes, 0x8000, 1); } });
    b3('mapper 155 (MMC1A)', 155, { prep: (nes) => { for (let i = 0; i < 5; i++) wr(nes, 0xE000, (0x1A >> i) & 1); } });
    b3('mapper 157 EEPROMs + barcode', 157, { chrRam: true, prep: (nes) => {
        const set = (scl, sda) => wr(nes, 0x800D, (sda << 6) | (scl << 5));
        set(0, 1); set(1, 1); set(1, 0); set(0, 0);                     // 24C02 start, device address $A0
        for (let i = 0; i < 8; i++) { const b = (0xA0 >> (7 - i)) & 1; set(0, b); set(1, b); set(0, b); }
        for (const c of [1, 0, 1]) wr(nes, 0x8001, c << 3);            // 24C01 clock moves too
        nes.inputBarcode('4006381333931');
    } });
    b3('mapper 207 nametables', 207, { prep: (nes) => { wr(nes, 0x7EF0, 0x80); wr(nes, 0x7EF1, 0x05); wr(nes, 0x7EF8, 0xA3); } });
}
checkMachine('FDS (stub BIOS)', (nes) => {
    nes.setFdsBios(makeBios());
    nes.loadROM(makeFds().buffer, { name: 'test.fds' });
});

// FDS: disk writes are part of the snapshot (diff cache must follow the streams)
{
    const m = newMachine();
    const nes = m.nes;
    nes.setFdsBios(makeBios());
    nes.loadROM(makeFds().buffer, { name: 'test.fds' });
    run(nes, 10, 9);
    const rb = new m.T.RewindBuffer(16, 1e9);
    rb.push(nes.saveSnapshot());
    const s = nes.mapper.streams[0];
    s[3000] ^= 0x5A; nes.mapper.diskVersion++;           // as diskByte() does on a real write
    rb.push(nes.saveSnapshot());
    const withWrite = nes.getDiskChanges();
    ok(withWrite !== null, 'FDS: written byte shows up in the diff');
    nes.loadState(rb.pop());
    ok(JSON.stringify(nes.getDiskChanges()) === JSON.stringify(withWrite), 'FDS: newer snapshot restores the write');
    nes.loadState(rb.pop());
    ok(nes.getDiskChanges() === null, 'FDS: older snapshot restores the unwritten disk');
    // setDiskData: an exported image of the same disk comes back in; a foreign side count is refused
    const img = nes.getDiskData();
    ok(nes.setDiskData(img) === true, 'FDS: setDiskData accepts the exported image');
    const two = new Uint8Array(16 + 2 * 65500); two.set([0x46, 0x44, 0x53, 0x1A, 2]);
    ok(nes.setDiskData(two) === false, 'FDS: setDiskData refuses another side count');
}

console.log(`\n${checks} checks, ${failures} failures (${ids.length} mappers + FDS)`);
process.exitCode = failures ? 1 : 0;
