'use strict';
// Synthetic self-test for js/mappers.js.  Run from the project root:
//   node tools/mapper-selftest.js
// 1) spec tests per mapper on fake ROMs (independent expectation computed from the
//    NESdev wiki rules), 2) savestate round trips + foreign-state rejection,
// 3) differential test against tools/mappers.orig.js (the untouched original) with
//    seeded pseudo-random register writes/reads.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const NAMES = ['Mapper', 'Mapper1', 'Mapper2', 'Mapper3', 'Mapper4', 'Mapper7', 'Mapper9', 'Mapper66', 'Mapper71',
    'Mapper11', 'Mapper34', 'Mapper87', 'Mapper206'];

function loadClasses(file) {
    const ctx = vm.createContext({ IRQ_MAPPER: 4, console });
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    const out = {};
    for (const n of NAMES) {
        const c = vm.runInContext(`typeof ${n} === 'undefined' ? null : ${n}`, ctx);
        if (c) out[n] = c;
    }
    return out;
}
const NEW = loadClasses(path.join(__dirname, '..', 'js', 'mappers.js'));
const OLD = loadClasses(path.join(__dirname, 'mappers.orig.js'));

// ---- helpers ----
let rngState = 12345;
function rnd() { // xorshift32
    rngState ^= rngState << 13; rngState >>>= 0;
    rngState ^= rngState >>> 17;
    rngState ^= rngState << 5; rngState >>>= 0;
    return rngState;
}
function randBytes(n, seed) {
    const save = rngState; rngState = seed;
    const a = new Uint8Array(n);
    for (let i = 0; i < n; i++) a[i] = rnd() & 0xFF;
    rngState = save;
    return a;
}
function fakeNes(legacyIrq) {
    const cpu = {
        cycles: 0, irqLine: 0, irqPending: false,
        setIRQ(mask, on) { if (on) this.irqLine |= mask; else this.irqLine &= ~mask; }
    };
    return { cpu };
}
function make(C, name, prgKB, chrKB, mirroring, fourScreen) {
    const nes = fakeNes();
    const m = new C[name](nes);
    const prg = randBytes(prgKB * 1024, 1000 + prgKB);
    const chr = randBytes(chrKB * 1024, 2000 + chrKB);
    m.load(prg, chr, mirroring | 0, fourScreen);
    m.nes = nes;
    return { m, prg, chr, nes };
}

let failures = 0, checks = 0;
function eq(actual, expected, msg) {
    checks++;
    if (actual !== expected) {
        failures++;
        if (failures < 40) console.log(`FAIL ${msg}: got ${actual}, expected ${expected}`);
    }
}
function ok(cond, msg) { eq(!!cond, true, msg); }

// check prg at 4 slots: expected 8K bank numbers (wrapped by caller)
function checkPrg(t, banks8, msg) {
    for (let s = 0; s < 4; s++) {
        for (const off of [0, 1, 0x155, 0x1000, 0x1FFF]) {
            const addr = 0x8000 + s * 0x2000 + off;
            eq(t.m.cpuRead(addr), t.prg[(banks8[s] % (t.prg.length >> 13)) * 8192 + off], `${msg} prg slot ${s} off ${off}`);
        }
    }
}
function checkChr(t, banks1, msg) {
    for (let s = 0; s < 8; s++) {
        for (const off of [0, 1, 0x123, 0x3FF]) {
            eq(t.m.ppuRead(s * 0x400 + off), t.chr[(banks1[s] % (t.chr.length >> 10)) * 1024 + off], `${msg} chr slot ${s} off ${off}`);
        }
    }
}
const seq = (start, n) => Array.from({ length: n }, (_, i) => start + i);

// ============================ spec tests ====================================
function testNROM() {
    let t = make(NEW, 'Mapper', 16, 8, 1);
    checkPrg(t, [0, 1, 0, 1], 'NROM16');
    checkChr(t, seq(0, 8), 'NROM chr');
    eq(t.m.mirroring, 1, 'NROM mirroring');
    t.m.cpuWrite(0x6005, 0x42); eq(t.m.cpuRead(0x6005), 0x42, 'NROM prgram');
    ok(t.m.prgRam.constructor.name === 'Uint8Array' && t.m.prgRam.length === 8192, 'prgRam type');
    const before = t.m.ppuRead(5); t.m.ppuWrite(5, before ^ 0xFF); eq(t.m.ppuRead(5), before, 'CHR ROM not writable');
    t = make(NEW, 'Mapper', 32, 0, 0);
    checkPrg(t, [0, 1, 2, 3], 'NROM32');
    t.m.ppuWrite(0x1ABC, 0x99); eq(t.m.ppuRead(0x1ABC), 0x99, 'CHR RAM write');
    ok(t.m.prgRom, 'prgRom truthy'); eq(t.m.chrRom, null, 'chrRom null when RAM');
    t = make(NEW, 'Mapper', 32, 8, 0, true);
    eq(t.m.mirroring, 4, 'four-screen -> 4');
    t = make(NEW, 'Mapper', 32, 8, 0); eq(t.m.mirroring, 0, 'no 4th arg ok');
}

function mmc1w(m, addr, v) { // 5 serial writes, LSB first
    for (let i = 0; i < 5; i++) { m.nes.cpu.cycles += 4; m.cpuWrite(addr, (v >> i) & 1); }
}
function testMMC1real() {
    const t = make(NEW, 'Mapper1', 128, 128, 1);
    const m = t.m;
    // power on: control=0x0C -> mode 3: $8000 switchable (bank 0), $C000 fixed last
    checkPrg(t, [0, 1, 14, 15], 'MMC1 power-on');
    eq(m.mirroring, 1, 'MMC1 header mirroring kept until first write');
    mmc1w(m, 0x8000, 0x0E | 0x10 * 0); // mode 3, vertical
    eq(m.mirroring, 1, 'MMC1 ctrl vertical');
    mmc1w(m, 0xE000, 5);
    checkPrg(t, [10, 11, 14, 15], 'MMC1 mode3 bank5');
    mmc1w(m, 0x8000, 0x08); // mode 2, mirroring 0 = single lower
    eq(m.mirroring, 2, 'MMC1 single lower');
    checkPrg(t, [0, 1, 10, 11], 'MMC1 mode2');
    mmc1w(m, 0x8000, 0x09); eq(m.mirroring, 3, 'MMC1 single upper');
    mmc1w(m, 0x8000, 0x0B); eq(m.mirroring, 0, 'MMC1 horizontal');
    mmc1w(m, 0x8000, 0x00); // mode 0 (32K)
    mmc1w(m, 0xE000, 5);
    checkPrg(t, [8, 9, 10, 11], 'MMC1 32K mode ignores low bit (5->4)');
    mmc1w(m, 0xE000, 6);
    checkPrg(t, [12, 13, 14, 15], 'MMC1 32K mode 6');
    // CHR 8K mode: low bit ignored
    mmc1w(m, 0xA000, 5);
    checkChr(t, seq(16, 8), 'MMC1 chr 8K mode (5 -> bank pair 4)');
    // CHR 4K mode
    mmc1w(m, 0x8000, 0x10 | 0x0C);
    mmc1w(m, 0xA000, 3); mmc1w(m, 0xC000, 7);
    checkChr(t, [...seq(12, 4), ...seq(28, 4)], 'MMC1 chr 4K mode');
    // reset write: control |= 0x0C, shift cleared
    mmc1w(m, 0x8000, 0x10 | 0x00);   // mode 0 with 4K chr
    m.cpuWrite(0x8000, 1); m.cpuWrite(0x8000, 1);   // partial shift
    m.cpuWrite(0x8000, 0x80);                         // reset
    eq(m.control & 0x0C, 0x0C, 'MMC1 reset sets mode bits');
    eq(m.control & 0x10, 0x10, 'MMC1 reset keeps other control bits');
    mmc1w(m, 0xE000, 2);                              // must need a full 5 writes again
    checkPrg(t, [4, 5, 14, 15], 'MMC1 after reset');
    // PRG RAM enable (bit 4 of PRG reg = disable)
    m.cpuWrite(0x6000, 0x77); eq(m.cpuRead(0x6000), 0x77, 'MMC1 ram on');
    mmc1w(m, 0xE000, 0x12);
    eq(m.cpuRead(0x6000), 0, 'MMC1 ram disabled reads 0');
    m.cpuWrite(0x6000, 0x11);
    mmc1w(m, 0xE000, 0x02);
    eq(m.cpuRead(0x6000), 0x77, 'MMC1 ram keeps data, write while disabled ignored');
    // consecutive-cycle writes ignored
    const c = m.nes.cpu;
    c.cycles += 10; m.cpuWrite(0x8000, 0x80); // clean shift register
    mmc1w(m, 0x8000, 0x0C);
    c.cycles += 10; m.cpuWrite(0xE000, 1); c.cycles += 1; m.cpuWrite(0xE000, 0x80);
    eq(m.shiftCount, 1, 'MMC1 write on next cycle ignored (reset not applied)');
    // non power-of-two prg: 96KB = 6 16K banks, reg 7 -> 7 % 6 = 1
    const t2 = make(NEW, 'Mapper1', 96, 0, 0);
    mmc1w(t2.m, 0xE000, 7);
    checkPrg(t2, [2, 3, 10, 11], 'MMC1 non-pow2 wrap');
    // CHR RAM 4K banking maps onto 8K RAM (bank mod 2)
    t2.m.ppuWrite(0x0010, 0xAB);
    eq(t2.m.ppuRead(0x0010), 0xAB, 'MMC1 chr ram');
}

function testUxROM() {
    let t = make(NEW, 'Mapper2', 128, 0, 1);
    checkPrg(t, [0, 1, 14, 15], 'UxROM power-on');
    t.m.cpuWrite(0x8000, 3);
    checkPrg(t, [6, 7, 14, 15], 'UxROM bank 3');
    t.m.cpuWrite(0xFFFF, 0x0B); // 8 banks -> mask 7 -> 3
    checkPrg(t, [6, 7, 14, 15], 'UxROM mask');
    t.m.ppuWrite(0x100, 0x5A); eq(t.m.ppuRead(0x100), 0x5A, 'UxROM chr ram');
    eq(t.m.mirroring, 1, 'UxROM header mirroring');
    t = make(NEW, 'Mapper2', 96, 0, 0); // 6 banks
    t.m.cpuWrite(0x8000, 5); checkPrg(t, [10, 11, 10, 11], 'UxROM 6 banks, bank 5 = last');
    t.m.cpuWrite(0x8000, 7); checkPrg(t, [2, 3, 10, 11], 'UxROM 6 banks wrap 7%6=1');
    t = make(NEW, 'Mapper2', 256, 0, 0);
    t.m.cpuWrite(0x8000, 0x0F); checkPrg(t, [30, 31, 30, 31], 'UOROM 4-bit');
}

function testCNROM() {
    let t = make(NEW, 'Mapper3', 32, 32, 0);
    checkPrg(t, [0, 1, 2, 3], 'CNROM prg');
    checkChr(t, seq(0, 8), 'CNROM chr0');
    t.m.cpuWrite(0x8000, 2); checkChr(t, seq(16, 8), 'CNROM chr2');
    t.m.cpuWrite(0xFFFF, 0xFF); checkChr(t, seq(24, 8), 'CNROM chr 3 (mask)');
    eq(t.m.cpuRead(0x6000), 0, 'CNROM no ram');
    t = make(NEW, 'Mapper3', 16, 16, 0);
    checkPrg(t, [0, 1, 0, 1], 'CNROM 16K mirror');
    t.m.cpuWrite(0x8000, 1); checkChr(t, seq(8, 8), 'CNROM 2 banks');
    t.m.cpuWrite(0x8000, 3); checkChr(t, seq(8, 8), 'CNROM 2 banks, 3 wraps to 1');
    t = make(NEW, 'Mapper3', 32, 24, 0); // 3 banks
    t.m.cpuWrite(0x8000, 3); checkChr(t, seq(0, 8), 'CNROM non-pow2 wrap 3%3=0');
}

function testMMC3() {
    const t = make(NEW, 'Mapper4', 128, 128, 1); // 16 prg 8K, 128 chr 1K
    const m = t.m, w = (a, v) => m.cpuWrite(a, v);
    checkPrg(t, [0, 1, 14, 15], 'MMC3 power-on');
    checkChr(t, [0, 1, 2, 3, 4, 5, 6, 7], 'MMC3 chr power-on defaults');
    // program R0..R7
    const R = [10, 20, 30, 40, 50, 60, 3, 5];
    for (let i = 0; i < 8; i++) { w(0x8000, i); w(0x8001, R[i]); }
    checkPrg(t, [3, 5, 14, 15], 'MMC3 prg mode 0');
    checkChr(t, [10, 11, 20, 21, 30, 40, 50, 60], 'MMC3 chr mode 0 (R0 2K with low bit ignored)');
    w(0x8000, 0x40 | 7);
    checkPrg(t, [14, 5, 3, 15], 'MMC3 prg mode 1');
    w(0x8000, 0x80 | 0x40 | 7);
    checkChr(t, [30, 40, 50, 60, 10, 11, 20, 21], 'MMC3 chr mode 1 (A12 inversion)');
    w(0x8000, 6); w(0x8001, 0xFF); w(0x8000, 0x80 | 0x40 | 6);
    checkPrg(t, [14, 5, 15 /* 0x3F % 16 */, 15], 'MMC3 R6 masked 6 bits then wrapped');
    // mirroring
    w(0xA000, 0); eq(m.mirroring, 1, 'MMC3 vertical'); w(0xA000, 1); eq(m.mirroring, 0, 'MMC3 horizontal');
    w(0xA002, 0); eq(m.mirroring, 1, 'MMC3 mirror reg even-mirrored');
    // PRG RAM protect: $A001 bit7 enable, bit6 write protect
    w(0x6000, 0x31); eq(m.cpuRead(0x6000), 0x31, 'MMC3 ram default enabled');
    w(0xA001, 0xC0); w(0x6000, 0x32); eq(m.cpuRead(0x6000), 0x31, 'MMC3 ram write-protected');
    w(0xA001, 0x00); eq(m.cpuRead(0x6000), 0, 'MMC3 ram disabled');
    w(0xA001, 0x80); w(0x6000, 0x33); eq(m.cpuRead(0x6000), 0x33, 'MMC3 ram re-enabled');
    // IRQ
    const c = t.nes.cpu;
    w(0xC000, 3); w(0xC001, 0); w(0xE001, 0);
    for (let i = 0; i < 3; i++) { m.scanlineClock(); eq(c.irqLine & 4, 0, `MMC3 irq not yet ${i}`); }
    m.scanlineClock(); eq(c.irqLine & 4, 4, 'MMC3 irq asserted on 4th clock (latch 3)');
    w(0xE000, 0); eq(c.irqLine & 4, 0, 'MMC3 $E000 acknowledges');
    w(0xE001, 0);
    m.scanlineClock(); // counter reloads with 3 (was 0)
    eq(c.irqLine & 4, 0, 'MMC3 reload no irq');
    // latch 0: fires every clock
    w(0xC000, 0); w(0xC001, 0);
    m.scanlineClock(); eq(c.irqLine & 4, 4, 'MMC3 latch 0 fires');
    w(0xE000, 0); m.scanlineClock(); eq(c.irqLine & 4, 0, 'MMC3 disabled does not fire');
    eq(m.irqEnabled, false, 'MMC3 disabled');
    // reload flag: $C001 reloads even mid-count
    w(0xC000, 5); w(0xE001, 0); m.scanlineClock(); w(0xC000, 2); w(0xC001, 0); m.scanlineClock();
    eq(m.irqCounter, 2, 'MMC3 $C001 forces reload with new latch');
    // four-screen ignores mirroring control
    const f = make(NEW, 'Mapper4', 128, 128, 0, true);
    f.m.cpuWrite(0xA000, 1); eq(f.m.mirroring, 4, 'MMC3 four-screen sticks');
    // non pow2 PRG (96K = 12 banks)
    const n = make(NEW, 'Mapper4', 96, 64, 0);
    n.m.cpuWrite(0x8000, 6); n.m.cpuWrite(0x8001, 13);
    checkPrg(n, [1, 1 /*R7=1*/, 10, 11].map((x, i) => i === 1 ? 1 : x), 'MMC3 non-pow2 wrap');
    // CHR RAM (TNROM-like)
    const r = make(NEW, 'Mapper4', 128, 0, 0);
    r.m.ppuWrite(0x0800, 0x44); eq(r.m.ppuRead(0x0800), 0x44, 'MMC3 chr ram');
}

function testAxROM() {
    const t = make(NEW, 'Mapper7', 128, 0, 1);
    eq(t.m.mirroring, 2, 'AxROM initial single-screen lower');
    checkPrg(t, [0, 1, 2, 3], 'AxROM bank0');
    t.m.cpuWrite(0x8000, 2); checkPrg(t, [8, 9, 10, 11], 'AxROM bank2');
    t.m.cpuWrite(0x8000, 0x12); eq(t.m.mirroring, 3, 'AxROM upper'); checkPrg(t, [8, 9, 10, 11], 'AxROM bank2 w/ mirror bit');
    t.m.cpuWrite(0x8000, 0x03); eq(t.m.mirroring, 2, 'AxROM lower');
    t.m.cpuWrite(0x8000, 0x07); checkPrg(t, [12, 13, 14, 15], 'AxROM bank7 wraps in 128K (7%4=3)');
    t.m.ppuWrite(0x1000, 9); eq(t.m.ppuRead(0x1000), 9, 'AxROM chr ram');
}

function testMMC2() {
    const t = make(NEW, 'Mapper9', 128, 128, 0); // 16 prg 8K, 32 chr 4K
    const m = t.m, w = (a, v) => m.cpuWrite(a, v);
    checkPrg(t, [0, 13, 14, 15], 'MMC2 power-on prg');
    w(0xA000, 5); checkPrg(t, [5, 13, 14, 15], 'MMC2 prg bank');
    w(0xB000, 1); w(0xC000, 2); w(0xD000, 3); w(0xE000, 4);
    // latch0=FD latch1=FD initially
    checkChr(t, [4, 5, 6, 7, 12, 13, 14, 15], 'MMC2 latches FD');
    m.ppuRead(0x0FE8); // latch0 -> FE after the read
    checkChr(t, [8, 9, 10, 11, 12, 13, 14, 15], 'MMC2 latch0 FE via $0FE8');
    m.ppuRead(0x0FE9); // not a trigger on MMC2 (exact address on the left table)
    m.ppuRead(0x0FDF);
    checkChr(t, [8, 9, 10, 11, 12, 13, 14, 15], 'MMC2 $0FDF does not trigger');
    m.ppuRead(0x0FD8);
    checkChr(t, [4, 5, 6, 7, 12, 13, 14, 15], 'MMC2 latch0 FD via $0FD8');
    m.ppuRead(0x1FEC); checkChr(t, [4, 5, 6, 7, 16, 17, 18, 19], 'MMC2 latch1 FE via $1FE8-$1FEF');
    m.ppuRead(0x1FDF); checkChr(t, [4, 5, 6, 7, 12, 13, 14, 15], 'MMC2 latch1 FD via $1FD8-$1FDF');
    // fetch itself uses the old latch (change happens after the read)
    m.ppuRead(0x0FE8);
    eq(m.ppuRead(0x0FD8), t.chr[2 * 4096 + 0xFD8], 'MMC2 trigger fetch uses old latch bank');
    eq(m.ppuRead(0x0000), t.chr[1 * 4096], 'MMC2 after FD trigger uses FD bank');
    w(0xF000, 0); eq(m.mirroring, 1, 'MMC2 vertical'); w(0xF000, 1); eq(m.mirroring, 0, 'MMC2 horizontal');
}

function testGxROM() {
    const t = make(NEW, 'Mapper66', 128, 32, 1);
    checkPrg(t, [0, 1, 2, 3], 'GxROM 0');
    t.m.cpuWrite(0x8000, 0x32); checkPrg(t, [12, 13, 14, 15], 'GxROM prg3');
    checkChr(t, seq(16, 8), 'GxROM chr2');
    t.m.cpuWrite(0x8000, 0x11); checkPrg(t, [4, 5, 6, 7], 'GxROM prg1'); checkChr(t, seq(8, 8), 'GxROM chr1');
    eq(t.m.mirroring, 1, 'GxROM header mirroring');
}

function testCamerica() {
    const t = make(NEW, 'Mapper71', 128, 0, 1);
    checkPrg(t, [0, 1, 14, 15], 'Camerica 0');
    t.m.cpuWrite(0xC000, 3); checkPrg(t, [6, 7, 14, 15], 'Camerica bank3');
    t.m.cpuWrite(0xFFFF, 0x1B); checkPrg(t, [6, 7, 14, 15], 'Camerica 4-bit (0x1B&0xF=11 %8=3)');
    t.m.cpuWrite(0x8000, 0x10); eq(t.m.mirroring, 1, 'Camerica $8000 does not touch mirroring');
    t.m.cpuWrite(0x9000, 0x10); eq(t.m.mirroring, 3, 'Camerica bit4=1 -> upper');
    t.m.cpuWrite(0x9000, 0x00); eq(t.m.mirroring, 2, 'Camerica bit4=0 -> lower');
    t.m.ppuWrite(0x1F00, 7); eq(t.m.ppuRead(0x1F00), 7, 'Camerica chr ram');
    eq(t.m.cpuRead(0x6000), 0, 'Camerica no ram');
}

function testExtras() {
    let t = make(NEW, 'Mapper11', 128, 128, 0);
    checkPrg(t, [0, 1, 2, 3], 'CD 0');
    t.m.cpuWrite(0x8000, 0x52); checkPrg(t, [8, 9, 10, 11], 'CD prg2'); checkChr(t, seq(40, 8), 'CD chr5');
    t = make(NEW, 'Mapper34', 128, 0, 1); // BNROM
    t.m.cpuWrite(0x8000, 2); checkPrg(t, [8, 9, 10, 11], 'BNROM prg2');
    t.m.ppuWrite(0x10, 5); eq(t.m.ppuRead(0x10), 5, 'BNROM chr ram');
    t = make(NEW, 'Mapper34', 64, 64, 1); // NINA-001
    t.m.cpuWrite(0x7FFD, 1); t.m.cpuWrite(0x7FFE, 3); t.m.cpuWrite(0x7FFF, 6);
    checkPrg(t, [4, 5, 6, 7], 'NINA prg1'); checkChr(t, [12, 13, 14, 15, 24, 25, 26, 27], 'NINA chr');
    eq(t.m.cpuRead(0x7FFE), 3, 'NINA regs also write PRG RAM');
    t = make(NEW, 'Mapper87', 32, 32, 0);
    t.m.cpuWrite(0x6000, 1); checkChr(t, seq(16, 8), 'M87 bit0 -> bank 2');
    t.m.cpuWrite(0x7FFF, 2); checkChr(t, seq(8, 8), 'M87 bit1 -> bank 1');
    t.m.cpuWrite(0x8000, 3); checkChr(t, seq(8, 8), 'M87 ignores $8000');
    t = make(NEW, 'Mapper206', 128, 64, 1);
    for (const [i, v] of [[0, 6], [1, 8], [2, 20], [3, 21], [4, 22], [5, 23], [6, 3], [7, 4]]) { t.m.cpuWrite(0x8000, i); t.m.cpuWrite(0x8001, v); }
    checkPrg(t, [3, 4, 14, 15], 'DxROM prg'); checkChr(t, [6, 7, 8, 9, 20, 21, 22, 23], 'DxROM chr');
    t.m.cpuWrite(0x8000, 0x40 | 0x80 | 6); checkPrg(t, [3, 4, 14, 15], 'DxROM ignores mode bits');
    t.m.cpuWrite(0xA000, 1); eq(t.m.mirroring, 1, 'DxROM no mirroring control');
    t.m.scanlineClock(); eq(t.nes.cpu.irqLine, 0, 'DxROM no irq');
}

// ======================= savestate round trips ==============================
const CONFIGS = [
    ['Mapper', 32, 8], ['Mapper1', 128, 128], ['Mapper1', 128, 0], ['Mapper2', 128, 0], ['Mapper3', 32, 32],
    ['Mapper4', 128, 128], ['Mapper7', 128, 0], ['Mapper9', 128, 128], ['Mapper66', 128, 32], ['Mapper71', 128, 0],
    ['Mapper11', 64, 64], ['Mapper34', 128, 0], ['Mapper34', 64, 64], ['Mapper87', 32, 32], ['Mapper206', 128, 64]
];
function fingerprint(m, hasRam) {
    let h = 0;
    for (let a = 0x6000; a < 0x10000; a += 37) h = (h * 31 + m.cpuRead(a)) >>> 0;
    for (let a = 0; a < 0x2000; a += 13) h = (h * 31 + m.ppuRead(a)) >>> 0;
    return h + ':' + m.mirroring;
}
function randomWrites(m, n) {
    for (let i = 0; i < n; i++) {
        m.nes.cpu.cycles += 3;
        m.cpuWrite(0x6000 + (rnd() % 0xA000), rnd() & 0xFF);
        if (i % 4 === 0) m.ppuWrite(rnd() & 0x1FFF, rnd() & 0xFF);
        if (i % 7 === 0) m.ppuRead(0x0FD8 + (rnd() % 0x1100));
    }
}
function testSavestates() {
    for (const [name, p, c] of CONFIGS) {
        const a = make(NEW, name, p, c, 0);
        randomWrites(a.m, 400);
        const json = JSON.stringify(a.m.saveState());
        const b = make(NEW, name, p, c, 1);
        ok(b.m.loadState(JSON.parse(json)), `${name} state accepted`);
        eq(fingerprint(b.m), fingerprint(a.m), `${name}/${p}/${c} savestate round trip`);
        eq(JSON.stringify(b.m.saveState()), json, `${name} state re-serialises identically`);
        // foreign state rejected, nothing changes
        const other = CONFIGS.find(x => x[0] !== name && !(name === 'Mapper206' && x[0] === 'Mapper4'));
        const foreign = make(NEW, other[0], other[1], other[2], 0);
        randomWrites(foreign.m, 50);
        const before = fingerprint(b.m);
        eq(b.m.loadState(foreign.m.saveState()), false, `${name} rejects ${other[0]} state`);
        eq(fingerprint(b.m), before, `${name} unchanged after rejected state`);
        eq(b.m.loadState(null), false, `${name} rejects null`);
    }
    // 4 and 206 share a base class but must not accept each other's state
    const a = make(NEW, 'Mapper4', 128, 64, 0), b = make(NEW, 'Mapper206', 128, 64, 0);
    eq(b.m.loadState(a.m.saveState()), false, '206 rejects MMC3 state');
    // prgRam identity is stable across loadState
    const x = make(NEW, 'Mapper1', 128, 0, 0); const ram = x.m.prgRam;
    x.m.loadState(x.m.saveState()); ok(x.m.prgRam === ram, 'prgRam array stable');
}

// ======================= differential vs original ===========================
// Deliberate behaviour differences are excluded from the random streams:
//  M1/M4: PRG-RAM enable/protect bits (RAM region not exercised; tested above); CHR ROM only
//  M9: $0FD9-$0FDF/$0FE9-$0FEF left-table latch triggers; M71: $9000 mirroring polarity
function diffTest(name, prgKB, chrKB, opts) {
    opts = opts || {};
    const mk = C => {
        const nes = fakeNes();
        const m = new C[name](nes);
        m.load(randBytes(prgKB * 1024, 77), randBytes(chrKB * 1024, 78), 1);
        return { m, nes };
    };
    const o = mk(OLD), n = mk(NEW);
    rngState = 0xC0FFEE ^ (prgKB * 31 + chrKB);
    for (let i = 0; i < 6000; i++) {
        const r = rnd() % 10;
        o.nes.cpu.cycles = n.nes.cpu.cycles = i * 6; // never consecutive
        if (r < 4) {
            let addr = 0x8000 + (rnd() % 0x8000);
            if (name === 'Mapper4' && (rnd() & 1)) addr = (0x8000 + 0x2000 * (rnd() & 3)) | (rnd() & 1); // favour registers
            if (name === 'Mapper1' && (rnd() & 1)) { // favour proper serial sequences
                const v = rnd() & 0x1F, reg = 0x8000 + 0x2000 * (rnd() & 3);
                for (let b = 0; b < 5; b++) { o.m.cpuWrite(reg, (v >> b) & 1); n.m.cpuWrite(reg, (v >> b) & 1); o.nes.cpu.cycles += 6; n.nes.cpu.cycles += 6; }
                continue;
            }
            let v = rnd() & 0xFF;
            if (name === 'Mapper71' && addr >= 0x9000 && addr < 0xA000) addr |= 0x4000;
            if (name === 'Mapper1' && addr >= 0xE000) v &= ~0x10 & 0xFF;
            o.m.cpuWrite(addr, v); n.m.cpuWrite(addr, v);
        } else if (r < 7) {
            const addr = 0x8000 + (rnd() % 0x8000);
            eq(n.m.cpuRead(addr), o.m.cpuRead(addr), `${name} diff cpuRead ${addr.toString(16)} step ${i}`);
        } else if (r < 9) {
            let addr = rnd() & 0x1FFF;
            if (name === 'Mapper9') {
                const lo = addr & 0x0FF8;
                if (addr < 0x1000 && (lo === 0x0FD8 || lo === 0x0FE8) && addr !== 0x0FD8 && addr !== 0x0FE8) addr &= ~7;
                if (rnd() % 16 === 0) addr = [0x0FD8, 0x0FE8, 0x1FDB, 0x1FEA][rnd() & 3];
            }
            eq(n.m.ppuRead(addr), o.m.ppuRead(addr), `${name} diff ppuRead ${addr.toString(16)} step ${i}`);
        } else {
            if (name === 'Mapper4' || name === 'Mapper206') { o.m.scanlineClock && o.m.scanlineClock(); n.m.scanlineClock(); }
        }
        eq(n.m.mirroring, o.m.mirroring, `${name} diff mirroring step ${i}`);
        if (name === 'Mapper4') eq((n.nes.cpu.irqLine & 4) !== 0, o.nes.cpu.irqPending, `${name} diff irq step ${i}`);
    }
}
function diffTestRamParts(name, prgKB, chrKB) {
    // RAM / CHR-RAM behaviour for the mappers where it is unchanged
    const mk = C => { const nes = fakeNes(); const m = new C[name](nes); m.load(randBytes(prgKB * 1024, 5), new Uint8Array(chrKB * 1024), 0); return m; };
    const o = mk(OLD), n = mk(NEW);
    rngState = 999;
    for (let i = 0; i < 3000; i++) {
        const a = rnd() % 0x2000, v = rnd() & 0xFF, r = rnd() % 4;
        if (r === 0) { o.cpuWrite(0x6000 + a, v); n.cpuWrite(0x6000 + a, v); }
        else if (r === 1) eq(n.cpuRead(0x6000 + a), o.cpuRead(0x6000 + a), `${name} ram read`);
        else if (r === 2) { o.ppuWrite(a, v); n.ppuWrite(a, v); }
        else eq(n.ppuRead(a), o.ppuRead(a), `${name} chr ram read`);
    }
}

function testDifferential() {
    const cases = [
        ['Mapper', 16, 8], ['Mapper', 32, 8], ['Mapper', 32, 0],
        ['Mapper1', 128, 128], ['Mapper1', 256, 128], ['Mapper1', 64, 16],
        ['Mapper2', 128, 0], ['Mapper2', 256, 0], ['Mapper2', 64, 8],
        ['Mapper3', 32, 32], ['Mapper3', 16, 32], ['Mapper3', 32, 0],
        ['Mapper4', 128, 128], ['Mapper4', 256, 256], ['Mapper4', 64, 64],
        ['Mapper7', 128, 0], ['Mapper7', 256, 0],
        ['Mapper9', 128, 128],
        ['Mapper66', 128, 32], ['Mapper66', 64, 16],
        ['Mapper71', 128, 0], ['Mapper71', 256, 0]
    ];
    for (const [n, p, c] of cases) diffTest(n, p, c);
    for (const n of ['Mapper', 'Mapper2', 'Mapper9']) if (n !== 'Mapper9') diffTestRamParts(n, 32, 0);
    diffTestRamParts('Mapper2', 128, 0);
}

for (const f of [testNROM, testMMC1real, testUxROM, testCNROM, testMMC3, testAxROM, testMMC2, testGxROM,
    testCamerica, testExtras, testSavestates, testDifferential]) {
    const before = failures;
    try { f(); } catch (e) { failures++; console.log(`EXCEPTION in ${f.name}: ${e.stack}`); }
    console.log(`${failures === before ? 'ok  ' : 'FAIL'} ${f.name}`);
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
