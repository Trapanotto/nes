'use strict';
// Synthetic self-test for the mappers of js/mappers3.js (37, 47, 77, 96, 155) and the
// ones added next to their relatives in js/mappers2.js (72, 92, 153, 157, 207); run
// from the project root:
//   node tools/mappers3-selftest.js
// Through the full core (js/*.js in a vm), synthetic ROMs only:
//  - PRG / CHR banking of every register against expectations written out here
//    from the NESdev wiki pages (tables, not the implementation's formulas),
//  - mirroring / nametable memory ($2007 round trips, PPU nametable mapping),
//  - bus conflicts, PRG RAM enable / write protect, register latches,
//  - the outer banks of 37 / 47 including what the reset button does,
//  - LZ93D50 IRQs (153 / 157) to the exact CPU cycle,
//  - Datach (157): 24C02 and 24C01 EEPROM round trips on their own lines, the
//    barcode bit stream of known EAN-13 / EAN-8 codes (GS1 code tables below),
//  - Oeka Kids (96): the CHR latch through $2006 / $2007 and during real
//    rendering (frame compared pixel by pixel, sprites included),
//  - the speech chip on 72 / 92,
//  - battery saves and savestate round trips (JSON and the snapshot path).
// Prints "<n> checks, <m> failures"; exit code != 0 on failure.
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
// PRG: every 8 KB bank b is $FF except offset $1000 = b, $1001 = b ^ $A5 (marker),
// offset $0010 = $0F (bus conflict probe); the last bank holds JMP $F800 at $F800 and
// all vectors point there.  CHR: every byte of 1 KB bank k is k & $FF, except offset
// $3FF = k >> 8.  opts: nes2 (default true), sub, battery, vertical, fourScreen, ram (byte 10)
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
    prg.set([0x4C, 0x00, 0xF8], prg.length - 8192 + 0x1800);
    for (let i = 0; i < 6; i += 2) { prg[prg.length - 6 + i] = 0x00; prg[prg.length - 5 + i] = 0xF8; }
    const chr = new Uint8Array(chrKB * 1024);
    for (let k = 0; k < chr.length >> 10; k++) { chr.fill(k & 0xFF, k * 1024, k * 1024 + 1023); chr[k * 1024 + 1023] = k >> 8; }
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set(h); rom.set(prg, 16); rom.set(chr, 16 + prg.length);
    return rom;
}

function load(rom, opts) {
    const nes = newCore();
    nes.loadROM(rom.buffer.slice(0), Object.assign({ name: 'synthetic.nes' }, opts || {}));
    return nes;
}

// bus helpers: every access 4 CPU cycles after the previous one
function bus(nes) {
    const step = () => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + 4; };
    const w = (a, v) => { step(); nes.cpuWrite(a, v); return nes.cpu.cycles; };
    const r = a => { step(); return nes.cpuRead(a); };
    const setAddr = a => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); };
    const rd = a => { setAddr(a); r(0x2007); return r(0x2007); };
    const wr = (a, v) => { setAddr(a); w(0x2007, v); };
    return { w, r, rd, wr, setAddr };
}

function prgAt(nes, s) {
    const a = 0x8000 + s * 0x2000 + 0x1000;
    const b = nes.cpuRead(a);
    return nes.cpuRead(a + 1) === (b ^ 0xA5) ? b : -1;
}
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

const NT = { H: '0,0,1,1', V: '0,1,0,1', A: '0,0,0,0', B: '1,1,1,1' };
function ntLayout(nes) {
    return [0, 1, 2, 3].map(i => nes.ppu.mirrorAddress(0x2000 + i * 0x400) >> 10).join(',');
}
function checkNt(nes, kind, tag) { eq(ntLayout(nes), NT[kind] || kind, `${tag}: nametables ${kind}`); }

function signature(nes) {
    const prg = [0, 1, 2, 3].map(s => prgAt(nes, s));
    const chr = [0, 1, 2, 3, 4, 5, 6, 7].map(s => chrAt(nes, s));
    return JSON.stringify({ prg, chr, nt: ntLayout(nes), irq: nes.cpu.irqLine & 4, m: nes.mapper.saveState() });
}
// JSON savestate and fast snapshot into fresh cores; `after` (optional) runs on all cores
function roundTrip(nes, rom, tag, after, opts) {
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const snap = nes.saveSnapshot();
    const n2 = load(rom, opts); n2.loadState(st);
    const n3 = load(rom, opts); n3.loadState(snap);
    eq(signature(n2), signature(nes), `${tag}: savestate round trip (banks, nametables, mapper state)`);
    eq(JSON.stringify(n2.saveState()), JSON.stringify(nes.saveState()), `${tag}: savestate round trip (whole state)`);
    eq(JSON.stringify(n3.saveState()), JSON.stringify(nes.saveState()), `${tag}: snapshot round trip (whole state)`);
    if (after) {
        const a = JSON.stringify(after(nes));
        eq(JSON.stringify(after(n2)), a, `${tag}: identical behaviour after loading (JSON)`);
        eq(JSON.stringify(after(n3)), a, `${tag}: identical behaviour after loading (snapshot)`);
    }
    return n2;
}

function lineAt(nes, c) { nes.syncAPU(c); return (nes.cpu.irqLine & 4) !== 0; }
function checkFire(nes, f, tag) {
    eq(lineAt(nes, f), false, `${tag}: IRQ line still low before cycle ${f}`);
    eq(lineAt(nes, f + 1), true, `${tag}: IRQ line up in cycle ${f}`);
}
function wAt(nes, c, a, v) { nes.cpu.cycles = c; nes.cpuWrite(a, v); return c; }

// ============================================================ 37 / 47
function mmc3Write(w, reg, val) { w(0x8000, reg); w(0x8001, val); }
function mmc3Multicarts() {
    // 37: register value -> PRG window (first 8 KB bank, size in 8 KB banks), CHR 128 KB half (wiki table)
    const win37 = v => v <= 2 ? [0, 8] : v === 3 ? [8, 8] : v === 7 ? [24, 8] : [16, 16];
    const win47 = v => [16 * (v & 1), 16];
    for (const [id, win, chrHalf, mask] of [[37, win37, v => (v >> 2) & 1, 7], [47, win47, v => v & 1, 1]]) {
        const tag = `mapper ${id}`;
        const rom = buildRom(id, 256, 256, { vertical: true });
        const nes = load(rom);
        const { w, r } = bus(nes);
        eq(nes.mapper.id, id, `${tag}: class`);
        const R = [0x35, 0x8A, 0x01, 0x7F, 0x80, 0xFF, 13, 10];
        for (let i = 0; i < 8; i++) mmc3Write(w, i, R[i]);
        const mmc3Prg = mode => mode ? [0x3E, R[7], R[6], 0x3F] : [R[6], R[7], 0x3E, 0x3F];
        const mmc3Chr = [R[0] & 0xFE, R[0] | 1, R[1] & 0xFE, R[1] | 1, R[2], R[3], R[4], R[5]];
        const expect = (v, mode) => {
            const [base, size] = win(v);
            checkPrg(nes, mmc3Prg(mode).map(b => base + (b % size)), `${tag} outer ${v} PRG mode ${mode}`);
            checkChr(nes, mmc3Chr.map(b => (b & 127) + 128 * chrHalf(v)), `${tag} outer ${v} CHR`);
        };
        expect(0, 0);
        w(0xA001, 0x80);                       // PRG RAM enabled, writable
        for (let v = 0; v < 8; v++) {
            w(0x6000 + v * 0x123, v | 0xF0);   // upper bits ignored, any address in $6000-$7FFF
            eq(nes.mapper.outer, v & mask, `${tag}: $6000 write ${v} latched`);
            expect(v & mask, 0);
            mmc3Write(w, 0x40 | 6, R[6]); expect(v & mask, 1);    // PRG mode 1 inside the window
            w(0x8000, 6);
        }
        // write protection: RAM disabled or write-protected -> the latch ignores writes
        w(0x6000, 1);
        w(0xA001, 0x00); w(0x6000, 0); eq(nes.mapper.outer, 1 & mask, `${tag}: latch ignores writes while PRG RAM is disabled`);
        w(0xA001, 0xC0); w(0x7FFF, 0); eq(nes.mapper.outer, 1 & mask, `${tag}: latch ignores writes while write-protected`);
        w(0xA001, 0x80);
        nes.cpu.bus = 0x5C; eq(nes.cpuRead(0x6000), 0x5C, `${tag}: $6000 reads open bus (no PRG RAM)`);
        // MMC3 parts still there: mirroring
        w(0xA000, 1); checkNt(nes, 'H', `${tag} $A000 = 1`); w(0xA000, 0); checkNt(nes, 'V', `${tag} $A000 = 0`);
        // reset button clears the latch, the MMC3 registers stay
        const v = id === 37 ? 6 : 1;
        w(0x6000, v); expect(v, 0);
        roundTrip(nes, rom, tag, x => { bus(x).w(0x6000, 3); return [0, 1, 2, 3].map(s => prgAt(x, s)); });
        nes.reset();
        eq(nes.mapper.outer, 0, `${tag}: reset button clears the outer bank`);
        expect(0, 0);
        eq(nes.mapper.bankData[6], 13, `${tag}: reset keeps the MMC3 registers`);
        r(0x8000);
    }
}

// ============================================================ 72 / 92
const UPD_HZ = 640000;
function speechRom(messages) {
    const head = [messages.length - 1, 0x5A, 0xA5, 0x69, 0x55], body = [];
    let pos = 5 + 2 * messages.length;
    for (const m of messages) { head.push(pos >> 8, pos & 0xFF); body.push(0xEE, ...m); pos += 1 + m.length; }
    return new Uint8Array(head.concat(body));
}
const SPEECH = speechRom([[0x89, 7, 0x77, 0x7F, 0x03, 0x81, 0x00], [0x89, 3, 0x12, 0x34, 0x00],
    [0x89, 3, 0x56, 0x78, 0x00], [0x89, 7, 0x77, 0x77, 0x77, 0x77, 0x00]]);

function jaleco() {
    for (const id of [72, 92]) {
        const tag = `mapper ${id}`;
        const rom = buildRom(id, 256, 128, { vertical: id === 92 });
        const nes = load(rom);
        const { w } = bus(nes);
        const layout = p => id === 72 ? prg16(p, 15) : prg16(0, p);
        eq(nes.mapper.prgRamEnabled, false, `${tag}: no PRG RAM`);
        checkPrg(nes, layout(0), `${tag} power-on`); checkChr(nes, chr8(0), `${tag} power-on`);
        checkNt(nes, id === 92 ? 'V' : 'H', `${tag}: header mirroring`);
        w(0x8000, 0x85); checkPrg(nes, layout(5), `${tag}: P 0->1 loads PRG`);
        w(0x8000, 0x87); checkPrg(nes, layout(5), `${tag}: P held at 1 -> no new load`);
        w(0x8000, 0x07); w(0x8000, 0x8B); checkPrg(nes, layout(11), `${tag}: P 0->1 again loads (4 bits)`);
        checkChr(nes, chr8(0), `${tag}: PRG write leaves CHR`);
        w(0x8000, 0x4C); checkChr(nes, chr8(12), `${tag}: C 0->1 loads CHR`);
        checkPrg(nes, layout(11), `${tag}: CHR write leaves PRG`);
        w(0x8000, 0x43); checkChr(nes, chr8(12), `${tag}: C held -> no load`);
        w(0x8000, 0x00); w(0x8000, 0xC6); checkPrg(nes, layout(6), `${tag}: $C6 loads both (PRG)`); checkChr(nes, chr8(6), `${tag}: $C6 loads both (CHR)`);
        // bus conflict: the ROM byte at offset $10 is $0F -> $FF becomes $0F, no load bit
        w(0x8000, 0x00); w(0x8010, 0xFF);
        checkPrg(nes, layout(6), `${tag}: bus conflict masks P`); checkChr(nes, chr8(6), `${tag}: bus conflict masks C`);
        w(0x8011, 0xC2); checkPrg(nes, layout(2), `${tag}: ROM byte $FF -> no conflict`);
        eq(nes.hasSpeechChip(), true, `${tag}: has the speech chip`);
        roundTrip(nes, rom, tag, x => { const b = bus(x); b.w(0x8000, 0); b.w(0x8000, 0x83); return [0, 1, 2, 3].map(s => prgAt(x, s)); });
    }
    // speech: A4-A0 = sample, data bit 5 /RESET, bit 4 /START (0 asserts)
    for (const id of [72, 92]) {
        const tag = `mapper ${id} speech`;
        const rom = buildRom(id, 128, 128, {});
        const nes = load(rom, { speechRom: SPEECH });
        const { w } = bus(nes);
        const sp = nes.mapper.speech;
        const run = c => { nes.cpu.cycles = Math.max(nes.cpu.cycles, nes.apuCycle) + c; nes.syncAPU(nes.cpu.cycles); };
        eq(nes.apu.expAudio, nes.mapper, `${tag}: sample ROM -> expansion audio`);
        eq(nes.mapperClock, true, `${tag}: sample ROM -> clocked`);
        w(0x8003, 0x30); eq(sp.busy(), false, `${tag}: $30 idle`);
        w(0x8003, 0x20); run(200);
        eq(sp.busy() && sp.reqSample === 3, true, `${tag}: S = 0 starts the sample of A4-A0 (3)`);
        checkPrg(nes, id === 72 ? prg16(0, 7) : prg16(0, 0), `${tag}: speech write does not bank`);
        w(0x8003, 0x10); run(40); eq(sp.busy(), false, `${tag}: R = 0 resets`);
        w(0x8001, 0x30); run(30); w(0x9FE2, 0x20); run(200);
        eq(sp.reqSample, 2, `${tag}: sample number from A4-A0 of $9FE2`);
        run(20000);
        eq(sp.busy(), false, `${tag}: message ends`);
        const n2 = load(rom);
        const b2 = bus(n2); b2.w(0x8003, 0x30); b2.w(0x8003, 0x20); n2.syncAPU(n2.cpu.cycles + 3000);
        eq(n2.mapper.speech.busy(), false, `${tag} without sample ROM: stays idle`);
        eq(n2.apu.expAudio, null, `${tag} without sample ROM: no expansion audio`);
    }
}

// ============================================================ 77
function irem77() {
    const tag = 'mapper 77';
    const rom = buildRom(77, 128, 32, { vertical: true });
    const nes = load(rom);
    const { w, rd, wr } = bus(nes);
    const m = nes.mapper;
    eq(m.prgRamEnabled, false, `${tag}: no PRG RAM`);
    for (const v of [0x00, 0x13, 0xF2, 0x3F, 0xA1]) {
        w(0x8000, v);
        checkPrg(nes, prg32(v & 15), `${tag} write ${hex(v)}`);
        eq(chrAt(nes, 0), ((v >> 4) * 2) % 32, `${tag} write ${hex(v)}: 2 KB CHR ROM bank at $0000`);
        eq(chrAt(nes, 1), ((v >> 4) * 2 + 1) % 32, `${tag} write ${hex(v)}: second KB`);
    }
    w(0x8010, 0xFF); checkPrg(nes, prg32(15), `${tag}: bus conflict ($FF AND $0F)`); eq(chrAt(nes, 0), 0, `${tag}: bus conflict CHR 0`);
    w(0x8000, 0x21);
    // CHR RAM at $0800-$1FFF, CHR ROM stays read-only
    wr(0x0800, 0x11); wr(0x1FFF, 0x22); wr(0x0100, 0x99);
    eq(rd(0x0800), 0x11, `${tag}: CHR RAM at $0800`); eq(rd(0x1FFF), 0x22, `${tag}: CHR RAM at $1FFF`);
    eq(rd(0x0100), 4, `${tag}: $0000-$07FF is CHR ROM (bank 4)`);
    // four nametables: $2000/$2400 board RAM page 0, $2800/$2C00 CIRAM
    eq(ntLayout(nes), '4,5,0,1', `${tag}: nametables RAM page 0 / CIRAM`);
    wr(0x2000, 0xA0); wr(0x2400, 0xA4); wr(0x2800, 0xA8); wr(0x2C00, 0xAC);
    eq([rd(0x2000), rd(0x2400), rd(0x2800), rd(0x2C00)].join(), [0xA0, 0xA4, 0xA8, 0xAC].join(), `${tag}: four distinct nametables`);
    eq(m.ram[0], 0xA0, `${tag}: $2000 is page 0 of the board RAM`);
    eq(m.ram[0x400], 0xA4, `${tag}: $2400 is the second KB of page 0`);
    eq(nes.ppu.vram[0], 0xA8, `${tag}: $2800 is CIRAM page 0`);
    eq(nes.ppu.vram[0x400], 0xAC, `${tag}: $2C00 is CIRAM page 1`);
    eq(m.ram[0x800], 0x11, `${tag}: CHR RAM $0800 = board RAM page 1, apart from the nametable`);
    roundTrip(nes, rom, tag, x => { const b = bus(x); return [b.rd(0x2000), b.rd(0x2C00), b.rd(0x0800), b.rd(0x1FFF), chrAt(x, 0)]; });
}

// ============================================================ 96
function oekaKids() {
    const tag = 'mapper 96';
    const rom = buildRom(96, 128, 0, {});
    const nes = load(rom);
    const { w, wr, setAddr } = bus(nes);
    const m = nes.mapper;
    eq(m.chrRam.length, 32768, `${tag}: 32 KB CHR RAM`);
    eq(m.prgRamEnabled, false, `${tag}: no PRG RAM`);
    checkNt(nes, 'V', `${tag}: vertical`);
    for (const v of [0, 1, 2, 3, 6]) { w(0x8000, v); checkPrg(nes, prg32(v & 3), `${tag} write ${v}`); }
    w(0x8010, 0xFF); checkPrg(nes, prg32(3), `${tag}: bus conflict ($FF AND $0F = 3)`);
    w(0x8000, 0x00);
    const page = a => Math.floor(m.chrMap[a >> 10] / 4096);       // logical 4 KB page of PPU address a
    // $2006 into $2xxx from elsewhere latches A9-A8
    setAddr(0x0000); setAddr(0x2100); eq(m.inner, 1, `${tag}: $2006 $2100 after $0000 latches 1`);
    eq(page(0x0000), 1, `${tag}: $0000 -> page 1`); eq(page(0x1000), 3, `${tag}: $1000 -> page 3`);
    setAddr(0x2200); eq(m.inner, 1, `${tag}: $2100 -> $2200 is no edge`);
    setAddr(0x3F00); setAddr(0x2200); eq(m.inner, 2, `${tag}: $3F00 -> $2200 latches 2`);
    setAddr(0x1234); setAddr(0x2F00); eq(m.inner, 3, `${tag}: $1234 -> $2F00 latches 3 (A9-A8 of $2Fxx)`);
    setAddr(0x0000); setAddr(0x3000); eq(m.inner, 3, `${tag}: $3xxx does not latch`);
    // the latch picks where CHR RAM writes go
    for (let k = 0; k < 4; k++) { setAddr(0x0000); setAddr(0x2000 | (k << 8)); wr(0x0010 + k, 0x40 + k); }
    for (let k = 0; k < 4; k++) eq(m.chrRam[k * 4096 + 0x10 + k], 0x40 + k, `${tag}: write after latching ${k} lands in page ${k}`);
    // $2007 increments: $1FFF -> $2000 is an edge
    setAddr(0x1FFF); w(0x2007, 0x77); eq(m.inner, 0, `${tag}: $2007 increment $1FFF -> $2000 latches 0`);
    eq(m.chrRam[3 * 4096 + 0xFFF], 0x77, `${tag}: $1FFF is page 3`);
    // a $2007 read in $2xxx after a pattern address latches too
    setAddr(0x0000); setAddr(0x0FFF); nes.cpuRead(0x2007);
    eq(m.inner, 0, `${tag}: read $0FFF -> increment to $1000 no latch`);
    setAddr(0x1300); w(0x2006, 0x21); w(0x2006, 0x80); eq(m.inner, 1, `${tag}: second $2006 write is the edge`);
    // outer bit: pages 4-7
    w(0x8000, 0x04); eq(page(0x0000), 5, `${tag}: outer + latch 1 -> page 5`); eq(page(0x1000), 7, `${tag}: outer -> page 7 at $1000`);
    wr(0x1000, 0x5A); eq(m.chrRam[7 * 4096], 0x5A, `${tag}: $1000 write with outer -> page 7`);
    w(0x8000, 0x00);
    roundTrip(nes, rom, tag, x => { const b = bus(x); b.setAddr(0x0000); b.setAddr(0x2300); return [x.mapper.inner, x.mapper.chrMap[0]]; });
}

// Oeka Kids during real rendering: the whole of nametable 0 is tile 1; CHR RAM page k holds a
// different tile 1 per page; the latch follows the nametable fetches (A9-A8 = the 256-byte quarter,
// i.e. 64 scanlines each).  A sprite from $0000 must use page 0 (wiki: CC clear during the
// sprite fetches).  The finished frame is compared pixel by pixel.
function oekaKidsRendering() {
    const tag = 'mapper 96 rendering';
    const rom = buildRom(96, 32, 0, {});
    const nes = load(rom);
    const { w, setAddr } = bus(nes);
    // tile 1 per page: page 0 colour 1, page 1 colour 2, page 2 colour 3, page 3 colour 1 in the left half only
    const tiles = [[0xFF, 0x00], [0x00, 0xFF], [0xFF, 0xFF], [0xF0, 0x00]];
    for (let k = 0; k < 4; k++) {
        setAddr(0x0000); setAddr(0x2000 | (k << 8));            // latch k
        setAddr(0x0010);
        for (let i = 0; i < 8; i++) w(0x2007, tiles[k][0]);
        for (let i = 0; i < 8; i++) w(0x2007, tiles[k][1]);
    }
    setAddr(0x2000);
    for (let i = 0; i < 0x3C0; i++) w(0x2007, 1);
    for (let i = 0; i < 0x40; i++) w(0x2007, 0);
    setAddr(0x3F00);
    for (const c of [0x0F, 0x16, 0x2A, 0x12]) w(0x2007, c);
    setAddr(0x3F11);
    for (const c of [0x30, 0x27, 0x21]) w(0x2007, c);
    w(0x2003, 0);
    for (const b of [99, 1, 0x00, 100]) w(0x2004, b);            // sprite 0: lines 100-107, x 100-107, tile 1
    for (let i = 4; i < 256; i++) w(0x2004, 0xF0);               // the rest off screen
    w(0x2000, 0x00); w(0x2005, 0); w(0x2005, 0);                 // t = 0, both tables at $0000
    w(0x2001, 0x1E);
    nes.running = true; nes.paused = false;
    nes.stepFrame(); nes.stepFrame();
    const fb = nes.ppu.frameBuffer, pc = nes.ppu.paletteColors;
    let bad = 0, first = '';
    for (let y = 0; y < 240; y++) {
        for (let x = 0; x < 256; x++) {
            const q = y >> 6;
            let want = q === 0 ? pc[1] : q === 1 ? pc[2] : q === 2 ? pc[3] : ((x & 7) < 4 ? pc[1] : pc[0]);
            if (y >= 100 && y < 108 && x >= 100 && x < 108) want = pc[17];   // sprite: page 0 tile 1 = colour 1
            if (fb[y * 256 + x] !== want) { if (!bad) first = `(${x},${y})`; bad++; }
        }
    }
    eq(bad, 0, `${tag}: frame matches the per-quarter CHR pages and the page-0 sprite (first mismatch ${first})`);
    eq(nes.mapper.lastAddr !== undefined, true, `${tag}: latch state kept`);
}

// ============================================================ 155
function mmc1Write(w, addr, v) { for (let i = 0; i < 5; i++) w(addr, (v >> i) & 1); }
function mmc1a() {
    for (const id of [155, 1]) {
        const tag = `mapper ${id}`;
        const rom = buildRom(id, 256, 128, { battery: true });
        const nes = load(rom);
        const { w, r } = bus(nes);
        mmc1Write(w, 0x8000, 0x0C);                   // mode 3: $8000 switchable, $C000 fixed
        mmc1Write(w, 0xE000, 0x05); checkPrg(nes, prg16(5, 15), `${tag} mode 3, $E000 = $05`);
        w(0x6123, 0x42); eq(r(0x6123), 0x42, `${tag}: PRG RAM enabled with bit 4 = 0`);
        mmc1Write(w, 0xE000, 0x10);                   // bit 4 set
        w(0x6124, 0x43);
        if (id === 155) {
            eq(r(0x6124), 0x43, `${tag}: MMC1A PRG RAM stays enabled with bit 4 = 1`);
            checkPrg(nes, prg16(0, 7), `${tag}: bit 4 = 1, mode 3: fixed bank 7 of the lower 128 KB`);
            mmc1Write(w, 0xE000, 0x1A); checkPrg(nes, prg16(10, 15), `${tag}: bit 4 = 1, bit 3 = 1: fixed bank 15 (upper 128 KB)`);
            mmc1Write(w, 0x8000, 0x08);               // mode 2: $8000 fixed, $C000 switchable
            mmc1Write(w, 0xE000, 0x1D); checkPrg(nes, prg16(8, 13), `${tag}: mode 2, bit 4 = 1: fixed bank 8 at $8000`);
            mmc1Write(w, 0xE000, 0x0D); checkPrg(nes, prg16(0, 13), `${tag}: mode 2, bit 4 = 0: fixed bank 0`);
            mmc1Write(w, 0x8000, 0x00);               // 32 KB mode: bit 4 does not matter
            mmc1Write(w, 0xE000, 0x16); checkPrg(nes, prg32(3), `${tag}: 32 KB mode, $16 -> 32 KB bank 3`);
        } else {
            eq(nes.mapper.prgRamEnabled, false, `${tag}: MMC1B disables PRG RAM with bit 4`);
            checkPrg(nes, prg16(0, 15), `${tag}: MMC1B fixed bank stays the last one`);
        }
        roundTrip(nes, rom, tag, x => [x.cpuRead(0x6123), prgAt(x, 2)]);
    }
}

// ============================================================ 153
function bandai153() {
    const tag = 'mapper 153';
    const rom = buildRom(153, 512, 0, { battery: true, ram: 0x70 });
    const nes = load(rom);
    const { w, r, rd, wr } = bus(nes);
    const m = nes.mapper;
    eq(m.batteryRam, m.prgRam, `${tag}: battery RAM = the 8 KB WRAM`);
    eq(m.batteryRam.length, 8192, `${tag}: 8 KB`);
    eq(m.batteryExtra, null, `${tag}: no EEPROM`);
    ok(m.battery, `${tag}: battery flag from the header`);
    checkPrg(nes, prg16(0, 15), `${tag} power-on`);
    w(0x8008, 0x05); checkPrg(nes, prg16(5, 15), `${tag}: $8008 inner bank`);
    for (let i = 0; i < 4; i++) w(0x8000 + i, 0x01);
    checkPrg(nes, prg16(21, 31), `${tag}: $8000-$8003 bit 0 = outer 256 KB`);
    w(0xC038, 0x0E); checkPrg(nes, prg16(30, 31), `${tag}: $x008 mirrored (mask $800F)`);
    w(0x8004, 0x00); w(0x8007, 0x00); checkPrg(nes, prg16(30, 31), `${tag}: $x004-$x007 do not touch the outer bank`);
    for (let i = 0; i < 4; i++) w(0x8000 + i, 0x00);
    checkPrg(nes, prg16(14, 15), `${tag}: outer 0`);
    w(0x6008, 0x02); checkPrg(nes, prg16(14, 15), `${tag}: no registers at $6000-$7FFF`);
    for (const [v, k] of [[0, 'V'], [1, 'H'], [2, 'A'], [3, 'B']]) { w(0x8009, v); checkNt(nes, k, `${tag} mirroring ${v}`); }
    // CHR RAM unbanked
    w(0x8001, 0x06); wr(0x0400, 0x5A); eq(m.chrRam[0x400], 0x5A, `${tag}: CHR RAM unbanked`); eq(rd(0x0400), 0x5A, `${tag}: CHR RAM read back`);
    w(0x8001, 0x00);
    // WRAM enable: $800D bit 5
    nes.cpu.bus = 0x3C; eq(nes.cpuRead(0x6000), 0x3C, `${tag}: WRAM disabled at power-on (open bus)`);
    w(0x6000, 0x11); eq(m.prgRam[0], 0, `${tag}: disabled WRAM ignores writes`);
    w(0x800D, 0x20); w(0x6000, 0x11); w(0x7FFF, 0x22);
    eq(r(0x6000), 0x11, `${tag}: WRAM after $800D = $20`); eq(r(0x7FFF), 0x22, `${tag}: WRAM end`);
    w(0x800D, 0x40); nes.cpu.bus = 0x3D; eq(nes.cpuRead(0x6000), 0x3D, `${tag}: bit 6 alone does not enable`);
    w(0x800D, 0x00); eq(m.prgRam[0], 0x11, `${tag}: data kept while disabled`);
    w(0x800D, 0x20);
    // IRQ: LZ93D50 latch
    const C = 0x0123;
    w(0x800B, C & 0xFF); w(0x800C, C >> 8);
    eq(m.counter, 0, `${tag}: $800B/C write the latch`);
    const c = wAt(nes, nes.cpu.cycles + 3, 0x800A, 1);
    eq(m.counter, C, `${tag}: $800A copies the latch`);
    checkFire(nes, c + C + 1, `${tag} IRQ`);
    wAt(nes, c + C + 10, 0x800A, 0);
    eq(lineAt(nes, c + C + 11), false, `${tag}: $800A acknowledges`);
    w(0x800B, 0x40); w(0x800C, 0); w(0x800A, 1); nes.syncAPU(nes.cpu.cycles + 5);
    for (let i = 0; i < 4; i++) w(0x8000 + i, 0x01);
    // battery round trip
    const sav = new Uint8Array(m.batteryRam);
    const n2 = load(rom); n2.mapper.batteryRam.set(sav);
    bus(n2).w(0x800D, 0x20);
    eq(bus(n2).r(0x7FFF), 0x22, `${tag}: WRAM survives a battery save/load`);
    roundTrip(nes, rom, tag, x => { x.syncAPU(x.cpu.cycles + 0x60); return [x.cpu.irqLine & 4, x.mapper.counter, x.cpuRead(0x6000), prgAt(x, 0)]; });
}

// ============================================================ 157 (Datach)
// GS1 EAN code tables (A = odd/L, B = even/G, C = right/R), 1 = bar
const EAN_A = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
const EAN_B = ['0100111', '0110011', '0011011', '0100001', '0011101', '0111001', '0000101', '0010001', '0001001', '0010111'];
const EAN_C = ['1110010', '1100110', '1101100', '1000010', '1011100', '1001110', '1010000', '1000100', '1001000', '1110100'];
const EAN_FIRST = ['AAAAAA', 'AABABB', 'AABBAB', 'AABBBA', 'ABAABB', 'ABBAAB', 'ABBBAA', 'ABABAB', 'ABABBA', 'ABBABA'];
// expected value of $6000 bit 3 per 1000-cycle element (8 = light/space, 0 = dark/bar)
function expectedStream(code) {
    const d = Array.from(code, c => +c);
    let mod = '101';
    if (d.length === 13) {
        for (let i = 1; i <= 6; i++) mod += (EAN_FIRST[d[0]][i - 1] === 'A' ? EAN_A : EAN_B)[d[i]];
        mod += '01010';
        for (let i = 7; i <= 12; i++) mod += EAN_C[d[i]];
    } else {
        for (let i = 0; i < 4; i++) mod += EAN_A[d[i]];
        mod += '01010';
        for (let i = 4; i < 8; i++) mod += EAN_C[d[i]];
    }
    mod += '101';
    return '1'.repeat(33) + mod.replace(/[01]/g, b => b === '1' ? '0' : '1') + '1'.repeat(32);
}

function drive(nes) {
    const { w, r } = bus(nes);
    let n1 = 0;                // the 24C01 clock goes out on $8000-$8003 in turn
    const set = (scl, sda) => w(0x800D, 0x80 | (sda << 6) | (scl << 5));
    const o = {
        bitIn: () => (r(0x6000) >> 4) & 1,
        // 24C02 on $800D
        start() { set(0, 1); set(1, 1); set(1, 0); set(0, 0); },
        stop() { set(0, 0); set(1, 0); set(1, 1); },
        bit(b) { set(0, b); set(1, b); const v = o.bitIn(); set(0, b); return v; },
        send(byte) { for (let i = 0; i < 8; i++) o.bit((byte >> (7 - i)) & 1); return o.bit(1) === 0; },
        recv(ack) { let v = 0; for (let i = 0; i < 8; i++) v |= o.bit(1) << (7 - i); o.bit(ack ? 0 : 1); return v; },
        // 24C01: SDA on $800D bit 6 (24C02 clock held low), SCL on $8000-$8003 bit 3
        sda1(b) { w(0x800D, 0x80 | (b << 6)); },
        scl1(c) { w(0x8000 + (n1++ & 3), c << 3); },
        start1() { o.sda1(1); o.scl1(1); o.sda1(0); o.scl1(0); },
        stop1() { o.sda1(0); o.scl1(1); o.sda1(1); },
        bit1(b) { o.sda1(b); o.scl1(1); const v = o.bitIn(); o.scl1(0); return v; },
        addr1(a, rw) { for (let i = 0; i < 7; i++) o.bit1((a >> i) & 1); o.bit1(rw); return o.bit1(1) === 0; },
        send1(byte) { for (let i = 0; i < 8; i++) o.bit1((byte >> i) & 1); return o.bit1(1) === 0; },
        recv1() { let v = 0; for (let i = 0; i < 8; i++) v |= o.bit1(1) << i; o.bit1(1); return v; },
    };
    return o;
}

function datach() {
    const rom = buildRom(157, 256, 0, { nes2: false });          // iNES: 24C02 + 24C01 (as Mesen2)
    const romInt = buildRom(157, 256, 0, { ram: 0x00 });         // NES 2.0, no PRG-NVRAM: 24C02 only
    const romBR = buildRom(157, 256, 0, { ram: 0x10 });          // NES 2.0, 128-byte NVRAM: Battle Rush
    // banking, IRQ
    {
        const tag = 'mapper 157';
        const nes = load(romInt);
        const { w, wr, rd } = bus(nes);
        const m = nes.mapper;
        eq(m.id, 157, `${tag}: class`);
        w(0x8008, 0x0B); checkPrg(nes, prg16(11, 15), `${tag}: PRG`);
        w(0xF7F8, 0x03); checkPrg(nes, prg16(3, 15), `${tag}: $x008 mirrored`);
        w(0x6008, 0x04); checkPrg(nes, prg16(3, 15), `${tag}: no registers at $6000-$7FFF`);
        for (let i = 0; i < 8; i++) w(0x8000 + i, 0x13 + i);
        wr(0x0C00, 0x66); eq(m.chrRam[0xC00], 0x66, `${tag}: CHR RAM unbanked ($x000-$x007 do nothing)`); eq(rd(0x0C00), 0x66, `${tag}: CHR RAM read back`);
        for (const [v, k] of [[0, 'V'], [1, 'H'], [2, 'A'], [3, 'B']]) { w(0x8009, v); checkNt(nes, k, `${tag} mirroring ${v}`); }
        const C = 0x0210;
        w(0x800B, C & 0xFF); w(0x800C, C >> 8);
        const c = wAt(nes, nes.cpu.cycles + 3, 0x800A, 1);
        checkFire(nes, c + C + 1, `${tag} IRQ`);
        wAt(nes, c + C + 7, 0x800A, 0);
        eq(lineAt(nes, c + C + 8), false, `${tag}: acknowledge`);
        eq(m.prgRamEnabled, false, `${tag}: no PRG RAM`);
        eq(m.batteryRam.length, 0, `${tag}: no battery PRG RAM`);
        eq(m.batteryExtra.length, 256, `${tag}: NES 2.0 without NVRAM: internal 24C02 only`);
        eq(m.eeprom2, null, `${tag}: no cartridge 24C01`);
        ok(m.battery, `${tag}: battery set (EEPROM saved)`);
        eq(nes.hasBarcodeReader(), true, `${tag}: barcode reader`);
    }
    eq(load(buildRom(16, 256, 256, { sub: 5 })).hasBarcodeReader(), false, 'mapper 16: no barcode reader');
    eq(load(buildRom(16, 256, 256, { sub: 5 })).inputBarcode('4006381333931'), false, 'mapper 16: inputBarcode refused');
    eq(load(romBR).mapper.batteryExtra.length, 384, 'mapper 157 NES 2.0 NVRAM 128: 24C02 + 24C01');
    eq(load(rom).mapper.batteryExtra.length, 384, 'mapper 157 iNES: 24C02 + 24C01');

    // 24C02: write two bytes, random read, battery and savestates
    {
        const tag = 'Datach 24C02';
        const nes = load(rom), m = nes.mapper, io = drive(nes);
        eq(m.batteryExtra.every(v => v === 0xFF), true, `${tag}: fresh EEPROMs are $FF`);
        eq(nes.cpuRead(0x6000) & 0x10, 0x10, `${tag}: idle data bit 1`);
        io.start(); eq(io.send(0xA0), true, `${tag}: device address ACK`);
        eq(io.send(0x20), true, `${tag}: word address ACK`);
        eq(io.send(0xC3), true, `${tag}: data ACK`); eq(io.send(0x3C), true, `${tag}: data 2 ACK`);
        io.stop();
        eq(m.batteryExtra[0x20], 0xC3, `${tag}: byte $20 written`); eq(m.batteryExtra[0x21], 0x3C, `${tag}: byte $21 written`);
        eq(m.batteryExtra.subarray(256).every(v => v === 0xFF), true, `${tag}: 24C01 untouched (its clock never moved)`);
        io.start(); io.send(0xA0); io.send(0x20); io.start(); eq(io.send(0xA1), true, `${tag}: read ACK`);
        eq(io.recv(true), 0xC3, `${tag}: random read`); eq(io.recv(false), 0x3C, `${tag}: sequential read`); io.stop();
        const sav = new Uint8Array(m.batteryExtra);
        const n2 = load(rom); n2.mapper.batteryExtra.set(sav);
        const io2 = drive(n2);
        io2.start(); io2.send(0xA0); io2.send(0x21); io2.start(); io2.send(0xA1);
        eq(io2.recv(false), 0x3C, `${tag}: data survives a battery save/load`); io2.stop();
        io.start(); io.send(0xA0);
        const st = JSON.parse(JSON.stringify(nes.saveState()));
        const n3 = load(rom); n3.loadState(st);
        for (const x of [nes, n3]) { const d = drive(x); d.send(0x22); d.send(0x99); d.stop(); }
        eq(n3.mapper.batteryExtra[0x22], 0x99, `${tag}: transaction continues after loading a state`);
        eq(nes.mapper.batteryExtra[0x22], 0x99, `${tag}: (reference core)`);
    }
    // 24C01 on the cartridge: own SCL ($8000-$8003 bit 3), shared SDA
    {
        const tag = 'Datach 24C01';
        const nes = load(romBR), m = nes.mapper, io = drive(nes);
        io.start1(); eq(io.addr1(5, 0), true, `${tag}: address + write ACK`);
        eq(io.send1(0xA7), true, `${tag}: data ACK`); io.stop1();
        eq(m.batteryExtra[256 + 5], 0xA7, `${tag}: byte 5 written (after the 256 bytes of the 24C02)`);
        eq(m.batteryExtra.subarray(0, 256).every(v => v === 0xFF), true, `${tag}: 24C02 untouched (no clock on $800D bit 5)`);
        io.start1(); io.addr1(9, 0); io.send1(0x5E); io.stop1();
        io.start1(); eq(io.addr1(5, 1), true, `${tag}: address + read ACK`);
        eq(io.recv1(), 0xA7, `${tag}: read back (both chips' outputs ANDed, the 24C02 idles at 1)`); io.stop1();
        // a 24C02 transfer while the 24C01 is idle works as before
        io.start(); io.send(0xA0); io.send(0x01); io.send(0x42); io.stop();
        eq(m.batteryExtra[1], 0x42, `${tag}: 24C02 still works next to it`);
        eq(m.batteryExtra[256 + 1], 0xFF, `${tag}: 24C01 unaffected by 24C02 traffic`);
        const sav = new Uint8Array(m.batteryExtra);
        const n2 = load(romBR); n2.mapper.batteryExtra.set(sav);
        const io2 = drive(n2);
        io2.start1(); io2.addr1(9, 1); eq(io2.recv1(), 0x5E, `${tag}: data survives a battery save/load`); io2.stop1();
        io.start1(); io.addr1(5, 1);
        roundTrip(nes, romBR, tag, x => { const d = drive(x); const v = d.recv1(); d.stop1(); return v; });
    }
    // barcode bit stream
    for (const code of ['4006381333931', '4902030187590', '96385074', '00000000']) {
        const tag = `Datach barcode ${code}`;
        const nes = load(romInt);
        const want = expectedStream(code);
        eq(want.length, code.length === 13 ? 160 : 132, `${tag}: expected element count`);
        nes.cpu.bus = 0;
        eq(nes.cpuRead(0x6000) & 8, 0, `${tag}: bit 3 = 0 before a scan`);
        const t0 = nes.cpu.cycles = 123457;
        eq(nes.inputBarcode(code), true, `${tag}: accepted`);
        let got = '', edges = true;
        for (let i = 0; i < want.length + 3; i++) {
            nes.cpu.cycles = t0 + i * 1000 + 500;
            got += (nes.cpuRead(0x6000) >> 3) & 1;
            nes.cpu.cycles = t0 + i * 1000;               // first cycle of the element
            const a = (nes.cpuRead(0x6000) >> 3) & 1;
            nes.cpu.cycles = t0 + i * 1000 + 999;         // last cycle of the element
            const b = (nes.cpuRead(0x6000) >> 3) & 1;
            if (a !== b) edges = false;
        }
        eq(got, want + '000', `${tag}: bit 3 stream (1000 CPU cycles per element, 0 afterwards)`);
        ok(edges, `${tag}: elements change exactly every 1000 cycles`);
    }
    {
        const nes = load(romInt);
        for (const bad of ['4006381333932', '400638133393', '96385075', '9638507', 'ABCDEFGH', '']) {
            eq(nes.inputBarcode(bad), false, `Datach barcode: '${bad}' rejected`);
        }
        for (const bad of ['04252615', '24252614', '0425261', '042100005264']) {
            eq(nes.inputBarcode(bad, 'upce'), false, `Datach barcode: UPC-E '${bad}' rejected`);
        }
        eq(nes.inputBarcode('042100005265'), false, 'Datach barcode: UPC-A with a wrong check digit rejected');
        eq(nes.mapper.barcodeBits.length, 0, 'Datach barcode: nothing loaded by rejected codes');
        const shown = () => Array.from(nes.mapper.barcodeBits, v => v ? '1' : '0').join('');
        // UPC-A = EAN-13 with a leading 0; its UPC-E form 0 425261 4 (check digit 4: even, odd, even, even, odd, odd)
        eq(nes.inputBarcode('042100005264'), true, 'Datach barcode: UPC-A accepted');
        eq(shown(), expectedStream('0042100005264'), 'Datach barcode: UPC-A = EAN-13 with a leading 0');
        const upce = par => '1'.repeat(33) + ('101' + [4, 2, 5, 2, 6, 1].map((k, i) => (par[i] === 'E' ? EAN_B : EAN_A)[k]).join('') + '010101')
            .replace(/[01]/g, b => b === '1' ? '0' : '1') + '1'.repeat(32);
        eq(nes.inputBarcode('04252614', 'upce'), true, 'Datach barcode: UPC-E accepted');
        eq(shown(), upce('EOEEOO'), 'Datach barcode: UPC-E, number system 0');
        // number system 1: UPC-A 1 42100 00526 1, parity of check digit 1 (EEOEOO) inverted
        eq(nes.inputBarcode('14252611', 'upce'), true, 'Datach barcode: UPC-E, number system 1 accepted');
        eq(shown(), upce('OOEOEE'), 'Datach barcode: UPC-E, number system 1');
        // the other expansions (last digit 3, 4, 5-9)
        const C = nes.mapper.constructor;
        eq(C.upceExpand('01234530'), '012300000450', 'UPC-E ...3');
        eq(C.upceExpand('01234540'), '012340000050', 'UPC-E ...4');
        eq(C.upceExpand('01234570'), '012345000070', 'UPC-E ...7');
        // savestate in the middle of a scan
        nes.cpu.cycles = 5000;
        nes.inputBarcode('4902030187590');
        nes.cpu.cycles = 5000 + 61 * 1000 + 17;
        const stream = x => { let s = ''; for (let i = 0; i < 120; i++) { x.cpu.cycles = 5000 + (61 + i) * 1000 + 500; s += (x.cpuRead(0x6000) >> 3) & 1; } return s; };
        roundTrip(nes, romInt, 'Datach barcode mid-scan', stream);
        eq(stream(nes), expectedStream('4902030187590').slice(61, 160) + '0'.repeat(21), 'Datach barcode: rest of the stream after the round trip point');
        nes.reset();
        eq(nes.mapper.barcodeBits.length > 0, true, 'Datach barcode: the reset button does not clear a scan (no warm reset hook)');
    }
}

// ============================================================ 207
function taito207() {
    const tag = 'mapper 207';
    const rom = buildRom(207, 256, 256, { battery: true });
    const nes = load(rom);
    const { w, r, wr, rd } = bus(nes);
    w(0x7EF0, 0x93); w(0x7EF1, 0x40); w(0x7EF2, 0x05); w(0x7EF3, 0xFF); w(0x7EF4, 0x80); w(0x7EF5, 0x21);
    checkChr(nes, [0x12, 0x13, 0x40, 0x41, 0x05, 0xFF, 0x80, 0x21], `${tag}: CHR ($7EF0/$7EF1 bits 6-0)`);
    eq(ntLayout(nes), '1,1,0,0', `${tag}: $7EF0 bit 7 -> $2000/$2400 page 1, $7EF1 bit 7 = 0 -> $2800/$2C00 page 0`);
    w(0x7EF1, 0xC4); eq(ntLayout(nes), '1,1,1,1', `${tag}: $7EF1 bit 7 = 1`);
    checkChr(nes, [0x12, 0x13, 0x44, 0x45, 0x05, 0xFF, 0x80, 0x21], `${tag}: CHR after $7EF1 = $C4`);
    w(0x7EF0, 0x02); eq(ntLayout(nes), '0,0,1,1', `${tag}: $7EF0 bit 7 = 0`);
    w(0x7EF6, 0x01); eq(ntLayout(nes), '0,0,1,1', `${tag}: $7EF6 ignored`);
    w(0x7EF6, 0x00); eq(ntLayout(nes), '0,0,1,1', `${tag}: $7EF6 ignored (0)`);
    wr(0x2000, 0x31); wr(0x2800, 0x32);
    eq(nes.ppu.vram[0], 0x31, `${tag}: $2000 in CIRAM page 0`); eq(nes.ppu.vram[0x400], 0x32, `${tag}: $2800 in CIRAM page 1`);
    eq(rd(0x2400), 0x31, `${tag}: $2400 = $2000`);
    w(0x7EFA, 0x03); w(0x7EFC, 0x0C); w(0x7EFE, 0x3E);
    checkPrg(nes, [3, 12, 0x3E, 31], `${tag}: PRG as mapper 80`);
    w(0x7EF8, 0xA3); w(0x7F05, 0x77); eq(r(0x7F85), 0x77, `${tag}: 128-byte RAM as mapper 80`);
    roundTrip(nes, rom, tag, x => [ntLayout(x), bus(x).rd(0x2C00), chrAt(x, 2)]);
}

// ============================================================ run
mmc3Multicarts();
jaleco();
irem77();
oekaKids();
oekaKidsRendering();
mmc1a();
bandai153();
datach();
taito207();

// all ten registered
for (const id of [37, 47, 72, 77, 92, 96, 153, 155, 157, 207]) {
    const n = load(buildRom(id, 256, id === 96 || id === 153 || id === 157 ? 0 : 128, {}));
    eq(n.mapper.id, id, `mapper ${id} registered`);
}

console.log(`${checks} checks, ${failures} failures`);
process.exitCode = failures ? 1 : 0;
