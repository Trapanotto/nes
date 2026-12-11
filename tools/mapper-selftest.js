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
    'Mapper11', 'Mapper34', 'Mapper87', 'Mapper206',
    'Mapper10', 'Mapper21', 'Mapper22', 'Mapper23', 'Mapper24', 'Mapper25', 'Mapper26', 'Mapper69'];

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
    for (let i = 0; i < 3; i++) { m.a12Rise(); eq(c.irqLine & 4, 0, `MMC3 irq not yet ${i}`); }
    m.a12Rise(); eq(c.irqLine & 4, 4, 'MMC3 irq asserted on 4th clock (latch 3)');
    w(0xE000, 0); eq(c.irqLine & 4, 0, 'MMC3 $E000 acknowledges');
    w(0xE001, 0);
    m.a12Rise(); // counter reloads with 3 (was 0)
    eq(c.irqLine & 4, 0, 'MMC3 reload no irq');
    // latch 0: fires every clock
    w(0xC000, 0); w(0xC001, 0);
    m.a12Rise(); eq(c.irqLine & 4, 4, 'MMC3 latch 0 fires');
    w(0xE000, 0); m.a12Rise(); eq(c.irqLine & 4, 0, 'MMC3 disabled does not fire');
    eq(m.irqEnabled, false, 'MMC3 disabled');
    // reload flag: $C001 reloads even mid-count
    w(0xC000, 5); w(0xE001, 0); m.a12Rise(); w(0xC000, 2); w(0xC001, 0); m.a12Rise();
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

// MMC3 revisions: 'mmc3b' (default, "new" IRQ), 'mmc3a' (NEC/old IRQ), 'mmc6' (old IRQ + 1 KB RAM at $7000).
// Expectations follow https://www.nesdev.org/wiki/MMC3 (IRQ specifics) and https://www.nesdev.org/wiki/MMC6.
function mk4(over, sub, name) {
    const nes = fakeNes();
    const m = new NEW[name || 'Mapper4'](nes);
    m.submapper = sub | 0; m.revOverride = over || null;
    const prg = randBytes(128 * 1024, 7), chr = randBytes(64 * 1024, 8);
    m.load(prg, chr, 1, false);
    return { m, nes, prg, chr, irq: () => nes.cpu.irqLine & 4 };
}
function testMMC3Revisions() {
    // selection: default / submapper / override (override wins), 206 never changes
    eq(mk4().m.rev, 'mmc3b', 'rev default (iNES)');
    eq(mk4(null, 0).m.rev, 'mmc3b', 'rev submapper 0');
    eq(mk4(null, 1).m.rev, 'mmc6', 'rev submapper 1 = MMC6');
    eq(mk4(null, 4).m.rev, 'mmc3a', 'rev submapper 4 = MMC3A/NEC');
    eq(mk4(null, 2).m.rev, 'mmc3b', 'rev unknown submapper -> default');
    eq(mk4('mmc3a', 0).m.rev, 'mmc3a', 'rev override mmc3a');
    eq(mk4('mmc6', 4).m.rev, 'mmc6', 'rev override beats submapper');
    eq(mk4('mmc3b', 4).m.rev, 'mmc3b', 'rev override mmc3b beats submapper 4');
    eq(mk4('bogus', 4).m.rev, 'mmc3a', 'rev invalid override ignored');
    eq(mk4('mmc6', 1, 'Mapper206').m.rev, 'mmc3b', 'mapper 206 stays mmc3b');

    // IRQ scenarios; steps: 'L<n>' write $C000 latch, 'R' write $C001, 'E' enable ($E001), 'D' disable ($E000),
    // 'C' clock; result = IRQ line after every 'C'. Expected per revision written out by hand.
    const run = (rev, steps) => {
        const t = mk4(rev); const out = [];
        for (const s of steps.split(' ')) {
            if (s[0] === 'L') t.m.cpuWrite(0xC000, +s.slice(1));
            else if (s === 'R') t.m.cpuWrite(0xC001, 0);
            else if (s === 'E') t.m.cpuWrite(0xE001, 0);
            else if (s === 'D') t.m.cpuWrite(0xE000, 0);
            else { t.m.a12Rise(); out.push(t.irq() ? 1 : 0); }
        }
        return out.join('');
    };
    const cases = [
        // [steps, mmc3b, mmc3a]
        // latch 2: reload, 1, 0 -> IRQ on the decrement to 0 in both
        ['L2 E C C C', '001', '001'],
        // after that the counter is 0: next clock reloads 0 (latch 0) -> new: IRQ again, old: no new IRQ
        // (line is acknowledged with D/E in between so the level shows only fresh IRQs)
        ['L2 E C C C L0 D E C', '0011', '0010'],
        // reload to 0 via the natural 0 -> reload path with latch 0: new fires, old does not
        ['L0 E C', '1', '0'],
        ['L0 E C C C', '111', '000'],
        // $C001 request + reload to 0: both fire
        ['L5 E C R L0 C', '01', '01'],
        // $C001 request while the counter is already 0 and latch 0 (old: reload flag set -> fires)
        ['L0 E C D R E C', '1' + '1', '0' + '1'],
        // non-zero reload value never fires on the reload clock
        ['L3 E C', '0', '0'],
        // disabled: counter still runs, no IRQ
        ['L1 C C C', '000', '000']
    ];
    for (const [steps, b, a] of cases) {
        eq(run('mmc3b', steps), b, `MMC3B IRQ [${steps}]`);
        eq(run('mmc3a', steps), a, `MMC3A IRQ [${steps}]`);
        eq(run('mmc6', steps), a, `MMC6 IRQ [${steps}] (old behaviour)`);
    }

    // PRG RAM: mmc3a keeps the MMC3 RAM behaviour; MMC6 RAM at $7000-$7FFF
    const a = mk4('mmc3a');
    a.m.cpuWrite(0x6000, 0x41); eq(a.m.cpuRead(0x6000), 0x41, 'MMC3A RAM at $6000');
    a.m.cpuWrite(0xA001, 0x00); eq(a.m.cpuRead(0x6000), 0, 'MMC3A RAM disabled by $A001');
    const t = mk4('mmc6'), m = t.m, w = (x, v) => m.cpuWrite(x, v), r = x => m.cpuRead(x);
    w(0x6000, 0x11); eq(r(0x6000), 0, 'MMC6 no RAM at $6000');
    w(0x7000, 0x22); eq(r(0x7000), 0, 'MMC6 RAM off at power-on (no write, read 0)');
    w(0xA001, 0xF0); w(0x7000, 0x22); eq(r(0x7000), 0, 'MMC6 $A001 ignored while $8000 bit 5 is 0');
    w(0x8000, 0x20);
    w(0xA001, 0xF0);                                       // both halves read + write
    w(0x7000, 0x33); w(0x7200, 0x44);
    eq(r(0x7000), 0x33, 'MMC6 half 0 write/read'); eq(r(0x7200), 0x44, 'MMC6 half 1 write/read');
    eq(r(0x7400), 0x33, 'MMC6 1 KB mirror $7400'); eq(r(0x7A00), 0x44, 'MMC6 1 KB mirror $7A00');
    eq(r(0x7FFF), r(0x73FF), 'MMC6 mirror at the top');
    w(0x7FFF, 0x55); eq(r(0x73FF), 0x55, 'MMC6 write through mirror');
    w(0xA001, 0xA0);                                       // read both halves (bits 5, 7), no write bits
    w(0x7000, 0x66); w(0x7200, 0x77);
    eq(r(0x7000), 0x33, 'MMC6 read-only half 0 not written'); eq(r(0x7200), 0x44, 'MMC6 read-only half 1 not written');
    w(0xA001, 0xB0);                                       // reads both, write half 0 only (bit 4)
    w(0x7000, 0x66); w(0x7200, 0x77);
    eq(r(0x7000), 0x66, 'MMC6 bit 4 enables writes to $7000-$71FF'); eq(r(0x7200), 0x44, 'MMC6 $7200 stays write protected');
    w(0xA001, 0x40);                                       // half 1: write enable without read enable
    w(0x7200, 0x88); eq(r(0x7200), 0, 'MMC6 half 1 not readable (reads 0)'); eq(r(0x7000), 0, 'MMC6 half 0 not readable');
    w(0xA001, 0xE0);                                       // read half 0 (bit 5) + half 1 (bit 7) + write half 1 (bit 6)
    eq(r(0x7200), 0x44, 'MMC6 write without read enable did not write');
    w(0x7200, 0x99); eq(r(0x7200), 0x99, 'MMC6 bit 6 enables writes to $7200-$73FF');
    w(0xA001, 0x20); eq(r(0x7000), 0x66, 'MMC6 only half 0 readable'); eq(r(0x7200), 0, 'MMC6 half 1 reads 0 when only half 0 enabled');
    w(0x8000, 0x00);                                       // bit 5 cleared: RAM disabled, $A001 forced to 0
    eq(r(0x7000), 0, 'MMC6 $8000 bit 5 clear disables RAM');
    w(0x8000, 0x20); eq(r(0x7000), 0, 'MMC6 $A001 stays 0 after re-enabling bit 5');
    w(0xA001, 0xA0); eq(r(0x7000), 0x66, 'MMC6 contents retained');
    // PRG/CHR banking unchanged in MMC6, mirroring register works
    checkPrg(t, [0, 1, 14, 15], 'MMC6 PRG power-on banking');
    w(0xA000, 1); eq(m.mirroring, 0, 'MMC6 mirroring register');

    // savestate: revision and MMC6 registers round-trip; other revisions' states are rejected
    const st = JSON.parse(JSON.stringify(m.saveState()));
    eq(st.regs.rev, 'mmc6', 'state carries rev');
    const t2 = mk4('mmc6');
    ok(t2.m.loadState(st), 'MMC6 state accepted');
    eq(t2.m.cpuRead(0x7000), 0x66, 'MMC6 RAM+enable restored'); eq(t2.m.cpuRead(0x7200), 0x99, 'MMC6 half enables restored');
    eq(mk4('mmc3b').m.loadState(st), false, 'MMC3B rejects MMC6 state');
    eq(mk4('mmc3a').m.loadState(st), false, 'MMC3A rejects MMC6 state');
    eq(mk4('mmc6').m.loadState(mk4('mmc3a').m.saveState()), false, 'MMC6 rejects MMC3A state');
    const old = JSON.parse(JSON.stringify(mk4('mmc3b').m.saveState())); delete old.regs.rev;
    ok(mk4('mmc3b').m.loadState(old), 'state without rev loads into MMC3B (older saves)');
    eq(mk4('mmc3a').m.loadState(old), false, 'state without rev rejected by MMC3A');
    // old-IRQ counter state round trip keeps the behaviour
    const u = mk4('mmc3a'); u.m.cpuWrite(0xC000, 0); u.m.cpuWrite(0xE001, 0);
    const u2 = mk4('mmc3a'); ok(u2.m.loadState(JSON.parse(JSON.stringify(u.m.saveState()))), 'MMC3A state accepted');
    u2.m.a12Rise(); eq(u2.irq(), 0, 'MMC3A: reload to 0 after state load still no IRQ');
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
    eq(typeof t.m.a12Rise, 'object', 'DxROM has no A12 IRQ hook (a12Rise = null)'); eq(t.nes.cpu.irqLine, 0, 'DxROM no irq');
}

// ======================= MMC4 / VRC2/4 / VRC6 / FME-7 =======================
const irqOn = t => (t.nes.cpu.irqLine & 4) !== 0;
// number of CPU cycles (single-cycle cpuClock calls) until the IRQ line asserts
function cyclesToIrq(t, limit) {
    for (let i = 1; i <= limit; i++) { t.m.cpuClock(1); if (irqOn(t)) return i; }
    return -1;
}
const MIRR = { V: 1, H: 0, LOW: 2, UP: 3 };

function testMMC4() {
    const t = make(NEW, 'Mapper10', 128, 128, 1); // 8 x 16K PRG, 32 x 4K CHR
    const m = t.m, w = (a, v) => m.cpuWrite(a, v);
    eq(m.id, 10, 'MMC4 id');
    checkPrg(t, [0, 1, 14, 15], 'MMC4 power-on prg (16K bank 0 + last 16K)');
    eq(m.mirroring, 1, 'MMC4 header mirroring');
    w(0xA000, 3); checkPrg(t, [6, 7, 14, 15], 'MMC4 16K prg bank 3');
    w(0xA000, 0xF5); checkPrg(t, [10, 11, 14, 15], 'MMC4 prg reg 4 bits (0xF5 -> 5)');
    w(0xB000, 1); w(0xC000, 2); w(0xD000, 3); w(0xE000, 4);
    // power-on latches: both $FE (undocumented; our choice)
    checkChr(t, [8, 9, 10, 11, 16, 17, 18, 19], 'MMC4 power-on latches FE');
    // left triggers: every address in $0FD8-$0FDF / $0FE8-$0FEF
    for (let a = 0; a < 8; a++) {
        t.m.ppuRead(0x0FD8 + a); checkChr(t, [4, 5, 6, 7, 16, 17, 18, 19], `MMC4 left FD via $0FD${8 + a}`);
        t.m.ppuRead(0x0FE8 + a); checkChr(t, [8, 9, 10, 11, 16, 17, 18, 19], `MMC4 left FE via $0FE${8 + a}`);
    }
    for (const a of [0x0FD7, 0x0FE7, 0x0FE0, 0x0FF0, 0x0FD0]) { // outside the ranges
        t.m.ppuRead(0x0FD8); t.m.ppuRead(a);
        checkChr(t, [4, 5, 6, 7, 16, 17, 18, 19], `MMC4 $${a.toString(16)} is no trigger`);
    }
    t.m.ppuRead(0x0FE8);   // left latch back to FE
    for (let a = 0; a < 8; a++) {
        t.m.ppuRead(0x1FD8 + a); checkChr(t, [8, 9, 10, 11, 12, 13, 14, 15], `MMC4 right FD via $1FD${8 + a}`);
        t.m.ppuRead(0x1FE8 + a); checkChr(t, [8, 9, 10, 11, 16, 17, 18, 19], `MMC4 right FE via $1FE${8 + a}`);
    }
    // the triggering fetch itself still uses the old bank
    t.m.ppuRead(0x0FE8);
    eq(m.ppuRead(0x0FD8), t.chr[2 * 4096 + 0xFD8], 'MMC4 trigger fetch uses old bank');
    eq(m.ppuRead(0x0010), t.chr[1 * 4096 + 0x10], 'MMC4 after FD uses FD bank');
    // mirroring
    w(0xF000, 0); eq(m.mirroring, 1, 'MMC4 $F000=0 vertical'); w(0xF000, 1); eq(m.mirroring, 0, 'MMC4 $F000=1 horizontal');
    w(0xFFFF, 2); eq(m.mirroring, 1, 'MMC4 only bit 0 of mirroring');
    // PRG RAM (battery in Fire Emblem)
    w(0x6000, 0x5A); w(0x7FFF, 0xA5);
    eq(m.cpuRead(0x6000), 0x5A, 'MMC4 prgram'); eq(m.cpuRead(0x7FFF), 0xA5, 'MMC4 prgram end');
    ok(m.prgRam.length === 8192, 'MMC4 prgRam 8K');
    // non power-of-two PRG: 96K = 6 x 16K, last = 5, bank 7 -> 1
    const n = make(NEW, 'Mapper10', 96, 64, 0);
    n.m.cpuWrite(0xA000, 7); checkPrg(n, [2, 3, 10, 11], 'MMC4 non-pow2 prg wrap');
    n.m.cpuWrite(0xB000, 0x1F); n.m.ppuRead(0x0FD8); // 16 x 4K chr: 31 % 16 = 15
    checkChr(n, [60, 61, 62, 63, 0, 1, 2, 3], 'MMC4 non-pow2 chr wrap (31 % 16 = 15)');
}

// ---- VRC2 / VRC4 ----
// CPU address bit positions feeding the chip's A0 / A1 (NESdev table), per variant
const VRC24 = {
    Mapper21: { vrc4: true, variants: { VRC4a: [1, 2], VRC4c: [6, 7] } },
    Mapper22: { vrc4: false, variants: { VRC2a: [1, 0] } },
    Mapper23: { vrc4: true, variants: { 'VRC2b/VRC4f': [0, 1], VRC4e: [2, 3] } },
    Mapper25: { vrc4: true, variants: { 'VRC2c/VRC4b': [1, 0], VRC4d: [3, 2] } }
};
const regAddr = (base, idx, [a0, a1]) => base | ((idx & 1) ? 1 << a0 : 0) | ((idx & 2) ? 1 << a1 : 0);

function testVRC24() {
    for (const name of Object.keys(VRC24)) {
        const cfg = VRC24[name], shift = name === 'Mapper22' ? 1 : 0;
        for (const vname of Object.keys(cfg.variants)) {
            const lines = cfg.variants[vname];
            const tag = `${name}/${vname}`;
            const t = make(NEW, name, 256, 256, 1); // 32 x 8K PRG, 256 x 1K CHR
            const m = t.m, w = (a, v) => m.cpuWrite(a, v), R = (b, i) => regAddr(b, i, lines);
            const n = 32;
            eq(m.id, +name.slice(6), `${tag} id`);
            checkPrg(t, [0, 0, n - 2, n - 1], `${tag} power-on prg`);
            checkChr(t, [0, 0, 0, 0, 0, 0, 0, 0], `${tag} power-on chr`);
            eq(m.mirroring, 1, `${tag} header mirroring kept`);
            // PRG: $8000 and $A000 (any of the 4 mirrored regs)
            const pm = cfg.vrc4 ? 0x1F : 0x0F;
            for (let i = 0; i < 4; i++) {
                w(R(0x8000, i), 9 + i); w(R(0xA000, i), 20 - i);
                checkPrg(t, [(9 + i) & pm, (20 - i) & pm, n - 2, n - 1],`${tag} prg regs via idx ${i}`);
            }
            w(R(0x8000, 0), 0xFF); w(R(0xA000, 0), 0xFF);
            checkPrg(t, [0xFF & pm, 0xFF & pm, n - 2, n - 1], `${tag} prg reg width`);
            w(R(0x8000, 0), 6); w(R(0xA000, 0), 7);
            // CHR: low nibble at even reg, high at odd reg; register pairs per 1K bank
            const bases = [0xB000, 0xB000, 0xC000, 0xC000, 0xD000, 0xD000, 0xE000, 0xE000];
            const expectChr = [0, 0, 0, 0, 0, 0, 0, 0];
            for (let b = 0; b < 8; b++) {
                const lo = (b * 5 + 3) & 0xF, hi = (b * 3 + 1) & (cfg.vrc4 ? 0x1F : 0x0F);
                w(R(bases[b], (b & 1) * 2), lo);
                w(R(bases[b], (b & 1) * 2 + 1), hi);
                expectChr[b] = (((hi << 4) | lo) >> shift);
            }
            checkChr(t, expectChr, `${tag} chr banks`);
            // high register written with unused bit 4 on VRC2
            w(R(0xB000, 1), 0x1F);
            const hi0 = cfg.vrc4 ? 0x1F : 0x0F;      // VRC4: 5 high bits, VRC2: 4
            expectChr[0] = (((hi0 << 4) | 3) >> shift);
            checkChr(t, expectChr, `${tag} chr high width`);
            w(R(0xB000, 0), 0xF7);  // upper nibble of the low reg ignored
            expectChr[0] = (((hi0 << 4) | 7) >> shift);
            checkChr(t, expectChr, `${tag} chr low nibble only`);
            // mirroring
            if (cfg.vrc4) {
                for (const [v, e] of [[0, 1], [1, 0], [2, 2], [3, 3]]) { w(R(0x9000, 0), v); eq(m.mirroring, e, `${tag} mirroring ${v}`); }
                w(R(0x9000, 0), 0xFC); eq(m.mirroring, 1, `${tag} mirroring uses 2 bits`);
            } else {
                w(R(0x9000, 0), 1); eq(m.mirroring, 0, `${tag} VRC2 horizontal`);
                w(R(0x9000, 0), 0); eq(m.mirroring, 1, `${tag} VRC2 vertical`);
                w(R(0x9000, 0), 2); eq(m.mirroring, 1, `${tag} VRC2 ignores bit 1`);
                w(R(0x9000, 0), 3); eq(m.mirroring, 0, `${tag} VRC2 bit 0 only`);
            }
            // PRG swap mode / WRAM (VRC4 only)
            if (cfg.vrc4) {
                w(R(0x9000, 2), 0x02);
                checkPrg(t, [n - 2, 7, 6, n - 1], `${tag} swap mode`);
                w(R(0x9000, 2), 0x00);
                checkPrg(t, [6, 7, n - 2, n - 1], `${tag} swap mode off`);
                w(R(0x9000, 2), 0x03); checkPrg(t, [n - 2, 7, 6, n - 1], `${tag} swap mode again`);
                w(R(0x9000, 2), 0x00);
                eq(m.cpuRead(0x6000), 0, 'ram off after $9002 bit0 = 0');
                w(0x6000, 0x99); eq(m.cpuRead(0x6000), 0, `${tag} wram disabled blocks write`);
                w(R(0x9000, 2), 0x01); eq(m.cpuRead(0x6000), 0, `${tag} wram re-enabled, disabled write was lost`);
                w(0x6000, 0x99); eq(m.cpuRead(0x6000), 0x99, `${tag} wram`);
                w(R(0x9000, 2), 0x00); w(R(0x9000, 2), 0x01); eq(m.cpuRead(0x6000), 0x99, `${tag} wram keeps data`);
            } else {
                w(R(0x9000, 2), 0x02); checkPrg(t, [6, 7, n - 2, n - 1], `${tag} VRC2 has no swap mode`);
                eq(typeof m.cpuClock, 'undefined', `${tag} no cpuClock on VRC2`);
                w(R(0xF000, 2), 0x06); w(R(0xF000, 0), 0); // no IRQ
                eq(t.nes.cpu.irqLine, 0, `${tag} VRC2 no irq`);
                // 1-bit latch instead of RAM; VRC2a grounds the read-back pin: bit 0 reads 0, the rest is open bus
                w(0x6001, 0x43); eq(m.cpuRead(0x6001), 0x60, `${tag} latch board: no RAM, bit 0 reads 0`);
                eq(m.cpuRead(0x6F00), 0x6E, `${tag} open bus above bit 0`); eq(m.cpuRead(0x7123), 0x71, `${tag} $7000 open bus`);
            }
            // a read of the register area never changes anything
            m.cpuRead(0x8000); m.cpuRead(R(0x9000, 3));
            checkPrg(t, cfg.vrc4 ? [6, 7, n - 2, n - 1] : [6, 7, n - 2, n - 1], `${tag} reads harmless`);
        }
    }
    // mapper 22 (VRC2a): CHR bank >> 1, exact values.  low reg $B000, high $B002 (A1 = idx bit 0)
    {
        const t = make(NEW, 'Mapper22', 128, 128, 0), m = t.m;
        m.cpuWrite(0xB000, 0x05); m.cpuWrite(0xB002, 0x00);   // CHR0 low=5 high=0? $B002 = A1 -> idx 1 on VRC2a
        // VRC2a: $B000 idx0 low CHR0; $B002 -> pin A0=CPU A1 -> idx 1 = high CHR0
        checkChr(t, [2, 0, 0, 0, 0, 0, 0, 0], 'M22 bank 5 >> 1 = 2');
        m.cpuWrite(0xB002, 0x03); // 0x35 >> 1 = 26
        checkChr(t, [26, 0, 0, 0, 0, 0, 0, 0], 'M22 bank 0x35 >> 1');
        m.cpuWrite(0xB001, 0x0F); m.cpuWrite(0xB003, 0x07); // CHR1 = 0x7F >> 1 = 63
        checkChr(t, [26, 63, 0, 0, 0, 0, 0, 0], 'M22 CHR1 via $B001/$B003');
    }
    // non power-of-two sizes: 96K PRG = 12 x 8K, 96K CHR
    {
        const t = make(NEW, 'Mapper23', 96, 96, 0), m = t.m;
        m.cpuWrite(0x8000, 13); m.cpuWrite(0xA000, 25);
        checkPrg(t, [1, 1, 10, 11], 'VRC4 non-pow2 prg');
        m.cpuWrite(0xB000, 0x0F); m.cpuWrite(0xB001, 0x07); // 0x7F = 127 % 96
        checkChr(t, [31, 0, 0, 0, 0, 0, 0, 0], 'VRC4 non-pow2 chr');
    }
    // NES 2.0 submappers pick the exact board
    const sub = (name, s, battery) => { const nes = fakeNes(), m = new NEW[name](nes); m.submapper = s; m.battery = !!battery;
        m.load(randBytes(128 * 1024, 5), randBytes(128 * 1024, 6), 1, false); return { m, nes }; };
    {
        const { m, nes } = sub('Mapper23', 3);                       // VRC2b: A0/A1, latch readable in bit 0
        eq(m.cpuRead(0x6000), 0x60, 'VRC2b latch power-on 0');
        m.cpuWrite(0x6000, 0xFF); eq(m.cpuRead(0x6000), 0x61, 'VRC2b latch set: $60 | 1'); eq(m.cpuRead(0x6100), 0x61, 'VRC2b latch at $6100');
        eq(m.cpuRead(0x7000), 0x70, 'VRC2b $7000 open bus only');
        m.cpuWrite(0x7000, 0); eq(m.cpuRead(0x6000), 0x61, 'VRC2b $7000 write does not reach the latch');
        m.cpuWrite(0x6FFF, 0xFE); eq(m.cpuRead(0x6000), 0x60, 'VRC2b latch cleared (bit 0 only)');
        nes.cpu.bus = 0xA5; eq(m.cpuRead(0x6000), 0xA4, 'VRC2b bits 7-1 follow the CPU data bus'); delete nes.cpu.bus;
        m.cpuWrite(0x6000, 1); const u = sub('Mapper23', 3); ok(u.m.loadState(JSON.parse(JSON.stringify(m.saveState()))), 'VRC2b state loads');
        eq(u.m.cpuRead(0x6000), 0x61, 'VRC2b latch survives a savestate');
        m.cpuWrite(0x9000, 3); eq(m.mirroring, 0, 'VRC2b mirroring bit 0 only');
        m.cpuWrite(0x8000, 6); m.cpuWrite(0x9002, 2); eq(m.prgMap[0], 6 << 13, 'VRC2b has no swap mode');
        m.cpuWrite(0xF000, 0); m.cpuWrite(0xF001, 0x0F); m.cpuWrite(0xF002, 6); m.cpuClock(400); eq(nes.cpu.irqLine, 0, 'VRC2b has no IRQ');
        m.cpuWrite(0x8004, 9); eq(m.prgMap[0], 9 << 13, 'VRC2b: $8004 is a mirror of $8000');
        m.cpuWrite(0xB000, 5); m.cpuWrite(0xB004, 9); eq(m.chrMap[0], 9 << 10, 'VRC2b ignores the VRC4e lines A2/A3 (index stays 0)');
    }
    { const { m } = sub('Mapper23', 3, true); m.cpuWrite(0x6001, 0x42); eq(m.cpuRead(0x6001), 0x42, 'VRC2b with battery flag: RAM, no latch'); }
    { const { m } = sub('Mapper25', 3); m.cpuWrite(0x6001, 0x42); eq(m.cpuRead(0x6001), 0x42, 'VRC2c (351948): RAM, no latch');
      m.cpuWrite(0xB000, 5); m.cpuWrite(0xB002, 1); eq(m.chrMap[0], 0x15 << 10, 'VRC2c: A1 selects the high nibble'); }
    { const { m } = sub('Mapper23', 2); m.cpuWrite(0xB000, 5); m.cpuWrite(0xB001, 1); eq(m.chrMap[0], 1 << 10, 'VRC4e ignores A0 (low nibble rewritten)');
      m.cpuWrite(0xB004, 1); eq(m.chrMap[0], 0x11 << 10, 'VRC4e: A2 selects the high bits');
      m.cpuWrite(0x6001, 0x42); eq(m.cpuRead(0x6001), 0x42, 'VRC4e has RAM'); }
    { const { m } = sub('Mapper21', 1); m.cpuWrite(0xB000, 5); m.cpuWrite(0xB040, 1); eq(m.chrMap[0], 1 << 10, 'VRC4a ignores A6 (low nibble rewritten)');
      m.cpuWrite(0xB002, 1); eq(m.chrMap[0], 0x11 << 10, 'VRC4a: A1'); }
    { const { m } = sub('Mapper21', 2); m.cpuWrite(0xB000, 5); m.cpuWrite(0xB002, 1); eq(m.chrMap[0], 1 << 10, 'VRC4c ignores A1 (low nibble rewritten)');
      m.cpuWrite(0xB040, 1); eq(m.chrMap[0], 0x11 << 10, 'VRC4c: A6'); }
    testVRC4Irq();
}

function ceilDiv(a, b) { return Math.floor((a + b - 1) / b); }

function testVRC4Irq() {
    // mapper 21, VRC4a lines: A1 -> idx bit0, A2 -> idx bit1  ($F000,$F002,$F004,$F006)
    const ra = i => regAddr(0xF000, i, [1, 2]);
    const mk = () => make(NEW, 'Mapper21', 128, 64, 0);
    const setLatch = (t, L) => { t.m.cpuWrite(ra(0), L & 0xF); t.m.cpuWrite(ra(1), L >> 4); };
    for (const L of [0xFF, 0xFE, 0xFD, 0xFC, 0xF0, 0x80, 0x01, 0x00]) {
        // cycle mode (M=1, E=1): fires after 256-L cycles
        let t = mk(); setLatch(t, L);
        t.m.cpuWrite(ra(2), 0x06);
        eq(cyclesToIrq(t, 400), 256 - L, `VRC4 cycle mode latch ${L}`);
        // scanline mode (M=0): clock k at cycle ceil(341*k/3), k = 256-L
        t = mk(); setLatch(t, L);
        t.m.cpuWrite(ra(2), 0x02);
        eq(cyclesToIrq(t, 40000), ceilDiv(341 * (256 - L), 3), `VRC4 scanline mode latch ${L}`);
    }
    // hand-derived scanline values (114,114,113 pattern)
    let t = mk(); setLatch(t, 0xFF); t.m.cpuWrite(ra(2), 2); eq(cyclesToIrq(t, 500), 114, 'VRC4 scanline latch FF = 114 cycles');
    t = mk(); setLatch(t, 0xFE); t.m.cpuWrite(ra(2), 2); eq(cyclesToIrq(t, 500), 228, 'VRC4 scanline latch FE = 228 cycles');
    t = mk(); setLatch(t, 0xFD); t.m.cpuWrite(ra(2), 2); eq(cyclesToIrq(t, 500), 341, 'VRC4 scanline latch FD = 341 cycles');
    // nothing happens while E = 0
    t = mk(); setLatch(t, 0xFF); t.m.cpuWrite(ra(2), 0x04);
    eq(cyclesToIrq(t, 2000), -1, 'VRC4 E=0 no irq');
    // granularity: multi-cycle chunks assert in the chunk containing the cycle
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x06);
    t.m.cpuClock(15); eq(irqOn(t), false, 'VRC4 chunk before'); t.m.cpuClock(1); eq(irqOn(t), true, 'VRC4 chunk exact 16');
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x06); t.m.cpuClock(7); t.m.cpuClock(7); t.m.cpuClock(7);
    eq(irqOn(t), true, 'VRC4 chunk of 7s crosses 16');
    t = mk(); setLatch(t, 0xFD); t.m.cpuWrite(ra(2), 0x02);
    for (let i = 0; i < 80; i++) t.m.cpuClock(7);   // 560 cycles: 4 counter clocks happened in between
    eq(irqOn(t), true, 'VRC4 scanline chunks');
    // reload continues counting: second IRQ after another 256-L cycles (A=1, ack keeps enabled)
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x07);
    eq(cyclesToIrq(t, 100), 16, 'VRC4 first irq');
    t.m.cpuWrite(ra(3), 0); eq(irqOn(t), false, 'VRC4 acknowledge clears line');
    eq(m4enabled(t), true, 'VRC4 A=1: enabled after ack');
    eq(cyclesToIrq(t, 100), 16, 'VRC4 second irq 16 cycles after the reload');
    // A=0: acknowledge disables
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x06);
    cyclesToIrq(t, 100); t.m.cpuWrite(ra(3), 0);
    eq(irqOn(t), false, 'VRC4 ack clears (A=0)'); eq(cyclesToIrq(t, 600), -1, 'VRC4 A=0: disabled after ack');
    // writing control acknowledges and restarts from the latch
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x06); cyclesToIrq(t, 100);
    t.m.cpuWrite(ra(2), 0x06); eq(irqOn(t), false, 'VRC4 control write acknowledges');
    eq(cyclesToIrq(t, 100), 16, 'VRC4 control write reloads counter');
    t.m.cpuWrite(ra(2), 0x00); eq(irqOn(t), false, 'VRC4 control E=0 clears');
    // latch written between enable and fire does not affect the running counter until reload
    t = mk(); setLatch(t, 0xF0); t.m.cpuWrite(ra(2), 0x06); t.m.cpuClock(5); setLatch(t, 0xFF);
    eq(cyclesToIrq(t, 100), 11, 'VRC4 latch change does not alter current count');
    // latch nibble writes are independent
    t = mk(); t.m.cpuWrite(ra(0), 0x0A); t.m.cpuWrite(ra(1), 0x05); eq(t.m.irq.latch, 0x5A, 'VRC4 latch nibbles');
    t.m.cpuWrite(ra(0), 0xFB); eq(t.m.irq.latch, 0x5B, 'VRC4 latch low nibble masked');
    // other address-line variants of mapper 21 (VRC4c: A6/A7) and 23 / 25 reach the IRQ regs too
    for (const [nm, lines] of [['Mapper21', [6, 7]], ['Mapper23', [0, 1]], ['Mapper23', [2, 3]], ['Mapper25', [1, 0]], ['Mapper25', [3, 2]]]) {
        const u = make(NEW, nm, 128, 64, 0);
        u.m.cpuWrite(regAddr(0xF000, 0, lines), 0x00); u.m.cpuWrite(regAddr(0xF000, 1, lines), 0x0F);
        u.m.cpuWrite(regAddr(0xF000, 2, lines), 0x06);
        eq(cyclesToIrq(u, 100), 16, `${nm} ${lines} irq regs`);
    }
    // reset / power on clears the line; savestate in the middle of a count
    t = mk(); setLatch(t, 0xC0); t.m.cpuWrite(ra(2), 0x02); t.m.cpuClock(1000);
    const st = JSON.parse(JSON.stringify(t.m.saveState()));
    const c1 = cyclesToIrq(t, 20000);
    const u = mk(); ok(u.m.loadState(st), 'VRC4 irq state loads');
    eq(cyclesToIrq(u, 20000), c1, 'VRC4 irq timing survives savestate');
}
function m4enabled(t) { return t.m.irq.enabled; }

// ---- VRC6 ----
function testVRC6() {
    for (const [name, swap] of [['Mapper24', false], ['Mapper26', true]]) {
        // independent address mapping: mapper 26 swaps A0 and A1
        const R = (base, i) => base | (swap ? ((i & 1) << 1) | (i >> 1) : i);
        const t = make(NEW, name, 256, 256, 0); // 16 x 16K / 32 x 8K PRG; 256 x 1K CHR
        const m = t.m, w = (a, v) => m.cpuWrite(a, v);
        const n = 32;
        eq(m.id, +name.slice(6), `${name} id`);
        checkPrg(t, [0, 1, 0, n - 1], `${name} power-on prg`);
        eq(m.mirroring, 0, `${name} header mirroring`);
        eq(m.cpuRead(0x6000), 0, `${name} prg ram off at power-on`);
        w(R(0x8000, 0), 5); checkPrg(t, [10, 11, 0, n - 1], `${name} 16K bank 5`);
        w(R(0x8000, 3), 0xF3); checkPrg(t, [6, 7, 0, n - 1], `${name} 16K bank 4 bits (0xF3 -> 3)`);
        for (let i = 0; i < 4; i++) { w(R(0xC000, i), 7 + i); checkPrg(t, [6, 7, 7 + i, n - 1], `${name} 8K bank via idx ${i}`); }
        w(R(0xC000, 0), 0xFF); checkPrg(t, [6, 7, 31, n - 1], `${name} 8K bank 5 bits`);
        // CHR mode 0: R0-R3 at $D000-$D003, R4-R7 at $E000-$E003
        for (let i = 0; i < 4; i++) { w(R(0xD000, i), 100 + i); w(R(0xE000, i), 200 + i); }
        checkChr(t, [100, 101, 102, 103, 200, 201, 202, 203], `${name} chr mode 0`);
        w(R(0xD000, 2), 0xFF); checkChr(t, [100, 101, 255, 103, 200, 201, 202, 203], `${name} chr 8 bit`);
        // $B003: PRG RAM enable and mirroring
        w(R(0xB000, 3), 0xA0); eq(m.mirroring, 1, `${name} MM=0 vertical`);
        w(0x6000, 0x3C); eq(m.cpuRead(0x6000), 0x3C, `${name} prg ram enabled`);
        w(R(0xB000, 3), 0x24); eq(m.mirroring, 0, `${name} MM=1 horizontal`);
        eq(m.cpuRead(0x6000), 0, `${name} prg ram disabled again`);
        w(0x6000, 0x11); w(R(0xB000, 3), 0xA8); eq(m.mirroring, 2, `${name} MM=2 single lower`);
        eq(m.cpuRead(0x6000), 0x3C, `${name} ram data kept, disabled write lost`);
        w(R(0xB000, 3), 0x2C); eq(m.mirroring, 3, `${name} MM=3 single upper`);
        // audio register writes must not disturb banking
        for (const b of [0x9000, 0xA000, 0xB000]) for (let i = 0; i < (b === 0x9000 ? 4 : 3); i++) w(R(b, i), 0xFF);
        checkPrg(t, [6, 7, 31, n - 1], `${name} prg unchanged by audio writes`);
        w(R(0xB000, 3), 0x2C);
        // IRQ: 8-bit latch at $F000, control $F001, ack $F002
        const mk = () => make(NEW, name, 128, 64, 0);
        for (const L of [0xFF, 0xFD, 0xF0, 0x40, 0x00]) {
            let u = mk(); u.m.cpuWrite(R(0xF000, 0), L); u.m.cpuWrite(R(0xF000, 1), 0x06);
            eq(cyclesToIrq(u, 400), 256 - L, `${name} cycle mode latch ${L}`);
            u = mk(); u.m.cpuWrite(R(0xF000, 0), L); u.m.cpuWrite(R(0xF000, 1), 0x02);
            eq(cyclesToIrq(u, 40000), ceilDiv(341 * (256 - L), 3), `${name} scanline mode latch ${L}`);
        }
        let u = mk(); u.m.cpuWrite(R(0xF000, 0), 0xF0); u.m.cpuWrite(R(0xF000, 1), 0x07);
        eq(cyclesToIrq(u, 100), 16, `${name} irq`);
        u.m.cpuWrite(R(0xF000, 2), 0); eq(irqOn(u), false, `${name} ack`);
        eq(cyclesToIrq(u, 100), 16, `${name} A=1 keeps running after ack`);
        u.m.cpuWrite(R(0xF000, 1), 0x00); eq(irqOn(u), false, `${name} disable clears`);
        u = mk(); u.m.cpuWrite(R(0xF000, 0), 0xF0); u.m.cpuWrite(R(0xF000, 1), 0x06); cyclesToIrq(u, 100);
        u.m.cpuWrite(R(0xF000, 2), 0); eq(cyclesToIrq(u, 600), -1, `${name} A=0 disabled after ack`);
        // non power-of-two PRG: 96K = 6 16K / 12 8K banks
        const v = make(NEW, name, 96, 96, 0);
        v.m.cpuWrite(R(0x8000, 0), 7); v.m.cpuWrite(R(0xC000, 0), 13);
        checkPrg(v, [14 % 12, 15 % 12, 1, 11], `${name} non-pow2 prg`);
    }
    // mapper 24 vs 26: register $x001 / $x002 trade places
    const a = make(NEW, 'Mapper24', 128, 128, 0), b = make(NEW, 'Mapper26', 128, 128, 0);
    a.m.cpuWrite(0xD001, 9); b.m.cpuWrite(0xD002, 9);
    eq(a.m.chrMap[1], 9 << 10, 'M24 $D001 = R1'); eq(b.m.chrMap[1], 9 << 10, 'M26 $D002 = R1');
    b.m.cpuWrite(0xD001, 5); eq(b.m.chrMap[2], 5 << 10, 'M26 $D001 = R2');
}

// ---- VRC6 expansion audio / CHR modes (expected values from the NESdev VRC6 audio spec) ----
function testVRC6Audio() {
    for (const [name, swap] of [['Mapper24', false], ['Mapper26', true]]) {
        const R = (base, i) => base | (swap ? ((i & 1) << 1) | (i >> 1) : i);
        const mk = () => make(NEW, name, 128, 128, 0).m;
        const P1 = (m, reg, v) => m.cpuWrite(R(0x9000, reg), v), P2 = (m, reg, v) => m.cpuWrite(R(0xA000, reg), v);
        const SAW = (m, reg, v) => m.cpuWrite(R(0xB000, reg), v), HALT = (m, v) => m.cpuWrite(R(0x9000, 3), v);
        // unit: one pulse at volume 15 in digitized mode, linear below that
        let m = mk();
        eq(m.audioOutput(), 0, `${name} silent at power-on`);
        P1(m, 0, 0x80 | 15); P1(m, 2, 0x80);
        const unit = m.audioOutput() / 15;
        ok(unit > 0, `${name} audio unit positive`);
        const lv = x => Math.round(x / unit);      // level in volume steps
        eq(lv(m.audioOutput()), 15, `${name} digitized vol 15`);
        P1(m, 0, 0x80 | 6); eq(lv(m.audioOutput()), 6, `${name} digitized vol 6 (linear)`);
        // full-scale comparable to the APU: one pulse at 15 ~ 0.149 of the mixer's 0..1 range
        ok(Math.abs(unit * 15 - 0.1488) < 0.01, `${name} pulse level near APU pulse`);
        // pulse: duty D, period f+1 CPU cycles per step, 16 steps counting DOWN from 15 (NESdev: "counting down from 15 to 0"); output high while step <= D
        for (const f of [0, 1, 5, 0x123]) for (const D of [0, 1, 3, 7]) {
            m = mk(); P1(m, 0, (D << 4) | 9); P1(m, 1, f & 0xFF); P1(m, 2, 0x80 | (f >> 8));
            let bad = 0;
            for (let c = 0; c < 40 * (f + 1) && c < 700; c++) {
                const step = (15 - Math.floor(c / (f + 1))) & 15;
                if (lv(m.audioOutput()) !== (step <= D ? 9 : 0)) bad++;
                m.cpuClock(1);
            }
            eq(bad, 0, `${name} pulse f=${f} duty=${D} waveform`);
        }
        // high fraction per period = (D+1)/16
        m = mk(); P1(m, 0, (5 << 4) | 15); P1(m, 1, 3); P1(m, 2, 0x80);
        let high = 0; for (let c = 0; c < 4 * 16 * 16; c++) { if (m.audioOutput() > 0) high++; m.cpuClock(1); }
        eq(high, 4 * 16 * 16 * 6 / 16, `${name} duty 5 = 6/16 high`);
        // digitized mode ignores duty and period
        m = mk(); P1(m, 0, 0x80 | (0 << 4) | 11); P1(m, 1, 0); P1(m, 2, 0x80);
        let allSame = true; for (let c = 0; c < 100; c++) { if (lv(m.audioOutput()) !== 11) allSame = false; m.cpuClock(1); }
        ok(allSame, `${name} digitized mode constant`);
        // E=0 silences, and re-enabling restarts at step 0
        m = mk(); P1(m, 0, (7 << 4) | 12); P1(m, 1, 0); P1(m, 2, 0x80); m.cpuClock(10);
        P1(m, 2, 0x00); eq(m.audioOutput(), 0, `${name} pulse disabled silent`); m.cpuClock(50); eq(m.audioOutput(), 0, `${name} stays silent`);
        P1(m, 2, 0x80); eq(m.audioOutput(), 0, `${name} re-enable restarts at the beginning (step 15, low)`);
        m.cpuClock(8); eq(lv(m.audioOutput()), 12, `${name} step 7 reached after 8 clocks (high)`);
        // pulse 2 is independent; sum is linear
        m = mk(); P1(m, 0, 0x80 | 7); P1(m, 2, 0x80); P2(m, 0, 0x80 | 5); P2(m, 2, 0x80);
        eq(lv(m.audioOutput()), 12, `${name} pulse1 + pulse2 sum`);
        P2(m, 2, 0); eq(lv(m.audioOutput()), 7, `${name} pulse2 off`);
        // frequency halt: nothing advances, output frozen; resumes afterwards
        m = mk(); P1(m, 0, (7 << 4) | 8); P1(m, 1, 0); P1(m, 2, 0x80); m.cpuClock(4);   // step 11 -> low
        eq(m.audioOutput(), 0, `${name} before halt: step 11 low`);
        HALT(m, 1); m.cpuClock(5000); eq(m.audioOutput(), 0, `${name} halted: no change`);
        HALT(m, 0); m.cpuClock(4); eq(lv(m.audioOutput()), 8, `${name} resumed: step 7 after 4 more clocks`);
        // frequency scaling: bit1 = x16 (period >> 4), bit2 = x256 (>> 8); measure rising-edge spacing = 16 steps
        for (const [bits, sh] of [[0, 0], [2, 4], [4, 8], [6, 8]]) {
            const f = 0x2A7;
            m = mk(); HALT(m, bits); P1(m, 0, (7 << 4) | 15); P1(m, 1, f & 0xFF); P1(m, 2, 0x80 | (f >> 8));
            const edges = []; let prev = m.audioOutput();
            const period = (f >> sh) + 1;
            for (let c = 1; c < 60 * 16 * period + 3000 && edges.length < 3; c++) {
                m.cpuClock(1); const cur = m.audioOutput();
                if (cur > 0 && prev === 0) edges.push(c); prev = cur;
            }
            eq(edges.length, 3, `${name} scale ${bits} edges found`);
            eq(edges[2] - edges[1], 16 * period, `${name} scale bits=${bits}: rising edge spacing 16*((f>>${sh})+1)`);
        }
        // sawtooth: accumulator += A on every 2nd clock (clocks 2,4,..,12), cleared on the 14th; output acc >> 3
        const sawRef = (A, c) => { let acc = 0; for (let i = 1; i <= c; i++) { const k = ((i - 1) % 14) + 1; if (k === 14) acc = 0; else if (k % 2 === 0) acc = (acc + A) & 255; } return acc >> 3; };
        for (const [A, f] of [[1, 0], [42, 0], [63, 0], [13, 2], [20, 5]]) {
            m = mk(); SAW(m, 0, A); SAW(m, 1, f & 0xFF); SAW(m, 2, f >> 8); m.cpuClock(1);   // flush the free-running divider
            SAW(m, 2, 0x80 | (f >> 8));
            let bad = 0;
            for (let c = 0; c <= 14 * (f + 1) * 3; c++) {
                const clocks = Math.floor(c / (f + 1));
                if (lv(m.audioOutput()) !== sawRef(A, clocks)) bad++;
                m.cpuClock(1);
            }
            eq(bad, 0, `${name} saw A=${A} f=${f} sequence`);
        }
        m = mk(); SAW(m, 0, 42); SAW(m, 2, 0x80); m.cpuClock(12); eq(lv(m.audioOutput()), (42 * 6) >> 3, `${name} saw peak = 6*A >> 3 = 31`);
        m.cpuClock(2); eq(m.audioOutput(), 0, `${name} saw reset on 14th clock`);
        m.cpuClock(2); eq(lv(m.audioOutput()), 42 >> 3, `${name} saw restarts`);
        SAW(m, 2, 0); eq(m.audioOutput(), 0, `${name} saw disabled`);
        // E=0 does not reset the saw divider ("the first step of the reset saw may appear shortened"):
        // divider period 10, 3 cycles run, E toggled -> steps follow at +7 and +17 (first accumulator add)
        m = mk(); SAW(m, 0, 8); SAW(m, 1, 9); SAW(m, 2, 0); m.cpuClock(1); SAW(m, 2, 0x80); m.cpuClock(3);
        SAW(m, 2, 0); SAW(m, 2, 0x80); m.cpuClock(16); eq(m.audioOutput(), 0, `${name} saw divider kept across E toggle: no add yet`);
        m.cpuClock(1); eq(lv(m.audioOutput()), 1, `${name} saw first add arrives after 7+10 cycles`);
        // all three channels mix linearly; saw is also halted by $9003
        m = mk(); P1(m, 0, 0x80 | 15); P1(m, 2, 0x80); P2(m, 0, 0x80 | 15); P2(m, 2, 0x80);
        SAW(m, 0, 42); SAW(m, 2, 0x80); m.cpuClock(12);
        eq(lv(m.audioOutput()), 30 + 31, `${name} p1+p2+saw = 61 steps`);
        HALT(m, 1); m.cpuClock(1000); eq(lv(m.audioOutput()), 61, `${name} saw halted too`);
        // savestate round trip mid-waveform, then identical continuation; old states (no audio) load
        m = mk(); P1(m, 0, (3 << 4) | 13); P1(m, 1, 3); P1(m, 2, 0x80); SAW(m, 0, 17); SAW(m, 1, 1); SAW(m, 2, 0x80);
        P2(m, 0, (6 << 4) | 5); P2(m, 1, 9); P2(m, 2, 0x81);
        for (let i = 0; i < 123; i++) m.cpuClock(1 + (i % 7));
        const st = JSON.parse(JSON.stringify(m.saveState()));
        const m2 = mk(); ok(m2.loadState(st), `${name} audio state accepted`);
        eq(m2.audioOutput(), m.audioOutput(), `${name} output after load`);
        let diffs = 0; for (let i = 0; i < 400; i++) { const c = 1 + (i % 5); m.cpuClock(c); m2.cpuClock(c); if (m.audioOutput() !== m2.audioOutput()) diffs++; }
        eq(diffs, 0, `${name} audio continues identically after load`);
        const old = JSON.parse(JSON.stringify(st)); delete old.regs.audio;
        const m3 = mk(); ok(m3.loadState(old), `${name} pre-audio state loads`); eq(m3.audioOutput(), 0, `${name} pre-audio state: silent`);
        m3.cpuClock(100);
    }
}

function testVRC6Chr() {
    for (const [name, swap] of [['Mapper24', false], ['Mapper26', true]]) {
        const R = (base, i) => base | (swap ? ((i & 1) << 1) | (i >> 1) : i);
        const t = make(NEW, name, 128, 256, 0), m = t.m, w = (a, v) => m.cpuWrite(a, v);
        const vals = [101, 50, 7, 200, 10, 11, 12, 13];
        for (let i = 0; i < 4; i++) { w(R(0xD000, i), vals[i]); w(R(0xE000, i), vals[4 + i]); }
        checkChr(t, vals, `${name} mode 0`);
        w(R(0xB000, 3), 0x21); checkChr(t, [100, 101, 50, 51, 6, 7, 200, 201], `${name} mode 1: 2K banks R0-R3, A10 from the PPU`);
        w(R(0xB000, 3), 0x01); checkChr(t, [101, 101, 50, 50, 7, 7, 200, 200], `${name} mode 1, bit 5 clear: A10 from the register`);
        w(R(0xB000, 3), 0x22); checkChr(t, [101, 50, 7, 200, 10, 11, 10, 11], `${name} mode 2: R0-R3 1K + R4,R5 2K`);
        w(R(0xB000, 3), 0x02); checkChr(t, [101, 50, 7, 200, 10, 10, 11, 11], `${name} mode 2, bit 5 clear`);
        w(R(0xB000, 3), 0x23); checkChr(t, [101, 50, 7, 200, 10, 11, 10, 11], `${name} mode 3`);
        w(R(0xD000, 0), 4); checkChr(t, [4, 50, 7, 200, 10, 11, 10, 11], `${name} register write re-banks in mode 3`);
        w(R(0xB000, 3), 0x20); checkChr(t, [4, 50, 7, 200, 10, 11, 12, 13], `${name} back to mode 0`);
        w(R(0xB000, 3), 0xA4); eq(m.mirroring, 0, `${name} mirroring bits live in mode 0`);
        w(R(0xB000, 3), 0xA1); eq(m.mirroring, 1, `${name} mode 1: R4-R7 bit 0 = 0,1,0,1 -> vertical`);
        ok(m.loadState(JSON.parse(JSON.stringify(m.saveState()))), `${name} chr mode survives savestate`);
        checkChr(t, [4, 5, 50, 51, 6, 7, 200, 201], `${name} mode 1 after state load`);
        // nametables (NESdev VRC6 table); R4-R7 = 10, 11, 12, 13.  ntMap: offsets into [CIRAM 4K | CHR]
        const nt = (b003, banks, tag) => {
            w(R(0xB000, 3), b003); eq(m.mirroring, 5, `${name} ${tag}: mapper-defined nametables`);
            for (let i = 0; i < 4; i++) eq(m.ntMap[i], 4096 + banks[i] * 1024, `${name} ${tag} nametable ${i}`);
            eq(m.ntReadOnly, 15, `${name} ${tag} read-only`);
        };
        nt(0x30, [12, 13, 12, 13], 'ROM mode 0 MM0'); nt(0x34, [12, 12, 13, 13], 'ROM mode 0 MM1');
        nt(0x38, [12, 12, 12, 12], 'ROM mode 0 MM2'); nt(0x3C, [13, 13, 13, 13], 'ROM mode 0 MM3');
        nt(0x33, [12, 12, 13, 13], 'ROM mode 3 MM0'); nt(0x37, [12, 13, 12, 13], 'ROM mode 3 MM1');
        nt(0x3B, [13, 13, 13, 13], 'ROM mode 3 MM2'); nt(0x3F, [12, 12, 12, 12], 'ROM mode 3 MM3');
        nt(0x31, [10, 11, 12, 13], 'ROM mode 1'); nt(0x11, [10, 11, 12, 13], 'ROM mode 1, bit 5 clear');
        nt(0x32, [12, 13, 12, 13], 'ROM mode 2 MM0'); nt(0x36, [12, 12, 13, 13], 'ROM mode 2 MM1');
        nt(0x10, [12, 12, 13, 13], 'ROM mode 0 MM0, bit 5 clear'); nt(0x14, [12, 13, 12, 13], 'ROM mode 0 MM1, bit 5 clear');
        nt(0x13, [12, 13, 12, 13], 'ROM mode 3 MM0, bit 5 clear'); nt(0x17, [12, 12, 13, 13], 'ROM mode 3 MM1, bit 5 clear');
        w(R(0xE000, 3), 77); eq(m.ntMap[3], 4096 + 77 * 1024, `${name} R7 write moves the nametable`); w(R(0xE000, 3), 13);
        // CIRAM: bit 0 of the selected bank is the page
        w(R(0xB000, 3), 0x00); eq(m.mirroring, 0, `${name} CIRAM mode 0 bit 5 clear: R6,R6,R7,R7 -> pages 0,0,1,1 (horizontal)`);
        w(R(0xB000, 3), 0x28); eq(m.mirroring, 2, `${name} CIRAM mode 0 MM2 single lower`);
        w(R(0xB000, 3), 0x2F); eq(m.mirroring, 2, `${name} CIRAM mode 3 MM3 = even only`);
        w(R(0xB000, 3), 0x2B); eq(m.mirroring, 3, `${name} CIRAM mode 3 MM2 = odd only`);
        w(R(0xE000, 1), 10); w(R(0xE000, 2), 11); w(R(0xE000, 3), 10);           // R4-R7 = 10, 10, 11, 10
        w(R(0xB000, 3), 0x21); eq(m.mirroring, 5, `${name} CIRAM mode 1 with pages 0,0,1,0: not a standard layout`);
        eq([...m.ntMap].join(), '0,0,1024,0', `${name} CIRAM pages`); eq(m.ntReadOnly, 0, `${name} CIRAM writable`);
        const st5 = JSON.parse(JSON.stringify(m.saveState()));
        const u5 = make(NEW, name, 128, 256, 0); ok(u5.m.loadState(st5), `${name} nametable state loads`);
        eq(u5.m.mirroring, 5, `${name} nametable layout survives a savestate`); eq([...u5.m.ntMap].join(), '0,0,1024,0', `${name} ntMap after state load`);
        // the header mirroring stays until $B003 is written
        const h = make(NEW, name, 128, 256, 1); h.m.cpuWrite(R(0xE000, 2), 1); eq(h.m.mirroring, 1, `${name} header mirroring until $B003`);
    }
}

// ---- Sunsoft 5B audio ----
function test5BAudio() {
    const mk = () => make(NEW, 'Mapper69', 128, 128, 0).m;
    const reg = (m, r, v) => { m.cpuWrite(0xC000, r); m.cpuWrite(0xE000, v); };
    const period = (m, c, p) => { reg(m, c * 2, p & 0xFF); reg(m, c * 2 + 1, p >> 8); };
    // DC level of channel A with tone and noise both disabled (output held high) at each volume
    const dc = v => { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, v); return m.audioOutput(); };
    eq(dc(0), 0, '5B volume 0 silent');
    let prev = 0;
    for (let v = 1; v < 16; v++) {
        const x = dc(v);
        ok(x > prev, `5B volume table monotonic at ${v}`);
        if (v >= 2) ok(Math.abs(x / prev - Math.SQRT2) < 1e-6, `5B volume step ${v - 1}->${v} is 3 dB`);
        prev = x;
    }
    ok(Math.abs(dc(15) - 0.1488) < 0.01, '5B full-scale channel comparable to an APU pulse');
    eq(dc(0x10 | 15), 0, '5B volume bit 4 selects the envelope (idle envelope = level 0), not the fixed volume');
    // tone: toggles every 16*P CPU cycles (P=0 behaves as 1); only mixer-enabled channels
    for (const P of [1, 2, 3, 17, 0x123, 0xFFF, 0]) {
        const m = mk(); reg(m, 7, 0x38); reg(m, 8, 15); period(m, 0, P);
        const eff = P || 1;
        const edges = []; let last = m.audioOutput();
        for (let c = 1; c < 16 * eff * 6 + 100 && edges.length < 5; c++) {
            m.cpuClock(1); const cur = m.audioOutput();
            if (cur !== last) edges.push(c); last = cur;
        }
        eq(edges.length, 5, `5B tone P=${P} edges`);
        for (let i = 1; i < edges.length; i++) eq(edges[i] - edges[i - 1], 16 * eff, `5B tone P=${P} half period = 16*P`);
    }
    // batched clocking gives the same result as single cycles
    { const a = mk(), b = mk(); for (const m of [a, b]) { reg(m, 7, 0x38); reg(m, 8, 15); period(m, 0, 5); }
      let bad = 0; for (let i = 0; i < 300; i++) { for (let k = 0; k < 7; k++) a.cpuClock(1); b.cpuClock(7); if (a.audioOutput() !== b.audioOutput()) bad++; }
      eq(bad, 0, '5B batched vs single-cycle clocking'); }
    // mixer: a channel with tone disabled does not toggle; each channel has its own period and enable bit
    { const m = mk(); reg(m, 7, 0x38 | 0x02); reg(m, 8, 15); reg(m, 9, 0); reg(m, 10, 0); period(m, 0, 1); period(m, 1, 1);
      let toggles = 0, last = m.audioOutput(); for (let c = 0; c < 2000; c++) { m.cpuClock(1); if (m.audioOutput() !== last) toggles++; last = m.audioOutput(); }
      ok(toggles > 100, '5B channel A toggles with tone enabled (B tone disabled, volume 0)'); }
    { const m = mk(); reg(m, 7, 0x38); reg(m, 8, 0); reg(m, 9, 10); reg(m, 10, 0); period(m, 0, 1); period(m, 1, 2);
      const seen = new Set(); for (let c = 0; c < 400; c++) { m.cpuClock(1); seen.add(m.audioOutput()); }
      eq(seen.size, 2, '5B only channel B (volume 10) contributes: two levels'); eq(Math.min(...seen), 0, '5B channel B low = 0');
      ok(Math.abs(Math.max(...seen) - dc(10)) < 1e-12, '5B channel B high = DAC(10)'); }
    // channels sum
    { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 15); reg(m, 9, 12); reg(m, 10, 9);
      ok(Math.abs(m.audioOutput() - (dc(15) + dc(12) + dc(9))) < 1e-12, '5B channels add'); }
    // register select high nibble must be 0 for data writes
    { const m = mk(); reg(m, 7, 0x3F); reg(m, 0x18, 15); eq(m.audioOutput(), 0, '5B select with high nibble set ignores data');
      reg(m, 8, 15); ok(m.audioOutput() > 0, '5B select 8 works'); }
    // noise: 17-bit LFSR, taps bits 0 and 3, shifted every 2*NP*16 CPU cycles; channel A noise only
    for (const NP of [1, 3]) {
        const m = mk(); reg(m, 7, 0x37 | 0x00); reg(m, 8, 15); reg(m, 6, NP);
        let lfsr = 1; const exp = [], got = [];
        const hi = dc(15);
        for (let i = 0; i < 40; i++) { exp.push(lfsr & 1); lfsr = (lfsr >> 1) | (((lfsr ^ (lfsr >> 3)) & 1) << 16); }
        // sample just after each shift boundary (cycle k * 32*NP; initial state is held until the first shift)
        for (let i = 0; i < 40; i++) { got.push(Math.abs(m.audioOutput() - hi) < 1e-12 ? 1 : 0); m.cpuClock(32 * NP); }
        eq(got.join(''), exp.join(''), `5B noise sequence NP=${NP}`);
    }
    // envelope (NESdev): channel volume bit 4 selects the 5-bit envelope; one of 32 steps every 16*P CPU cycles;
    // shapes $00-$0F from the CAaH table; level 0/1 silent, 1.5 dB per level; write to $0D restarts
    {
        const U = 0.1488;                                       // level 31 = one APU pulse at 15
        const dac = L => L < 2 ? 0 : U * Math.pow(2, -(31 - L) / 4);
        const down = Array.from({ length: 32 }, (_, i) => 31 - i), up = Array.from({ length: 32 }, (_, i) => i);
        const zeros = Array(32).fill(0), highs = Array(32).fill(31);
        const expected = s => {
            const C = s & 8, A = s & 4;
            let first = A ? up : down, seq = first.slice();
            if (!C) return seq.concat(zeros, zeros, zeros);                    // 0-7: one ramp, then silence
            const kind = { 8: 'rep', 9: 'h0', 10: 'alt', 11: 'h31', 12: 'rep', 13: 'h31', 14: 'alt', 15: 'h0' }[s];
            if (kind === 'h0') return seq.concat(zeros, zeros, zeros);
            if (kind === 'h31') return seq.concat(highs, highs, highs);
            if (kind === 'rep') return seq.concat(first, first, first);
            const other = A ? down : up;                                       // alternate: ramps reverse each time
            return seq.concat(other, first, other);
        };
        for (const s of Array.from({ length: 16 }, (_, i) => i)) for (const P of [1, 3]) {
            const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 11, P); reg(m, 12, 0); reg(m, 13, s);
            const exp = expected(s); let bad = 0, first = -1;
            m.cpuClock(5);
            for (let k = 0; k < exp.length; k++) {
                if (Math.abs(m.audioOutput() - dac(exp[k])) > 1e-12) { bad++; if (first < 0) first = k; }
                m.cpuClock(16 * P);
            }
            eq(bad, 0, `5B envelope shape $${s.toString(16)} P=${P} sequence (first mismatch step ${first})`);
        }
        // period 0 behaves as 1; 16-bit period (high byte used)
        { const a = mk(), b = mk();
          for (const [m, p] of [[a, 0], [b, 1]]) { reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 11, p); reg(m, 13, 8); }
          let bad = 0; for (let i = 0; i < 400; i++) { a.cpuClock(7); b.cpuClock(7); if (a.audioOutput() !== b.audioOutput()) bad++; }
          eq(bad, 0, '5B envelope period 0 = 1'); }
        { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 11, 0); reg(m, 12, 1); reg(m, 13, 8);   // P = 256
          m.cpuClock(16 * 256 - 1); ok(Math.abs(m.audioOutput() - dac(31)) < 1e-12, '5B envelope P=256 still at the first level just before step');
          m.cpuClock(1); ok(Math.abs(m.audioOutput() - dac(30)) < 1e-12, '5B envelope P=256 steps after 16*256 cycles'); }
        // restart on $0D write; fixed volume ignores the envelope; envelope runs while unused
        { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 9, 15); reg(m, 11, 1); reg(m, 13, 0x0C);
          m.cpuClock(16 * 10 + 5); ok(Math.abs(m.audioOutput() - (dac(10) + dac(31))) < 1e-12, '5B envelope A at level 10 + fixed volume 15 on B');
          reg(m, 13, 0x0C); ok(Math.abs(m.audioOutput() - (dac(0) + dac(31))) < 1e-12, '5B envelope restarts from 0 (up shape) on $0D write'); }
        // envelope level uses the 1.5 dB curve; fixed volume V equals envelope level 2V+1
        { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 11, 0xFF); reg(m, 12, 0xFF); reg(m, 13, 0x0D); m.cpuClock(1);
          eq(m.audioOutput(), 0, '5B envelope shape D starts at level 0 (silent)');
          ok(Math.abs(dac(31) / dac(30) - Math.pow(2, 0.25)) < 1e-9 && Math.abs(dac(2 * 7 + 1) - dc(7)) < 1e-12, '5B fixed volume 7 = envelope level 15'); }
        // envelope with tone/noise gating uses the same mixer rules
        { const m = mk(); reg(m, 7, 0x38); reg(m, 8, 0x10); reg(m, 11, 0xFF); reg(m, 12, 0xFF); reg(m, 13, 0x0F); period(m, 0, 1);
          const seen = new Set(); for (let c = 0; c < 200; c++) { m.cpuClock(1); seen.add(m.audioOutput()); }
          eq(seen.size, 1, '5B envelope shape F holds at 0: tone output stays silent'); }
    }
    // savestate
    { const m = mk(); reg(m, 7, 0x30); reg(m, 8, 15); reg(m, 9, 9); period(m, 0, 7); period(m, 1, 11); reg(m, 6, 5);
      for (let i = 0; i < 200; i++) m.cpuClock(1 + (i % 7));
      const st = JSON.parse(JSON.stringify(m.saveState())); const m2 = mk(); ok(m2.loadState(st), '5B state accepted');
      eq(m2.audioOutput(), m.audioOutput(), '5B output after load');
      let bad = 0; for (let i = 0; i < 600; i++) { const c = 1 + (i % 6); m.cpuClock(c); m2.cpuClock(c); if (m.audioOutput() !== m2.audioOutput()) bad++; }
      eq(bad, 0, '5B continues identically after load');
      const old = JSON.parse(JSON.stringify(st)); delete old.regs.audio; const m3 = mk(); ok(m3.loadState(old), '5B pre-audio state loads');
      eq(m3.audioOutput(), 0, '5B pre-audio state silent'); m3.cpuClock(100);
      const noEnv = JSON.parse(JSON.stringify(st)); delete noEnv.regs.audio.env;
      const m4 = mk(); ok(m4.loadState(noEnv), '5B state without envelope fields loads'); eq(m4.audioOutput(), m2.audioOutput(), '5B load without env keeps the tone/noise output'); m4.cpuClock(100); }
    // envelope state round trip mid-ramp
    { const m = mk(); reg(m, 7, 0x3F); reg(m, 8, 0x10); reg(m, 9, 0x10); reg(m, 11, 3); reg(m, 13, 0x0A);
      for (let i = 0; i < 300; i++) m.cpuClock(1 + (i % 4));
      const st = JSON.parse(JSON.stringify(m.saveState())); const m2 = mk(); ok(m2.loadState(st), '5B envelope state accepted');
      eq(m2.audioOutput(), m.audioOutput(), '5B envelope output after load');
      let bad = 0; for (let i = 0; i < 3000; i++) { const c = 1 + (i % 9); m.cpuClock(c); m2.cpuClock(c); if (m.audioOutput() !== m2.audioOutput()) bad++; }
      eq(bad, 0, '5B envelope continues identically after load'); }
    // mappers without expansion audio expose no hook (no per-cycle cost)
    eq(typeof make(NEW, 'Mapper4', 128, 128, 0).m.audioOutput, 'undefined', 'MMC3 has no audio hook');
    eq(typeof make(NEW, 'Mapper21', 128, 128, 0).m.audioOutput, 'undefined', 'VRC4 has no audio hook');
}

// ---- Sunsoft FME-7 ----
function testFME7() {
    const mk = (p, c) => make(NEW, 'Mapper69', p || 256, c || 256, 1); // 32 x 8K PRG, 256 x 1K CHR
    const t = mk(), m = t.m;
    const cmd = (c, v) => { m.cpuWrite(0x8000, c); m.cpuWrite(0xA000, v); };
    const n = 32;
    eq(m.id, 69, 'FME7 id');
    checkPrg(t, [0, 0, 0, n - 1], 'FME7 power-on prg');
    checkChr(t, [0, 0, 0, 0, 0, 0, 0, 0], 'FME7 power-on chr');
    eq(m.mirroring, 1, 'FME7 header mirroring');
    for (let i = 0; i < 8; i++) cmd(i, 50 + i * 20);
    checkChr(t, [50, 70, 90, 110, 130, 150, 170, 190], 'FME7 chr 1K banks (cmd 0-7)');
    cmd(9, 5); cmd(10, 6); cmd(11, 7);
    checkPrg(t, [5, 6, 7, n - 1], 'FME7 prg cmd 9/A/B');
    cmd(9, 0xFF); checkPrg(t, [31, 6, 7, n - 1], 'FME7 prg 6 bits (0x3F % 32)');
    cmd(9, 5);
    // command register uses the low nibble only; $A000-$BFFF mirrors parameter
    m.cpuWrite(0x9FFF, 0xF2); m.cpuWrite(0xBFFF, 33); checkChr(t, [50, 70, 33, 110, 130, 150, 170, 190], 'FME7 cmd nibble / mirror');
    m.cpuWrite(0x8000, 0x2A); m.cpuWrite(0xA000, 12); checkPrg(t, [5, 12, 7, n - 1], 'FME7 cmd 0x2A masked to A');
    // mirroring
    for (const [v, e] of [[0, 1], [1, 0], [2, 2], [3, 3], [0xFE, 2]]) { cmd(12, v); eq(m.mirroring, e, `FME7 mirroring ${v}`); }
    // $6000 area: ROM
    cmd(8, 3);
    eq(m.cpuRead(0x6000), t.prg[3 * 8192], 'FME7 $6000 ROM bank 3'); eq(m.cpuRead(0x7FFF), t.prg[3 * 8192 + 0x1FFF], 'FME7 $7FFF ROM');
    m.cpuWrite(0x6000, 0x55); eq(m.cpuRead(0x6000), t.prg[3 * 8192], 'FME7 ROM at $6000 not writable');
    cmd(8, 0x3F); eq(m.cpuRead(0x6123), t.prg[31 * 8192 + 0x123], 'FME7 ROM bank 63 wraps (63 % 32)');
    cmd(8, 0x40 | 0x80 | 2);   // RAM, enabled (bank bits ignored)
    m.cpuWrite(0x6000, 0x55); m.cpuWrite(0x7FFF, 0x66);
    eq(m.cpuRead(0x6000), 0x55, 'FME7 RAM enabled'); eq(m.cpuRead(0x7FFF), 0x66, 'FME7 RAM end');
    ok(m.prgRam.length === 8192 && m.prgRam[0] === 0x55, 'FME7 prgRam is the stable array');
    cmd(8, 0x40);               // RAM selected, disabled -> open bus
    eq(m.cpuRead(0x6000), 0, 'FME7 RAM disabled reads open bus (0)');
    m.cpuWrite(0x6000, 0x77);
    cmd(8, 0x80 | 0x40); eq(m.cpuRead(0x6000), 0x55, 'FME7 RAM disabled write lost, data kept');
    cmd(8, 0x80);              // ROM select with enable bit: still ROM bank 0
    eq(m.cpuRead(0x6000), t.prg[0], 'FME7 ROM select ignores RAM-enable');
    m.cpuWrite(0x6000, 0x12); cmd(8, 0xC0); eq(m.cpuRead(0x6000), 0x55, 'FME7 ROM-mode write did not touch RAM');
    // $C000-$FFFF = 5B audio: must not disturb banking / mirroring / IRQ regs
    const before = JSON.stringify([m.chrReg, m.prgReg, m.lowReg, m.irqCtl, m.irqCounter, m.command]);
    m.cpuWrite(0xC000, 0x07); m.cpuWrite(0xE000, 0xFF); m.cpuWrite(0xFFFF, 1);
    eq(JSON.stringify([m.chrReg, m.prgReg, m.lowReg, m.irqCtl, m.irqCounter, m.command]), before, 'FME7 audio writes leave mapper regs alone');
    // IRQ: counter wraps 0000 -> FFFF after N+1 cycles
    const irqSetup = (N, ctl) => { const u = mk(); const c = (x, v) => { u.m.cpuWrite(0x8000, x); u.m.cpuWrite(0xA000, v); };
        c(14, N & 0xFF); c(15, N >> 8); c(13, ctl); return u; };
    for (const N of [0, 1, 2, 15, 255, 256, 1000, 0x1234]) {
        const u = irqSetup(N, 0x81);
        eq(cyclesToIrq(u, 0x2000), N + 1, `FME7 irq after N+1 cycles (N=${N})`);
        eq(u.m.irqCounter, 0xFFFF, `FME7 counter wrapped to FFFF (N=${N})`);
    }
    let u = irqSetup(5, 0x01);  // IRQ enabled, counter disabled
    eq(cyclesToIrq(u, 100), -1, 'FME7 counter-enable off: no irq'); eq(u.m.irqCounter, 5, 'FME7 counter holds when disabled');
    u = irqSetup(5, 0x80);       // counter enabled, IRQ disabled
    eq(cyclesToIrq(u, 100), -1, 'FME7 irq-enable off: no irq'); eq(u.m.irqCounter, (5 - 100) & 0xFFFF, 'FME7 counter free-runs');
    u = irqSetup(10, 0x81);
    u.m.cpuClock(5); eq(irqOn(u), false, 'FME7 no irq mid-count'); u.m.cpuClock(5); eq(irqOn(u), false, 'FME7 no irq at counter 0');
    u.m.cpuClock(1); eq(irqOn(u), true, 'FME7 irq on wrap');
    u.m.cpuClock(50); eq(irqOn(u), true, 'FME7 line stays until acknowledged');
    u.m.cpuWrite(0x8000, 13); u.m.cpuWrite(0xA000, 0x81); eq(irqOn(u), false, 'FME7 write to $D acknowledges');
    // counter = (10 - 61) & 0xFFFF = 65485 -> wraps after 65486 more cycles
    eq(cyclesToIrq(u, 70000), 65486, 'FME7 counter keeps running after ack');
    // multi-cycle chunks
    u = irqSetup(20, 0x81); u.m.cpuClock(7); u.m.cpuClock(7); u.m.cpuClock(7); eq(irqOn(u), true, 'FME7 chunks of 7 cross 21');
    u = irqSetup(20, 0x81); u.m.cpuClock(20); eq(irqOn(u), false, 'FME7 chunk exactly N: not yet');
    // acknowledge by writing $D with IRQ disabled; counter regs readable via state
    u = irqSetup(3, 0x81); cyclesToIrq(u, 10); u.m.cpuWrite(0x8000, 13); u.m.cpuWrite(0xA000, 0x00);
    eq(irqOn(u), false, 'FME7 ack + disable'); u.m.cpuClock(100000 & 0xFFFF); eq(irqOn(u), false, 'FME7 disabled stays quiet');
    // non power-of-two PRG: 96K = 12 banks, last = 11, bank 13 -> 1
    const v = mk(96, 96); v.m.cpuWrite(0x8000, 9); v.m.cpuWrite(0xA000, 13); v.m.cpuWrite(0x8000, 10); v.m.cpuWrite(0xA000, 12);
    checkPrg(v, [1, 0, 0, 11], 'FME7 non-pow2 prg');
}

// ======================= savestate round trips ==============================
const CONFIGS = [
    ['Mapper', 32, 8], ['Mapper1', 128, 128], ['Mapper1', 128, 0], ['Mapper2', 128, 0], ['Mapper3', 32, 32],
    ['Mapper4', 128, 128], ['Mapper7', 128, 0], ['Mapper9', 128, 128], ['Mapper66', 128, 32], ['Mapper71', 128, 0],
    ['Mapper11', 64, 64], ['Mapper34', 128, 0], ['Mapper34', 64, 64], ['Mapper87', 32, 32], ['Mapper206', 128, 64],
    ['Mapper10', 128, 128], ['Mapper21', 256, 256], ['Mapper22', 128, 128], ['Mapper23', 256, 256],
    ['Mapper24', 256, 256], ['Mapper25', 256, 256], ['Mapper26', 256, 256], ['Mapper69', 256, 256]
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
        if (m.cpuClock && i % 5 === 0) m.cpuClock(1 + (rnd() % 7));
    }
}
function testSavestates() {
    for (const [name, p, c] of CONFIGS) {
        const a = make(NEW, name, p, c, 0);
        randomWrites(a.m, 400);
        const json = JSON.stringify(a.m.saveState());
        const b = make(NEW, name, p, c, 1);
        ok(b.m.loadState(JSON.parse(json)), `${name} state accepted`);
        eq(JSON.stringify(b.m.saveState()), json, `${name} state re-serialises identically`);   // before fingerprint() (it reads CHR and moves latches)
        eq(fingerprint(b.m), fingerprint(a.m), `${name}/${p}/${c} savestate round trip`);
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
    // VRC variants share a base class but must not accept each other's state
    for (const [x, y] of [['Mapper21', 'Mapper23'], ['Mapper23', 'Mapper25'], ['Mapper22', 'Mapper23'], ['Mapper24', 'Mapper26'], ['Mapper9', 'Mapper10']]) {
        const p = make(NEW, x, 128, 64, 0), q = make(NEW, y, 128, 64, 0);
        eq(q.m.loadState(p.m.saveState()), false, `${y} rejects ${x} state`);
    }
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
            if (name === 'Mapper4' || name === 'Mapper206') { o.m.scanlineClock && o.m.scanlineClock(); n.m.a12Rise && n.m.a12Rise(); }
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

for (const f of [testMMC4, testVRC24, testVRC6, testVRC6Audio, testVRC6Chr, testFME7, test5BAudio, testNROM, testMMC1real, testUxROM, testCNROM, testMMC3, testMMC3Revisions, testAxROM, testMMC2, testGxROM,
    testCamerica, testExtras, testSavestates, testDifferential]) {
    const before = failures;
    try { f(); } catch (e) { failures++; console.log(`EXCEPTION in ${f.name}: ${e.stack}`); }
    console.log(`${failures === before ? 'ok  ' : 'FAIL'} ${f.name}`);
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
