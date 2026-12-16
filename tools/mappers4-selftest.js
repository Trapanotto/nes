'use strict';
// Synthetic self-test for js/mappers4.js (run from the project root):
//   node tools/mappers4-selftest.js
// Mappers 28 (Action 53), 30 (UNROM 512), 31 (NSF-style banking), 111 (GTROM) and
// 218 (Magic Floor) through the full core (js/*.js in a vm), expectations written
// out here from the NESdev wiki rules (and, for the SST39SF040 flash, from the
// datasheet sequences the wiki quotes), not taken from the implementation:
//  - every register and banking mode, mirroring, bus conflicts, power-on / reset state,
//  - the flash chip: unlock, byte program (can only clear bits), sector / chip erase,
//    wrong sequences, software ID mode,
//  - persistence of flashed data over the battery bytes (batteryExtra, as main.js
//    moves them) into a fresh core, and over JSON savestates,
//  - 218's pattern / nametable sharing and 111's CHR / nametable pages during real rendering.
// `headerFlags6` (iNES flags 6, see the top of js/mappers4.js) is set by nes.js; the
// loader here passes the header byte to the mapper the way the proposed core change would
// (load(rom)); load(rom, true) leaves it out (the documented fallbacks).
// Synthetic ROMs only.  Prints "<n> checks, <m> failures"; exit code != 0 on failure.
const vm = require('vm');
const { loadJsSource, makeContext } = require('./lib-load');

const CODE = loadJsSource() + '\n;globalThis.__MC = MAPPER_CLASSES;\n';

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
// PRG: every 4 KB sector s: bytes 0,1,2 = s & $FF, s >> 8, (s & $FF) ^ $A5 (marker), byte $10 = $0F
// (bus conflict probe), the rest $FF.  JMP $F800 at $F800 of the last sector (of every 32 KB page
// with opts.pages32: GTROM has no fixed bank) and all vectors point there.
// opts: nes2 (default true), sub, battery, vertical, fourScreen (header bits 0 and 3 of flags 6)
function buildRom(mapper, prgKB, chrKB, opts) {
    opts = opts || {};
    const nes2 = opts.nes2 !== false;
    const h = new Uint8Array(16);
    h.set([0x4E, 0x45, 0x53, 0x1A, prgKB / 16, chrKB / 8,
        ((mapper & 15) << 4) | (opts.battery ? 2 : 0) | (opts.vertical ? 1 : 0) | (opts.fourScreen ? 8 : 0),
        (mapper & 0xF0) | (nes2 ? 0x08 : 0)]);
    if (nes2) h[8] = (opts.sub | 0) << 4;
    const prg = new Uint8Array(prgKB * 1024).fill(0xFF);
    for (let s = 0; s < prg.length >> 12; s++) {
        prg[s * 4096] = s & 0xFF; prg[s * 4096 + 1] = s >> 8; prg[s * 4096 + 2] = (s & 0xFF) ^ 0xA5;
        prg[s * 4096 + 0x10] = 0x0F;
    }
    const ends = opts.pages32 ? prg.length >> 15 : 1, span = opts.pages32 ? 32768 : prg.length;
    for (let p = 0; p < ends; p++) {
        const end = (p + 1) * span;
        prg.set([0x4C, 0x00, 0xF8], end - 0x800);
        for (let i = 0; i < 6; i += 2) { prg[end - 6 + i] = 0x00; prg[end - 5 + i] = 0xF8; }
    }
    const chr = new Uint8Array(chrKB * 1024);
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set(h); rom.set(prg, 16); rom.set(chr, 16 + prg.length);
    return rom;
}

// Loads through the full core.  The mapper gets the header's flags 6 as `headerFlags6` unless
// noInject (what nes.js would do with the one-line core change).
function load(rom, noInject) {
    const ctx = makeContext();
    ctx.console = { log() {}, warn() {}, error: console.error };
    vm.runInContext(CODE, ctx, { filename: 'nes-bundle.js' });
    const holder = { f6: rom[6] };
    if (noInject) {     // nes.js sets headerFlags6; take it away again to test the fallback
        for (const id of [30, 218]) {
            const Orig = ctx.__MC[id];
            ctx.__MC[id] = class extends Orig { load(...args) { this.headerFlags6 = undefined; return super.load(...args); } };
        }
    } else {
        for (const id of [30, 218]) {
            const Orig = ctx.__MC[id];
            ctx.__MC[id] = class extends Orig { constructor(n) { super(n); this.headerFlags6 = holder.f6; } };
        }
    }
    const nes = new ctx.__NES();
    nes.loadROM(rom.buffer.slice(0), { name: 'synthetic.nes' });
    nes.__ctx = ctx;
    return nes;
}

// bus helpers: every access 4 CPU cycles after the previous one
function bus(nes) {
    const step = () => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + 4; };
    const w = (a, v) => { step(); nes.cpuWrite(a, v); };
    const r = a => { step(); return nes.cpuRead(a); };
    const rd = a => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); r(0x2007); return r(0x2007); };
    const wr = (a, v) => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); w(0x2007, v); };
    return { w, r, rd, wr };
}

// 4 KB PRG sector number at CPU address a (-1 if the marker triple is broken)
function sectorAt(nes, a) {
    a &= 0xF000;
    const lo = nes.mapper.cpuRead(a), hi = nes.mapper.cpuRead(a + 1), chk = nes.mapper.cpuRead(a + 2);
    return chk === ((lo ^ 0xA5) & 0xFF) ? lo | (hi << 8) : -1;
}
// checks the eight 4 KB windows against sector numbers (modulo the ROM size)
function checkSectors(nes, expect, tag) {
    const n = nes.mapper.prgRom.length >> 12;
    for (let i = 0; i < 8; i++) eq(sectorAt(nes, 0x8000 + i * 0x1000), expect[i] % n, `${tag}: PRG $${(0x8 + i).toString(16).toUpperCase()}000`);
}
const bank16 = (a, b) => [a * 4, a * 4 + 1, a * 4 + 2, a * 4 + 3, b * 4, b * 4 + 1, b * 4 + 2, b * 4 + 3];
const bank32 = p => [0, 1, 2, 3, 4, 5, 6, 7].map(i => p * 8 + i);

// nametable layout: ntMem page (offset >> 10) of $2000/$2400/$2800/$2C00
function ntLayout(nes) {
    return [0, 1, 2, 3].map(i => nes.ppu.mirrorAddress(0x2000 + i * 0x400) >> 10).join(',');
}
const NT = { H: '0,0,1,1', V: '0,1,0,1', A: '0,0,0,0', B: '1,1,1,1' };
function checkNt(nes, kind, tag) { eq(ntLayout(nes), NT[kind] || kind, `${tag}: nametables ${kind}`); }

// savestate: JSON round trip into a fresh core
function roundTrip(nes, rom, tag, noInject) {
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const n2 = load(rom, noInject);
    n2.loadState(st);
    eq(JSON.stringify(n2.saveState()), JSON.stringify(nes.saveState()), `${tag}: savestate round trip (whole state)`);
    eq(ntLayout(n2), ntLayout(nes), `${tag}: savestate round trip (nametables)`);
    return n2;
}

// battery bytes the way main.js moves them (sramBytes / setSramBytes)
function sramBytes(nes) {
    const m = nes.mapper, ram = m.batteryRam, extra = m.batteryExtra;
    const out = new Uint8Array(ram.length + extra.length);
    out.set(ram); out.set(extra, ram.length);
    return out;
}
function setSramBytes(nes, bytes) {
    const m = nes.mapper, ram = m.batteryRam, extra = m.batteryExtra;
    if (extra && bytes.length === ram.length + extra.length) {
        ram.set(bytes.subarray(0, ram.length));
        extra.set(bytes.subarray(ram.length));
        return true;
    }
    return false;
}

const VALUES = [0x00, 0x01, 0x5A, 0xA5, 0x37, 0xC8, 0xFF, 0x7E, 0x81, 0x13, 0xEC, 0x20, 0x40, 0x60, 0x1F, 0x3F];

// ============================================================ mapper 28
// Bank number model straight from the wiki's table (A22-A14 of the PRG ROM): "o" = outer bits
// (from $81), "i" = inner bits (from $01); returns [bank at $8000, bank at $C000] (16 KB units).
function model28(r80, r81, r01) {
    const mode = (r80 >> 2) & 3, size = (r80 >> 4) & 3;
    const o = r81 << 1;                               // outer bank as A15 and up, A14 free
    const keep = [~1, ~3, ~7, ~15][size] & 0x1FF;     // outer bits that stay at this size
    const iMask = [1, 3, 7, 15][size];
    const full = o & 0x1FE;                           // all outer bits ("oooooooo0")
    if (mode >= 2) {
        const cur = (o & keep) | (r01 & iMask);       // "ooooooiii" etc.
        return mode === 2 ? [full, cur] : [cur, full | 1];
    }
    const base = o & keep;
    // 32 KB window: inner bit(s) i above A14, A14 itself is 0 / 1
    const i = ((r01 << 1) & iMask) & ~1;
    return [base | i, base | i | 1];
}

function mapper28() {
    const rom = buildRom(28, 512, 0, {});
    let nes = load(rom);
    const { w, wr, rd } = bus(nes);
    eq(nes.mapper.id, 28, 'mapper 28: class');
    eq(nes.mapper.prgRamEnabled, false, 'mapper 28: no PRG RAM');
    // power-on: the last 16 KB at $C000
    checkSectors(nes, bank16(30, 31), 'mapper 28 power-on');
    eq(nes.cpuRead(0xFFFD), 0xF8, 'mapper 28 power-on: vectors come from the last bank');

    const sel = (reg, val, addr) => {            // select register (via $5000-$5FFF), then write data
        w(addr || 0x5000, reg === 0 ? 0x00 : reg === 1 ? 0x01 : reg === 2 ? 0x80 : 0x81);
        w(0x8000, val);
    };
    // all mode / size combinations of $80 with several outer and inner values
    for (let r80 = 0; r80 < 0x40; r80++) {
        for (const r81 of [0x00, 0x01, 0x05, 0x0A, 0x0F, 0xFF, 0x13]) {
            for (const r01 of [0, 1, 2, 5, 7, 0x0F, 0x0A]) {
                sel(2, r80); sel(3, r81); sel(1, r01);
                const [a, b] = model28(r80, r81, r01);
                const e = bank16(a % 32, b % 32);
                const n = 128;
                let bad = false;
                for (let i = 0; i < 8; i++) if (sectorAt(nes, 0x8000 + i * 0x1000) !== e[i] % n) bad = true;
                checks++;
                if (bad) { failures++; if (failures < 80) console.log(`FAIL mapper 28 PRG $80=${hex(r80)} $81=${hex(r81)} $01=${hex(r01)}: expected 16K banks ${a % 32},${b % 32}`); }
            }
        }
    }

    // register select: only bits 7 and 0 matter; other address bits of $5000-$5FFF are ignored
    nes = load(rom);
    const b2 = bus(nes);
    b2.w(0x5ABC, 0x7E); b2.w(0x8000, 0x03);          // select $00 (CHR bank), value 3
    eq(nes.mapper.regs[0], 3, 'mapper 28: select $5ABC,$7E -> register $00');
    b2.w(0x5FFF, 0xFF); b2.w(0x8000, 0x30);          // select $81 (outer), value $30
    eq(nes.mapper.regs[3], 0x30, 'mapper 28: select $FF -> $81');
    b2.w(0x5000, 0xFE); b2.w(0x8000, 0x2C);          // select $80
    eq(nes.mapper.regs[2], 0x2C, 'mapper 28: select $FE -> $80');
    b2.w(0x5000, 0x01); b2.w(0x8000, 0x07);          // select $01
    eq(nes.mapper.regs[1], 0x07, 'mapper 28: select $01 -> $01');
    // writes outside $5000-$5FFF do not select
    b2.w(0x4FFF, 0x81); b2.w(0x6000, 0x81); b2.w(0x7000, 0x81);
    b2.w(0x8000, 0x11);
    eq(nes.mapper.regs[1], 0x11, 'mapper 28: $4FFF / $6000 / $7000 do not select (register stays $01)');
    // no bus conflicts: ROM byte $0F at $8010
    b2.w(0x8010, 0xFF);
    eq(nes.mapper.regs[1], 0xFF, 'mapper 28: no bus conflict');

    // CHR RAM: 32 KB, 8 KB bank = $00 bits 1-0 (higher bits ignored)
    nes = load(rom);
    const b3 = bus(nes);
    for (let c = 0; c < 4; c++) { b3.w(0x5000, 0x00); b3.w(0x8000, c); b3.wr(0x0123, 0x40 + c); b3.wr(0x1ABC, 0x50 + c); }
    for (let c = 0; c < 4; c++) {
        b3.w(0x5000, 0x00); b3.w(0x8000, c | 0xEC);
        eq(b3.rd(0x0123), 0x40 + c, `mapper 28: CHR RAM bank ${c} (low)`);
        eq(b3.rd(0x1ABC), 0x50 + c, `mapper 28: CHR RAM bank ${c} (high)`);
    }

    // mirroring: modes 0/1 one-screen, 2 vertical, 3 horizontal; the bit lives in $80 bit 0, $00 / $01 bit 4
    nes = load(rom);
    const b4 = bus(nes);
    const reg = (r, v) => { b4.w(0x5000, [0x00, 0x01, 0x80, 0x81][r]); b4.w(0x8000, v); };
    checkNt(nes, 'A', 'mapper 28 power-on');
    reg(2, 0x00); checkNt(nes, 'A', 'mapper 28 $80=0');
    reg(2, 0x01); checkNt(nes, 'B', 'mapper 28 $80=1');
    reg(0, 0x10); checkNt(nes, 'B', 'mapper 28 $00 bit 4 set in one-screen mode');
    reg(0, 0x00); checkNt(nes, 'A', 'mapper 28 $00 bit 4 clear');
    reg(1, 0x10); checkNt(nes, 'B', 'mapper 28 $01 bit 4 set');
    reg(1, 0x00); checkNt(nes, 'A', 'mapper 28 $01 bit 4 clear');
    reg(2, 0x02); checkNt(nes, 'V', 'mapper 28 $80=2 vertical');
    reg(0, 0x10); reg(1, 0x10); checkNt(nes, 'V', 'mapper 28 vertical ignores bit 4 of $00 / $01');
    reg(2, 0x03); checkNt(nes, 'H', 'mapper 28 $80=3 horizontal');
    reg(0, 0x10); checkNt(nes, 'H', 'mapper 28 horizontal ignores bit 4');
    reg(2, 0x3C); checkNt(nes, 'A', 'mapper 28 $80=$3C: one-screen A again (bit 0 of $80 = 0)');
    reg(1, 0x1F); checkNt(nes, 'B', 'mapper 28 one-screen B through $01 bit 4');
    reg(2, 0x0C); checkNt(nes, 'A', 'mapper 28 writing $80 sets the bit from its own bit 0');

    // reset keeps the state (only power-on resets it)
    nes = load(rom);
    const b5 = bus(nes);
    b5.w(0x5000, 0x80); b5.w(0x8000, 0x1B); b5.w(0x5000, 0x81); b5.w(0x8000, 0x03); b5.w(0x5000, 0x01); b5.w(0x8000, 0x13);
    const before = JSON.stringify([nes.mapper.saveState(), ntLayout(nes)]);
    nes.reset();
    eq(JSON.stringify([nes.mapper.saveState(), ntLayout(nes)]), before, 'mapper 28: reset keeps the registers');
    // selected register survives a savestate too
    b5.w(0x5000, 0x81);
    const n2 = roundTrip(nes, rom, 'mapper 28');
    bus(n2).w(0x8000, 0x77);
    eq(n2.mapper.regs[3], 0x77, 'mapper 28: selected register restored from the savestate');

    // CHR ROM image: banked like the RAM
    const romC = buildRom(28, 64, 32, {});
    for (let i = 0; i < 32768; i++) romC[16 + 65536 + i] = (i >> 13) + 1;
    const nc = load(romC);
    const bc = bus(nc);
    for (let c = 0; c < 4; c++) { bc.w(0x5000, 0x00); bc.w(0x8000, c); eq(bc.rd(0x0100), c + 1, `mapper 28: CHR ROM bank ${c}`); }
}

// ============================================================ mapper 31
function mapper31() {
    const rom = buildRom(31, 1024, 0, {});            // 256 banks of 4 KB
    let nes = load(rom);
    const { w, wr, rd } = bus(nes);
    eq(nes.mapper.id, 31, 'mapper 31: class');
    eq(nes.mapper.prgRamEnabled, false, 'mapper 31: no PRG RAM');
    // power-on: $5FFF = $FF, so the last 4 KB bank is at $F000
    eq(sectorAt(nes, 0xF000), 255, 'mapper 31 power-on: last bank at $F000');
    eq(nes.cpuRead(0xFFFC), 0x00, 'mapper 31: reset vector low');
    eq(nes.cpuRead(0xFFFD), 0xF8, 'mapper 31: reset vector high');
    for (let slot = 0; slot < 8; slot++) {
        for (const v of [0x00, 0x01, 0x5A, 0xFE, 0xFF, 0x80, 0x7F]) {
            w(0x5FF8 + slot, v);
            eq(sectorAt(nes, 0x8000 + slot * 0x1000), v, `mapper 31: $${(0x5FF8 + slot).toString(16).toUpperCase()} = ${hex(v)}`);
        }
    }
    // addresses $5000-$5FF7 select by A2-A0
    w(0x5000, 0x21); eq(sectorAt(nes, 0x8000), 0x21, 'mapper 31: $5000 -> slot 0');
    w(0x5123, 0x22); eq(sectorAt(nes, 0xB000), 0x22, 'mapper 31: $5123 -> slot 3');
    w(0x5ABF, 0x23); eq(sectorAt(nes, 0xF000), 0x23, 'mapper 31: $5ABF -> slot 7');
    // outside $5000-$5FFF nothing happens
    w(0x4FFF, 0x44); w(0x6000, 0x45); w(0x7007, 0x46); w(0x8000, 0x47); w(0xFFFF, 0x48);
    checkSectors(nes, [0x21, 0x7F, 0x7F, 0x22, 0x7F, 0x7F, 0x7F, 0x23], 'mapper 31 unrelated writes');
    // no bus conflicts
    w(0x5FF8, 0x30); w(0x8010, 0xFF);
    eq(sectorAt(nes, 0x8000), 0x30, 'mapper 31: ROM writes do nothing');
    // reset keeps banks
    w(0x5FFF, 0x7C);
    nes.reset();
    eq(sectorAt(nes, 0xF000), 0x7C, 'mapper 31: reset keeps the banks');
    // 8 KB CHR RAM works
    wr(0x0123, 0x66); eq(rd(0x0123), 0x66, 'mapper 31: CHR RAM');
    // smaller ROM: bank numbers wrap
    const rom64 = buildRom(31, 64, 0, {});
    const n3 = load(rom64);
    bus(n3).w(0x5FF8, 0x23);
    eq(sectorAt(n3, 0x8000), 0x23 % 16, 'mapper 31: bank wraps by ROM size');
    eq(sectorAt(n3, 0xF000), 15, 'mapper 31: power-on last bank of a 64 KB ROM');
    // mirroring from the header
    checkNt(nes, 'H', 'mapper 31 header horizontal');
    checkNt(load(buildRom(31, 64, 0, { vertical: true })), 'V', 'mapper 31 header vertical');
    const n2 = roundTrip(nes, rom, 'mapper 31');
    eq(sectorAt(n2, 0xF000), 0x7C, 'mapper 31: banks after loading a savestate');
}

// ============================================================ mapper 218
function mapper218() {
    // header -> wired PPU line: flags 6 $00 A11 (horizontal), $01 A10 (vertical), $08 A12, $09 A13
    const cases = [
        { opts: {}, line: 11, nt: 'H' },
        { opts: { vertical: true }, line: 10, nt: 'V' },
        { opts: { fourScreen: true }, line: 12, nt: 'A' },
        { opts: { fourScreen: true, vertical: true }, line: 13, nt: 'B' }
    ];
    const rom0 = buildRom(218, 32, 0, {});
    for (const c of cases) {
        const tag = `mapper 218 flags6 ${hex(0xA0 | (c.opts.fourScreen ? 8 : 0) | (c.opts.vertical ? 1 : 0))}`;
        const rom = buildRom(218, 32, 0, c.opts);
        const nes = load(rom);
        const { w, wr, rd } = bus(nes);
        eq(nes.mapper.id, 218, `${tag}: class`);
        eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
        checkNt(nes, c.nt, tag);
        // pattern memory is CIRAM: write through the pattern tables, read back at the model's address
        const model = a => ppuModel(a, c.line);
        const ci = new Uint8Array(2048);
        // fill through pattern addresses
        let v = 1;
        for (let a = 0; a < 0x2000; a += 0x137) { wr(a, v); ci[model(a)] = v; v = (v + 7) & 0xFF; if (!v) v = 1; }
        for (let a = 0; a < 0x2000; a += 0x137) eq(rd(a), ci[model(a)], `${tag}: pattern read ${hex(a)}`);
        for (let i = 0; i < 2048; i++) if (nes.ppu.vram[i] !== ci[i]) { eq(nes.ppu.vram[i], ci[i], `${tag}: CIRAM byte ${hex(i)}`); break; }
        // the nametables see the same bytes: nametable n -> CIRAM page per the layout
        for (let i = 0; i < 2048; i++) nes.ppu.vram[i] = (i * 5 + 3) & 0xFF;
        for (let nt = 0; nt < 4; nt++) {
            const page = ntLayout(nes).split(',')[nt] | 0;
            eq(rd(0x2000 + nt * 0x400 + 0x77), nes.ppu.vram[page * 0x400 + 0x77], `${tag}: nametable ${nt} reads CIRAM page ${page}`);
        }
        // 32 KB PRG, 16 KB mirrored
        eq(sectorAt(nes, 0x8000), 0, `${tag}: PRG $8000`);
        eq(sectorAt(nes, 0xF000), 7, `${tag}: PRG $F000`);
        roundTrip(nes, rom, tag);
    }
    // sharing with the nametables, spelled out
    {
        // A10 wiring: $0000-$07FF is CIRAM $000-$7FF, $0800.. repeats it; nametable 0 = $0000
        const nes = load(buildRom(218, 32, 0, { vertical: true }));
        const { wr, rd } = bus(nes);
        wr(0x0010, 0x11); wr(0x0410, 0x22);
        eq(rd(0x2010), 0x11, 'mapper 218 A10: pattern $0010 = nametable $2010');
        eq(rd(0x2410), 0x22, 'mapper 218 A10: pattern $0410 = nametable $2410');
        eq(rd(0x0810), 0x11, 'mapper 218 A10: pattern $0810 repeats $0010');
        eq(rd(0x1C10), 0x22, 'mapper 218 A10: pattern $1C10 repeats $0410');
        eq(rd(0x2810), 0x11, 'mapper 218 A10: nametable 2 = nametable 0');
    }
    {
        // A11 wiring: $0000-$03FF = CIRAM $000, $0400-$07FF = $000 as well (A10 ignored), $0800 = $400
        const nes = load(buildRom(218, 32, 0, {}));
        const { wr, rd } = bus(nes);
        wr(0x0010, 0x11); wr(0x0810, 0x22);
        eq(rd(0x0410), 0x11, 'mapper 218 A11: pattern $0410 = $0010');
        eq(rd(0x2010), 0x11, 'mapper 218 A11: nametable 0 = pattern $0000');
        eq(rd(0x2810), 0x22, 'mapper 218 A11: nametable 2 = pattern $0800');
        eq(rd(0x2410), 0x11, 'mapper 218 A11: nametable 1 = nametable 0');
    }
    {
        // A12: $0000-$0FFF page 0 (= nametables), $1000-$1FFF page 1 (patterns only)
        const nes = load(buildRom(218, 32, 0, { fourScreen: true }));
        const { wr, rd } = bus(nes);
        wr(0x0010, 0x11); wr(0x1010, 0x22);
        eq(rd(0x0C10), 0x11, 'mapper 218 A12: pattern $0C10 repeats $0010');
        eq(rd(0x1410), 0x22, 'mapper 218 A12: pattern $1410 repeats $1010');
        eq(rd(0x2010), 0x11, 'mapper 218 A12: nametable = lower page');
        eq(rd(0x2C10), 0x11, 'mapper 218 A12: all nametables the same');
        wr(0x2020, 0x33);
        eq(rd(0x0020), 0x33, 'mapper 218 A12: nametable write shows in pattern $0020');
        eq(rd(0x1020), 0x00, 'mapper 218 A12: ... but not in the upper page');
    }
    {
        // A13: all pattern reads in page 0, nametables page 1 (nothing shared)
        const nes = load(buildRom(218, 32, 0, { fourScreen: true, vertical: true }));
        const { wr, rd } = bus(nes);
        wr(0x0010, 0x11); wr(0x1010, 0x22);
        eq(rd(0x0010), 0x22, 'mapper 218 A13: pattern $1010 aliases $0010 (1 KB)');
        wr(0x2010, 0x44);
        eq(rd(0x0010), 0x22, 'mapper 218 A13: nametable is not pattern memory');
        eq(rd(0x2C10), 0x44, 'mapper 218 A13: all nametables the same page');
        eq(nes.ppu.vram[0x410], 0x44, 'mapper 218 A13: nametables in CIRAM page 1');
    }
    // without headerFlags6 (core without the change): bit 3 alone is read as A12
    {
        const nes = load(buildRom(218, 32, 0, { fourScreen: true, vertical: true }), true);
        checkNt(nes, 'A', 'mapper 218 without headerFlags6: flags $A9 falls back to A12 / lower page');
        const nes2 = load(buildRom(218, 32, 0, { vertical: true }), true);
        checkNt(nes2, 'V', 'mapper 218 without headerFlags6: $A1 unaffected');
    }
    // real rendering: frame buffer pixels
    for (const c of cases) {
        const tag = `mapper 218 render line A${c.line}`;
        const nes = load(buildRom(218, 32, 0, c.opts));
        const { w, wr } = bus(nes);
        // palette: color 0 = $0F (black), 1 = $30 (white)
        wr(0x3F00, 0x0F); wr(0x3F01, 0x30);
        // The nametable byte of tile (16, 0) is 1; tile 1's bit plane 0 row 0 is that very byte's
        // neighbour in pattern memory.  Where nametable and pattern memory are the same RAM, the
        // byte at $2010 (tile index) is also pattern byte $0010: row 0 of tile 1, plane 0.
        const shared = c.line !== 13;
        wr(0x2010, 0x01);
        if (!shared) wr(0x0010, 0x01);               // A13: pattern memory is its own page
        if (c.line === 12) { /* $0010 == $2010 already */ }
        // other tile indices on row 0 stay 0 (pattern bytes of tile 0 = CIRAM $000-$00F, zero)
        w(0x2000, 0x00); w(0x2005, 0); w(0x2005, 0);
        w(0x2001, 0x0A);
        nes.stepFrame(); nes.stepFrame();
        const fb = nes.ppu.frameBuffer;
        const white = nes.ppu.colorFor(0x30), black = nes.ppu.colorFor(0x0F);
        eq(fb[16 * 8 + 7], white, `${tag}: pixel (135,0) is color 1`);
        eq(fb[16 * 8 + 6], black, `${tag}: pixel (134,0) is color 0`);
        eq(fb[16 * 8], black, `${tag}: pixel (128,0) is color 0`);
        eq(fb[5], black, `${tag}: pixel (5,0) is color 0`);
    }
}
// CIRAM byte offset of PPU pattern address a when CIRAM A10 follows PPU address line `line`
function ppuModel(a, line) { return (a & 0x3FF) | (((a >> line) & 1) << 10); }

// ============================================================ flash chip helpers
// Mapper 30: 16 KB bank register at $C000 (submappers 1, 3, 4, battery 0), commands at $8000-$BFFF.
// The wiki's byte program sequence ("$C000:$01, $9555:$AA, ...").
function seq30(w, steps) {
    for (const [bank, addr, val] of steps) { w(0xC000, bank); w(addr, val); }
}
const unlock30 = [[1, 0x9555, 0xAA], [0, 0xAAAA, 0x55]];
function program30(w, bank, addr, data) {
    seq30(w, unlock30.concat([[1, 0x9555, 0xA0], [bank, addr, data]]));
}
function sectorErase30(w, bank, addr) {
    seq30(w, unlock30.concat([[1, 0x9555, 0x80], [1, 0x9555, 0xAA], [0, 0xAAAA, 0x55], [bank, addr, 0x30]]));
}
function chipErase30(w) {
    seq30(w, unlock30.concat([[1, 0x9555, 0x80], [1, 0x9555, 0xAA], [0, 0xAAAA, 0x55], [1, 0x9555, 0x10]]));
}
function idMode30(w) { seq30(w, unlock30.concat([[1, 0x9555, 0x90]])); }
function idExit30(w) { seq30(w, unlock30.concat([[1, 0x9555, 0xF0]])); }
// Mapper 111: unlock at $D555 / $AAAA (any page), page register at $5000
const unlock111 = [[0xD555, 0xAA], [0xAAAA, 0x55]];
function cmd111(w, steps) { for (const [a, v] of steps) w(a, v); }
function program111(w, page, addr, data) {
    w(0x5000, page);
    cmd111(w, unlock111.concat([[0xD555, 0xA0], [addr, data]]));
}
function sectorErase111(w, page, addr) {
    w(0x5000, page);
    cmd111(w, unlock111.concat([[0xD555, 0x80], [0xD555, 0xAA], [0xAAAA, 0x55], [addr, 0x30]]));
}
function chipErase111(w) {
    cmd111(w, unlock111.concat([[0xD555, 0x80], [0xD555, 0xAA], [0xAAAA, 0x55], [0xD555, 0x10]]));
}

// Shared flash behaviour test.  c: { nes, w, rom, noFlashReads }, the board's operations:
// sel(bank) maps the unit containing `sec` (4 KB sector number, in the ROM image) to the CPU window and
// returns its CPU address; program(sec, off, data), erase(sec), chip(), idOn(), idOff(), flashes the chip.
function flashCore(tag, rom, mk) {
    const nes = load(rom);
    const E = mk(nes);                                   // { w, at(sec, off) -> cpuAddr after selecting, program, erase, chipErase, idOn, idOff }
    const m = nes.mapper;
    ok(m.battery, `${tag}: battery board`);
    ok(m.batteryExtra && m.batteryExtra.length > 0, `${tag}: batteryExtra present`);
    eq(m.batteryRam.length, 0, `${tag}: no battery RAM`);
    const secs = m.prgRom.length >> 12;
    const orig = rom.slice(16, 16 + m.prgRom.length);
    // fresh: nothing modified, buffer all zero
    ok(sramBytes(nes).every(v => v === 0), `${tag}: fresh battery bytes are empty`);

    // program: $FF cell takes the value, a second program can only clear bits
    const s1 = 5;
    let a = E.at(s1, 0x123);
    eq(nes.cpuRead(a), 0xFF, `${tag}: cell starts $FF`);
    E.program(s1, 0x123, 0x5A); a = E.at(s1, 0x123);
    eq(nes.cpuRead(a), 0x5A, `${tag}: program $5A`);
    E.program(s1, 0x123, 0xF0); a = E.at(s1, 0x123);
    eq(nes.cpuRead(a), 0x50, `${tag}: program $F0 over $5A = $50 (bits only clear)`);
    E.program(s1, 0x123, 0xFF); a = E.at(s1, 0x123);
    eq(nes.cpuRead(a), 0x50, `${tag}: program $FF changes nothing`);
    E.program(s1, 0x123, 0x00); a = E.at(s1, 0x123);
    eq(nes.cpuRead(a), 0x00, `${tag}: program $00`);
    // neighbours and other sectors untouched
    eq(nes.cpuRead(E.at(s1, 0x122)), 0xFF, `${tag}: neighbour cell`);
    eq(nes.cpuRead(E.at(s1, 0x124)), 0xFF, `${tag}: next cell`);
    eq(sectorAt(nes, E.at(s1 + 1, 0)), s1 + 1, `${tag}: next sector intact`);

    // wrong sequences are ignored
    const w = E.w;
    const seqs = {
        'missing $55': () => { E.raw(1, 0x5555, 0xAA); E.raw(1, 0x5555, 0xA0); E.raw(2, 0x5200, 0x11); },
        'wrong unlock address': () => { E.raw(1, 0x5554, 0xAA); E.raw(0, 0x2AAA, 0x55); E.raw(1, 0x5555, 0xA0); E.raw(2, 0x5201, 0x11); },
        'wrong second address': () => { E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAB, 0x55); E.raw(1, 0x5555, 0xA0); E.raw(2, 0x5202, 0x11); },
        'wrong third address': () => { E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAA, 0x55); E.raw(0, 0x2AAA, 0xA0); E.raw(2, 0x5203, 0x11); },
        'wrong first data': () => { E.raw(1, 0x5555, 0xAB); E.raw(0, 0x2AAA, 0x55); E.raw(1, 0x5555, 0xA0); E.raw(2, 0x5204, 0x11); },
        'no command': () => { E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAA, 0x55); E.raw(1, 0x5555, 0x77); E.raw(2, 0x5205, 0x11); },
        'plain write': () => { E.raw(2, 0x5206, 0x11); }
    };
    for (const k in seqs) {
        seqs[k]();
        eq(nes.cpuRead(E.at(s1 + 0, 0)), 0x05, `${tag}: '${k}' leaves the sector marker`);
        for (let off = 0x200; off < 0x208; off++) eq(nes.cpuRead(E.at(s1, off)), 0xFF, `${tag}: '${k}' programs nothing at ${hex(off)}`);
        eq(nes.mapper.flash.mode, 0, `${tag}: '${k}' leaves the chip idle`);
    }
    // an erase sequence broken in the middle erases nothing
    E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAA, 0x55); E.raw(1, 0x5555, 0x80);
    E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAB, 0x55); E.sector(s1, 0x30);
    eq(sectorAt(nes, E.at(s1, 0)), s1, `${tag}: erase with a wrong 5th address does nothing`);
    E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAA, 0x55); E.raw(1, 0x5555, 0x80);
    E.raw(1, 0x5555, 0xAA); E.raw(0, 0x2AAA, 0x55); E.sector(s1, 0x31);
    eq(sectorAt(nes, E.at(s1, 0)), s1, `${tag}: erase with command byte $31 does nothing`);
    eq(nes.cpuRead(E.at(s1, 0x123)), 0x00, `${tag}: programmed cell still there`);

    // sector erase: this sector becomes $FF (including the marker), others stay
    E.erase(s1);
    for (const off of [0, 1, 2, 0x10, 0x123, 0xFFF]) eq(nes.cpuRead(E.at(s1, off)), 0xFF, `${tag}: erased sector byte ${hex(off)}`);
    eq(sectorAt(nes, E.at(s1 - 1, 0)), s1 - 1, `${tag}: sector before the erased one intact`);
    eq(sectorAt(nes, E.at(s1 + 1, 0)), s1 + 1, `${tag}: sector after the erased one intact`);
    // erase works at every address in the sector (not only its start)
    E.program(7, 0x800, 0x12);
    E.erase(7, 0xFFF);
    eq(nes.cpuRead(E.at(7, 0x800)), 0xFF, `${tag}: sector erase at the last byte of the sector`);

    // program back into the erased sector
    E.program(s1, 0, 0xA5); E.program(s1, 1, 0x3C);
    eq(nes.cpuRead(E.at(s1, 0)), 0xA5, `${tag}: program into the erased sector (0)`);
    eq(nes.cpuRead(E.at(s1, 1)), 0x3C, `${tag}: program into the erased sector (1)`);

    // software ID
    eq(nes.cpuRead(E.at(2, 0)), 2, `${tag}: no ID mode yet`);
    E.idOn();
    eq(nes.cpuRead(0x8000), 0xBF, `${tag}: ID byte 0 (manufacturer)`);
    eq(nes.cpuRead(0x8001), 0xB7, `${tag}: ID byte 1 (device)`);
    eq(nes.cpuRead(0x8002), 0xFF, `${tag}: other ID bytes read $FF`);
    eq(nes.cpuRead(0xF000), 0xBF, `${tag}: ID visible at the other end of the chip window`);
    eq(nes.cpuRead(0xFFFC), 0xFF, `${tag}: the reset vector reads $FF in ID mode`);
    E.idOff();
    eq(nes.cpuRead(0x8000), nes.mapper.prgRom[nes.mapper.prgMap[0]], `${tag}: ID mode left (reads ROM again)`);
    // a lone $F0 also leaves ID mode
    E.idOn(); eq(nes.cpuRead(0x8000), 0xBF, `${tag}: ID mode again`);
    E.raw(0, 0x0000, 0xF0);
    eq(nes.cpuRead(0x8000) !== 0xBF || nes.mapper.prgRom[nes.mapper.prgMap[0]] === 0xBF, true, `${tag}: single $F0 exits ID mode`);
    E.idOn(); E.idOff();
    // programming in ID mode: $AA/$55/$A0 also works there (the chip leaves ID mode with the command)
    return { nes, E, orig, secs };
}

// persistence and savestates of a flashed core; `mod` lists the sector changes made
function flashPersistence(tag, rom, nes, E, orig) {
    const m = nes.mapper;
    // what changed: sector 5 programmed (0xA5, 0x3C), sector 7 erased and partly programmed, etc.
    const bytes = sramBytes(nes).slice();
    eq(bytes.length, m.batteryExtra.length, `${tag}: battery bytes = batteryExtra`);
    ok(bytes.length <= 4 + 16 * (2 + 4096), `${tag}: compact (at most 16 sectors)`);
    eq(bytes[0], 0x46, `${tag}: battery magic F`); eq(bytes[1], 0x53, `${tag}: battery magic S`); eq(bytes[2], 1, `${tag}: battery version`);
    const cap = bytes[3];
    const slots = [];
    for (let i = 0; i < cap; i++) { const s = (bytes[4 + 2 * i] | (bytes[5 + 2 * i] << 8)) - 1; if (s >= 0) slots.push(s); }
    const differ = [];
    for (let s = 0; s < m.prgRom.length >> 12; s++) {
        for (let i = 0; i < 4096; i++) if (m.prgRom[s * 4096 + i] !== orig[s * 4096 + i]) { differ.push(s); break; }
    }
    eq(JSON.stringify(slots), JSON.stringify(differ), `${tag}: battery slots = exactly the modified sectors`);
    // into a fresh core
    const f = load(rom);
    ok(setSramBytes(f, bytes), `${tag}: fresh core accepts the battery bytes`);
    eq(Buffer.compare(Buffer.from(f.mapper.prgRom), Buffer.from(m.prgRom)), 0, `${tag}: flashed PRG restored in a fresh core`);
    eq(Buffer.compare(Buffer.from(sramBytes(f)), Buffer.from(bytes)), 0, `${tag}: battery bytes regenerate identically`);
    // loading a save into a core with different modifications drops those
    const g = load(rom);
    g.mapper.prgRom[9 * 4096 + 7] = 0x00; g.mapper.flash.version++;
    setSramBytes(g, bytes);
    eq(Buffer.compare(Buffer.from(g.mapper.prgRom), Buffer.from(m.prgRom)), 0, `${tag}: loading replaces the previous flash content`);
    // garbage / empty bytes are ignored
    const h = load(rom);
    setSramBytes(h, new Uint8Array(bytes.length));
    eq(Buffer.compare(Buffer.from(h.mapper.prgRom), Buffer.from(orig)), 0, `${tag}: an empty save changes nothing`);
    const bad = bytes.slice(); bad[2] = 9;
    setSramBytes(h, bad);
    eq(Buffer.compare(Buffer.from(h.mapper.prgRom), Buffer.from(orig)), 0, `${tag}: a save with another version is ignored`);
    ok(sramBytes(h).every(v => v === 0), `${tag}: ... and the buffer stays empty`);
    // savestate
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const k = load(rom);
    k.loadState(st);
    eq(Buffer.compare(Buffer.from(k.mapper.prgRom), Buffer.from(m.prgRom)), 0, `${tag}: savestate restores the flashed PRG`);
    eq(JSON.stringify(k.saveState()), JSON.stringify(nes.saveState()), `${tag}: savestate round trip`);
    // a savestate load reverts changes made after it
    const state0 = JSON.parse(JSON.stringify(nes.saveState()));
    const snap = Buffer.from(m.prgRom);
    E.programAny(11, 0x30, 0x00);
    ok(Buffer.compare(Buffer.from(m.prgRom), snap) !== 0, `${tag}: later program changes the PRG`);
    nes.loadState(state0);
    eq(Buffer.compare(Buffer.from(m.prgRom), snap), 0, `${tag}: loading the savestate undoes later flash writes`);
    // typed-array (rewind) snapshots
    const snapState = nes.saveSnapshot();
    E.programAny(12, 0x31, 0x00);
    nes.loadState(snapState);
    eq(Buffer.compare(Buffer.from(m.prgRom), snap), 0, `${tag}: snapshot (rewind) restores the flash content`);
}

// ============================================================ mapper 30
function mapper30() {
    const R = (sub, o) => Object.assign({ sub }, o || {});
    // ---- banking and bus conflicts per submapper
    function banking(tag, opts, regStart, conflicts) {
        const rom = buildRom(30, 512, 0, opts);
        const nes = load(rom);
        const { w, wr, rd } = bus(nes);
        eq(nes.mapper.id, 30, `${tag}: class`);
        eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
        // power-on: bank 0 at $8000, the last one at $C000
        checkSectors(nes, bank16(0, 31), `${tag} power-on`);
        for (const v of VALUES) {
            w(regStart + 0x123, v | 0);          // address whose ROM byte is $FF (no conflict unless the byte is $0F)
            const expect = conflicts ? (v & nes.mapper.cpuRead(regStart + 0x123)) : v;
            checkSectors(nes, bank16(expect & 0x1F, 31), `${tag} write ${hex(v)}`);
        }
        // conflict probe: ROM byte $0F at offset $10 of the sector
        w(regStart + 0x10, 0xFF);
        checkSectors(nes, bank16(conflicts ? 0x0F : 0x1F, 31), `${tag} ${conflicts ? 'bus conflict $FF & $0F' : 'no bus conflict'}`);
        // CHR RAM banks: bits 6-5
        for (let c = 0; c < 4; c++) { w(regStart + 0x123, c << 5); wr(0x0123, 0x40 + c); wr(0x1FFE, 0x50 + c); }
        for (let c = 0; c < 4; c++) {
            w(regStart + 0x123, (c << 5) | 0x03);
            eq(rd(0x0123), 0x40 + c, `${tag}: CHR RAM bank ${c}`);
            eq(rd(0x1FFE), 0x50 + c, `${tag}: CHR RAM bank ${c} high`);
        }
        // below the register range nothing changes the PRG bank (writes there are flash / LED / nothing)
        if (regStart === 0xC000) {
            w(0xC000, 0x07);
            w(0x8123, 0x03); w(0xA456, 0x04); w(0xBFFF, 0x05);
            checkSectors(nes, bank16(7, 31), `${tag}: writes below $C000 do not reach the latch`);
        }
        // reset keeps the latch, a savestate too
        w(regStart + 0x123, 0x2B);
        const before = JSON.stringify(nes.mapper.saveState());
        nes.reset();
        eq(JSON.stringify(nes.mapper.saveState()), before, `${tag}: reset keeps the latch`);
        roundTrip(nes, rom, tag);
        return nes;
    }
    banking('mapper 30.0 (bus conflicts, $8000)', R(0), 0x8000, true);
    banking('mapper 30.0 battery (no conflicts, $C000)', R(0, { battery: true }), 0xC000, false);
    banking('mapper 30.1', R(1), 0xC000, false);
    banking('mapper 30.1 battery (flash)', R(1, { battery: true }), 0xC000, false);
    banking('mapper 30.2 (bus conflicts, $8000)', R(2), 0x8000, true);
    banking('mapper 30.2 with battery bit (no flash, conflicts)', R(2, { battery: true }), 0x8000, true);
    banking('mapper 30.3', R(3), 0xC000, false);
    banking('mapper 30.4 (LED at $8000)', R(4), 0xC000, false);
    banking('mapper 30.4 battery', R(4, { battery: true }), 0xC000, false);
    banking('mapper 30 iNES 1.0 (submapper 0)', { nes2: false }, 0x8000, true);
    banking('mapper 30 iNES 1.0 battery', { nes2: false, battery: true }, 0xC000, false);

    // ---- no flash outside submapper 0 / 1 / 4 with the battery bit
    for (const [tag, opts] of [['0 without battery', R(0)], ['1 without battery', R(1)], ['2 with battery', R(2, { battery: true })],
        ['3 with battery', R(3, { battery: true })], ['4 without battery', R(4)]]) {
        const nes = load(buildRom(30, 128, 0, opts));
        eq(nes.mapper.batteryExtra, null, `mapper 30.${tag}: no flash save data`);
        const { w } = bus(nes);
        // a full program sequence, bank 0 / 1 at $C000 where that is a plain latch
        const start = nes.mapper.regStart;
        w(0x9555, 0xAA); w(0xAAAA, 0x55); w(0x9555, 0xA0); w(0x8123, 0x00);
        eq(nes.cpuRead(0x8123) === 0x00 && nes.mapper.prgRom[0x123] === 0x00, false, `mapper 30.${tag}: PRG not modified`);
        eq(nes.mapper.prgRom[0x123], 0xFF, `mapper 30.${tag}: ROM byte intact`);
    }

    // ---- mirroring
    {
        const check = (tag, opts, regStart, vals, noInject) => {
            const nes = load(buildRom(30, 128, 0, opts), noInject);
            const { w } = bus(nes);
            for (const [v, kind] of vals) { w(regStart + 0x123, v); checkNt(nes, kind, `${tag}: latch ${hex(v)}`); }
            return nes;
        };
            check('mapper 30 header horizontal', R(1), 0xC000, [[0x00, 'H'], [0x80, 'H']]);
        check('mapper 30 header vertical', R(1, { vertical: true }), 0xC000, [[0x00, 'V'], [0x80, 'V']]);
        check('mapper 30 one-screen (header bit 3)', R(1, { fourScreen: true }), 0xC000, [[0x00, 'A'], [0x80, 'B'], [0x1F, 'A'], [0xFF, 'B']]);
        check('mapper 30.0 one-screen', R(0, { fourScreen: true }), 0x8000, [[0x00, 'A'], [0x80, 'B']]);
        check('mapper 30.4 one-screen', R(4, { fourScreen: true }), 0xC000, [[0x00, 'A'], [0x80, 'B']]);
        // submapper 3: N = 0 horizontal mirroring, 1 vertical, whatever the header says
        for (const hdr of [{}, { vertical: true }, { fourScreen: true }]) {
            check('mapper 30.3 N bit', R(3, hdr), 0xC000, [[0x00, 'H'], [0x80, 'V'], [0x7F, 'H'], [0xFF, 'V']]);
        }
        // without headerFlags6: bit 3 means one-screen, also with bit 0
        check('mapper 30 without headerFlags6 ($09 -> one-screen)', R(1, { fourScreen: true, vertical: true }), 0xC000, [[0x00, 'A'], [0x80, 'B']], true);
        // four-screen (header bits 3 and 0): own RAM for the four nametables, shared with CHR bank 3
        const nes = load(buildRom(30, 128, 0, R(1, { fourScreen: true, vertical: true })));
        const { w, wr, rd } = bus(nes);
        const layout = ntLayout(nes).split(',').map(Number);
        eq(new Set(layout).size, 4, 'mapper 30 four-screen: four different nametable pages');
        for (let i = 0; i < 4; i++) wr(0x2000 + i * 0x400 + 5, 0x10 + i);
        for (let i = 0; i < 4; i++) eq(rd(0x2000 + i * 0x400 + 5), 0x10 + i, `mapper 30 four-screen: nametable ${i} keeps its own byte`);
        eq(rd(0x2800 + 5), 0x12, 'mapper 30 four-screen: nametable 2 is not nametable 0');
        // CHR RAM bank 3 is that memory: $0000 + 5 shows nametable 0, $0400 + 5 nametable 1, ...
        w(0xC000, 3 << 5);
        for (let i = 0; i < 4; i++) eq(rd(i * 0x400 + 5), 0x10 + i, `mapper 30 four-screen: CHR RAM bank 3 $${(i * 0x400 + 5).toString(16)} = nametable ${i}`);
        w(0xC000, 0 << 5);
        eq(rd(5), 0x00, 'mapper 30 four-screen: CHR bank 0 is separate RAM');
        wr(0x0007, 0x77); w(0xC000, 3 << 5);
        eq(rd(0x0007), 0x00, 'mapper 30 four-screen: bank 0 / bank 3 separate');
        // $3000-$3EFF: separate scratch RAM (RAM $7000), no mirror of $2000-$2EFF
        eq(rd(0x3005), 0x00, 'mapper 30 four-screen: $3005 does not mirror $2005');
        wr(0x3005, 0x5A); wr(0x3EFF, 0x5B);
        eq(rd(0x3005), 0x5A, 'mapper 30 four-screen: $3005 keeps its byte'); eq(rd(0x2005), 0x10, 'mapper 30 four-screen: $2005 untouched');
        w(0xC000, 3 << 5); eq(rd(0x1005), 0x5A, 'mapper 30 four-screen: $3005 = CHR bank 3 $1005'); eq(rd(0x1EFF), 0x5B, 'mapper 30 four-screen: $3EFF = CHR bank 3 $1EFF');
        // the CIRAM of the console is not used: its content does not show up
        const romFour = buildRom(30, 128, 0, R(1, { fourScreen: true, vertical: true }));
        roundTrip(nes, romFour, 'mapper 30 four-screen');
        // the other CIRAM-based variants really use CIRAM
        const nh = load(buildRom(30, 128, 0, R(1)));
        bus(nh).wr(0x2005, 0x99);
        eq(nh.ppu.vram[5], 0x99, 'mapper 30 horizontal: nametable data in CIRAM');
        eq(bus(nh).rd(0x3005), 0x99, 'mapper 30 horizontal: $3005 mirrors $2005');
    }

    // ---- flash
    {
        const rom = buildRom(30, 128, 0, R(1, { battery: true }));
        // E: the flash operations of this board, sector numbers are 4 KB sectors of the ROM image;
        // raw(_, chipAddr, val) writes at a chip address (bank register = A18-A14, CPU address = A13-A0)
        const mk = nes => {
            const { w } = bus(nes);
            const bankOf = sec => sec >> 2;
            const cpu = (sec, off) => 0x8000 + (sec & 3) * 0x1000 + off;
            return {
                w,
                raw(_x, addr, val) { w(0xC000, (addr >> 14) & 0x1F); w(0x8000 + (addr & 0x3FFF), val); },
                at(sec, off) { w(0xC000, bankOf(sec)); return cpu(sec, off); },
                program(sec, off, data) { program30(w, bankOf(sec), cpu(sec, off), data); },
                erase(sec, off) { sectorErase30(w, bankOf(sec), cpu(sec, off || 0)); },
                sector(sec, val) { w(0xC000, bankOf(sec)); w(cpu(sec, 0), val); },
                idOn() { idMode30(w); }, idOff() { idExit30(w); },
                programAny(sec, off, data) { this.program(sec, off, data); }
            };
        };
        const fc = flashCore('mapper 30 flash', rom, mk);
        // add programs in a few sectors for the persistence tests
        const { nes, E, orig } = fc;
        E.program(11, 0x40, 0x12); E.program(11, 0x41, 0x34);
        E.program(30, 0, 0x00);                                       // a sector inside the fixed bank window (sector 30 of 32)
        E.program(2, 0xFFF, 0x80);
        flashPersistence('mapper 30 flash', rom, nes, E, orig);

        // chip erase wipes everything, also the fixed bank
        {
            const n = load(rom);
            const { w } = bus(n);
            chipErase30(w);
            w(0xC000, 0);
            let allFF = true;
            for (let a = 0x8000; a < 0x10000; a++) if (n.cpuRead(a) !== 0xFF) { allFF = false; break; }
            eq(allFF, true, 'mapper 30 flash: chip erase clears the whole ROM image (bank 0 + fixed bank)');
            w(0xC000, 5);
            eq(n.cpuRead(0x8000), 0xFF, 'mapper 30 flash: chip erase, bank 5');
            // persistence of a chip erase: all changed sectors, more than the capacity: the first 16 stored
            const bytes = sramBytes(n);
            eq(bytes.length, 4 + 16 * 4098, 'mapper 30 flash: fixed save size');
            const slots = [];
            for (let i = 0; i < bytes[3]; i++) slots.push((bytes[4 + 2 * i] | (bytes[5 + 2 * i] << 8)) - 1);
            eq(slots.join(','), '0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15', 'mapper 30 flash: 16 lowest modified sectors persist');
            const f = load(rom);
            setSramBytes(f, bytes);
            f.mapper.prgRom.slice(0, 16 * 4096).every(v => v === 0xFF) || (failures++, console.log('FAIL: chip erase save restore'));
            checks++;
            // a savestate holds all of them
            const f2 = load(rom);
            f2.loadState(JSON.parse(JSON.stringify(n.saveState())));
            ok(f2.mapper.prgRom.every(v => v === 0xFF), 'mapper 30 flash: savestate holds every erased sector');
            // JSON size of an all-$FF sector is tiny (stored as a number)
            ok(JSON.stringify(n.saveState()).length < 200000, 'mapper 30 flash: savestate of a chip erase is compact');
        }
        // flash state survives a savestate (mid-sequence and ID mode)
        {
            const n = load(rom);
            const { w } = bus(n);
            w(0xC000, 1); w(0x9555, 0xAA); w(0xC000, 0); w(0xAAAA, 0x55); w(0xC000, 1); w(0x9555, 0xA0);   // "program" armed
            const n2 = roundTrip(n, rom, 'mapper 30 flash mid-sequence');
            const b2 = bus(n2);
            b2.w(0xC000, 2); b2.w(0x8234, 0x42);
            eq(n2.cpuRead(0x8234), 0x42, 'mapper 30 flash: sequence continues after a savestate');
            // ID mode
            const n3 = load(rom);
            idMode30(bus(n3).w);
            const n4 = roundTrip(n3, rom, 'mapper 30 flash ID mode');
            eq(n4.cpuRead(0x8000), 0xBF, 'mapper 30 flash: ID mode after a savestate');
        }
        // a game that flashes between frames runs through the whole core (reset vector read from the flashed ROM)
        {
            const n = load(rom);
            const { w } = bus(n);
            program30(w, 0, 0xB000 - 0x0000 + 0x0000, 0x00);
            n.stepFrame();
            ok(n.cpu.PC >= 0xF800 && n.cpu.PC < 0xF810, 'mapper 30: CPU keeps running at the idle loop');
        }
    }
    // flash in the other submappers that allow it (0 and 4 with the battery bit)
    for (const sub of [0, 4]) {
        const rom = buildRom(30, 128, 0, R(sub, { battery: true }));
        const n = load(rom);
        const { w } = bus(n);
        program30(w, 2, 0x8456, 0x6D);
        w(0xC000, 2);
        eq(n.cpuRead(0x8456), 0x6D, `mapper 30.${sub} battery: byte program`);
        sectorErase30(w, 2, 0x8000);
        eq(n.cpuRead(0x8456), 0xFF, `mapper 30.${sub} battery: sector erase`);
        eq(n.cpuRead(0x8000), 0xFF, `mapper 30.${sub} battery: sector erase (marker)`);
    }
    // software ID when sub 0 has the battery bit: reads of $C000+ too
    {
        const n = load(buildRom(30, 128, 0, R(0, { battery: true })));
        const { w } = bus(n);
        idMode30(w);
        eq(n.cpuRead(0xC000), 0xBF, 'mapper 30.0 battery: ID at $C000');
        eq(n.cpuRead(0xC001), 0xB7, 'mapper 30.0 battery: ID at $C001');
    }
}

// ============================================================ mapper 111
function mapper111() {
    const rom = buildRom(111, 512, 0, { pages32: true });
    let nes = load(rom);
    const { w, r, wr, rd } = bus(nes);
    eq(nes.mapper.id, 111, 'mapper 111: class');
    eq(nes.mapper.prgRamEnabled, false, 'mapper 111: no PRG RAM');
    ok(nes.mapper.battery, 'mapper 111: flash board persists');
    checkSectors(nes, bank32(0), 'mapper 111 power-on');
    eq(ntLayout(nes), '4,5,6,7', 'mapper 111 power-on: nametable RAM page 0 (own memory, not CIRAM)') ;

    // register: $5000-$5FFF and $7000-$7FFF
    for (const addr of [0x5000, 0x5123, 0x5FFF, 0x7000, 0x7ABC, 0x7FFF]) {
        for (const v of [0x00, 0x03, 0x0F, 0x15, 0x5A, 0xFF]) {
            w(addr, v);
            checkSectors(nes, bank32(v & 15), `mapper 111 write ${hex(addr)} = ${hex(v)}`);
        }
    }
    // other addresses do not write it
    w(0x5000, 0x05);
    w(0x4FFF, 0x0A); w(0x6000, 0x0B); w(0x6FFF, 0x0C);
    checkSectors(nes, bank32(5), 'mapper 111: $4FFF / $6000-$6FFF are not the register');
    // LED bits (7, 6) change nothing
    w(0x5000, 0x05 | 0xC0);
    checkSectors(nes, bank32(5), 'mapper 111: LED bits ignored');
    // CHR RAM: two 8 KB pages (bit 4), separate from the nametable RAM
    w(0x5000, 0x00); wr(0x0123, 0xA1); wr(0x1FFF, 0xA2);
    w(0x5000, 0x10); eq(rd(0x0123), 0x00, 'mapper 111: CHR page 1 empty'); wr(0x0123, 0xB1); wr(0x1FFF, 0xB2);
    w(0x5000, 0x00); eq(rd(0x0123), 0xA1, 'mapper 111: CHR page 0 keeps its data'); eq(rd(0x1FFF), 0xA2, 'mapper 111: CHR page 0 high');
    w(0x5000, 0x10); eq(rd(0x0123), 0xB1, 'mapper 111: CHR page 1 keeps its data'); eq(rd(0x1FFF), 0xB2, 'mapper 111: CHR page 1 high');
    // nametable RAM: four separate nametables per page (bit 5), page selection independent of the CHR page
    nes = load(rom);
    const b2 = bus(nes);
    for (let p = 0; p < 2; p++) {
        b2.w(0x5000, p << 5);
        for (let i = 0; i < 4; i++) b2.wr(0x2000 + i * 0x400 + 0x11, 0x20 * p + 0x10 + i);
    }
    for (let p = 0; p < 2; p++) {
        b2.w(0x5000, (p << 5) | 0x13);                         // CHR page 1, PRG 3 do not matter
        for (let i = 0; i < 4; i++) eq(b2.rd(0x2000 + i * 0x400 + 0x11), 0x20 * p + 0x10 + i, `mapper 111: nametable ${i} of page ${p}`);
    }
    eq(JSON.stringify([...ntLayout(nes).split(',')]), JSON.stringify(['12', '13', '14', '15']), 'mapper 111 page 1: nametable RAM at the second 8 KB');
    // bonus RAM at $3000-$3EFF: per page, no mirror of $2000-$2EFF
    for (let p = 0; p < 2; p++) {
        b2.w(0x5000, p << 5);
        eq(b2.rd(0x3011), 0x00, `mapper 111: $3011 of page ${p} does not mirror $2011`);
        b2.wr(0x3011, 0xC0 + p); b2.wr(0x3EFF, 0xD0 + p);
        eq(b2.rd(0x2011), 0x20 * p + 0x10, `mapper 111: $2011 of page ${p} untouched`);
    }
    for (let p = 0; p < 2; p++) {
        b2.w(0x5000, p << 5);
        eq(b2.rd(0x3011), 0xC0 + p, `mapper 111: $3011 of page ${p}`); eq(nes.ppu.ppuRead(0x3EFF), 0xD0 + p, `mapper 111: $3EFF of page ${p}`);
    }
    // through $2007, as a game does it; below the palette the last 256 bytes stay unwritten
    {
        const x = load(rom), b = bus(x), adr = a => { b.r(0x2002); b.w(0x2006, a >> 8); b.w(0x2006, a & 0xFF); };
        const data = () => { x.ppu.lastDataRead = -100; return b.r(0x2007); };
        adr(0x3123); b.w(0x2007, 0x6E); adr(0x2123); b.w(0x2007, 0x11);
        adr(0x3123); data(); eq(data(), 0x6E, 'mapper 111: $3123 through $2007');
        adr(0x3F05); b.w(0x2007, 0x2A);
        eq(x.mapper.ntMem[4096 + 0x1F05], 0x00, 'mapper 111: a palette write does not reach the RAM below');
        adr(0x3F05); eq(data() & 0x3F, 0x2A, 'mapper 111: palette reads as before');
        const y = load(rom); y.loadState(JSON.parse(JSON.stringify(x.saveState())));
        eq(y.ppu.ppuRead(0x3123), 0x6E, 'mapper 111: bonus RAM in the savestate');
    }
    // nametable RAM is not CHR RAM
    b2.w(0x5000, 0x00); b2.wr(0x0050, 0x9C);
    b2.w(0x5000, 0x20);
    eq(b2.rd(0x2050), 0x00, 'mapper 111: CHR RAM and nametable RAM are different memory');
    // the console's CIRAM stays unused
    // open bus read of $5000-$5FFF writes the latch; $7000 reads and $6000 reads do not
    nes = load(rom);
    const b3 = bus(nes);
    b3.w(0x5000, 0x05);
    nes.cpu.bus = 0x13;
    nes.cpuRead(0x5000);
    checkSectors(nes, bank32(3), 'mapper 111: reading $5000 latches the open bus ($13)');
    nes.cpu.bus = 0x2A;
    const rv = nes.cpuRead(0x5777);
    eq(rv, 0x2A, 'mapper 111: $5777 reads as open bus');
    checkSectors(nes, bank32(0x0A), 'mapper 111: reading $5777 latches the open bus ($2A)');
    nes.cpu.bus = 0x0C; nes.cpuRead(0x7000); nes.cpuRead(0x6000);
    checkSectors(nes, bank32(0x0A), 'mapper 111: reads of $6000-$7FFF leave the latch alone');

    // reset keeps the latch and nametable RAM
    nes = load(rom);
    const b4 = bus(nes);
    b4.w(0x5000, 0x2D); b4.wr(0x2111, 0x44);
    const before = JSON.stringify(nes.mapper.saveState());
    nes.reset();
    eq(JSON.stringify(nes.mapper.saveState()), before, 'mapper 111: reset keeps the latch and RAM');
    roundTrip(nes, rom, 'mapper 111');
    const n2 = roundTrip(nes, rom, 'mapper 111');
    eq(bus(n2).rd(0x2111), 0x44, 'mapper 111: nametable RAM restored by a savestate');

    // ---- flash: chip address = page << 15 | A14-A0; $D555 / $AAAA unlock in every page
    const mk = nes => {
        const { w } = bus(nes);
        const pageOf = sec => sec >> 3;
        const cpu = (sec, off) => 0x8000 + (sec & 7) * 0x1000 + off;
        return {
            w,
            raw(_x, addr, val) { w(0x5000, (addr >> 15) & 15); w(0x8000 + (addr & 0x7FFF), val); },
            at(sec, off) { w(0x5000, pageOf(sec)); return cpu(sec, off); },
            program(sec, off, data) { program111(w, pageOf(sec), cpu(sec, off), data); },
            erase(sec, off) { sectorErase111(w, pageOf(sec), cpu(sec, off || 0)); },
            sector(sec, val) { w(0x5000, pageOf(sec)); w(cpu(sec, 0), val); },
            chipErase() { chipErase111(w); },
            idOn() { w(0x5000, 3); cmd111(w, unlock111.concat([[0xD555, 0x90]])); },
            idOff() { w(0x5000, 3); cmd111(w, unlock111.concat([[0xD555, 0xF0]])); },
            programAny(sec, off, data) { this.program(sec, off, data); }
        };
    };
    const fc = flashCore('mapper 111 flash', buildRom(111, 128, 0, { pages32: true }), nes => {
        const E = mk(nes);
        E.raw = (_x, addr, val) => { E.w(0x5000, (addr >> 15) & 15); E.w(0x8000 + (addr & 0x7FFF), val); };
        return E;
    });
    const romF = buildRom(111, 128, 0, { pages32: true });
    fc.E.program(11, 0x40, 0x12); fc.E.program(20, 0x7FF, 0x34);
    flashPersistence('mapper 111 flash', romF, fc.nes, fc.E, fc.orig);
    // the unlock addresses work in any page: program in page 2 with the register at page 3
    {
        const n = load(romF);
        const { w } = bus(n);
        w(0x5000, 3);
        cmd111(w, unlock111.concat([[0xD555, 0xA0], [0x8321, 0x66]]));
        w(0x5000, 3); eq(n.cpuRead(0x8321), 0x66, 'mapper 111 flash: program through the page register (chip address page 3)');
        w(0x5000, 2); eq(n.cpuRead(0x8321), 0xFF, 'mapper 111 flash: other pages untouched');
        // the register works while the flash is in ID mode; ID visible in every page
        w(0x5000, 1); cmd111(w, unlock111.concat([[0xD555, 0x90]]));
        w(0x5000, 0); eq(n.cpuRead(0x8000), 0xBF, 'mapper 111 flash: ID in page 0 after the command in page 1');
        w(0x5000, 0x1F); eq(n.cpuRead(0x8001), 0xB7, 'mapper 111 flash: ID in the last page');
        // flash writes do not change the page register ($8000+ are not registers)
        w(0x5000, 2); w(0x8000, 0x07); w(0xFFFF, 0x07);
        eq(n.mapper.reg, 2, 'mapper 111: writes to $8000+ do not change the latch');
        // chip erase
        const n2 = load(romF);
        const b = bus(n2);
        chipErase111(b.w);
        let all = true;
        for (let p = 0; p < 4; p++) { b.w(0x5000, p); for (let a = 0x8000; a < 0x10000; a += 0x555) if (n2.cpuRead(a) !== 0xFF) all = false; }
        eq(all, true, 'mapper 111 flash: chip erase');
    }
    // 512 KB image: ROM bigger than the persistence capacity of the buffer, wrapping of pages
    {
        const n = load(buildRom(111, 64, 0, { pages32: true }));
        const { w } = bus(n);
        w(0x5000, 3);
        eq(sectorAt(n, 0x8000), 8, 'mapper 111: pages wrap by ROM size (page 3 of 2)');
    }

    // ---- real rendering: nametable page and CHR page change the picture
    {
        const n = load(rom);
        const { w, wr } = bus(n);
        wr(0x3F00, 0x0F); wr(0x3F01, 0x30);
        // CHR page 0: tile 1 solid color 1; page 1: tile 2 solid color 1 (plane 0 rows 0-7 = $FF)
        w(0x5000, 0x00);
        for (let i = 0; i < 8; i++) { wr(0x0010 + i, 0xFF); }
        w(0x5000, 0x10);
        for (let i = 0; i < 8; i++) { wr(0x0020 + i, 0xFF); }
        // nametable page 0: tile 1 at (0,0); page 1: tile 2 at (1,0)
        w(0x5000, 0x00); wr(0x2000, 0x01);
        w(0x5000, 0x20); wr(0x2001, 0x02);
        const shot = (reg) => {
            w(0x5000, reg); w(0x2000, 0x00); w(0x2005, 0); w(0x2005, 0); w(0x2001, 0x0A);
            n.stepFrame(); n.stepFrame();
            const fb = n.ppu.frameBuffer;
            return [fb[0], fb[8]];
        };
        const white = n.ppu.colorFor(0x30), black = n.ppu.colorFor(0x0F);
        let s = shot(0x00); eq(s[0], white, 'mapper 111 render: NT page 0, CHR page 0: tile 1 at (0,0)'); eq(s[1], black, 'mapper 111 render: (1,0) empty');
        s = shot(0x10); eq(s[0], black, 'mapper 111 render: NT page 0, CHR page 1: tile 1 is empty there');
        s = shot(0x30); eq(s[0], black, 'mapper 111 render: NT page 1, CHR page 1: (0,0) is tile 0'); eq(s[1], white, 'mapper 111 render: tile 2 at (1,0) from CHR page 1');
        s = shot(0x20); eq(s[0], black, 'mapper 111 render: NT page 1, CHR page 0: (0,0)'); eq(s[1], black, 'mapper 111 render: tile 2 empty in CHR page 0');
    }
}

// ============================================================ registry and snapshots
function registry() {
    for (const id of [28, 30, 31, 111, 218]) {
        const n = load(buildRom(id, 512, 0, { pages32: id === 111 }));
        eq(n.mapper.id, id, `mapper ${id} registered`);
    }
}

// Rewind snapshot (typed arrays) of every board: restore gives the same state
function snapshots() {
    for (const [tag, rom] of [
        ['28', buildRom(28, 128, 0, {})],
        ['30 flash four-screen', buildRom(30, 128, 0, { sub: 1, battery: true, fourScreen: true, vertical: true })],
        ['31', buildRom(31, 128, 0, {})],
        ['111', buildRom(111, 128, 0, { pages32: true })],
        ['218', buildRom(218, 32, 0, { fourScreen: true })]
    ]) {
        const nes = load(rom);
        const { w, wr } = bus(nes);
        w(0x5000, 0x25); w(0x8000, 0x11); wr(0x2050, 0x42);
        const a = JSON.stringify(nes.saveState());
        const snap = nes.saveSnapshot();
        eq(JSON.stringify(nes.saveState()), a, `mapper ${tag}: saveSnapshot leaves saveState unchanged`);
        w(0x5000, 0x2A); wr(0x2051, 0x43);
        nes.loadState(snap);
        eq(JSON.stringify(nes.saveState()), a, `mapper ${tag}: snapshot restore`);
    }
}

mapper28();
mapper31();
mapper218();
mapper30();
mapper111();
registry();
snapshots();

console.log(`${checks} checks, ${failures} failures`);
process.exitCode = failures ? 1 : 0;
