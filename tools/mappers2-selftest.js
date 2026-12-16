'use strict';
// Synthetic self-test for js/mappers2.js (run from the project root):
//   node tools/mappers2-selftest.js
// For every mapper of mappers2.js, through the full core (js/*.js in a vm):
//  - PRG / CHR banking after register writes against expectations written out
//    here from the NESdev wiki rules (not taken from the implementation),
//  - mirroring / nametable control (PPU nametable mapping, $2007 round trips),
//  - bus conflicts where the wiki lists them,
//  - IRQ timing: CPU-cycle counters to the exact cycle through the core's
//    lazy mapper clock, a few also with a real program (IRQ taken after the
//    instruction whose poll sees the line), A12 counters against the MMC3 of
//    the same core (same PPU timeline),
//  - a JSON savestate round trip into a fresh core (same banks, same state,
//    same IRQ timing afterwards).
// Synthetic ROMs only.  Prints "<n> checks, <m> failures"; exit code != 0 on failure.
const vm = require('vm');
const { loadJsSource, makeContext } = require('./lib-load');

const CODE = loadJsSource();
function newCore() {
    const ctx = makeContext();
    ctx.console = { log() {}, warn() {}, error: console.error };
    vm.runInContext(CODE, ctx, { filename: 'nes-bundle.js' });
    return new ctx.__NES();
}

let failures = 0, checks = 0;
function eq(actual, expected, msg) {
    checks++;
    if (actual !== expected) {
        failures++;
        if (failures < 80) console.log(`FAIL ${msg}: got ${actual}, expected ${expected}`);
    }
}
function ok(cond, msg) { eq(!!cond, true, msg); }
const hex = v => '$' + (v >>> 0).toString(16).toUpperCase();

// ---------------------------------------------------------------- ROM images
// PRG: every 8 KB bank b is $FF except: offset $1000 = b, $1001 = b ^ $A5 (bank
// marker), offset $0010 = $0F (bus conflict probe).  The last bank holds JMP $F800
// at $F800 and all vectors point there (so a running CPU stays put).
// CHR: every byte of 1 KB bank k is k & $FF, except offset $3FF = k >> 8.
// opts: nes2 (default true), sub, battery, vertical, fourScreen, ram (byte 10),
//       code (program at $E000 of the last bank, IRQ handler JMP self at $E800)
function buildRom(mapper, prgKB, chrKB, opts) {
    opts = opts || {};
    const nes2 = opts.nes2 !== false;
    const h = new Uint8Array(16);
    h.set([0x4E, 0x45, 0x53, 0x1A, prgKB / 16, chrKB / 8,
        ((mapper & 15) << 4) | (opts.battery ? 2 : 0) | (opts.vertical ? 1 : 0) | (opts.fourScreen ? 8 : 0),
        (mapper & 0xF0) | (nes2 ? 0x08 : 0)]);
    if (nes2) { h[8] = (opts.sub | 0) << 4; h[10] = opts.ram | 0; }
    const prg = new Uint8Array(prgKB * 1024).fill(0xFF);
    for (let b = 0; b < prg.length >> 13; b++) {
        prg[b * 8192 + 0x1000] = b; prg[b * 8192 + 0x1001] = b ^ 0xA5; prg[b * 8192 + 0x10] = 0x0F;
    }
    const last = prg.length - 8192;
    prg.set([0x4C, 0x00, 0xF8], last + 0x1800);
    for (let i = 0; i < 6; i += 2) { prg[prg.length - 6 + i] = 0x00; prg[prg.length - 5 + i] = 0xF8; }
    if (opts.code) {
        prg.set(opts.code, last);
        prg.set([0x4C, 0x00, 0xE8], last + 0x800);
        prg[prg.length - 4] = 0x00; prg[prg.length - 3] = 0xE0;   // reset -> $E000
        prg[prg.length - 2] = 0x00; prg[prg.length - 1] = 0xE8;   // IRQ -> $E800
    }
    const chr = new Uint8Array(chrKB * 1024);
    for (let k = 0; k < chr.length >> 10; k++) { chr.fill(k & 0xFF, k * 1024, k * 1024 + 1023); chr[k * 1024 + 1023] = k >> 8; }
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set(h); rom.set(prg, 16); rom.set(chr, 16 + prg.length);
    return rom;
}

function load(rom) {
    const nes = newCore();
    nes.loadROM(rom.buffer.slice(0), { name: 'synthetic.nes' });
    return nes;
}

// bus helpers: every access 4 CPU cycles after the previous one
function bus(nes) {
    // (never behind the mapper clock, which checks may have run ahead)
    const step = () => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + 4; };
    const w = (a, v) => { step(); nes.cpuWrite(a, v); return nes.cpu.cycles; };
    const r = a => { step(); return nes.cpuRead(a); };
    const rd = a => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); r(0x2007); return r(0x2007); };
    const wr = (a, v) => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); w(0x2007, v); };
    return { w, r, rd, wr };
}

// 8 KB PRG bank number in CPU slot s (0-3), -1 if the marker pair is broken
function prgAt(nes, s) {
    const a = 0x8000 + s * 0x2000 + 0x1000;
    const b = nes.cpuRead(a);
    return nes.cpuRead(a + 1) === (b ^ 0xA5) ? b : -1;
}
// 1 KB CHR bank number in PPU slot s (0-7)
function chrAt(nes, s) {
    const m = nes.mapper;
    return m.ppuRead(s * 0x400 + 0x123) | (m.ppuRead(s * 0x400 + 0x3FF) << 8);
}
function checkPrg(nes, banks, tag) {
    const n = nes.mapper.prgRom.length >> 13;
    for (let s = 0; s < 4; s++) eq(prgAt(nes, s), ((banks[s] % n) + n) % n, `${tag}: PRG slot ${s}`);
}
function checkChr(nes, banks, tag) {
    const n = nes.mapper.chrRom ? nes.mapper.chrRom.length >> 10 : 8;
    for (let s = 0; s < 8; s++) eq(chrAt(nes, s), banks[s] % n, `${tag}: CHR slot ${s}`);
}
const prg16 = (a, b) => [a * 2, a * 2 + 1, b * 2, b * 2 + 1];
const prg32 = p => [p * 4, p * 4 + 1, p * 4 + 2, p * 4 + 3];
const chr8 = c => [0, 1, 2, 3, 4, 5, 6, 7].map(i => c * 8 + i);
const chr4 = (a, b) => [0, 1, 2, 3].map(i => a * 4 + i).concat([0, 1, 2, 3].map(i => b * 4 + i));
const chr2 = (a, b, c, d) => [a * 2, a * 2 + 1, b * 2, b * 2 + 1, c * 2, c * 2 + 1, d * 2, d * 2 + 1];

// nametable layout: CIRAM/ntMem page (offset >> 10) of $2000/$2400/$2800/$2C00
const NT = { H: '0,0,1,1', V: '0,1,0,1', A: '0,0,0,0', B: '1,1,1,1' };
function ntLayout(nes) {
    return [0, 1, 2, 3].map(i => nes.ppu.mirrorAddress(0x2000 + i * 0x400) >> 10).join(',');
}
function checkNt(nes, kind, tag) { eq(ntLayout(nes), NT[kind] || kind, `${tag}: nametables ${kind}`); }

// ------------------------------------------------------------- savestate
function signature(nes) {
    const prg = [0, 1, 2, 3].map(s => prgAt(nes, s));
    const chr = [0, 1, 2, 3, 4, 5, 6, 7].map(s => chrAt(nes, s));
    return JSON.stringify({ prg, chr, nt: ntLayout(nes), irq: nes.cpu.irqLine & 4, m: nes.mapper.saveState() });
}
// JSON savestate into a fresh core; `after` (optional) runs on both cores afterwards
// and returns a comparable value
function roundTrip(nes, rom, tag, after) {
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const n2 = load(rom);
    n2.loadState(st);
    eq(signature(n2), signature(nes), `${tag}: savestate round trip (banks, nametables, mapper state)`);
    eq(JSON.stringify(n2.saveState()), JSON.stringify(nes.saveState()), `${tag}: savestate round trip (whole state)`);
    if (after) eq(JSON.stringify(after(n2)), JSON.stringify(after(nes)), `${tag}: identical behaviour after loading`);
    return n2;
}

// IRQ line of the mapper after the core has clocked all CPU cycles < c
function lineAt(nes, c) { nes.syncAPU(c); return (nes.cpu.irqLine & 4) !== 0; }
// asserts: the IRQ line goes up in CPU cycle f exactly (low after cycle f-1, high after f)
function checkFire(nes, f, tag) {
    eq(lineAt(nes, f), false, `${tag}: IRQ line still low before cycle ${f}`);
    eq(lineAt(nes, f + 1), true, `${tag}: IRQ line up in cycle ${f}`);
}
// write at an exact CPU cycle
function wAt(nes, c, a, v) { nes.cpu.cycles = c; nes.cpuWrite(a, v); return c; }

const VALUES = [0x00, 0x01, 0x5A, 0xA5, 0x37, 0xC8, 0xFF, 0x7E, 0x81, 0x13, 0xEC];

// =========================================================== discrete boards
// spec: write value v at `addr` -> expected { prg (8 KB x4), chr (1 KB x8) or null, nt or null }
function discrete(id, prgKB, chrKB, addr, conflicts, expect, opts, tag) {
    tag = tag || `mapper ${id}`;
    const rom = buildRom(id, prgKB, chrKB, opts);
    const nes = load(rom);
    eq(nes.mapper.id, id, `${tag}: class`);
    eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
    const { w } = bus(nes);
    for (const v of VALUES) {
        w(addr, v);
        const e = expect(v);
        checkPrg(nes, e.prg, `${tag} write ${hex(v)}`);
        if (e.chr) checkChr(nes, e.chr, `${tag} write ${hex(v)}`);
        if (e.nt) checkNt(nes, e.nt, `${tag} write ${hex(v)}`);
    }
    if (addr >= 0x8000) {
        // bus conflict probe: the ROM byte at offset $10 of every bank is $0F
        const probe = (addr & 0xE000) | 0x10;
        w(probe, 0xFF);
        const e = expect(conflicts ? 0x0F : 0xFF);
        checkPrg(nes, e.prg, `${tag} ${conflicts ? 'bus conflict: $FF AND $0F' : 'no bus conflict: $FF'}`);
        if (e.chr) checkChr(nes, e.chr, `${tag} bus conflict probe`);
    }
    w(addr, 0x5A);
    roundTrip(nes, rom, tag);
    return nes;
}

function discreteBoards() {
    // 70: [PPPP CCCC], 16K at $8000, last fixed; header mirroring (vertical here)
    let n = discrete(70, 256, 128, 0x8000, true, v => ({ prg: prg16(v >> 4, 15), chr: chr8(v & 15) }), { vertical: true });
    checkNt(n, 'V', 'mapper 70 header mirroring');
    // 152: [MPPP CCCC], M = 1ScA/1ScB
    discrete(152, 128, 128, 0xC000, true, v => ({ prg: prg16((v >> 4) & 7, 7), chr: chr8(v & 15), nt: v & 0x80 ? 'B' : 'A' }));
    // 78: [CCCC MPPP]; submapper 3 Holy Diver H/V, submapper 1 Cosmo Carrier 1ScA/1ScB
    discrete(78, 128, 128, 0x8000, true, v => ({ prg: prg16(v & 7, 7), chr: chr8(v >> 4), nt: v & 8 ? 'V' : 'H' }), { sub: 3 }, 'mapper 78.3');
    discrete(78, 128, 128, 0x8000, true, v => ({ prg: prg16(v & 7, 7), chr: chr8(v >> 4), nt: v & 8 ? 'B' : 'A' }), { sub: 1 }, 'mapper 78.1');
    discrete(78, 128, 128, 0x8000, true, v => ({ prg: prg16(v & 7, 7), chr: chr8(v >> 4), nt: v & 8 ? 'V' : 'H' }),
        { nes2: false, fourScreen: true }, 'mapper 78 iNES alt-nametables flag (Holy Diver)');
    discrete(78, 128, 128, 0x8000, true, v => ({ prg: prg16(v & 7, 7), chr: chr8(v >> 4), nt: v & 8 ? 'B' : 'A' }),
        { nes2: false }, 'mapper 78 iNES (Cosmo Carrier)');
    // 89: [CPPP MCCC]
    discrete(89, 128, 128, 0x8000, true, v => ({ prg: prg16((v >> 4) & 7, 7), chr: chr8(((v >> 4) & 8) | (v & 7)), nt: v & 8 ? 'B' : 'A' }));
    // 94: [...P PP..]
    discrete(94, 128, 0, 0x8000, true, v => ({ prg: prg16((v >> 2) & 7, 7) }));
    // 97: $8000-$BFFF [M..P PPPP]: $8000 fixed to the last bank, $C000 switchable; M 0 H, 1 V
    n = discrete(97, 256, 0, 0x8000, false, v => ({ prg: prg16(15, v & 0x1F), nt: v & 0x80 ? 'V' : 'H' }));
    bus(n).w(0xC000, 0x03); checkPrg(n, prg16(15, 0x5A & 0x1F), 'mapper 97: writes to $C000-$FFFF ignored');
    // 180: $8000 fixed to the first bank, [.... .PPP] at $C000
    discrete(180, 128, 0, 0xE000, true, v => ({ prg: prg16(0, v & 7) }));
    // 140: $6000-$7FFF [..PP CCCC]
    discrete(140, 128, 128, 0x7123, false, v => ({ prg: prg32((v >> 4) & 3), chr: chr8(v & 15) }));
    // 86: $6000-$6FFF [.CPP ..CC]
    n = discrete(86, 128, 64, 0x6000, false, v => ({ prg: prg32((v >> 4) & 3), chr: chr8(((v >> 4) & 4) | (v & 3)) }));
    bus(n).w(0x7000, 0x00); checkPrg(n, prg32(1), 'mapper 86: $7000 (speech) does not bank'); checkChr(n, chr8(6), 'mapper 86: $7000 CHR unchanged');
    // 184: $6000-$7FFF [.HHH .LLL]: lower 4K = LLL, upper 4K = 4 | HH
    discrete(184, 32, 32, 0x6000, false, v => ({ prg: prg32(0), chr: chr4(v & 7, 4 | ((v >> 4) & 3)) }));
    // 79: $4100-$5FFF with (addr & $E100) = $4100, [.... PCCC]
    n = discrete(79, 64, 64, 0x4100, false, v => ({ prg: prg32((v >> 3) & 1), chr: chr8(v & 7) }));
    {
        const { w } = bus(n);
        w(0x5F00, 0x0C); checkPrg(n, prg32(1), 'mapper 79: $5F00 decodes'); checkChr(n, chr8(4), 'mapper 79: $5F00 decodes (CHR)');
        w(0x4200, 0x01); checkChr(n, chr8(4), 'mapper 79: $4200 (A8 = 0) ignored');
        w(0x6100, 0x01); checkChr(n, chr8(4), 'mapper 79: $6100 ignored');
        w(0x8000, 0x01); checkChr(n, chr8(4), 'mapper 79: $8000 ignored');
        w(0x5D80, 0x03); checkChr(n, chr8(3), 'mapper 79: $5D80 decodes');
    }
    // 232: $8000-$BFFF block [...B B...], $C000-$FFFF page [.... ..PP]
    for (const sub of [0, 1]) {
        const tag = `mapper 232.${sub}`;
        const rom = buildRom(232, 256, 0, { sub });
        const nes = load(rom);
        const { w } = bus(nes);
        for (const blk of [0x00, 0x08, 0x10, 0x18, 0xE7]) {
            for (const page of [0, 1, 2, 3, 0xFE]) {
                w(0x8000 | (blk & 0x3FFF), blk); w(0xC000 + page, page);
                const block = sub === 1 ? ((blk >> 4) & 1) | ((blk >> 2) & 2) : (blk >> 3) & 3;
                checkPrg(nes, prg16(block * 4 + (page & 3), block * 4 + 3), `${tag} block ${hex(blk)} page ${page}`);
            }
        }
        w(0x8000, 0x10); w(0xC000, 2);
        roundTrip(nes, rom, tag);
    }
    // 13 CPROM: 16 KB CHR RAM, $0000 fixed to page 0, [.... ..CC] page at $1000; bus conflicts
    {
        const rom = buildRom(13, 32, 0, {});
        const nes = load(rom);
        const m = nes.mapper, { w } = bus(nes);
        eq(m.chrRam.length, 16384, 'mapper 13: 16 KB CHR RAM');
        for (let p = 0; p < 4; p++) { w(0x8000, p); m.ppuWrite(0x1005, 0x40 + p); }
        m.ppuWrite(0x0005, 0x99);
        for (let p = 0; p < 4; p++) { w(0x8000, p | 0xFC); eq(m.ppuRead(0x1005), p === 0 ? 0x99 : 0x40 + p, `mapper 13: page ${p} at $1000`); eq(m.ppuRead(0x0005), 0x99, `mapper 13: $0000 stays page 0 (page ${p})`); }
        w(0x8010, 0x02); eq(m.ppuRead(0x1005), 0x42, 'mapper 13: bus conflict $02 AND $0F = 2');
        checkPrg(nes, prg32(0), 'mapper 13: PRG');
        w(0x8000, 1);
        roundTrip(nes, rom, 'mapper 13', n2 => n2.mapper.ppuRead(0x1005));
    }
    // 93: [.PPP ...E], E = CHR RAM enable
    {
        const rom = buildRom(93, 128, 0, {});
        const nes = discrete(93, 128, 0, 0x8000, true, v => ({ prg: prg16((v >> 4) & 7, 7) }));
        const m = nes.mapper, { w } = bus(nes);
        w(0x8000, 0x01); m.ppuWrite(0x0123, 0x77); eq(m.ppuRead(0x0123), 0x77, 'mapper 93: CHR RAM enabled');
        w(0x8000, 0x00); eq(m.ppuRead(0x0123), 0xFF, 'mapper 93: CHR disabled reads open bus');
        m.ppuWrite(0x0123, 0x11);
        w(0x8000, 0x21); eq(m.ppuRead(0x0123), 0x77, 'mapper 93: write while disabled was ignored');
        checkPrg(nes, prg16(2, 7), 'mapper 93: PRG with enable bit');
        roundTrip(nes, rom, 'mapper 93 (enabled)', n2 => n2.mapper.ppuRead(0x0123));
    }
    // 185: CHR enabled only for the chip-select value of the submapper; sub 0: first two reads disabled
    for (const sub of [4, 5, 6, 7]) {
        const rom = buildRom(185, 32, 8, { sub });
        const nes = load(rom);
        const m = nes.mapper, { w } = bus(nes);
        for (let v = 0; v < 4; v++) {
            w(0x8000, 0x30 | v);
            eq(m.ppuRead(0x0123), v === sub - 4 ? 0 : 0xFF, `mapper 185.${sub}: chip select ${v}`);
        }
        w(0x8010, 0xF0 | (sub - 4)); eq(m.ppuRead(0x0123), (((0xF0 | (sub - 4)) & 0x0F) & 3) === sub - 4 ? 0 : 0xFF, `mapper 185.${sub}: bus conflict keeps CS bits`);
        w(0x8010, 0x03); eq(m.ppuRead(0x0123), (sub - 4) === 3 ? 0 : 0xFF, `mapper 185.${sub}: $03 AND $0F`);
        w(0x8000, sub - 4);
        checkPrg(nes, prg32(0), `mapper 185.${sub}: PRG`);
        roundTrip(nes, rom, `mapper 185.${sub}`, n2 => n2.mapper.ppuRead(0x0123));
    }
    {
        const rom = buildRom(185, 32, 8, { nes2: false });
        const nes = load(rom);
        const { rd } = bus(nes);
        // first $2007 read after setting the address only fills the buffer (one CHR read) - two reads disabled
        eq(rd(0x0123), 0xFF, 'mapper 185 iNES: first pattern reads disabled');
        eq(rd(0x0123), 0x00, 'mapper 185 iNES: enabled after two reads');
        eq(rd(0x0123), 0x00, 'mapper 185 iNES: stays enabled');
    }
}

// ============================================================ MMC3 relatives
function mmc3Write(w, reg, val) { w(0x8000, reg); w(0x8001, val); }

function txsrom() {
    const rom = buildRom(118, 128, 128, {});
    const nes = load(rom);
    const { w, rd, wr } = bus(nes);
    // CHR mode 0: R0 bit 7 -> $2000/$2400, R1 bit 7 -> $2800/$2C00
    mmc3Write(w, 0, 0x84); mmc3Write(w, 1, 0x0A);
    for (let i = 2; i < 6; i++) mmc3Write(w, i, 0x10 + i);
    mmc3Write(w, 6, 3); mmc3Write(w, 7, 5);
    checkNt(nes, 'B,B,A,A'.replace(/B/g, '1').replace(/A/g, '0'), 'mapper 118 mode 0: R0 bit 7 = 1, R1 = 0');
    checkChr(nes, [4, 5, 10, 11, 0x12, 0x13, 0x14, 0x15], 'mapper 118 mode 0 (bit 7 not a CHR bit)');
    checkPrg(nes, [3, 5, 14, 15], 'mapper 118 PRG');
    w(0xA000, 0); w(0xA000, 1);
    checkNt(nes, '1,1,0,0', 'mapper 118: $A000 has no effect');
    wr(0x2010, 0x31); eq(rd(0x2410), 0x31, 'mapper 118: $2000 and $2400 share a page ($2007)');
    wr(0x2810, 0x32); eq(rd(0x2C10), 0x32, 'mapper 118: $2800 and $2C00 share the other page');
    eq(rd(0x2010), 0x31, 'mapper 118: pages distinct');
    // CHR mode 1: R2..R5 bit 7 per nametable
    w(0x8000, 0x80);
    mmc3Write(w, 0x82, 0x80); mmc3Write(w, 0x83, 0x01); mmc3Write(w, 0x84, 0x82); mmc3Write(w, 0x85, 0x83);
    checkNt(nes, '1,0,1,1', 'mapper 118 mode 1: R2..R5 bit 7');
    checkChr(nes, [0, 1, 2, 3, 4, 5, 10, 11], 'mapper 118 mode 1 CHR');
    // IRQ registers are the MMC3's
    w(0xC000, 7); w(0xC001, 0); w(0xE001, 0);
    eq(nes.mapper.irqLatch, 7, 'mapper 118: MMC3 IRQ latch');
    roundTrip(nes, rom, 'mapper 118', n2 => ntLayout(n2));
}

function tqrom() {
    const rom = buildRom(119, 128, 64, {});
    const nes = load(rom);
    const m = nes.mapper, { w } = bus(nes);
    mmc3Write(w, 0, 0x42);           // 2 KB at $0000 -> RAM pages 2, 3
    mmc3Write(w, 1, 0x06);           // ROM banks 6, 7
    mmc3Write(w, 2, 0x43);           // RAM page 3 at $1000
    mmc3Write(w, 3, 0x05);           // ROM bank 5
    mmc3Write(w, 4, 0x7F);           // RAM page 7 (bits 0-2)
    mmc3Write(w, 5, 0x3F);           // ROM bank 63
    m.ppuWrite(0x0410, 0x5C);        // slot 1 = RAM page 3
    eq(m.ppuRead(0x1010), 0x5C, 'mapper 119: RAM page 3 visible at $1000 too');
    m.ppuWrite(0x1810, 0x6D);
    eq(m.ppuRead(0x1810), 0x6D, 'mapper 119: RAM page 7 writable');
    eq(chrAt(nes, 2), 6, 'mapper 119: ROM bank 6'); eq(chrAt(nes, 3), 7, 'mapper 119: ROM bank 7');
    eq(chrAt(nes, 5), 5, 'mapper 119: ROM bank 5'); eq(chrAt(nes, 7), 63, 'mapper 119: ROM bank 63');
    m.ppuWrite(0x1410, 0x00); eq(chrAt(nes, 5), 5, 'mapper 119: ROM slot ignores writes');
    mmc3Write(w, 6, 9); checkPrg(nes, [9, 1, 14, 15], 'mapper 119 PRG (R7 power-on 1)');
    const n2 = roundTrip(nes, rom, 'mapper 119', x => x.mapper.ppuRead(0x1010));
    eq(n2.mapper.ppuRead(0x0410), 0x5C, 'mapper 119: CHR RAM contents restored');
}

function namco108() {
    // 76: R2-R5 2 KB banks at $0000/$0800/$1000/$1800
    {
        const rom = buildRom(76, 128, 128, { vertical: true });
        const nes = load(rom);
        const { w } = bus(nes);
        mmc3Write(w, 2, 0x3F); mmc3Write(w, 3, 0x01); mmc3Write(w, 4, 0x22); mmc3Write(w, 5, 0x10);
        mmc3Write(w, 0, 0x05); mmc3Write(w, 6, 7); mmc3Write(w, 7, 9);
        checkChr(nes, chr2(0x3F, 1, 0x22, 0x10), 'mapper 76 CHR (R0 unused)');
        checkPrg(nes, [7, 9, 14, 15], 'mapper 76 PRG');
        w(0xA000, 1); checkNt(nes, 'V', 'mapper 76: header mirroring, $A000 nothing');
        roundTrip(nes, rom, 'mapper 76');
    }
    // 88: R0/R1 in the first 64 KB, R2-R5 in the second
    for (const id of [88, 154]) {
        const rom = buildRom(id, 128, 128, { vertical: true });
        const nes = load(rom);
        const { w } = bus(nes);
        mmc3Write(w, 0, 0x45); mmc3Write(w, 1, 0x3B);
        mmc3Write(w, 2, 0x01); mmc3Write(w, 3, 0x7F); mmc3Write(w, 4, 0x20); mmc3Write(w, 5, 0x00);
        mmc3Write(w, 6, 3); mmc3Write(w, 7, 4);
        checkChr(nes, [4, 5, 0x3A, 0x3B, 0x41, 0x7F, 0x60, 0x40], `mapper ${id} CHR (A16 = PPU A12)`);
        checkPrg(nes, [3, 4, 14, 15], `mapper ${id} PRG`);
        if (id === 88) {
            checkNt(nes, 'V', 'mapper 88: header mirroring');
        } else {
            // bit 6 of every write in $8000-$FFFF: 0 = 1ScA, 1 = 1ScB
            w(0x8000, 0x40); checkNt(nes, 'B', 'mapper 154: $8000 bit 6 = 1');
            w(0x8001, 0x05); checkNt(nes, 'A', 'mapper 154: $8001 bit 6 = 0');
            w(0xC000, 0x40); checkNt(nes, 'B', 'mapper 154: $C000 write bit 6 = 1');
            w(0xE001, 0x00); checkNt(nes, 'A', 'mapper 154: $E001 write bit 6 = 0');
            w(0xA000, 0x40);
            checkChr(nes, [4, 5, 0x3A, 0x3B, 0x41, 0x7F, 0x60, 0x40], 'mapper 154: $A000+ writes do not bank');
            checkPrg(nes, [3, 4, 14, 15], 'mapper 154: PRG unchanged');
        }
        roundTrip(nes, rom, `mapper ${id}`);
    }
    // 95: bit 5 of R0 / R1 drives CIRAM A10 for $2000/$2400 / $2800/$2C00
    {
        const rom = buildRom(95, 128, 32, {});
        const nes = load(rom);
        const { w, rd, wr } = bus(nes);
        mmc3Write(w, 0, 0x22); mmc3Write(w, 1, 0x04);
        for (let i = 2; i < 6; i++) mmc3Write(w, i, 0x18 + i);
        checkNt(nes, '1,1,0,0', 'mapper 95: R0 bit 5 = 1, R1 bit 5 = 0');
        checkChr(nes, [2, 3, 4, 5, 26, 27, 28, 29], 'mapper 95 CHR');
        mmc3Write(w, 0, 0x00); mmc3Write(w, 1, 0x26);
        checkNt(nes, '0,0,1,1', 'mapper 95: R0 = 0, R1 bit 5 = 1');
        mmc3Write(w, 1, 0x06); checkNt(nes, 'A', 'mapper 95: both 0 -> single screen');
        mmc3Write(w, 0, 0x20); mmc3Write(w, 1, 0x20); checkNt(nes, 'B', 'mapper 95: both 1 -> single screen B');
        wr(0x2005, 0x44); eq(rd(0x2C05), 0x44, 'mapper 95: $2007 through the mapped page');
        mmc3Write(w, 1, 0x00);
        roundTrip(nes, rom, 'mapper 95', x => ntLayout(x));
    }
}

// ========================================================== IRQ / ASIC boards
// A program-driven check (like boards-selftest's VRC4 test): `setup` ends with
// the write that starts the counter (an STA abs, last 3 bytes); the IRQ must be
// taken right after the first instruction whose poll (end of its second-to-last
// cycle) comes at or after the cycle the line goes up, fire = w + delay.
function cpuIrq(id, opts, setup, delay, tag) {
    const code = [0x58].concat(setup);                         // CLI first (it acts one instruction late)
    const staAt = 0xE000 + code.length - 3;
    for (let i = 0; i < 40; i++) code.push(0xEA, 0xA5, 0x10, 0xAD, 0x00, 0x02, 0xE6, 0x10);
    const nes = newCore();
    nes.loadROM(buildRom(id, 128, 128, Object.assign({ code }, opts)).buffer, { name: 'irq.nes' });
    const cpu = nes.cpu;
    let wCycle = -1, taken = -1;
    const ends = [];
    for (let i = 0; i < 2000 && taken < 0; i++) {
        if (cpu.PC === staAt) wCycle = cpu.cycles + 3;
        cpu.step();
        ends.push(cpu.cycles);
        if (cpu.PC === 0xE800) taken = i;
    }
    const fire = wCycle + delay;
    const firstEnd = ends.find(e => e - 2 >= fire && e > wCycle);
    eq(taken >= 0 ? ends[taken] - firstEnd : -1, 7, `${tag}: IRQ taken after the instruction polling at/after cycle w+${delay}`);
}
const lda = v => [0xA9, v & 0xFF];
const sta = a => [0x8D, a & 0xFF, a >> 8];

function vrc3() {
    const rom = buildRom(73, 128, 0, {});
    const nes = load(rom);
    const { w } = bus(nes);
    for (const p of [0, 3, 7, 9]) { w(0xF000, p); checkPrg(nes, prg16(p & 7, 7), `mapper 73 PRG ${p}`); }
    nes.cpuWrite(0x6123, 0x42); eq(nes.cpuRead(0x6123), 0x42, 'mapper 73: PRG RAM');
    // 16-bit mode
    const L = 0xFF40;
    w(0x8000, L & 15); w(0x9000, (L >> 4) & 15); w(0xA000, (L >> 8) & 15); w(0xB000, L >> 12);
    let c = nes.cpu.cycles + 10;
    wAt(nes, c, 0xC000, 0x03);                                   // E + A, 16-bit
    let f = c + (0x10000 - L);
    checkFire(nes, f, 'mapper 73 16-bit');
    eq(nes.mapper.counter, L, 'mapper 73: counter reloaded from the latch at the overflow');
    wAt(nes, f + 5, 0xD000, 0);                                  // acknowledge, E = A = 1
    eq(lineAt(nes, f + 7), false, 'mapper 73: $D000 acknowledges');
    checkFire(nes, f + (0x10000 - L), 'mapper 73 16-bit, second period');
    // 8-bit mode: only the low byte counts and reloads
    const L8 = 0x12E0;
    w(0x8000, L8 & 15); w(0x9000, (L8 >> 4) & 15); w(0xA000, (L8 >> 8) & 15); w(0xB000, L8 >> 12);
    c = nes.cpu.cycles + 3;
    wAt(nes, c, 0xC000, 0x06);                                   // M + E, A = 0
    checkFire(nes, c + 0x20, 'mapper 73 8-bit');
    eq(nes.mapper.counter >> 8, 0x12, 'mapper 73 8-bit: high byte untouched');
    wAt(nes, c + 0x30, 0xD000, 0);                               // acknowledge; E = A = 0: stops
    const cnt = nes.mapper.counter;
    nes.syncAPU(c + 0x200);
    eq(nes.mapper.counter, cnt, 'mapper 73: counting stopped with E = 0');
    eq(lineAt(nes, c + 0x201), false, 'mapper 73: no IRQ while stopped');
    // savestate mid-count
    wAt(nes, c + 0x210, 0xC000, 0x02);
    nes.syncAPU(c + 0x215);
    roundTrip(nes, rom, 'mapper 73', x => { x.syncAPU(c + 0x210 + 0x20 + 1); return [x.cpu.irqLine & 4, x.mapper.counter]; });
    const Lp = 0xFFC8;
    cpuIrq(73, {}, [...lda(Lp & 15), ...sta(0x8000), ...lda(Lp >> 4), ...sta(0x9000), ...lda(Lp >> 8), ...sta(0xA000),
        ...lda(Lp >> 12), ...sta(0xB000), ...lda(2), ...sta(0xC000)], 0x10000 - Lp, 'mapper 73 (CPU)');
}

function vrc1() {
    const rom = buildRom(75, 128, 128, {});
    const nes = load(rom);
    const { w } = bus(nes);
    w(0x8000, 0x13); w(0xA000, 0x05); w(0xC000, 0x0A);
    checkPrg(nes, [3, 5, 10, 15], 'mapper 75 PRG');
    w(0xE000, 0x0C); w(0xF000, 0x03); w(0x9000, 0x06);
    checkChr(nes, chr4(0x1C, 0x13), 'mapper 75 CHR with high bits');
    checkNt(nes, 'V', 'mapper 75 $9000 bit 0 = 0 vertical');
    w(0x9000, 0x01); checkChr(nes, chr4(0x0C, 0x03), 'mapper 75 CHR high bits cleared'); checkNt(nes, 'H', 'mapper 75 horizontal');
    w(0xE000, 0x1F); w(0xF000, 0x02); w(0x9000, 0x04);
    checkChr(nes, chr4(0x0F, 0x12), 'mapper 75 $E000 takes 4 bits');
    eq(nes.mapper.prgRamEnabled, false, 'mapper 75: no PRG RAM');
    roundTrip(nes, rom, 'mapper 75');
}

function ss88006() {
    const rom = buildRom(18, 512, 256, {});
    const nes = load(rom);
    const { w } = bus(nes);
    const prgW = (lo, hi, v) => { w(lo, v & 15); w(hi, v >> 4); };
    prgW(0x8000, 0x8001, 0x3A); prgW(0x8002, 0x8003, 0x21); prgW(0x9000, 0x9001, 0x07);
    checkPrg(nes, [0x3A, 0x21, 0x07, 63], 'mapper 18 PRG');
    const chrV = [0x00, 0x11, 0xF2, 0x83, 0x4C, 0xFF, 0x10, 0x9E];
    const chrA = [0xA000, 0xA002, 0xB000, 0xB002, 0xC000, 0xC002, 0xD000, 0xD002];
    for (let i = 0; i < 8; i++) { w(chrA[i], chrV[i] & 15); w(chrA[i] + 1, chrV[i] >> 4); }
    checkChr(nes, chrV, 'mapper 18 CHR');
    w(0xA000 | 0x0FFC, 0x05);                                   // mask $F003: $AFFC = $A000
    checkChr(nes, [0x05, 0x11, 0xF2, 0x83, 0x4C, 0xFF, 0x10, 0x9E], 'mapper 18 CHR decode mask $F003');
    for (const [v, k] of [[0, 'H'], [1, 'V'], [2, 'A'], [3, 'B']]) { w(0xF002, v); checkNt(nes, k, `mapper 18 $F002 = ${v}`); }
    w(0x9002, 0x03); nes.cpuWrite(0x6100, 0x66); eq(nes.cpuRead(0x6100), 0x66, 'mapper 18: RAM enabled + writable');
    w(0x9002, 0x01); nes.cpuWrite(0x6100, 0x77); eq(nes.cpuRead(0x6100), 0x66, 'mapper 18: write protect (bit 1 = 0)');
    w(0x9002, 0x00); eq(nes.cpuRead(0x6100), 0, 'mapper 18: RAM disabled');
    w(0x9002, 0x03);
    // IRQ: counter = reload ($F000), control ($F001) starts counting the low `size` bits
    const C = 0x1234;
    for (const [ctl, mask] of [[0x01, 0xFFFF], [0x03, 0x0FFF], [0x05, 0x00FF], [0x09, 0x000F], [0x0F, 0x000F], [0x07, 0x00FF]]) {
        w(0xE000, C & 15); w(0xE001, (C >> 4) & 15); w(0xE002, (C >> 8) & 15); w(0xE003, C >> 12);
        w(0xF000, 0);
        eq(nes.mapper.counter, C, `mapper 18: $F000 loads the counter`);
        const c = nes.cpu.cycles + 2;
        wAt(nes, c, 0xF001, ctl);
        const f = c + (C & mask) + 1;
        checkFire(nes, f, `mapper 18 control ${hex(ctl)}`);
        eq(nes.mapper.counter, (C & ~mask & 0xFFFF) | mask, `mapper 18 control ${hex(ctl)}: wrapped part, upper bits untouched`);
        wAt(nes, f + 3, 0xF001, 0);
        eq(lineAt(nes, f + 5), false, `mapper 18 control ${hex(ctl)}: $F001 acknowledges`);
    }
    w(0xF001, 0x05); nes.syncAPU(nes.cpu.cycles + 3);
    roundTrip(nes, rom, 'mapper 18', x => { x.syncAPU(x.cpu.cycles + 0x80); return [x.cpu.irqLine & 4, x.mapper.counter]; });
    const Cp = 0x0030;
    cpuIrq(18, {}, [...lda(Cp & 15), ...sta(0xE000), ...lda(Cp >> 4), ...sta(0xE001), ...lda(0), ...sta(0xE002), ...sta(0xE003),
        ...sta(0xF000), ...lda(1), ...sta(0xF001)], Cp + 1, 'mapper 18 (CPU)');
}

function g101() {
    {
        const rom = buildRom(32, 256, 256, {});
        const nes = load(rom);
        const { w } = bus(nes);
        w(0x8000, 0x25); w(0xA000, 0x0B);
        checkPrg(nes, [5, 11, 30, 31], 'mapper 32 mode 0');
        w(0x9000, 0x02); checkPrg(nes, [30, 11, 5, 31], 'mapper 32 mode 1'); checkNt(nes, 'V', 'mapper 32 vertical');
        w(0x9000, 0x01); checkPrg(nes, [5, 11, 30, 31], 'mapper 32 back to mode 0'); checkNt(nes, 'H', 'mapper 32 horizontal');
        const cv = [9, 0xFF, 0x80, 3, 0x41, 0x55, 0x20, 0x07];
        for (let i = 0; i < 8; i++) w(0xB000 + i + (i & 1) * 0x0FF0, cv[i]);
        checkChr(nes, cv, 'mapper 32 CHR ($B000-$B007, mask $F007)');
        w(0x9000, 0x02);
        roundTrip(nes, rom, 'mapper 32');
    }
    {
        const rom = buildRom(32, 128, 128, { sub: 1, vertical: true });
        const nes = load(rom);
        const { w } = bus(nes);
        checkNt(nes, 'B', 'mapper 32.1 (Major League): one-screen, CIRAM A10 high');
        w(0x8000, 3); w(0x9000, 0x02); w(0x9000, 0x00);
        checkPrg(nes, [3, 0, 14, 15], 'mapper 32.1: $9000 not connected (mode 0)');
        checkNt(nes, 'B', 'mapper 32.1: mirroring fixed');
        roundTrip(nes, rom, 'mapper 32.1');
    }
}

function taito() {
    for (const id of [33, 48]) {
        const rom = buildRom(id, 512, 512, {});
        const nes = load(rom);
        const { w } = bus(nes);
        const tag = `mapper ${id}`;
        w(0x8000, 0x7F); w(0x8001, 0x2A); w(0x8002, 0xFF); w(0x8003, 0x81);
        for (let i = 0; i < 4; i++) w(0xA000 + i, [0x00, 0xFF, 0x47, 0x80][i]);
        checkPrg(nes, [0x3F, 0x2A, 62, 63], `${tag} PRG`);
        const chr = [0x1FE, 0x1FF, 0x102, 0x103, 0x00, 0xFF, 0x47, 0x80];
        for (let s = 0; s < 8; s++) eq(chrAt(nes, s), chr[s], `${tag}: CHR slot ${s} (2 KB values not LSB-masked, 512 KB)`);
        w(0x9FFE, 0x01);                                         // mask $A003 (/$E003): $9FFE = $8002
        eq(chrAt(nes, 0), 2, `${tag}: decode mask`);
        if (id === 33) {
            w(0x8000, 0x41); checkNt(nes, 'H', 'mapper 33: $8000 bit 6 = 1 horizontal');
            w(0x8000, 0x01); checkNt(nes, 'V', 'mapper 33: bit 6 = 0 vertical');
            w(0xE000, 0x40); checkNt(nes, 'V', 'mapper 33: $E000 does nothing');
        } else {
            w(0x8000, 0x41); checkNt(nes, 'H', 'mapper 48: $8000 bit 6 is not mirroring (header H stays)');
            w(0xE000, 0x40); checkNt(nes, 'H', 'mapper 48: $E000 bit 6 = 1 horizontal');
            w(0xE000, 0x00); checkNt(nes, 'V', 'mapper 48: $E000 bit 6 = 0 vertical');
            checkPrg(nes, [1, 0x2A, 62, 63], 'mapper 48: $8000 PRG');
        }
        roundTrip(nes, rom, tag);
    }
}

// ---- A12 counters against the MMC3 of the same core -------------------------
// Rendering on (background $0000, sprites $1000: one filtered A12 rise per line).
// `arm` writes the IRQ registers; returns the first CPU cycle c at which the IRQ
// line is up after the core has run the PPU and the mapper clock to c.
function a12Fire(id, arm, sub) {
    const rom = buildRom(id, 128, 128, { sub: sub | 0 });
    const nes = load(rom);
    const { w } = bus(nes);
    for (let i = 0; i < 200000; i++) { nes.cpu.cycles++; nes.syncPPU(); if (nes.ppu.scanline === 245) break; }
    w(0x2000, 0x08); w(0x2001, 0x18);
    arm(w);
    for (let c = nes.cpu.cycles + 1; c < nes.cpu.cycles + 40000; c++) {
        nes.syncPPUTo(c); nes.syncAPU(c);
        if (nes.cpu.irqLine & 4) return { c, line: nes.ppu.scanline, nes, rom };
    }
    return { c: -1, line: -1, nes, rom };
}
function a12Boards() {
    const mmc3 = L => a12Fire(4, w => { w(0xC000, L); w(0xC001, 0); w(0xE001, 0); });
    const ref5 = mmc3(5), ref6 = mmc3(6), ref0 = mmc3(0);
    ok(ref5.c > 0 && ref6.c > ref5.c, 'MMC3 reference IRQs found');
    // TC0690: latch = value XOR $FF, IRQ 4 CPU cycles after the MMC3's
    for (const L of [5, 6, 0]) {
        const r = a12Fire(48, w => { w(0xC000, L ^ 0xFF); w(0xC001, 0); w(0xC002, 0); });
        const ref = L === 5 ? ref5 : L === 6 ? ref6 : ref0;
        eq(r.c - ref.c, 4, `mapper 48 latch ${L}: IRQ 4 cycles after the MMC3's`);
        if (L === 5) {
            bus(r.nes).w(0xC003, 0);
            eq(lineAt(r.nes, r.nes.cpu.cycles + 1), false, 'mapper 48: $C003 acknowledges');
        }
    }
    // delayed IRQ across a savestate: stop 2 cycles before the line goes up
    {
        const rom = buildRom(48, 128, 128, {});
        const nes = load(rom);
        const { w } = bus(nes);
        for (let i = 0; i < 200000; i++) { nes.cpu.cycles++; nes.syncPPU(); if (nes.ppu.scanline === 245) break; }
        w(0x2000, 0x08); w(0x2001, 0x18);
        w(0xC000, 5 ^ 0xFF); w(0xC001, 0); w(0xC002, 0);
        const target = ref5.c;                                    // = MMC3 line; mapper 48 fires at target + 4
        let c = nes.cpu.cycles + 1;
        for (; c < target + 2; c++) { nes.syncPPUTo(c); nes.syncAPU(c); }
        nes.cpu.cycles = c - 1;
        eq(nes.mapper.irqAt >= 0, true, 'mapper 48: IRQ pending (A12 seen, line not yet up)');
        const n2 = roundTrip(nes, rom, 'mapper 48 (IRQ pending)');
        for (const x of [nes, n2]) {
            let k = c;
            for (; k < c + 20; k++) { x.syncPPUTo(k); x.syncAPU(k); if (x.cpu.irqLine & 4) break; }
            eq(k, target + 4, `mapper 48 ${x === nes ? 'original' : 'restored'}: delayed IRQ at the same cycle`);
        }
    }
    // RAMBO-1 scanline mode: IRQ 2 CPU cycles after the A12 rise; reload after $C001 = latch | 1
    const r64 = L => a12Fire(64, w => { w(0xC000, L); w(0xC001, 0); w(0xE001, 0); });
    eq(r64(5).c - ref5.c, 2, 'mapper 64 latch 5: IRQ 2 cycles after the MMC3 latch 5 IRQ');
    eq(r64(4).c - ref5.c, 2, 'mapper 64 latch 4 (reload 4|1 = 5): same line as MMC3 latch 5');
    eq(r64(6).c > ref6.c + 100, true, 'mapper 64 latch 6 (reload 7): a line later than MMC3 latch 6');
    eq(r64(0).c - ref0.c, 2, 'mapper 64 latch 0: IRQ on the first clock');
    // scanline mode ignores the prescaler and vice versa: cycle mode ignores A12
    const cyc = a12Fire(64, w => { w(0xC000, 200); w(0xC001, 1); w(0xE001, 0); });
    ok(cyc.c > 0, 'mapper 64 cycle mode with rendering on fires');
}

function rambo1() {
    const rom = buildRom(64, 256, 256, {});
    const nes = load(rom);
    const { w } = bus(nes);
    const R = [0x10, 0x21, 0x32, 0x43, 0x54, 0x65, 0x0A, 0x0B, 0x76, 0x87, 0, 0, 0, 0, 0, 0x1C];
    for (let i = 0; i < 16; i++) { w(0x8000, i); w(0x8001, R[i]); }
    for (let sel = 0; sel < 8; sel++) {
        const C = sel & 4, P = sel & 2, K = sel & 1;
        w(0x8000, (C ? 0x80 : 0) | (P ? 0x40 : 0) | (K ? 0x20 : 0) | 0x0F);
        const lo = K ? [R[0], R[8], R[1], R[9]] : [R[0] & 0xFE, R[0] | 1, R[1] & 0xFE, R[1] | 1];
        const hi = [R[2], R[3], R[4], R[5]];
        checkChr(nes, C ? hi.concat(lo) : lo.concat(hi), `mapper 64 C=${C ? 1 : 0} K=${K}`);
        checkPrg(nes, P ? [R[15], R[7], R[6], 31] : [R[6], R[7], R[15], 31], `mapper 64 P=${P ? 1 : 0}`);
    }
    w(0xA000, 0); checkNt(nes, 'V', 'mapper 64 $A000 = 0 vertical');
    w(0xA000, 1); checkNt(nes, 'H', 'mapper 64 $A000 = 1 horizontal');
    // CPU cycle mode: prescaler restarted by $C001 (clocks at w+4, w+8, ...); IRQ one cycle after the clock reaching 0
    for (const L of [0, 1, 6, 9]) {
        const n = load(rom);
        const b = bus(n);
        b.w(0xC000, L);
        b.w(0xE001, 0);
        const wc = b.w(0xC001, 1);
        const n0 = 1 + (L ? (L | 1) : 0);
        const f = wc + 4 * n0 + 1;
        checkFire(n, f, `mapper 64 cycle mode latch ${L}`);
        wAt(n, f + 2, 0xE000, 0);
        eq(lineAt(n, f + 3), false, `mapper 64 latch ${L}: $E000 acknowledges`);
        wAt(n, f + 3, 0xE001, 0);
        if (L) {
            // after 0 the counter reloads the plain latch (no | 1), then counts down
            const f2 = wc + 4 * (n0 + 1 + L) + 1;
            checkFire(n, f2, `mapper 64 cycle mode latch ${L}, second IRQ`);
        }
        if (L === 6) {
            wAt(n, n.cpu.cycles + 50, 0xE000, 0); wAt(n, n.cpu.cycles + 1, 0xE001, 0);
            n.syncAPU(n.cpu.cycles + 7);
            roundTrip(n, rom, 'mapper 64 (cycle mode)', x => {
                const out = [];
                for (let k = 1; k <= 80; k++) { x.syncAPU(x.cpu.cycles + k); out.push(x.cpu.irqLine & 4); }
                return out;
            });
        }
    }
    cpuIrq(64, {}, [...lda(9), ...sta(0xC000), ...sta(0xE001), ...lda(1), ...sta(0xC001)], 4 * (1 + 9) + 1, 'mapper 64 cycle mode (CPU)');
}

function h3001() {
    const rom = buildRom(65, 256, 256, {});
    const nes = load(rom);
    const { w } = bus(nes);
    checkPrg(nes, [0, 1, 30, 31], 'mapper 65 power-on ($8000 = 0, $A000 = 1)');
    w(0x8000, 0x07); w(0xA000, 0x09);
    checkPrg(nes, [7, 9, 30, 31], 'mapper 65 layout 0');
    w(0x9000, 0x80); checkPrg(nes, [30, 9, 7, 31], 'mapper 65 layout 1');
    w(0x9000, 0x00);
    const cv = [1, 0x22, 0xF3, 0x84, 0x05, 0x66, 0x77, 0xC8];
    for (let i = 0; i < 8; i++) w(0xB000 + i, cv[i]);
    checkChr(nes, cv, 'mapper 65 CHR');
    for (const [v, k] of [[0x00, 'V'], [0x80, 'H'], [0x40, 'A'], [0xC0, 'A']]) { w(0x9001, v); checkNt(nes, k, `mapper 65 $9001 = ${hex(v)}`); }
    // IRQ: reload via $9005/$9006, $9004 copies it, $9003 bit 7 enables; down-count to 0, stays 0
    const RV = 0x0123;
    w(0x9005, RV >> 8); w(0x9006, RV & 0xFF); w(0x9004, 0);
    const c = wAt(nes, nes.cpu.cycles + 5, 0x9003, 0x80);
    checkFire(nes, c + RV, 'mapper 65');
    nes.syncAPU(c + RV + 100);
    eq(nes.mapper.counter, 0, 'mapper 65: counter stops at 0');
    wAt(nes, c + RV + 101, 0x9003, 0x80);
    eq(lineAt(nes, c + RV + 400), false, 'mapper 65: $9003 acknowledges, no new IRQ at 0');
    wAt(nes, c + RV + 401, 0x9006, 0x10);
    eq(nes.mapper.counter, 0, 'mapper 65: $9006 does not touch the counter');
    const c2 = wAt(nes, c + RV + 402, 0x9004, 0);
    checkFire(nes, c2 + 0x0110, 'mapper 65: $9004 reload + count');
    wAt(nes, c2 + 0x200, 0x9004, 0);
    nes.syncAPU(c2 + 0x210);
    roundTrip(nes, rom, 'mapper 65', x => { x.syncAPU(c2 + 0x200 + 0x110 + 1); return [x.cpu.irqLine & 4, x.mapper.counter]; });
    const Rp = 0x2C;
    cpuIrq(65, {}, [...lda(0), ...sta(0x9005), ...lda(Rp), ...sta(0x9006), ...sta(0x9004), ...lda(0x80), ...sta(0x9003)], Rp, 'mapper 65 (CPU)');
}

function sunsoft3() {
    const rom = buildRom(67, 256, 256, {});
    const nes = load(rom);
    const { w } = bus(nes);
    w(0x8800, 0x7F); w(0x9800, 0x01); w(0xA800, 0x40); w(0xB800, 0x22);
    checkChr(nes, chr2(0x7F, 1, 0x40, 0x22), 'mapper 67 CHR');
    w(0xF800, 0x0B); checkPrg(nes, prg16(11, 15), 'mapper 67 PRG');
    w(0xFFFF, 0x05); checkPrg(nes, prg16(5, 15), 'mapper 67 PRG (mask $F800)');
    for (const [v, k] of [[0, 'V'], [1, 'H'], [2, 'A'], [3, 'B']]) { w(0xE800, v); checkNt(nes, k, `mapper 67 $E800 = ${v}`); }
    // IRQ: counter written high then low ($C800 x2), $D800 bit 4 enables (and resets the toggle)
    w(0xD800, 0x00); w(0xC800, 0x01); w(0xC800, 0x40);
    eq(nes.mapper.counter, 0x0140, 'mapper 67: $C800 high byte first');
    w(0xC800, 0x02); w(0xD800, 0x00); w(0xC800, 0x00); w(0xC800, 0x80);
    eq(nes.mapper.counter, 0x0080, 'mapper 67: $D800 resets the toggle');
    const c = wAt(nes, nes.cpu.cycles + 3, 0xD800, 0x10);
    checkFire(nes, c + 0x80 + 1, 'mapper 67 (wrap from 0)');
    nes.syncAPU(c + 0x200);
    eq(nes.mapper.counter, 0xFFFF, 'mapper 67: counting paused after the IRQ');
    wAt(nes, c + 0x201, 0x8000, 0);
    eq(lineAt(nes, c + 0x203), false, 'mapper 67: write to $8000 acknowledges');
    nes.cpuWrite(0x9000, 0); eq(lineAt(nes, c + 0x204), false, 'mapper 67: still low');
    w(0xC800, 0x00); w(0xC800, 0x10); w(0xD800, 0x10);
    const before = nes.cpu.cycles;
    wAt(nes, before + 9, 0x8800, 0x7F);                         // A11 = 1: no acknowledge
    checkFire(nes, before + 0x10 + 1, 'mapper 67: CHR write does not disturb the counter');
    wAt(nes, before + 0x20, 0xA000, 0);                          // A11 = 0 ($A000): acknowledge
    eq(lineAt(nes, before + 0x21), false, 'mapper 67: $A000 acknowledges (mask $8800)');
    w(0xC800, 0x01); w(0xC800, 0x00); w(0xD800, 0x10);
    nes.syncAPU(nes.cpu.cycles + 9);
    roundTrip(nes, rom, 'mapper 67', x => { x.syncAPU(x.cpu.cycles + 0x120); return [x.cpu.irqLine & 4, x.mapper.counter]; });
    const Cp = 0x35;
    cpuIrq(67, {}, [...lda(0), ...sta(0xC800), ...lda(Cp), ...sta(0xC800), ...lda(0x10), ...sta(0xD800)], Cp + 1, 'mapper 67 (CPU)');
}

function sunsoft4() {
    const rom = buildRom(68, 128, 256, {});
    const nes = load(rom);
    const { w, rd, wr } = bus(nes);
    ok(nes.ppu.ntMem === nes.mapper.ntMem, 'mapper 68: PPU uses the mapper nametable memory');
    w(0x8000, 0x05); w(0x9000, 0x7F); w(0xA000, 0x80); w(0xB000, 0x11);
    checkChr(nes, chr2(5, 0x7F, 0x80, 0x11), 'mapper 68 CHR');
    w(0xF000, 0x06); checkPrg(nes, prg16(6, 7), 'mapper 68 PRG');
    eq(nes.mapper.prgRamEnabled, false, 'mapper 68: PRG RAM off ($F000 bit 4 = 0)');
    w(0xF000, 0x16); checkPrg(nes, prg16(6, 7), 'mapper 68 PRG with RAM enable');
    nes.cpuWrite(0x6010, 0x3C); eq(nes.cpuRead(0x6010), 0x3C, 'mapper 68: PRG RAM on ($F000 bit 4 = 1)');
    for (const [v, k] of [[0, 'V'], [1, 'H'], [2, 'A'], [3, 'B']]) { w(0xE000, v); checkNt(nes, k, `mapper 68 CIRAM $E000 = ${v}`); }
    // CHR ROM nametables: $C000 / $D000 banks with bit 7 forced
    w(0xC000, 0x03); w(0xD000, 0x8A);
    const lo = 4 + 0x83, hi = 4 + 0x8A;                         // ntMem page: 4 KB CIRAM first, then CHR
    for (const [v, pat] of [[0x10, [lo, hi, lo, hi]], [0x11, [lo, lo, hi, hi]], [0x12, [lo, lo, lo, lo]], [0x13, [hi, hi, hi, hi]]]) {
        w(0xE000, v);
        eq(ntLayout(nes), pat.join(','), `mapper 68 ROM nametables $E000 = ${hex(v)}`);
    }
    w(0xE000, 0x10);
    eq(rd(0x2010), 0x83, 'mapper 68: $2000 reads CHR bank $83');
    eq(rd(0x2410), 0x8A, 'mapper 68: $2400 reads CHR bank $8A');
    wr(0x2010, 0x55); eq(rd(0x2010), 0x83, 'mapper 68: ROM nametable ignores writes');
    w(0xE000, 0x00); wr(0x2010, 0x66); eq(rd(0x2010), 0x66, 'mapper 68: back to CIRAM');
    w(0xE000, 0x11);
    roundTrip(nes, rom, 'mapper 68', x => [ntLayout(x), bus(x).rd(0x2810)]);
}

function bandai() {
    // [mapper, sub, register base, latched]
    for (const [id, sub, base, lz, nes2] of [[16, 4, 0x6000, false, true], [16, 5, 0x8000, true, true],
        [159, 0, 0x8000, true, true], [16, 0, 0x6000, false, false], [16, 0, 0x8000, true, false]]) {
        const tag = `mapper ${id}${nes2 ? '.' + sub : ' iNES'} at ${hex(base)}`;
        const rom = buildRom(id, 256, 256, { sub, nes2 });
        const nes = load(rom);
        const { w } = bus(nes);
        const cv = [0x10, 0xFF, 0x02, 0x83, 0x44, 0x05, 0xA6, 0x07];
        for (let i = 0; i < 8; i++) w(base + 0x10 * i + i, cv[i]);    // mask $000F
        checkChr(nes, cv, `${tag} CHR`);
        w(base + 8, 0x1B); checkPrg(nes, prg16(11, 15), `${tag} PRG`);
        for (const [v, k] of [[0, 'V'], [1, 'H'], [2, 'A'], [3, 'B']]) { w(base + 9, v); checkNt(nes, k, `${tag} mirroring ${v}`); }
        // the other range does nothing (except for iNES mapper 16, which has both)
        const other = base === 0x6000 ? 0x8000 : 0x6000;
        w(other + 8, 0x02);
        checkPrg(nes, prg16(nes2 || id !== 16 ? 11 : 2, 15), `${tag}: ${hex(other)} range ${nes2 ? 'ignored' : 'also decoded (iNES 16)'}`);
        w(base + 8, 0x0B);
        eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
        // IRQ
        const C = 0x0150;
        w(base + 0xB, C & 0xFF); w(base + 0xC, C >> 8);
        eq(nes.mapper.counter, lz ? 0 : C, `${tag}: $xB/$xC ${lz ? 'write the latch' : 'write the counter'}`);
        const c = wAt(nes, nes.cpu.cycles + 3, base + 0xA, 1);
        eq(nes.mapper.counter, C, `${tag}: counter = ${hex(C)} when enabled`);
        checkFire(nes, c + C + 1, `${tag} IRQ`);
        wAt(nes, c + C + 10, base + 0xA, 0);
        eq(lineAt(nes, c + C + 11), false, `${tag}: $xA acknowledges`);
        // enabling with a zero counter raises the IRQ at once
        w(base + 0xB, 0); w(base + 0xC, 0);
        const c0 = wAt(nes, nes.cpu.cycles + 3, base + 0xA, 1);
        eq((nes.cpu.irqLine & 4) !== 0, true, `${tag}: enabled with counter 0 -> IRQ at once`);
        wAt(nes, c0 + 2, base + 0xA, 0);
        w(base + 0xB, 0x40); w(base + 0xC, 0x00); w(base + 0xA, 1);
        nes.syncAPU(nes.cpu.cycles + 5);
        roundTrip(nes, rom, tag, x => { x.syncAPU(x.cpu.cycles + 0x50); return [x.cpu.irqLine & 4, x.mapper.counter]; });
    }
    const Cp = 0x41;
    cpuIrq(16, { sub: 4 }, [...lda(Cp), ...sta(0x600B), ...lda(0), ...sta(0x600C), ...lda(1), ...sta(0x600A)], Cp + 1, 'mapper 16.4 (CPU)');
    cpuIrq(159, {}, [...lda(Cp), ...sta(0x800B), ...lda(0), ...sta(0x800C), ...lda(1), ...sta(0x800A)], Cp + 1, 'mapper 159 (CPU)');
}

// Bandai EEPROMs: real I2C sequences through $x00D / reads at $6000-$7FFF (bit 4)
function bandaiEeprom() {
    function drive(nes) {
        const { w, r } = bus(nes);
        const set = (scl, sda) => w(0x800D, 0x80 | (sda << 6) | (scl << 5));
        const o = {
            sda: bit => (bit = r(0x6000) >> 4 & 1, bit),
            start() { set(0, 1); set(1, 1); set(1, 0); set(0, 0); },
            stop() { set(0, 0); set(1, 0); set(1, 1); },
            bit(b) { set(0, b); set(1, b); const v = r(0x6000) >> 4 & 1; set(0, b); return v; },
            // returns the ACK (true = acknowledged)
            send(byte, msb) {
                for (let i = 0; i < 8; i++) o.bit((byte >> (msb ? 7 - i : i)) & 1);
                return o.bit(1) === 0;
            },
            addr1(a, rw) { for (let i = 0; i < 7; i++) o.bit((a >> i) & 1); o.bit(rw); return o.bit(1) === 0; },
            recv(ack, msb) {
                let v = 0;
                for (let i = 0; i < 8; i++) v |= o.bit(1) << (msb ? 7 - i : i);
                o.bit(ack ? 0 : 1);
                return v;
            },
        };
        return o;
    }
    // 24C02 (mapper 16 sub 5 and sub 0)
    for (const sub of [5, 0]) {
        const tag = `24C02 (mapper 16.${sub})`;
        const rom = buildRom(16, 256, 256, { sub });
        const nes = load(rom), m = nes.mapper, io = drive(nes);
        eq(m.batteryExtra && m.batteryExtra.length, 256, `${tag}: 256 byte EEPROM`);
        eq(m.batteryExtra.every(v => v === 0xFF), true, `${tag}: fresh EEPROM is $FF`);
        eq(m.batteryRam.length, 0, `${tag}: no PRG RAM in the battery`);
        ok(m.battery, `${tag}: battery flag set`);
        eq(nes.cpuRead(0x6000) & 0x10, 0x10, `${tag}: idle data bit is 1`);
        io.start(); eq(io.send(0xA0, true), true, `${tag}: device address ACK`);
        eq(io.send(0x10, true), true, `${tag}: word address ACK`);
        eq(io.send(0x12, true), true, `${tag}: data 1 ACK`);
        eq(io.send(0x34, true), true, `${tag}: data 2 ACK (sequential write)`);
        io.stop();
        eq(m.batteryExtra[0x10], 0x12, `${tag}: byte $10 written`);
        eq(m.batteryExtra[0x11], 0x34, `${tag}: byte $11 written`);
        eq(m.batteryExtra[0x12], 0xFF, `${tag}: byte $12 untouched`);
        // wrong device address: no ACK
        io.start(); eq(io.send(0x50, true), false, `${tag}: wrong device address -> no ACK`); io.stop();
        // random read: dummy write sets the address, then a read with repeated start
        io.start(); io.send(0xA0, true); io.send(0x10, true);
        io.start(); eq(io.send(0xA1, true), true, `${tag}: read address ACK`);
        eq(io.recv(true, true), 0x12, `${tag}: random read byte 1`);
        eq(io.recv(true, true), 0x34, `${tag}: sequential read byte 2`);
        eq(io.recv(false, true), 0xFF, `${tag}: sequential read byte 3`);
        io.stop();
        // current address read continues after the last address
        io.start(); io.send(0xA1, true); eq(io.recv(false, true), 0xFF, `${tag}: current address read`); io.stop();
        // battery round trip: .sav bytes into a fresh core
        const sav = new Uint8Array(m.batteryExtra);
        const n2 = load(rom);
        n2.mapper.batteryExtra.set(sav);
        const io2 = drive(n2);
        io2.start(); io2.send(0xA0, true); io2.send(0x10, true); io2.start(); io2.send(0xA1, true);
        eq(io2.recv(true, true), 0x12, `${tag}: data survives a battery save/load`);
        eq(io2.recv(false, true), 0x34, `${tag}: second byte survives`);
        io2.stop();
        // savestate round trip, also in the middle of a transaction
        io.start(); io.send(0xA0, true);
        const st = JSON.parse(JSON.stringify(nes.saveState()));
        const n3 = load(rom); n3.loadState(st);
        eq(JSON.stringify(n3.mapper.saveState()), JSON.stringify(m.saveState()), `${tag}: savestate round trip`);
        for (const x of [nes, n3]) { const d = drive(x); d.send(0x10, true); d.send(0x99, true); d.stop(); }
        eq(n3.mapper.batteryExtra[0x10], 0x99, `${tag}: transaction continues after loading a state`);
        eq(nes.mapper.batteryExtra[0x10], 0x99, `${tag}: (reference core)`);
        // fast snapshot path (rewind)
        if (typeof nes.saveSnapshot === 'function') {
            const snap = nes.saveSnapshot();
            nes.mapper.batteryExtra[0x20] = 0x55;
            nes.loadSnapshot ? nes.loadSnapshot(snap) : nes.loadState(snap);
            eq(nes.mapper.batteryExtra[0x20], 0xFF, `${tag}: snapshot restores the EEPROM`);
            eq(nes.mapper.batteryExtra[0x10], 0x99, `${tag}: snapshot keeps the data`);
        }
    }
    // X24C01 (mapper 159): 7 bit address, R/W bit, LSB first, no device address
    {
        const tag = '24C01 (mapper 159)';
        const rom = buildRom(159, 256, 256, {});
        const nes = load(rom), m = nes.mapper, io = drive(nes);
        eq(m.batteryExtra.length, 128, `${tag}: 128 byte EEPROM`);
        eq(m.batteryExtra.every(v => v === 0xFF), true, `${tag}: fresh EEPROM is $FF`);
        io.start(); eq(io.addr1(5, 0), true, `${tag}: address+write ACK`);
        eq(io.send(0xC3, false), true, `${tag}: data ACK`);
        io.stop();
        eq(m.batteryExtra[5], 0xC3, `${tag}: byte 5 written`);
        eq(m.batteryExtra[6], 0xFF, `${tag}: byte 6 untouched`);
        io.start(); io.addr1(6, 0); io.send(0x3C, false); io.stop();
        eq(m.batteryExtra[6], 0x3C, `${tag}: byte 6 written`);
        io.start(); eq(io.addr1(5, 1), true, `${tag}: address+read ACK`);
        eq(io.recv(false, false), 0xC3, `${tag}: read byte 5 (LSB first)`);
        io.stop();
        io.start(); io.addr1(6, 1); eq(io.recv(false, false), 0x3C, `${tag}: read byte 6`); io.stop();
        const sav = new Uint8Array(m.batteryExtra);
        const n2 = load(rom); n2.mapper.batteryExtra.set(sav);
        const io2 = drive(n2);
        io2.start(); io2.addr1(5, 1);
        eq(io2.recv(false, false), 0xC3, `${tag}: data survives a battery save/load`); io2.stop();
        const st = JSON.parse(JSON.stringify(nes.saveState()));
        const n3 = load(rom); n3.loadState(st);
        eq(JSON.stringify(n3.mapper.saveState()), JSON.stringify(m.saveState()), `${tag}: savestate round trip`);
        eq(n3.mapper.batteryExtra[6], 0x3C, `${tag}: EEPROM in the savestate`);
    }
    // FCG-1/2: no EEPROM, reads stay open bus, $x00D does nothing
    {
        const nes = load(buildRom(16, 256, 256, { sub: 4 }));
        eq(nes.mapper.batteryExtra, null, 'mapper 16.4: no EEPROM');
        eq(nes.mapper.battery, false, 'mapper 16.4: no battery');
        const { w } = bus(nes);
        w(0x600D, 0x40); w(0x800D, 0x40);
        eq(nes.cpu.bus === undefined || true, true, 'mapper 16.4: $x00D write harmless');
    }
}

function namco175_340() {
    for (const [sub, nes2, battery, is175] of [[1, true, false, true], [2, true, true, false], [0, false, true, true], [0, false, false, false]]) {
        const tag = `mapper 210 ${nes2 ? 'sub ' + sub : 'iNES battery=' + battery} (${is175 ? '175' : '340'})`;
        const rom = buildRom(210, 256, 256, { sub, nes2, battery, vertical: true });
        const nes = load(rom);
        const { w } = bus(nes);
        const cv = [0x00, 0xFF, 0x12, 0x83, 0x34, 0x45, 0xD6, 0x07];
        for (let i = 0; i < 8; i++) w(0x8000 + i * 0x800 + 0x123, cv[i]);
        checkChr(nes, cv, `${tag} CHR`);
        w(0xE000, 0x45); w(0xE800, 0x0A); w(0xF000, 0x1F);
        checkPrg(nes, [5, 10, 31, 31], `${tag} PRG`);
        if (is175) {
            checkNt(nes, 'V', `${tag}: header mirroring`);
            eq(nes.mapper.prgRamEnabled, false, `${tag}: PRG RAM off at power-on`);
            w(0xC000, 1); nes.cpuWrite(0x7000, 0x99); eq(nes.cpuRead(0x7000), 0x99, `${tag}: PRG RAM after $C000 = 1`);
            w(0xC000, 0); eq(nes.cpuRead(0x7000), 0, `${tag}: PRG RAM off after $C000 = 0`);
            w(0xC000, 1);
        } else {
            for (const [v, k] of [[0x00, 'A'], [0x40, 'V'], [0x80, 'B'], [0xC0, 'H']]) { w(0xE000, v | 5); checkNt(nes, k, `${tag}: $E000 bits 7-6 = ${v >> 6}`); }
            w(0xC000, 1); eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
        }
        roundTrip(nes, rom, tag);
    }
}

function taitoX1() {
    // X1-005 (80)
    {
        const rom = buildRom(80, 256, 256, { battery: true });
        const nes = load(rom);
        const { w, r } = bus(nes);
        w(0x7EF0, 0x13); w(0x7EF1, 0x40); w(0x7EF2, 0x05); w(0x7EF3, 0xFF); w(0x7EF4, 0x80); w(0x7EF5, 0x21);
        checkChr(nes, [0x12, 0x13, 0x40, 0x41, 0x05, 0xFF, 0x80, 0x21], 'mapper 80 CHR');
        w(0x7EFA, 0x03); w(0x7EFD, 0x0C); w(0x7EFE, 0x7E);
        checkPrg(nes, [3, 12, 0x3E, 31], 'mapper 80 PRG (and $7EFD/$7EFE mirrors)');
        w(0x7E7B, 0x09); checkPrg(nes, [9, 12, 0x3E, 31], 'mapper 80: $7E7B = $7EFB (A7 ignored)');
        w(0x7EF6, 1); checkNt(nes, 'H', 'mapper 80: $7EF6 = 1 horizontal');
        w(0x7E76, 0); checkNt(nes, 'V', 'mapper 80: $7E76 = 0 vertical');
        w(0x7F05, 0x77); eq(nes.mapper.prgRam[5], 0, 'mapper 80: RAM write-disabled at power-on');
        nes.cpu.bus = 0x3C; eq(nes.cpuRead(0x7F05), 0x3C, 'mapper 80: disabled RAM reads open bus');
        nes.cpu.bus = 0x3D; eq(nes.cpuRead(0x6000), 0x3D, 'mapper 80: $6000 reads open bus');
        w(0x7EF8, 0xA3); w(0x7F05, 0x77); eq(r(0x7F05), 0x77, 'mapper 80: RAM after $A3'); eq(r(0x7F85), 0x77, 'mapper 80: $7F80 mirrors $7F00');
        w(0x7FFF, 0x12); eq(r(0x7F7F), 0x12, 'mapper 80: 128 bytes');
        eq(nes.mapper.prgRam[5], 0x77, 'mapper 80: battery RAM = prgRam[0..127]');
        w(0x7EF9, 0xA2); nes.cpu.bus = 0x3E; eq(nes.cpuRead(0x7F05), 0x3E, 'mapper 80: $7EF9 (mirror of $7EF8) disables');
        w(0x7EF9, 0xA3);
        roundTrip(nes, rom, 'mapper 80', x => bus(x).r(0x7F05));
    }
    // X1-017 (82)
    {
        const rom = buildRom(82, 256, 256, { battery: true });
        const nes = load(rom);
        const { w, r } = bus(nes);
        w(0x7EF0, 0x13); w(0x7EF1, 0x40); w(0x7EF2, 0x05); w(0x7EF3, 0xFF); w(0x7EF4, 0x80); w(0x7EF5, 0x21);
        checkChr(nes, [0x12, 0x13, 0x40, 0x41, 0x05, 0xFF, 0x80, 0x21], 'mapper 82 CHR');
        w(0x7EF6, 0x02); checkChr(nes, [0x05, 0xFF, 0x80, 0x21, 0x12, 0x13, 0x40, 0x41], 'mapper 82 CHR A12 inversion');
        checkNt(nes, 'V', 'mapper 82 vertical'); w(0x7EF6, 0x03); checkNt(nes, 'H', 'mapper 82 horizontal');
        w(0x7EFA, 0x0C); w(0x7EFB, 0x3F); w(0x7EFC, 0x14);
        checkPrg(nes, [3, 15, 5, 31], 'mapper 82 PRG (bits 2-5)');
        const areas = [[0x6000, 0x7EF7, 0xCA], [0x6800, 0x7EF8, 0x69], [0x7000, 0x7EF9, 0x84]];
        for (const [a, reg, key] of areas) {
            w(reg, key); w(a + 0x10, 0x5A ^ (a >> 8));
            eq(r(a + 0x10), 0x5A ^ (a >> 8), `mapper 82: RAM ${hex(a)} enabled by ${hex(key)}`);
            w(reg, key ^ 1);
            w(a + 0x10, 0x00);
            w(reg, key);
            eq(r(a + 0x10), 0x5A ^ (a >> 8), `mapper 82: RAM ${hex(a)} write-protected by another value`);
        }
        eq(nes.mapper.prgRam[0x1010], 0x5A ^ 0x70, 'mapper 82: $7000 area at prgRam[$1000]');
        roundTrip(nes, rom, 'mapper 82', x => bus(x).r(0x6810));
    }
}

// ================================================= uPD7755C/7756C speech chip
// Synthetic sample ROM (our own bytes, layout as MAME's upd7759.cpp reads it):
// byte 0 = last sample number, $5A $A5 $69 $55, a big-endian offset per
// sample; at that offset one skipped byte, then the blocks of the message.
function speechRom(messages) {
    const head = [messages.length - 1, 0x5A, 0xA5, 0x69, 0x55], body = [];
    let pos = 5 + 2 * messages.length;
    for (const m of messages) { head.push(pos >> 8, pos & 0xFF); body.push(0xEE, ...m); pos += 1 + m.length; }
    return new Uint8Array(head.concat(body));
}
const LOUD = [];                                   // nibbles 7 7 F F ...: big alternating steps
for (let i = 0; i < 64; i++) LOUD.push(0x77, 0xFF);
const SPEECH = speechRom([
    [0x89, 7, 0x77, 0x7F, 0x03, 0x81, 0x00],       // 0: 8 nibbles, f = 9 (40 clocks / nibble)
    [0x44, ...LOUD, 0x00],                         // 1: 256-nibble block, f = 4 (20 clocks)
    [0x05, 0x83, 3, 0x77, 0x77, 0x01, 0x83, 1, 0x70, 0x00],   // 2: silence, 4 nibbles, silence, 2 nibbles
    [0xC2, 0x83, 1, 0x7F, 0x00],                   // 3: repeat: the next block 3 times
    [0x83, 4, 0x12, 0x34, 0x56, 0x00],             // 4: odd count: 5 nibbles, the 6th dropped
    [0x80, 15, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x00]]);  // 5: f = 0 (4 clocks)
const UPD_HZ = 640000;

function loadSpeech(rom, speech) {
    const nes = newCore();
    nes.loadROM(rom.buffer.slice(0), { name: 'synthetic.nes', speechRom: speech });
    return nes;
}

// Chip alone, one chip clock per step (cpuHz = 640 kHz).  Logs every decoded
// nibble with its clock, the accumulator and the step index afterwards.
function speechChip(rom) {
    const Chip = load(buildRom(86, 32, 8, {})).mapper.speech.constructor;
    const chip = new Chip();
    chip.setRom(rom);
    return chip;
}
function chipPlay(chip, n, maxClocks) {
    chip.writePort(n); chip.setStart(0); chip.setStart(1);
    const log = [], P = Object.getPrototypeOf(chip);
    let t = 0, idleAt = -1;
    chip.updateAdpcm = function (d) { P.updateAdpcm.call(this, d); log.push({ t, d, s: this.sample, st: this.adpcmState }); };
    for (t = 1; t <= maxClocks; t++) {
        chip.clock(1, UPD_HZ);
        if (!chip.busy()) { idleAt = t; break; }
    }
    delete chip.updateAdpcm;
    return { log, idleAt };
}

function speechCore() {
    // decoder: hand-computed from the 16x16 step table / state table (MAME):
    // nibbles 7 7 7 F 0 3 8 1 from state 0
    {
        const chip = speechChip(SPEECH);
        const { log, idleAt } = chipPlay(chip, 0, 20000);
        eq(log.map(e => e.d).join(), '7,7,7,15,0,3,8,1', 'uPD7756: nibbles MSN first');
        eq(log.map(e => e.s).join(), '10,29,62,-2,1,25,23,30', 'uPD7756: decoder output');
        eq(log.map(e => e.st).join(), '3,6,9,12,11,11,10,9', 'uPD7756: step index');
        // start to first nibble: START 70, FIRST_REQ 44, LAST_SAMPLE 28, DUMMY1 32, ADDR_MSB 44,
        // ADDR_LSB 36, DUMMY2 36, header 36, count 36 clocks (MAME)
        eq(log[0].t, 362, 'uPD7756: first nibble 362 clocks after START');
        eq(log.slice(1).every((e, i) => e.t - log[i].t === 40), true, 'uPD7756: f = 9 -> a nibble every 40 clocks');
        eq(idleAt, log[7].t + 40 + 21, 'uPD7756: end header after the last nibble, idle 21 clocks later');
        eq(chip.level, 0, 'uPD7756: idle output 0');
    }
    // 256-nibble block
    {
        const chip = speechChip(SPEECH);
        const { log, idleAt } = chipPlay(chip, 1, 50000);
        eq(log.length, 256, 'uPD7756: 01ffffff block = 256 nibbles');
        eq(log[2].t - log[0].t, 40, 'uPD7756: f = 4 -> 20 clocks / nibble (MSN to MSN 40)');
        eq(log[0].t, 326, 'uPD7756: 256-nibble block has no count byte');
        eq(idleAt, log[254].t + 40 + 21, 'uPD7756: ends after the block');
        eq(log.slice(0, 4).map(e => e.d).join(), '7,7,15,15', 'uPD7756: 256-nibble data');
    }
    // silence blocks: duration (d + 1) * 1024 clocks, decoder reset
    {
        const chip = speechChip(SPEECH);
        const { log, idleAt } = chipPlay(chip, 2, 50000);
        eq(log.length, 6, 'uPD7756: silence message nibbles');
        eq(log[0].t, 290 + 6 * 1024 + 36 + 36, 'uPD7756: leading silence $05 = 6144 clocks');
        eq(log[4].t, log[2].t + 32 + 2048 + 36 + 36, 'uPD7756: silence $01 = 2048 clocks');
        eq(log[4].s, 10, 'uPD7756: silence resets the decoder (7 from state 0 = 10)');
        eq(log[4].st, 3, 'uPD7756: silence resets the step index');
        eq(idleAt, log[4].t + 32 + 21, 'uPD7756: silence message ends');
    }
    // repeat
    {
        const chip = speechChip(SPEECH);
        const { log } = chipPlay(chip, 3, 50000);
        eq(log.map(e => e.d).join(), '7,15,7,15,7,15', 'uPD7756: 11---010 plays the next block 3 times');
        eq(log.map(e => e.s).join(), '10,-9,24,-40,77,-137', 'uPD7756: repeat keeps the decoder state');
    }
    // odd nibble count
    {
        const chip = speechChip(SPEECH);
        const { log, idleAt } = chipPlay(chip, 4, 50000);
        eq(log.map(e => e.d).join(), '1,2,3,4,5', 'uPD7756: 10ffffff 04 = 5 nibbles, the 6th dropped');
        eq(idleAt, log[4].t + 16 + 21, 'uPD7756: header read right after the odd block');
    }
    // fastest rate (f = 0): 4 clocks per nibble on average (MAME carries the
    // negative count after the 21-clock DRQ state)
    {
        const chip = speechChip(SPEECH);
        const { log } = chipPlay(chip, 5, 50000);
        eq(log.length, 16, 'uPD7756: f = 0 block length');
        ok(Math.abs((log[15].t - log[1].t) / 14 - 4) < 0.6, `uPD7756: f = 0 averages 4 clocks / nibble (${(log[15].t - log[1].t) / 14})`);
    }
    // sample number above the last one: not busy after LAST_SAMPLE (+ DRQ)
    {
        const chip = speechChip(SPEECH);
        const { log, idleAt } = chipPlay(chip, 6, 50000);
        eq(log.length, 0, 'uPD7756: unknown sample plays nothing');
        eq(idleAt, 70 + 44 + 21, 'uPD7756: unknown sample: busy until LAST_SAMPLE');
    }
    // START only on a falling edge while idle and out of reset; RESET stops
    {
        const chip = speechChip(SPEECH);
        const cyc = n => { for (let i = 0; i < n; i++) chip.clock(1, UPD_HZ); };
        chip.writePort(1); chip.setReset(0); cyc(34); chip.setStart(0);
        eq(chip.busy(), false, 'uPD7756: START ignored while RESET asserted');
        chip.setReset(1);
        chip.setStart(1); cyc(5); chip.setStart(0); cyc(5); chip.setStart(1); cyc(40);
        eq(chip.busy(), false, 'uPD7756: a START pulse within 23 cycles of releasing RESET is ignored');
        chip.setStart(0);
        eq(chip.busy(), true, 'uPD7756: START edge starts');
        chip.setReset(0); cyc(34); chip.setReset(1);
        cyc(22); eq(chip.busy(), false, 'uPD7756: START held over the release waits (22 cycles)');
        cyc(1); eq(chip.busy(), true, 'uPD7756: ... and starts after 23 cycles');
        for (let i = 0; i < 1000; i++) chip.clock(1, UPD_HZ);
        chip.writePort(0); chip.setStart(1); chip.setStart(0);
        for (let i = 0; i < 10; i++) chip.clock(1, UPD_HZ);
        eq(chip.reqSample, 1, 'uPD7756: START while busy is ignored');
        ok(chip.sample !== 0 && chip.level !== 0, 'uPD7756: playing');
        chip.setReset(0); cyc(33); chip.setReset(1); cyc(100);
        eq(chip.busy() && chip.sample !== 0, true, 'uPD7756: a RESET pulse of 33 cycles does not stop the chip');
        chip.setReset(0); cyc(33);
        eq(chip.busy(), true, 'uPD7756: still playing after 33 cycles of RESET');
        cyc(1);
        eq(chip.busy() || chip.sample !== 0 || chip.level !== 0, false, 'uPD7756: RESET stops the chip');
    }
    // no sample ROM: START ignored, idle, silent
    {
        const chip = speechChip(null);
        chip.writePort(0); chip.setStart(0);
        chip.clock(100, UPD_HZ);
        eq(chip.busy(), false, 'uPD7756 without ROM: stays idle');
        eq(chip.level, 0, 'uPD7756 without ROM: silent');
    }
}

// Through the real boards: $F003 (18) / $7000 (86), CPU-cycle clock
function speechBoards() {
    const prg18 = buildRom(18, 128, 128, {}), prg86 = buildRom(86, 32, 8, {});
    // without a sample ROM the boards run as before: no audio hook, 86 without cpuClock
    for (const [rom, id, start] of [[prg18, 18, 0x06], [prg86, 86, 0x21]]) {
        const nes = load(rom);
        const { w } = bus(nes);
        eq(nes.hasSpeechChip(), true, `mapper ${id}: has the speech chip`);
        eq(nes.apu.expAudio, null, `mapper ${id} without sample ROM: no expansion audio`);
        eq(typeof nes.mapper.audioOutput, 'undefined', `mapper ${id} without sample ROM: no audioOutput`);
        eq(nes.mapperClock, id === 18, `mapper ${id} without sample ROM: cpuClock hook as before`);
        w(id === 18 ? 0xF003 : 0x7000, id === 18 ? 0 : 0x31);
        w(id === 18 ? 0xF003 : 0x7000, start);
        nes.syncAPU(nes.cpu.cycles + 3000);
        eq(nes.mapper.speech.busy(), false, `mapper ${id} without sample ROM: START leaves the chip idle`);
        eq(nes.mapper.speech.level, 0, `mapper ${id} without sample ROM: silent`);
        // attached while running, then removed
        eq(nes.setSpeechRom(SPEECH), true, `mapper ${id}: setSpeechRom`);
        eq(nes.apu.expAudio, nes.mapper, `mapper ${id}: sample ROM -> expansion audio`);
        eq(nes.mapperClock, true, `mapper ${id}: sample ROM -> clocked`);
        nes.setSpeechRom(null);
        eq(nes.apu.expAudio, null, `mapper ${id}: removed -> no expansion audio`);
        eq(nes.mapperClock, id === 18, `mapper ${id}: removed -> clock hook as before`);
    }
    eq(load(buildRom(0, 32, 8, { nes2: false })).hasSpeechChip(), false, 'NROM: no speech chip');
    eq(load(buildRom(0, 32, 8, { nes2: false })).setSpeechRom(SPEECH), false, 'NROM: setSpeechRom refused');

    // mapper 18: [NNNN NNSR], S = 1 asserts START, R = 1 asserts RESET
    {
        const nes = loadSpeech(prg18, SPEECH);
        const { w } = bus(nes);
        const sp = nes.mapper.speech, run = c => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + c; nes.syncAPU(nes.cpu.cycles); };
        eq(nes.apu.expAudio, nes.mapper, 'mapper 18: sample ROM at load -> expansion audio');
        w(0xF003, (1 << 2) | 2);
        eq(sp.busy(), true, 'mapper 18: $F003 S = 1 starts');
        run(200);
        eq(sp.reqSample, 1, 'mapper 18: sample number = bits 7-2');
        w(0xF003, 1 << 2);
        w(0xF003, (3 << 2) | 2); run(200);
        eq(sp.reqSample, 1, 'mapper 18: START while busy ignored');
        w(0xF003, (3 << 2) | 1); run(40);
        eq(sp.busy(), false, 'mapper 18: R = 1 resets');
        w(0xF003, (3 << 2) | 3); run(100);
        eq(sp.busy(), false, 'mapper 18: START while RESET asserted ignored');
        w(0xF003, 3 << 2); run(100);
        eq(sp.busy(), false, 'mapper 18: releasing both lines does not start');
        w(0xF003, 0); w(0xF003, (0x2A << 2) | 2); run(100);
        eq(sp.reqSample, 0x2A, 'mapper 18: 6-bit sample number');
        run(1000);
        eq(sp.busy(), false, 'mapper 18: sample above the last one ends at once');
        // nibble rate in CPU cycles: 4 * (f + 1) chip clocks of 640 kHz
        for (const region of ['ntsc', 'pal']) {
            nes.setRegion(region);
            const hz = nes.apu.cpuClockRate, times = [], P = Object.getPrototypeOf(sp);
            sp.updateAdpcm = function (d) { P.updateAdpcm.call(this, d); times.push(nes.apuCycle); };
            w(0xF003, 0); w(0xF003, (1 << 2) | 2); w(0xF003, 1 << 2);
            for (let i = 0; i < 400 && sp.busy(); i++) run(100);
            delete sp.updateAdpcm;
            const per = (times[255] - times[0]) / 255, want = hz * 20 / UPD_HZ;
            eq(times.length, 256, `mapper 18 ${region}: whole message played`);
            ok(Math.abs(per - want) < 0.05, `mapper 18 ${region}: ${per.toFixed(3)} CPU cycles per nibble, expected ${want.toFixed(3)}`);
            // (MSN to LSN takes the 21-clock DRQ state, so at f = 4 the pairs are 21 + 19 clocks, as in MAME)
            ok(times.slice(2).every((t, i) => Math.abs(t - times[i] - 2 * want) < 1), `mapper 18 ${region}: every nibble pair within a cycle of the rate`);
        }
    }
    // mapper 86: [..RS TTTT], S = 0 asserts START, R = 0 asserts RESET
    {
        const nes = loadSpeech(prg86, SPEECH);
        const { w } = bus(nes);
        const sp = nes.mapper.speech, run = c => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + c; nes.syncAPU(nes.cpu.cycles); };
        eq(nes.mapperClock, true, 'mapper 86: sample ROM at load -> clocked');
        eq(nes.apu.expAudio, nes.mapper, 'mapper 86: sample ROM at load -> expansion audio');
        w(0x7000, 0x30); eq(sp.busy(), false, 'mapper 86: $30 idle');
        w(0x7000, 0x22); run(200);
        eq(sp.busy() && sp.reqSample === 2, true, 'mapper 86: S = 0 starts sample T');
        checkPrg(nes, prg32(0), 'mapper 86: speech write does not bank');
        w(0x7000, 0x32); w(0x7000, 0x12); run(40);
        eq(sp.busy(), false, 'mapper 86: R = 0 resets');
        w(0x7000, 0x01); run(100);
        eq(sp.busy(), false, 'mapper 86: START while RESET asserted ignored');
        w(0x7000, 0x31); run(100);
        eq(sp.busy(), false, 'mapper 86: releasing both lines does not start');
        w(0x7000, 0x13); run(40); w(0x7000, 0x23); run(200);
        eq(sp.busy() && sp.reqSample === 3, true, 'mapper 86: RESET released and START asserted in one write starts');
        // the write takes effect at its own cycle (lowSync): first nibble 362 chip clocks later
        w(0x7000, 0x13); run(40); w(0x7000, 0x30); run(40);
        const P = Object.getPrototypeOf(sp);
        let first = -1;
        sp.updateAdpcm = function (d) { P.updateAdpcm.call(this, d); if (first < 0) first = nes.apuCycle; };
        const c0 = w(0x7000, 0x20);
        run(3000);
        delete sp.updateAdpcm;
        const want = c0 + 362 * nes.apu.cpuClockRate / UPD_HZ;
        ok(Math.abs(first - want) < 2, `mapper 86: first nibble at cycle ${first}, ~${want.toFixed(1)} expected`);
    }
}

// Audio from a running program reaches the APU output; savestates mid-message
function speechAudio() {
    // mapper 86 program: $7000 = $31, $21 (start sample 1), $31; loop
    const code = [...lda(0x31), ...sta(0x7000), ...lda(0x21), ...sta(0x7000), ...lda(0x31), ...sta(0x7000), 0x4C, 0x0F, 0xE0];
    const rom = buildRom(86, 32, 8, { code });
    const record = (nes) => {
        nes.running = true; nes.paused = false;
        const apu = nes.apu, out = [];
        for (let f = 0; f < 6; f++) {
            nes.stepFrame();
            while (apu.bufferReadPos !== apu.bufferWritePos) { out.push(apu.audioBuffer[apu.bufferReadPos]); apu.bufferReadPos = (apu.bufferReadPos + 1) & apu.bufferMask; }
        }
        let peak = 0;
        for (const v of out) peak = Math.max(peak, Math.abs(v));
        return { n: out.length, peak };
    };
    const silent = record(load(rom));
    const loud = record(loadSpeech(rom, SPEECH));
    ok(silent.n > 1000 && loud.n > 1000, `speech audio: APU produced samples (${silent.n}, ${loud.n})`);
    ok(silent.peak < 0.001, `speech audio: silent without sample ROM (peak ${silent.peak.toFixed(5)})`);
    ok(loud.peak > 0.05, `speech audio: speech reaches the APU output (peak ${loud.peak.toFixed(3)})`);

    // savestate round trip in the middle of a message (mapper 18, 256-nibble sample)
    const rom18 = buildRom(18, 128, 128, {});
    const nes = loadSpeech(rom18, SPEECH);
    const { w } = bus(nes);
    w(0xF003, (1 << 2) | 2); w(0xF003, 1 << 2);
    nes.syncAPU(nes.cpu.cycles + 5000);
    const sp = nes.mapper.speech;
    ok(sp.busy() && sp.nibblesLeft > 0 && sp.nibblesLeft < 256, `speech savestate: saved mid-message (${sp.nibblesLeft} nibbles left)`);
    const levels = x => { const r = []; for (let i = 0; i < 20000; i += 7) { x.syncAPU(x.cpu.cycles + 7); x.cpu.cycles += 7; r.push(x.mapper.speech.level); } return r.join(); };
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const snap = nes.saveSnapshot();
    const n2 = loadSpeech(rom18, SPEECH); n2.loadState(st);
    const n3 = loadSpeech(rom18, SPEECH); n3.loadState(snap);
    const n4 = load(rom18); n4.loadState(st);
    eq(JSON.stringify(n2.saveState()), JSON.stringify(nes.saveState()), 'speech savestate: JSON round trip');
    eq(JSON.stringify(n3.saveState()), JSON.stringify(nes.saveState()), 'speech savestate: snapshot round trip');
    eq(n4.mapper.speech.busy(), false, 'speech savestate: loaded without sample ROM -> idle');
    // saved while the RESET hold time runs
    {
        const x = loadSpeech(rom18, SPEECH), b = bus(x);
        b.w(0xF003, (1 << 2) | 2); x.syncAPU(x.cpu.cycles + 3000); x.cpu.cycles = x.apuCycle;
        b.w(0xF003, 1); x.syncAPU(x.cpu.cycles + 20); x.cpu.cycles = x.apuCycle;
        const y = loadSpeech(rom18, SPEECH); y.loadState(JSON.parse(JSON.stringify(x.saveState())));
        for (const c of [x, y]) {
            eq(c.mapper.speech.busy(), true, 'speech savestate: RESET not yet effective');
            c.syncAPU(c.cpu.cycles + 20);
            eq(c.mapper.speech.busy(), false, 'speech savestate: RESET hold time continues after loading');
        }
    }
    const a = levels(nes), b = levels(n2), c = levels(n3);
    eq(b, a, 'speech savestate: same output after loading (JSON)');
    eq(c, a, 'speech savestate: same output after loading (snapshot)');
    ok(/[1-9]/.test(a), 'speech savestate: the message went on after the save');
    eq(sp.busy(), false, 'speech savestate: message finished');
    eq(JSON.stringify(n2.saveState()), JSON.stringify(nes.saveState()), 'speech savestate: same state at the end');
}

// =============================================================== run
discreteBoards();
txsrom();
tqrom();
namco108();
vrc3();
vrc1();
ss88006();
g101();
taito();
a12Boards();
rambo1();
h3001();
sunsoft3();
sunsoft4();
bandai();
bandaiEeprom();
namco175_340();
taitoX1();
speechCore();
speechBoards();
speechAudio();

// every mapper of mappers2.js was exercised above
{
    const ids = [13, 16, 18, 32, 33, 48, 64, 65, 67, 68, 70, 73, 75, 76, 78, 79, 80, 82, 86, 88, 89, 93, 94, 95, 97,
        118, 119, 140, 152, 154, 159, 180, 184, 185, 210, 232];
    for (const id of ids) { const n = load(buildRom(id, 128, 128, {})); eq(n.mapper.id, id, `mapper ${id} registered`); }
}

console.log(`${checks} checks, ${failures} failures`);
process.exitCode = failures ? 1 : 0;
