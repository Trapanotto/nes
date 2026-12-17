'use strict';
// Synthetic, spec-driven self-test for mapper 5 (MMC5).  Run from the project root:
//   node tools/mmc5-selftest.js
// Expectations are written out from the NESdev wiki pages "MMC5" / "MMC5 audio",
// independently of js/mappers.js:
//  1) mapper level (js/mappers.js alone, fake NES): PRG modes 0-3 with RAM/ROM
//     select and write protect, CHR modes 0-3 with the A/B sets, $2007 set
//     ("last written"), nametable mapping / fill mode, ExRAM modes, multiplier;
//  2) whole core (js/*.js via tools/lib-load.js, fake ROM with an idle loop):
//     rendered frames compared pixel by pixel with an independent model
//     (normal / 8x16 B set / extended attributes / fill / ExRAM nametable /
//     sprites), scanline IRQ timing and in-frame flag;
//  3) audio: pulse period / duty / length / envelope, $5015, PCM write mode
//     and IRQ, mix levels, hook-up as expansion audio;
//  4) savestate round trips.
// Exit code != 0 on failure.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadJsSource, newNES } = require('./lib-load');

const ctx = vm.createContext({ IRQ_MAPPER: 4, console });
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'mappers.js'), 'utf8'), ctx, { filename: 'mappers.js' });
const Mapper5 = vm.runInContext('Mapper5', ctx);
const REGISTRY = vm.runInContext('MAPPER_CLASSES', ctx);

// ---- helpers ----
function randBytes(n, seed) {
    let s = seed >>> 0 || 1;
    const a = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
        a[i] = s & 0xFF;
    }
    return a;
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

function fakeNes() {
    return {
        cpu: { cycles: 0, irqLine: 0, setIRQ(mask, on) { if (on) this.irqLine |= mask; else this.irqLine &= ~mask; } },
        ppu: { vram: new Uint8Array(4096), ctrl: 0, mask: 0, scanline: 0, cycle: 0, dotClock: 0 },
        syncPPU() {}
    };
}
const PRG_KB = 256, CHR_KB = 256;
function make(prgKB = PRG_KB, chrKB = CHR_KB, mirroring = 0) {
    const nes = fakeNes();
    const m = new Mapper5(nes);
    const prg = randBytes(prgKB * 1024, 77 + prgKB);
    const chr = chrKB ? randBytes(chrKB * 1024, 99 + chrKB) : new Uint8Array(0);
    m.load(prg, chr, mirroring, false);
    m.nes = nes;
    return { m, prg, chr, nes };
}
const W = (t, a, v) => t.m.cpuWrite(a, v);

// ============================ PRG ==========================================
// Expected mapping of the five 8K CPU windows ($6000, $8000, $A000, $C000, $E000)
// from the wiki table: { ram, bank } (bank in 8K units; RAM banks 0-7 of 64K).
function expectPrg(mode, r) {          // r[0..4] = $5113..$5117
    const rom = b => ({ ram: false, bank: b & 0x7F });
    const sel = (v, b) => ((v & 0x80) ? { ram: false, bank: b & 0x7F } : { ram: true, bank: b & 7 });
    const w = [{ ram: true, bank: r[0] & 7 }];
    if (mode === 0) {
        const base = ((r[4] & 0x7F) >> 2) * 4;
        for (let i = 0; i < 4; i++) w.push(rom(base + i));
    } else if (mode === 1) {
        const a = ((r[2] & 0x7F) >> 1) * 2, c = ((r[4] & 0x7F) >> 1) * 2;
        w.push(sel(r[2], a), sel(r[2], a + 1), rom(c), rom(c + 1));
    } else if (mode === 2) {
        const a = ((r[2] & 0x7F) >> 1) * 2;
        w.push(sel(r[2], a), sel(r[2], a + 1), sel(r[3], r[3]), rom(r[4]));
    } else {
        w.push(sel(r[1], r[1]), sel(r[2], r[2]), sel(r[3], r[3]), rom(r[4]));
    }
    return w;
}

function testPrg() {
    const t = make();
    const m = t.m;
    const n8 = PRG_KB / 8;
    // power-on: mode 3, $5117 = $FF -> last bank at $E000
    for (const off of [0, 0x1FFC, 0x1FFF]) eq(m.cpuRead(0xE000 + off), t.prg[(n8 - 1) * 8192 + off], 'power-on $E000 = last bank');
    // fill the 8 RAM banks with a marker through $6000 ($5113), writes enabled by $5102=2/$5103=1
    W(t, 0x5102, 2); W(t, 0x5103, 1);
    for (let b = 0; b < 8; b++) {
        W(t, 0x5113, b);
        for (const off of [0, 0x123, 0x1FFF]) W(t, 0x6000 + off, (b * 37 + off) & 0xFF);
    }
    const ramVal = (b, off) => (b * 37 + off) & 0xFF;
    let seed = 5;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed >>> 16; };
    for (let it = 0; it < 400; it++) {
        const mode = it & 3;
        const r = [rnd() & 0xFF, rnd() & 0xFF, rnd() & 0xFF, rnd() & 0xFF, rnd() & 0xFF];
        W(t, 0x5100, mode);
        for (let i = 0; i < 5; i++) W(t, 0x5113 + i, r[i]);
        const exp = expectPrg(mode, r);
        for (let s = 0; s < 5; s++) {
            for (const off of [0, 0x123, 0x1FFF]) {
                const e = exp[s];
                const want = e.ram ? ramVal(e.bank, off) : t.prg[(e.bank % n8) * 8192 + off];
                eq(m.cpuRead(0x6000 + s * 0x2000 + off), want, `PRG mode ${mode} regs ${r} window ${s} off ${off}`);
            }
        }
    }
    // $5117 bit 7 cannot select RAM; $5113 bit 7 ignored (always RAM)
    W(t, 0x5100, 3); W(t, 0x5117, 0x02); W(t, 0x5113, 0x85);
    eq(m.cpuRead(0xE000), t.prg[2 * 8192], '$5117 always ROM');
    eq(m.cpuRead(0x6123), ramVal(5, 0x123), '$5113 always RAM (bit 7 ignored)');
    // RAM mapped at $8000-$DFFF is writable; ROM is not
    W(t, 0x5114, 0x03);               // RAM bank 3 at $8000
    W(t, 0x8123, 0xA5); W(t, 0x5113, 3); eq(m.cpuRead(0x6123), 0xA5, 'write through RAM at $8000');
    W(t, 0x5114, 0x83); const rv = m.cpuRead(0x8000); W(t, 0x8000, rv ^ 0xFF); eq(m.cpuRead(0x8000), rv, 'ROM not writable');
    // write protect: both registers must hold the magic values
    for (const [p1, p2, wr] of [[2, 1, true], [0, 1, false], [2, 0, false], [1, 2, false], [3, 1, false], [6, 5, true]]) {
        W(t, 0x5102, p1); W(t, 0x5103, p2);
        const before = m.cpuRead(0x6010);
        W(t, 0x6010, before ^ 0x5A);
        eq(m.cpuRead(0x6010), wr ? before ^ 0x5A : before, `write protect $5102=${p1} $5103=${p2}`);
    }
    // battery path: prgRam (8K) is RAM bank 0
    W(t, 0x5102, 2); W(t, 0x5103, 1); W(t, 0x5113, 0); W(t, 0x6777, 0x3C);
    eq(m.prgRam.length, 8192, 'prgRam is 8K'); eq(m.prgRam[0x777], 0x3C, 'prgRam = RAM bank 0');
    W(t, 0x5113, 4); W(t, 0x6777, 0x11); eq(m.prgRam[0x777], 0x3C, 'other RAM banks outside prgRam');
}

// ============================ CHR ==========================================
// 1K CHR bank of PPU slot s (0-7) for set 'A' / 'B', from the wiki register table.
// regs[i] = { v: byte written to $5120+i, hi: $5130 at that time }
function expectChr(mode, regs, set, s) {
    const val = (i, bits) => {
        const r = regs[i];
        if (bits === 7) return r.v & 0x7F;                        // 8K: D6-D0
        if (bits === 8) return r.v;                               // 4K: D7-D0
        if (bits === 9) return ((r.hi & 1) << 8) | r.v;           // 2K: $5130.0, D7-D0
        return ((r.hi & 3) << 8) | r.v;                           // 1K: $5130.1-0, D7-D0
    };
    if (set === 'A') {
        if (mode === 0) return val(7, 7) * 8 + s;
        if (mode === 1) return val(s < 4 ? 3 : 7, 8) * 4 + (s & 3);
        if (mode === 2) return val([1, 1, 3, 3, 5, 5, 7, 7][s], 9) * 2 + (s & 1);
        return val(s, 10);
    }
    if (mode === 0) return val(11, 7) * 8 + s;
    if (mode === 1) return val(11, 8) * 4 + (s & 3);
    if (mode === 2) return val([9, 9, 11, 11, 9, 9, 11, 11][s], 9) * 2 + (s & 1);
    return val(8 + (s & 3), 10);
}

function testChr() {
    for (const chrKB of [256, 1024]) {
        const t = make(PRG_KB, chrKB);
        const m = t.m, ppu = t.nes.ppu;
        const n1 = chrKB;
        const byte = (bank, off) => t.chr[(bank % n1) * 1024 + off];
        let seed = 9 + chrKB;
        const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed >>> 16; };
        for (let it = 0; it < 300; it++) {
            const mode = it & 3;
            W(t, 0x5101, mode);
            const regs = [];
            const order = Array.from({ length: 12 }, (_, i) => i);
            if (it & 4) order.reverse();          // last written: B (0..11) or A (reversed)
            for (const i of order) {
                const hi = rnd() & 3, v = rnd() & 0xFF;
                W(t, 0x5130, hi); W(t, 0x5120 + i, v);
                regs[i] = { v, hi };
            }
            W(t, 0x5130, rnd() & 3);                 // later $5130 changes do not alter stored values
            const lastSet = (it & 4) ? 'A' : 'B';
            for (let s = 0; s < 8; s++) {
                for (const off of [0, 0x155, 0x3FF]) {
                    const a = s * 0x400 + off;
                    const eA = byte(expectChr(mode, regs, 'A', s), off);
                    const eB = byte(expectChr(mode, regs, 'B', s), off);
                    eq(m.sprRead(a), eA, `CHR${chrKB} mode ${mode} sprite slot ${s}`);
                    ppu.ctrl = 0x00;    // 8x8 sprites: set A for the background too
                    m.tileMode = 0; eq(m.bgRead(a), eA, `CHR${chrKB} mode ${mode} bg 8x8 slot ${s}`);
                    ppu.ctrl = 0x20;    // 8x16 sprites: set B for the background
                    eq(m.bgRead(a), eB, `CHR${chrKB} mode ${mode} bg 8x16 slot ${s}`);
                    eq(m.ppuRead(a), lastSet === 'A' ? eA : eB, `CHR${chrKB} mode ${mode} $2007 (last ${lastSet}) slot ${s}`);
                }
            }
        }
    }
}

// Registers written in one CHR mode, the mode changed afterwards (wiki "MMC5",
// $5120-$512B: the 10-bit value is latched at write time as ($5130 bits, D7-D0)
// shifted left by 3/2/1/0 for 8K/4K/2K/1K; the CURRENT mode then selects the
// address lines: A19-A13 = stored bits 9-3 always; A12 = bit 2 (1K/2K/4K) or PPU A12
// (8K); A11 = bit 1 (1K/2K) or PPU A11 (4K/8K); A10 = bit 0 (1K) or PPU A10).
function testChrModeChange() {
    const t = make(PRG_KB, 1024);
    const m = t.m, ppu = t.nes.ppu;
    // register used for PPU 1K slot s: set 'A'/'B' in mode (window table of the wiki)
    const regFor = (mode, set, s) => {
        if (set === 'A') return [7, s < 4 ? 3 : 7, [1, 1, 3, 3, 5, 5, 7, 7][s], s][mode];
        return [11, 11, [9, 9, 11, 11, 9, 9, 11, 11][s], 8 + (s & 3)][mode];
    };
    let seed = 4242;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed >>> 16; };
    for (let it = 0; it < 400; it++) {
        const wMode = it & 3, rMode = (it >> 2) & 3;
        W(t, 0x5101, wMode);
        const stored = [];
        for (let i = 0; i < 12; i++) {
            const hi = rnd() & 3, v = rnd() & 0xFF;
            W(t, 0x5130, hi); W(t, 0x5120 + i, v);
            stored[i] = ((hi << 8 | v) << (3 - wMode)) & 0x3FF;
        }
        W(t, 0x5101, rMode);
        for (let s = 0; s < 8; s++) {
            const pa = s << 10;                            // PPU address bits 12-10
            for (const set of ['A', 'B']) {
                const r = stored[regFor(rMode, set, s)];
                let bank = (r >> 3) << 3;                  // A19-A13
                const bit = (n, ppuBit) => ppuBit !== null ? ppuBit : (r >> n) & 1;
                const a12 = rMode === 0 ? (pa >> 12) & 1 : (r >> 2) & 1;
                const a11 = rMode >= 2 ? (r >> 1) & 1 : (pa >> 11) & 1;
                const a10 = rMode === 3 ? r & 1 : (pa >> 10) & 1;
                bank |= (a12 << 2) | (a11 << 1) | a10;
                const exp = t.chr[(bank % 1024) * 1024 + 0x123];
                const got = set === 'A' ? m.sprRead(pa + 0x123) : (ppu.ctrl = 0x20, m.tileMode = 0, m.bgRead(pa + 0x123));
                eq(got, exp, `CHR write mode ${wMode} read mode ${rMode} set ${set} slot ${s}`);
            }
        }
    }
}

// ============================ MMC5A timer / $5800 ==========================
function testTimer() {
    const t = make();
    const m = t.m, line = () => (t.nes.cpu.irqLine & 4) !== 0;
    const tick = n => { for (let i = 0; i < n; i++) m.cpuClock(1); };
    eq(m.readLow(0x5209), 0, 'timer flag clear at power-on');
    ok(!line(), 'no timer IRQ at power-on');
    // low byte write starts it: N cycles later the flag is set (and not before)
    for (const N of [1, 2, 5, 255, 256, 300]) {
        W(t, 0x520A, N >> 8); W(t, 0x5209, N & 0xFF);
        tick(N - 1);
        eq(m.readLow(0x5209), 0, `timer ${N}: running reads 0`); ok(!line(), `timer ${N}: no IRQ before the end`);
        tick(1);
        ok(line(), `timer ${N}: IRQ after ${N} cycles`);
        eq(m.readLow(0x5209), 0x80, `timer ${N}: flag read`);
        ok(!line(), `timer ${N}: read acknowledges`);
        eq(m.readLow(0x5209), 0, `timer ${N}: flag cleared`);
        tick(1000); ok(!line(), `timer ${N}: stopped after reaching 0`);
    }
    // writing $5209 with a 0 total value does not start it
    W(t, 0x520A, 0); W(t, 0x5209, 0); tick(70000); ok(!line(), 'value 0 does not start');
    // high byte alone does not start it; the next $5209 write does
    W(t, 0x520A, 1); tick(1000); ok(!line(), '$520A alone does not start');
    W(t, 0x5209, 0); tick(255); ok(!line(), '$0100 started by $5209 write: not yet at 255');
    tick(1); ok(line(), '$0100 expires after 256 cycles'); m.readLow(0x5209);
    // writes while running replace the byte
    W(t, 0x520A, 0); W(t, 0x5209, 100); tick(10); W(t, 0x5209, 50); tick(49); ok(!line(), 'rewritten low byte: 49 cycles');
    tick(1); ok(line(), 'rewritten low byte: expires'); m.readLow(0x5209);
    W(t, 0x520A, 0); W(t, 0x5209, 20); tick(5); W(t, 0x520A, 1); tick(270); ok(!line(), 'high byte written while running (0x010F left)');
    tick(1); ok(line(), 'high byte written while running: expires after 0x010F = 271 cycles');
    m.readLow(0x5209);
    // independent of $5204: flag does not touch the scanline pending bit, enable bit is irrelevant
    W(t, 0x5204, 0); W(t, 0x520A, 0); W(t, 0x5209, 3); tick(3);
    ok(line(), 'timer IRQ with $5204 bit 7 clear'); eq(m.readLow(0x5204) & 0x80, 0, 'scanline pending unaffected');
    ok(line(), 'reading $5204 does not acknowledge the timer'); m.readLow(0x5209);
    // reset stops it
    W(t, 0x520A, 0); W(t, 0x5209, 3); tick(3); ok(line(), 'before reset'); m.reset();
    ok(!line(), 'reset clears the IRQ'); tick(10); ok(!line(), 'reset: timer stopped');
    // $5800-$5BFF: no device, ignored
    W(t, 0x5800, 0x55); W(t, 0x5BFF, 0xAA);
    eq(m.readLow(0x5800), -1, '$5800 reads open bus'); eq(m.readLow(0x5BFF), -1, '$5BFF reads open bus');
    // $5207/$5208: pins SL3 (bit 7) / CL3 (bit 6); bits 5-0 of $5208 are open bus, $5207 is write only
    t.nes.cpu.bus = 0x52;
    eq(m.readLow(0x5207), -1, '$5207 is write only');
    eq(m.readLow(0x5208), 0x12, '$5208 after reset: both pins are inputs (outside level 0)');
    W(t, 0x5208, 0xC0); eq(m.readLow(0x5208), 0x12, 'output level has no effect on an input');
    m.extPins = 0x40; eq(m.readLow(0x5208), 0x52, 'input CL3 high from outside'); m.extPins = 0;
    W(t, 0x5207, 0x40); eq(m.readLow(0x5208), 0x92, 'SL3 output high, CL3 input');
    W(t, 0x5207, 0x80); eq(m.readLow(0x5208), 0x52, 'CL3 output high, SL3 input');
    W(t, 0x5207, 0x00); eq(m.readLow(0x5208), 0xD2, 'both outputs high');
    W(t, 0x5208, 0x00); eq(m.readLow(0x5208), 0x12, 'both outputs low');
    W(t, 0x5207, 0x02); eq(m.readLow(0x5208), 0x92, 'SL3 as write strobe idles high');
    W(t, 0x5207, 0xC1); eq(m.readLow(0x5208), 0x52, 'CL3 as read strobe idles high, direction ignored');
    W(t, 0x5207, 0x40); W(t, 0x5208, 0x80);
    const ps = JSON.parse(JSON.stringify(m.saveState())), pt = make(); pt.nes.cpu.bus = 0;
    ok(pt.m.loadState(ps), 'pin state accepted'); eq(pt.m.readLow(0x5208), 0x80, 'pin registers survive state');
    delete ps.regs.pins; ok(pt.m.loadState(ps), 'state without pins accepted'); eq(pt.m.readLow(0x5208), 0, 'state without pins: reset values');
    m.reset(); eq(m.readLow(0x5208), 0x12, 'reset: pins are inputs again');
    // savestate: running timer and pending flag survive
    const a = make(); W(a, 0x520A, 1); W(a, 0x5209, 0); for (let i = 0; i < 100; i++) a.m.cpuClock(1);
    const b = make(); ok(b.m.loadState(JSON.parse(JSON.stringify(a.m.saveState()))), 'timer state accepted');
    for (let i = 0; i < 155; i++) b.m.cpuClock(1);
    ok((b.nes.cpu.irqLine & 4) === 0, 'loaded timer: not expired after 255 total');
    b.m.cpuClock(1); ok((b.nes.cpu.irqLine & 4) !== 0, 'loaded timer expires after 256 total');
    const c = make(); ok(c.m.loadState(JSON.parse(JSON.stringify(b.m.saveState()))), 'flag state accepted');
    eq(c.m.readLow(0x5209), 0x80, 'pending timer flag survives state');
}

// ============================ nametables / ExRAM ==========================
function testNametables() {
    const t = make();
    const m = t.m, vram = t.nes.ppu.vram;
    // header mirroring until $5105 is written
    eq(make(PRG_KB, CHR_KB, 1).m.ntMap, 0x44, 'vertical header -> $44');
    eq(make(PRG_KB, CHR_KB, 0).m.ntMap, 0x50, 'horizontal header -> $50');
    W(t, 0x5104, 0);                                 // ExRAM as nametable
    W(t, 0x5106, 0x77); W(t, 0x5107, 0x02);
    W(t, 0x5105, 0xE4);                              // NT0=CIRAM0, NT1=CIRAM1, NT2=ExRAM, NT3=fill
    m.ntWrite(0x2005, 0x11); m.ntWrite(0x2405, 0x22); m.ntWrite(0x2805, 0x33); m.ntWrite(0x2C05, 0x44);
    eq(vram[0x005], 0x11, 'NT0 -> CIRAM 0'); eq(vram[0x405], 0x22, 'NT1 -> CIRAM 1');
    eq(m.exram[5], 0x33, 'NT2 -> ExRAM'); eq(m.ntRead(0x2C05), 0x77, 'NT3 fill tile (write ignored)');
    eq(m.ntRead(0x2FC0), 0xAA, 'fill attribute byte = colour in all 4 fields');
    eq(m.ntRead(0x3405), 0x22, '$3000 mirror');
    W(t, 0x5105, 0x1B);                              // NT0=fill NT1=ExRAM NT2=CIRAM1 NT3=CIRAM0
    eq(m.ntRead(0x2005), 0x77, 'NT0 fill'); eq(m.ntRead(0x2405), 0x33, 'NT1 ExRAM');
    eq(m.ntRead(0x2805), 0x22, 'NT2 CIRAM1'); eq(m.ntRead(0x2C05), 0x11, 'NT3 CIRAM0');
    // ExRAM modes: CPU access and use as nametable
    W(t, 0x5104, 2);
    W(t, 0x5C05, 0x99); eq(m.readLow(0x5C05), 0x99, 'mode 2 CPU read/write');
    eq(m.ntRead(0x2405), 0, 'mode 2: ExRAM nametable reads 0');
    m.ntWrite(0x2406, 0x55); eq(m.exram[6], 0, 'mode 2: PPU writes ignored');
    W(t, 0x5104, 3);
    W(t, 0x5C05, 0x12); eq(m.readLow(0x5C05), 0x99, 'mode 3 read-only');
    eq(m.ntRead(0x2405), 0, 'mode 3: nametable reads 0');
    for (const mode of [0, 1]) {
        W(t, 0x5104, mode);
        eq(m.readLow(0x5C05), -1, `mode ${mode}: CPU reads open bus`);
        eq(m.ntRead(0x2405), 0x99, `mode ${mode}: ExRAM usable as nametable`);
    }
    // multiplier
    for (const [a, b] of [[0, 0], [255, 255], [17, 3], [200, 129], [1, 254]]) {
        W(t, 0x5205, a); W(t, 0x5206, b);
        eq(m.readLow(0x5205), (a * b) & 0xFF, `mul ${a}*${b} lo`);
        eq(m.readLow(0x5206), (a * b) >> 8, `mul ${a}*${b} hi`);
    }
    eq(REGISTRY[5], Mapper5, 'registry entry 5');
}

// ============================ whole core: rendering ========================
// Fake iNES image: mapper 5, PRG with an idle loop at $E000 (JMP $E000) and all
// vectors at $E000 / RTI, random CHR.
function buildRom(prgKB, chrKB) {
    const h = new Uint8Array(16);
    h.set([0x4E, 0x45, 0x53, 0x1A, prgKB / 16, chrKB / 8, 0x50, 0x00]);
    const prg = randBytes(prgKB * 1024, 4242);
    const last = prg.length - 8192;
    prg.set([0x4C, 0x00, 0xE0, 0x40], last);                     // $E000 JMP $E000, $E003 RTI
    prg.set([0x03, 0xE0, 0x00, 0xE0, 0x03, 0xE0], prg.length - 6);  // NMI $E003, RESET $E000, IRQ $E003
    const chr = randBytes(chrKB * 1024, 31337);
    const out = new Uint8Array(16 + prg.length + chr.length);
    out.set(h); out.set(prg, 16); out.set(chr, 16 + prg.length);
    return { buf: out.buffer, chr };
}
const CODE = loadJsSource();
const BG_PAL = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x10, 0x11, 0x12];
const SP_PAL = [0x00, 0x13, 0x14, 0x15, 0x00, 0x16, 0x17, 0x18, 0x00, 0x19, 0x1A, 0x1B, 0x00, 0x1C, 0x20, 0x21];

function boot() {
    const rom = buildRom(64, 256);
    const nes = newNES(CODE);
    nes.loadROM(rom.buf, { name: 'mmc5-selftest.nes' });
    nes.stepFrame(); nes.stepFrame();
    return { nes, chr: rom.chr };
}
// CPU-side register writes (between frames, PPU in vblank)
function wr(nes, a, v) { nes.cpuWrite(a, v); }
function ppuAddr(nes, a) { wr(nes, 0x2006, a >> 8); wr(nes, 0x2006, a & 0xFF); }
function setPalettes(nes) {
    ppuAddr(nes, 0x3F00);
    for (const c of BG_PAL) wr(nes, 0x2007, c);
    for (const c of SP_PAL) wr(nes, 0x2007, c);
}
// Render a frame with scroll 0 and return the frame buffer copy
function renderFrame(nes, ctrl, mask) {
    wr(nes, 0x2000, ctrl);
    wr(nes, 0x2005, 0); wr(nes, 0x2005, 0);
    wr(nes, 0x2001, mask);
    nes.stepFrame();             // first frame with rendering may start mid-way
    wr(nes, 0x2000, ctrl); wr(nes, 0x2005, 0); wr(nes, 0x2005, 0);
    nes.stepFrame();
    const fb = Uint32Array.from(nes.ppu.frameBuffer);
    wr(nes, 0x2001, 0);
    return fb;
}

// Independent model of the background pixel (x, y) with scroll 0, from the wiki rules.
// st: { ntMap, fillTile, fillAttr, exMode, ciram, exram, chrMode, regs, ctrl, chrHi }
function modelBgIndex(st, chr, x, y) {
    const n1 = chr.length >> 10;
    const col = x >> 3, row = y >> 3, nt = 0;           // scroll 0: nametable 0 only
    const src = st.ntMap & 3;
    const ntOff = row * 32 + col, atOff = 0x3C0 + (row >> 2) * 8 + (col >> 2);
    let tile, attr;
    if (src === 3) { tile = st.fillTile; attr = st.fillAttr * 0x55; }
    else if (src === 2) { tile = st.exMode <= 1 ? st.exram[ntOff] : 0; attr = st.exMode <= 1 ? st.exram[atOff] : 0; }
    else { tile = st.ciram[src * 0x400 + ntOff]; attr = st.ciram[src * 0x400 + atOff]; }
    let pal = (attr >> (((row & 2) << 1) | (col & 2))) & 3;
    const table = (st.ctrl & 0x10) ? 0x1000 : 0;
    const pa = table + tile * 16 + (y & 7);
    let lo, hi;
    if (st.exMode === 1) {
        const e = st.exram[ntOff];
        pal = e >> 6;
        const bank4 = ((st.chrHi & 3) << 6) | (e & 0x3F);
        const base = ((bank4 * 4) % n1) * 1024;
        lo = chr[base + (pa & 0xFFF)]; hi = chr[base + ((pa + 8) & 0xFFF)];
    } else {
        const set = (st.ctrl & 0x20) ? 'B' : 'A';
        const rd = a => chr[(expectChr(st.chrMode, st.regs, set, a >> 10) % n1) * 1024 + (a & 0x3FF)];
        lo = rd(pa); hi = rd(pa + 8);
    }
    const b = 7 - (x & 7);
    const p = ((lo >> b) & 1) | (((hi >> b) & 1) << 1);
    return p ? pal * 4 + p : 0;
}

function compareFrame(nes, fb, model, msg, rows = 240) {
    const pc = nes.ppu.paletteColors;
    let bad = 0, first = '';
    for (let y = 0; y < rows; y++) {
        for (let x = 0; x < 256; x++) {
            const want = pc[model(x, y)];
            if (fb[y * 256 + x] !== want) { if (!bad) first = `(${x},${y})`; bad++; }
        }
    }
    eq(bad, 0, `${msg}: mismatching pixels (first ${first})`);
}

function testRender() {
    const { nes, chr } = boot();
    const m = nes.mapper;
    ok(m.constructor.name === 'Mapper5', 'loadROM picks Mapper5');
    setPalettes(nes);
    // CIRAM 0 random tiles + attributes, ExRAM random
    const rnd = randBytes(4096, 555);
    ppuAddr(nes, 0x2000);
    wr(nes, 0x5105, 0x00);
    for (let i = 0; i < 0x400; i++) wr(nes, 0x2007, rnd[i]);
    wr(nes, 0x5104, 2);
    for (let i = 0; i < 0x400; i++) wr(nes, 0x5C00 + i, rnd[0x800 + i]);
    const regs = [];
    const setRegs = (mode, seed) => {
        const r = randBytes(24, seed);
        wr(nes, 0x5101, mode);
        for (let i = 0; i < 12; i++) { wr(nes, 0x5130, r[12 + i] & 3); wr(nes, 0x5120 + i, r[i]); regs[i] = { v: r[i], hi: r[12 + i] & 3 }; }
    };
    const st = () => ({ ntMap: m.ntMap, fillTile: m.fillTile, fillAttr: m.fillAttr, exMode: m.exMode,
        ciram: nes.ppu.vram, exram: m.exram, chrMode: m.chrMode, regs, ctrl: nes.ppu.ctrl, chrHi: m.chrHi });
    for (const mode of [0, 1, 2, 3]) {
        for (const ctrl of [0x00, 0x10, 0x20, 0x30]) {
            setRegs(mode, 100 + mode * 7 + ctrl);
            wr(nes, 0x5104, 0);
            const fb = renderFrame(nes, ctrl, 0x0A);       // BG only, no left clip
            const s = st();
            compareFrame(nes, fb, (x, y) => modelBgIndex(s, chr, x, y), `BG chr mode ${mode} ctrl ${ctrl.toString(16)}`);
        }
    }
    // extended attributes, with different $5130 values
    for (const hi of [0, 1, 3]) {
        setRegs(3, 900 + hi);
        wr(nes, 0x5130, hi);
        wr(nes, 0x5104, 1);
        const fb = renderFrame(nes, 0x10, 0x0A);
        const s = st();
        compareFrame(nes, fb, (x, y) => modelBgIndex(s, chr, x, y), `ext attribute $5130=${hi}`);
    }
    // ExRAM as nametable 0, and fill mode
    wr(nes, 0x5104, 0); wr(nes, 0x5105, 0x02);
    let fb = renderFrame(nes, 0x00, 0x0A); let s = st();
    compareFrame(nes, fb, (x, y) => modelBgIndex(s, chr, x, y), 'ExRAM nametable');
    wr(nes, 0x5105, 0x03); wr(nes, 0x5106, 0xC3); wr(nes, 0x5107, 0x02);
    fb = renderFrame(nes, 0x20, 0x0A); s = st();
    compareFrame(nes, fb, (x, y) => modelBgIndex(s, chr, x, y), 'fill mode');

    // sprites: set A, 8x8 and 8x16 (BG off, sprites only)
    wr(nes, 0x5105, 0x00);
    for (const ctrl of [0x00, 0x08, 0x20]) {
        setRegs(3, 700 + ctrl);
        const oam = [];
        // 4 sprites in a row: y, tile, attr, x
        for (let k = 0; k < 4; k++) oam.push(40 - 1, (0x31 + k * 0x42) & 0xFF, k, 60 + k * 30);
        wr(nes, 0x2003, 0);
        for (let i = 0; i < 256; i++) wr(nes, 0x2004, i < 16 ? oam[i] : 0xF8);
        fb = renderFrame(nes, ctrl, 0x14);
        const tall = (ctrl & 0x20) !== 0;
        const n1 = chr.length >> 10;
        const model = (x, y) => {
            for (let k = 0; k < 4; k++) {
                const sx = oam[k * 4 + 3], sy = oam[k * 4] + 1, tile = oam[k * 4 + 1];
                const h = tall ? 16 : 8;
                if (x < sx || x >= sx + 8 || y < sy || y >= sy + h) continue;
                const r = y - sy;
                let pa;
                if (tall) pa = ((tile & 1) << 12) + ((tile & 0xFE) + (r >> 3)) * 16 + (r & 7);
                else pa = ((ctrl & 0x08) << 9) + tile * 16 + r;
                const rd = a => chr[(expectChr(3, regs, 'A', a >> 10) % n1) * 1024 + (a & 0x3FF)];
                const b = 7 - (x - sx);
                const p = ((rd(pa) >> b) & 1) | (((rd(pa + 8) >> b) & 1) << 1);
                if (p) return 16 + k * 4 + p;
            }
            return 0;
        };
        compareFrame(nes, fb, model, `sprites ctrl ${ctrl.toString(16)}`);
    }
}

// ============================ vertical split ===============================
function testSplit() {
    const { nes, chr } = boot();
    const m = nes.mapper;
    setPalettes(nes);
    const rnd = randBytes(4096, 777);
    wr(nes, 0x5105, 0x00);
    ppuAddr(nes, 0x2000);
    for (let i = 0; i < 0x400; i++) wr(nes, 0x2007, rnd[i]);
    wr(nes, 0x5104, 2);
    for (let i = 0; i < 0x400; i++) wr(nes, 0x5C00 + i, rnd[0x800 + i]);
    wr(nes, 0x5101, 1);
    const regs = [];
    for (let i = 0; i < 12; i++) { wr(nes, 0x5130, 0); wr(nes, 0x5120 + i, rnd[0x500 + i]); regs[i] = { v: rnd[0x500 + i], hi: 0 }; }
    const n1 = chr.length >> 10;
    for (const [ctl, scroll, bank, exMode] of [[0x80 | 10, 0, 5, 0], [0xC0 | 20, 37, 0x2A, 0], [0x80 | 31, 250, 0x13, 1],
        [0xC0 | 3, 239, 0x77, 0], [0xC0 | 0, 100, 0x40, 0], [0x00 | 12, 0, 1, 0], [0x80 | 12, 0, 1, 2]]) {
        wr(nes, 0x5104, exMode);
        wr(nes, 0x5200, ctl); wr(nes, 0x5201, scroll); wr(nes, 0x5202, bank);
        const ctrl = 0x10;
        const fb = renderFrame(nes, ctrl, 0x0A);
        const s = { ntMap: 0, fillTile: 0, fillAttr: 0, exMode, ciram: nes.ppu.vram, exram: m.exram,
            chrMode: 1, regs, ctrl, chrHi: 0 };
        const thr = ctl & 0x1F, right = (ctl & 0x40) !== 0, on = (ctl & 0x80) !== 0 && exMode <= 1;
        const model = (x, y) => {
            const col = x >> 3;
            if (!on || (right ? col < thr : col >= thr)) return modelBgIndex(s, chr, x, y);
            // split counter: starts at $5201 each frame, +1 per line, 239 -> 0 (values >= 240 run up to 255 -> 0)
            let sy = scroll;
            for (let l = 0; l < y; l++) sy = sy === 239 ? 0 : (sy + 1) & 0xFF;
            const tile = m.exram[(sy >> 3) * 32 + col];
            const at = m.exram[0x3C0 + (sy >> 5) * 8 + (col >> 2)];
            const pal = (at >> ((((sy >> 4) & 1) << 2) | (((col >> 1) & 1) << 1))) & 3;
            const base = ((bank * 4) % n1) * 1024;
            const lo = chr[base + tile * 16 + (sy & 7)], hi = chr[base + tile * 16 + 8 + (sy & 7)];
            const b = 7 - (x & 7);
            const p = ((lo >> b) & 1) | (((hi >> b) & 1) << 1);
            return p ? pal * 4 + p : 0;
        };
        compareFrame(nes, fb, model, `split ctl ${ctl.toString(16)} scroll ${scroll} bank ${bank} exMode ${exMode}`);
    }
    wr(nes, 0x5200, 0);
}

// ============================ scanline IRQ ==================================
// Unit level: the PPU's reads of whole lines fed to busRead() - one read every 2 dots, the
// nametable fetch at dot 1, the attribute fetch at dot 3, pattern reads, and the two unused
// nametable fetches at 337/339 that repeat the next line's first address
function testIrqUnit() {
    const t = make();
    const m = t.m, ppu = t.nes.ppu, cpu = t.nes.cpu;
    const rd = a => { m.busRead(a); ppu.dotClock += 2; };
    const preFetch = () => { ppu.dotClock += 337; rd(0x2000); rd(0x2000); };             // end of the pre-render line
    const line = (l, cb) => {
        ppu.dotClock++; ppu.scanline = l; ppu.mask = 0x18;
        rd(0x2000); rd(0x23C0);
        if (cb) cb(l);
        for (let i = 0; i < 166; i++) rd(i & 1 ? 0x0008 : 0x0000);
        rd(0x2000); rd(0x2000);
    };
    const frame = (from, to, cb, stay) => {
        preFetch();
        for (let l = from; l <= to; l++) line(l, cb);
        if (!stay) { ppu.dotClock += 341 * 21; ppu.scanline = 241; }
    };
    W(t, 0x5203, 100); W(t, 0x5204, 0x80);
    let fired = -1;
    frame(0, 239, l => { if ((cpu.irqLine & 4) && fired < 0) fired = l; });
    eq(fired, 100, 'IRQ on the line whose counter equals $5203');
    eq(m.readLow(0x5204) & 0xC0, 0x80, '$5204 after frame: pending, not in frame');
    eq(cpu.irqLine & 4, 0, '$5204 read acknowledges');
    eq(m.readLow(0x5204) & 0x80, 0, 'pending cleared by the read');
    // next frame starts the count again (gap between frames)
    fired = -1;
    frame(0, 239, l => { if ((cpu.irqLine & 4) && fired < 0) fired = l; });
    eq(fired, 100, 'second frame: same line');
    // compare 0 never matches
    W(t, 0x5203, 0); m.readLow(0x5204); fired = -1;
    frame(0, 239, l => { if (cpu.irqLine & 4) fired = l; });
    eq(fired, -1, '$5203 = 0 never matches');
    // pending without enable; enabling asserts at once; disabling drops /IRQ
    W(t, 0x5204, 0); W(t, 0x5203, 50);
    frame(0, 239);
    eq(cpu.irqLine & 4, 0, 'disabled: no IRQ');
    W(t, 0x5204, 0x80); eq(cpu.irqLine & 4, 4, 'enable with pending set -> IRQ');
    W(t, 0x5204, 0x00); eq(cpu.irqLine & 4, 0, 'disable drops /IRQ');
    eq(m.readLow(0x5204) & 0x80, 0x80, 'pending flag kept while disabled');
    // in-frame flag
    W(t, 0x5204, 0x80);
    frame(0, 120, null, true);
    eq(m.readLow(0x5204) & 0x40, 0x40, 'in-frame during rendering');
    ppu.dotClock += 7; eq(m.readLow(0x5204) & 0x40, 0x40, 'still in-frame 3 CPU cycles after the last read');
    ppu.dotClock += 3; eq(m.readLow(0x5204) & 0x40, 0, 'no PPU reads (rendering off) clears in-frame');
    // NMI vector read: in-frame, counter and pending cleared
    ppu.dotClock += 341 * 30;
    frame(0, 60, null, true);
    eq(m.irqPending, true, 'pending at line 60 ($5203 = 50)');
    m.cpuRead(0xFFFA);
    eq(m.irqPending, false, 'NMI vector read clears pending'); eq(m.inFrame, false, 'NMI vector read clears in-frame');
    eq(cpu.irqLine & 4, 0, 'NMI vector read drops /IRQ');
    // rendering pause inside the frame restarts the count
    W(t, 0x5203, 30); m.readLow(0x5204); fired = -1;
    ppu.dotClock += 341 * 30;
    frame(0, 19, null, true);
    ppu.dotClock += 341 * 4;                  // lines without PPU reads (rendering off)
    preFetch();
    for (let l = 25; l < 70; l++) line(l, () => { if ((cpu.irqLine & 4) && fired < 0) fired = l; });
    eq(fired, 25 + 30, 'count restarts after a gap');
    // the match needs three reads in a row: a different address in between does not count
    const t2 = make(); const m2 = t2.m, p2 = t2.nes.ppu;
    const r2 = a => { m2.busRead(a); p2.dotClock += 2; };
    r2(0x2000); r2(0x2000); r2(0x0000); r2(0x2000); r2(0x23C0);
    eq(m2.inFrame, false, 'two equal nametable reads are not a scanline');
    r2(0x2400); r2(0x2400); r2(0x2400); eq(m2.inFrame, false, 'third equal read: detection waits for the next read');
    r2(0x0000); eq(m2.inFrame, true, 'the read after three equal nametable reads marks the scanline');
    r2(0x1000); r2(0x1000); r2(0x1000); r2(0x1000); eq(m2.irqCounter, 0, 'equal pattern addresses do not count');
}

// Whole core: the CPU sees the IRQ from dot 3 of the target line (the attribute fetch) on
function testIrqSystem() {
    const { nes } = boot();
    const cpu = nes.cpu, ppu = nes.ppu;
    for (const target of [1, 10, 100, 200, 239]) {
        wr(nes, 0x5203, target); wr(nes, 0x5204, 0x80);
        wr(nes, 0x2000, 0x00); wr(nes, 0x2001, 0x0A);
        nes.cpuRead(0x5204);
        let seen = null;
        const limit = cpu.cycles + 40000;
        while (cpu.cycles < limit) {
            cpu.step();
            if (cpu.irqLine & 4) { seen = [ppu.scanline, ppu.cycle]; break; }
        }
        ok(seen !== null, `IRQ seen for line ${target}`);
        if (seen) {
            eq(seen[0], target, `IRQ line for $5203=${target}`);
            ok(seen[1] >= 4 && seen[1] <= 4 + 12, `IRQ dot for $5203=${target} (got ${seen[1]})`);
        }
        const st = nes.cpuRead(0x5204);
        eq(st & 0xC0, 0xC0, `$5204 at IRQ (line ${target}): pending + in-frame`);
        eq(cpu.irqLine & 4, 0, 'acknowledged');
        nes.stepFrame();
        eq(nes.cpuRead(0x5204) & 0x40, 0, 'not in frame in vblank');
    }
    wr(nes, 0x5204, 0); wr(nes, 0x2001, 0);
    // savestate mid-frame: the IRQ comes at the same point after loading
    wr(nes, 0x5203, 150); wr(nes, 0x5204, 0x80); wr(nes, 0x2001, 0x0A);
    nes.stepFrame();
    while (ppu.scanline < 60) cpu.step();
    const saved = JSON.parse(JSON.stringify(nes.saveState()));
    const runToIrq = n => { const lim = n.cpu.cycles + 40000; while (n.cpu.cycles < lim) { n.cpu.step(); if (n.cpu.irqLine & 4) return n.cpu.cycles; } return -1; };
    const a = runToIrq(nes);
    const rom = buildRom(64, 256);
    const n2 = newNES(CODE);
    n2.loadROM(rom.buf, { name: 'mmc5-selftest.nes' });
    n2.loadState(saved);
    const b = runToIrq(n2);
    ok(a > 0, 'IRQ after save point'); eq(b, a, 'IRQ cycle identical after savestate load');
    eq(n2.mapper.irqCompare, 150, 'state $5203');
}

// ============================ audio ========================================
const PULSE_LEVEL = n => n ? 95.52 / (8128 / n + 100) : 0;       // APU pulse mixer formula
const PCM_LEVEL = v => v ? 163.67 / (24329 / v + 100) : 0;       // APU TND formula with DMC level v
const LEN = [10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14, 12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30];

function testAudio() {
    // pulse period: one waveform period = 16 * (P + 1) CPU cycles (timer at the APU rate, 8 steps)
    for (const P of [0x0FE, 0x003, 0x000, 0x7FF, 0x155]) {
        for (const ch of [0, 1]) {
            const t = make();
            const m = t.m, base = 0x5000 + ch * 4;
            W(t, 0x5015, 1 << ch);
            W(t, base, 0x80 | 0x30 | 15);          // duty 50 %, halt, constant volume 15
            W(t, base + 2, P & 0xFF); W(t, base + 3, (P >> 8) | 0x08);
            const rises = [];
            let prev = m.audioOutput(), cyc = 0;
            const total = 16 * (P + 1) * 6 + 40;
            for (; cyc < total; cyc++) {
                m.audioClock(1);
                const lv = m.audioOutput();
                if (lv > prev) rises.push(cyc);
                prev = lv;
            }
            ok(rises.length >= 3, `pulse ${ch + 1} P=${P} toggles (${rises.length} rises)`);
            for (let i = 1; i < rises.length; i++) eq(rises[i] - rises[i - 1], 16 * (P + 1), `pulse ${ch + 1} P=${P} period in CPU cycles`);
            eq(m.audioOutput() === 0 || Math.abs(m.audioOutput() - PULSE_LEVEL(15)) < 1e-12, true, `pulse ${ch + 1} level = APU pulse at 15`);
        }
    }
    // duty cycles: high steps per 8 (12.5 %, 25 %, 50 %, 75 %)
    for (const [duty, high] of [[0, 1], [1, 2], [2, 4], [3, 6]]) {
        const t = make(); const m = t.m;
        W(t, 0x5015, 1); W(t, 0x5000, (duty << 6) | 0x30 | 8); W(t, 0x5002, 9); W(t, 0x5003, 0x08);
        let hi = 0;
        for (let i = 0; i < 16 * 10 * 4; i++) { m.audioClock(1); if (m.audioOutput() > 0) hi++; }
        eq(hi, high * 2 * 10 * 4, `duty ${duty}: high cycles`);
        eq(Math.abs(m.audioOutput() - PULSE_LEVEL(8)) < 1e-12 || m.audioOutput() === 0, true, 'volume 8 level');
    }
    // $5001 (sweep) has no effect; periods < 8 are not muted
    {
        const t = make(); const m = t.m;
        W(t, 0x5015, 1); W(t, 0x5000, 0xBF); W(t, 0x5002, 2); W(t, 0x5003, 0x08); W(t, 0x5001, 0xFF);
        eq(m.pulse1.period, 2, '$5001 ignored');
        let any = false; for (let i = 0; i < 64; i++) { m.audioClock(1); if (m.audioOutput() > 0) any = true; }
        ok(any, 'period 2 not silenced');
    }
    // length counter: loaded from the APU table, -1 every 7457 CPU cycles (~240 Hz), status in $5015
    for (const idx of [0, 1, 3, 9, 0x1F]) {
        const t = make(); const m = t.m;
        W(t, 0x5015, 3); W(t, 0x5004, 0x10 | 5); W(t, 0x5007, idx << 3);
        eq(m.readLow(0x5015), 2, `length ${LEN[idx]} loaded -> $5015 bit 1`);
        m.audioClock(7457 * (LEN[idx] - 1));
        eq(m.readLow(0x5015), 2, `length index ${idx}: still running after ${LEN[idx] - 1} clocks`);
        m.audioClock(7457);
        eq(m.readLow(0x5015), 0, `length index ${idx}: expired after ${LEN[idx]} clocks`);
    }
    {
        const t = make(); const m = t.m;
        W(t, 0x5015, 1); W(t, 0x5000, 0x20); W(t, 0x5003, 0x18);
        m.audioClock(7457 * 10); eq(m.readLow(0x5015), 1, 'halt keeps the length');
        W(t, 0x5015, 0); eq(m.readLow(0x5015), 0, '$5015 disable clears the length');
        W(t, 0x5003, 0x18); eq(m.readLow(0x5015), 0, 'no length load while disabled');
    }
    // envelope: starts at 15 on the first clock after $5003, then -1 every (V + 1) clocks
    {
        const t = make(); const m = t.m, p = m.pulse1;
        W(t, 0x5015, 1); W(t, 0x5000, 0x80 | 2); W(t, 0x5002, 0); W(t, 0x5003, 0xF8);
        const vols = [];
        for (let k = 0; k < 12; k++) { m.audioClock(7457); vols.push(p.envVol); }
        eq(vols.join(','), '15,15,15,14,14,14,13,13,13,12,12,12', 'envelope decay with period 2');
    }
    // PCM write mode, IRQ
    {
        const t = make(); const m = t.m, cpu = t.nes.cpu;
        W(t, 0x5011, 0x80);
        ok(Math.abs(m.audioOutput() - PCM_LEVEL(0x80)) < 1e-12, 'PCM level 0x80');
        W(t, 0x5011, 0x00);
        ok(Math.abs(m.audioOutput() - PCM_LEVEL(0x80)) < 1e-12, 'writing 0 keeps the output');
        eq(cpu.irqLine & 4, 0, 'PCM IRQ disabled: no /IRQ');
        eq(m.readLow(0x5010), 0x00, '$5010 read: flag only with enable');
        W(t, 0x5010, 0x80); W(t, 0x5011, 0x00);
        eq(cpu.irqLine & 4, 4, 'PCM IRQ on 0 write');
        eq(m.readLow(0x5010), 0x80, '$5010 read: IRQ flag');
        eq(cpu.irqLine & 4, 0, '$5010 read acknowledges');
        W(t, 0x5011, 0x00); W(t, 0x5011, 0x40);
        eq(cpu.irqLine & 4, 0, 'non-zero write clears the trip flag');
        W(t, 0x5010, 0x01); W(t, 0x5011, 0x20);
        ok(Math.abs(m.audioOutput() - PCM_LEVEL(0x40)) < 1e-12, 'read mode ignores $5011 writes');
        // both pulses at 15 + PCM: pulses through the pulse table, PCM on its own
        W(t, 0x5015, 3); W(t, 0x5000, 0xFF); W(t, 0x5004, 0xFF);
        W(t, 0x5002, 0x40); W(t, 0x5006, 0x40); W(t, 0x5003, 0x08); W(t, 0x5007, 0x08);
        let seen = false;
        for (let i = 0; i < 2000; i++) {
            m.audioClock(1);
            if (Math.abs(m.audioOutput() - (PULSE_LEVEL(30) + PCM_LEVEL(0x40))) < 1e-12) seen = true;
        }
        ok(seen, 'mix: both pulses high = pulse table[30] + PCM');
    }
    // whole core: hooked up as expansion audio
    {
        const { nes } = boot();
        ok(nes.apu.expAudio === nes.mapper, 'APU expAudio = MMC5 mapper');
        ok(nes.mapperClock, 'cpuClock hook active');
        nes.cpuWrite(0x5015, 1); nes.cpuWrite(0x5000, 0xBF); nes.cpuWrite(0x5002, 0x80); nes.cpuWrite(0x5003, 0x08);
        nes.stepFrame();
        const before = nes.mapper.pulse1.pos;
        nes.stepFrame();
        ok(nes.mapper.pulse1.pos !== before || nes.mapper.pulse1.len > 0, 'pulse runs with the CPU');
        eq(nes.mapper.readLow(0x5015) & 1, 1, 'pulse 1 length running in the core');
    }
}

// ============================ savestates ===================================
function testSavestate() {
    const t = make();
    const m = t.m;
    W(t, 0x5102, 2); W(t, 0x5103, 1);
    W(t, 0x5100, 2); W(t, 0x5101, 2);
    for (let i = 0; i < 5; i++) W(t, 0x5113 + i, 0x31 * i + 0x45);
    for (let i = 0; i < 12; i++) { W(t, 0x5130, i & 3); W(t, 0x5120 + i, i * 21); }
    W(t, 0x5104, 2); W(t, 0x5C10, 0xAB); W(t, 0x5105, 0x9C); W(t, 0x5106, 0x12); W(t, 0x5107, 3);
    W(t, 0x5113, 6); W(t, 0x6100, 0xCD);
    W(t, 0x5205, 12); W(t, 0x5206, 34);
    W(t, 0x5200, 0xC5); W(t, 0x5201, 77); W(t, 0x5202, 9); W(t, 0x5203, 120); W(t, 0x5204, 0x80);
    W(t, 0x5015, 3); W(t, 0x5000, 0x9A); W(t, 0x5002, 0x33); W(t, 0x5003, 0x29);
    W(t, 0x5004, 0x45); W(t, 0x5006, 0x07); W(t, 0x5007, 0x51); W(t, 0x5011, 0x66); W(t, 0x5010, 0x80);
    m.audioClock(12345);
    const s = JSON.parse(JSON.stringify(m.saveState()));
    const u = make();
    ok(u.m.loadState(s), 'MMC5 state accepted');
    for (let a = 0x6000; a < 0x10000; a += 0x0FF1) eq(u.m.cpuRead(a), m.cpuRead(a), `state PRG read ${a.toString(16)}`);
    for (let a = 0; a < 0x2000; a += 0x101) {
        eq(u.m.sprRead(a), m.sprRead(a), `state CHR A ${a}`);
        eq(u.m.ppuRead(a), m.ppuRead(a), `state CHR $2007 ${a}`);
    }
    eq(u.m.readLow(0x5C10), 0xAB, 'state ExRAM'); eq(u.m.readLow(0x5205), (12 * 34) & 0xFF, 'state multiplier');
    eq(u.m.ntMap, 0x9C, 'state $5105'); eq(u.m.fillTile, 0x12, 'state fill tile');
    for (const k of ['splitCtl', 'splitScroll', 'splitBank', 'irqCompare', 'irqEnabled', 'pcm', 'pcmIrqEn'])
        eq(u.m[k], m[k], `state ${k}`);
    let same = true;
    for (let i = 0; i < 40000; i += 7) {
        m.audioClock(7); u.m.audioClock(7);
        if (m.audioOutput() !== u.m.audioOutput() || m.readLow(0x5015) !== u.m.readLow(0x5015)) { same = false; break; }
    }
    ok(same, 'audio identical after state load');
    // a state without the audio part (older layout) loads with silent audio
    const old = JSON.parse(JSON.stringify(s)); delete old.regs.audio;
    const o = make(); ok(o.m.loadState(old), 'state without audio accepted'); eq(o.m.audioOutput(), 0, 'no audio state -> silent');
    const foreign = JSON.parse(JSON.stringify(s)); foreign.mapper = 4;
    ok(!make().m.loadState(foreign), 'foreign state rejected');
    // a state of the older layout (CHR registers unshifted, in the units of the saved mode) keeps its banks
    for (let mode = 0; mode < 4; mode++) {
        const w = make(PRG_KB, 1024); W(w, 0x5101, mode);
        const raw = [];
        for (let i = 0; i < 12; i++) { const hi = (i * 5) & 3, v = (i * 37 + 11) & 0xFF; W(w, 0x5130, hi); W(w, 0x5120 + i, v); raw[i] = (hi << 8) | v; }
        const st = JSON.parse(JSON.stringify(w.m.saveState()));
        delete st.regs.chrShifted; st.regs.chrRegs = raw;
        const l = make(PRG_KB, 1024); ok(l.m.loadState(st), `old CHR state mode ${mode} accepted`);
        for (let a = 0; a < 0x2000; a += 0x205) eq(l.m.sprRead(a), w.m.sprRead(a), `old CHR state mode ${mode} A ${a}`);
        l.nes.ppu.ctrl = 0x20; w.nes.ppu.ctrl = 0x20; l.m.tileMode = 0; w.m.tileMode = 0;
        for (let a = 0; a < 0x2000; a += 0x205) eq(l.m.bgRead(a), w.m.bgRead(a), `old CHR state mode ${mode} B ${a}`);
    }
}

for (const f of [testPrg, testChr, testChrModeChange, testTimer, testNametables, testRender, testSplit, testIrqUnit, testIrqSystem, testAudio, testSavestate]) {
    const before = failures;
    try { f(); } catch (e) { failures++; console.log(`EXCEPTION in ${f.name}: ${e.stack}`); }
    console.log(`${failures === before ? 'ok  ' : 'FAIL'} ${f.name}`);
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
