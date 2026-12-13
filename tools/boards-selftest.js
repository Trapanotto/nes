'use strict';
// Full-core self-test for board details that need more than the mapper class:
//  - VRC6 nametables from CHR ROM / CIRAM pages through the PPU ($2007 and rendering)
//  - VRC2 1-bit latch at $6000 through the CPU bus (open bus bits)
//  - MMC5 battery RAM size (iNES 1.0 superset, NES 2.0 sizes) and PCM read mode
//  - VRC7 (OPLL) tables and envelope timing, checked against the rules and table
//    values of emu2413 (the reference this core follows)
//  - cycle timing: a mapper IRQ is taken at the instruction boundary its assertion
//    cycle demands, a mapper counter read sees the count of the read cycle, sprite
//    patterns are fetched at their own dots (mid-hblank CHR switch), and $2004
//    shows the OAM bus of the current dot while rendering
//  - per-dot PPU: sprite evaluation as a state machine (OAMADDR as its counter, overflow),
//    and run()'s loops against clocking every dot through dot()
//  - CPU/PPU clock alignment (NES.setAlignment) and the optional OAM corruption
// Run from the project root:   node tools/boards-selftest.js
// Synthetic ROMs only; expectations are written out from the NESdev wiki / emu2413,
// not taken from the implementation.  Exit code != 0 on failure.
const vm = require('vm');
const { loadJsSource, makeContext } = require('./lib-load');

const CODE = loadJsSource();
function newCore() {
    const ctx = makeContext();
    vm.runInContext(CODE, ctx, { filename: 'nes-bundle.js' });
    return { nes: new ctx.__NES(), get: name => vm.runInContext(name, ctx) };
}

let failures = 0, checks = 0;
function eq(actual, expected, msg) {
    checks++;
    if (actual !== expected) {
        failures++;
        if (failures < 60) console.log(`FAIL ${msg}: got ${actual}, expected ${expected}`);
    }
}
function ok(cond, msg) { eq(!!cond, true, msg); }
function near(actual, expected, relTol, msg) {
    checks++;
    if (!(Math.abs(actual - expected) <= Math.abs(expected) * relTol)) {
        failures++;
        console.log(`FAIL ${msg}: got ${actual}, expected ${expected} (+-${relTol * 100}%)`);
    }
}

// opts: sub (NES 2.0 submapper), nes2 (default true), battery, ram (header byte 10), fillChr, fillPrg
function buildRom(mapper, prgKB, chrKB, opts) {
    opts = opts || {};
    const nes2 = opts.nes2 !== false;
    const h = new Uint8Array(16);
    h.set([0x4E, 0x45, 0x53, 0x1A, prgKB / 16, chrKB / 8,
        ((mapper & 15) << 4) | (opts.battery ? 2 : 0), (mapper & 0xF0) | (nes2 ? 0x08 : 0)]);
    if (nes2) { h[8] = (opts.sub | 0) << 4; h[10] = opts.ram | 0; }
    const prg = new Uint8Array(prgKB * 1024), chr = new Uint8Array(chrKB * 1024);
    // endless loop at the start of the last 8 KB, reset vector pointing at it
    const last = prg.length - 8192;
    if (opts.fillPrg) opts.fillPrg(prg);
    prg[last] = 0x4C; prg[last + 1] = 0x00; prg[last + 2] = 0xE0;
    prg[prg.length - 4] = 0x00; prg[prg.length - 3] = 0xE0;
    if (opts.code) {                                   // program at $E000, IRQ handler (JMP self) at $E800
        prg.set(opts.code, last);
        prg.set([0x4C, 0x00, 0xE8], last + 0x800);
        prg[prg.length - 2] = 0x00; prg[prg.length - 1] = 0xE8;
    }
    if (opts.fillChr) opts.fillChr(chr);
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set(h); rom.set(prg, 16); rom.set(chr, 16 + prg.length);
    return rom;
}
// bus helpers: every access 4 CPU cycles apart
function bus(nes) {
    const w = (a, v) => { nes.cpu.cycles += 4; nes.cpuWrite(a, v); };
    const r = a => { nes.cpu.cycles += 4; return nes.cpuRead(a); };
    const rd = a => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); r(0x2007); return r(0x2007); };
    const wr = (a, v) => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); w(0x2007, v); };
    return { w, r, rd, wr };
}

// ============================ VRC6 nametables ===============================
function vrc6Nametables() {
    const ntOf = i => (i * 7 + (i >> 5)) & 3;
    for (const [mapper, swap] of [[24, false], [26, true]]) {
        const R = (base, i) => base | (swap ? ((i & 1) << 1) | (i >> 1) : i);
        const tag = `VRC6 (mapper ${mapper})`;
        const rom = buildRom(mapper, 128, 256, { fillChr: chr => {
            // banks 0-3: tile t is a solid block of colour (t & 3)
            for (let tile = 0; tile < 256; tile++) for (let y = 0; y < 8; y++) {
                chr[tile * 16 + y] = (tile & 1) ? 0xFF : 0;
                chr[tile * 16 + 8 + y] = (tile & 2) ? 0xFF : 0;
            }
            for (let i = 0; i < 0x3C0; i++) chr[8 * 1024 + i] = ntOf(i);     // bank 8: a nametable, attributes 0
            for (let i = 0; i < 1024; i++) chr[9 * 1024 + i] = 0xEE;         // bank 9
            for (let i = 0; i < 1024; i++) chr[20 * 1024 + i] = 0xDD;        // bank 20
        } });
        const { nes } = newCore();
        const info = nes.loadROM(rom.buffer, { name: 'vrc6test.nes' });
        eq(info.mapper, mapper, `${tag} rom mapper`);
        ok(nes.ppu.ntMem === nes.mapper.ntMem && nes.ppu.vram.buffer === nes.mapper.ntMem.buffer, `${tag} PPU adopted the mapper nametable memory`);
        const { w, rd, wr } = bus(nes);
        for (let i = 0; i < 4; i++) w(R(0xD000, i), i);                      // $0000-$0FFF = CHR banks 0-3
        // header mirroring (horizontal) until $B003 is written
        wr(0x2010, 0x11); eq(rd(0x2410), 0x11, `${tag} header mirroring horizontal before $B003`);
        // mode 0, CIRAM, the layouts the commercial games use ($20 / $24 / $28 / $2C)
        w(R(0xB000, 3), 0x20);
        wr(0x2010, 0x42); eq(rd(0x2810), 0x42, `${tag} $20 vertical: $2000 = $2800`);
        wr(0x2410, 0x43); eq(rd(0x2C10), 0x43, `${tag} $20 vertical: $2400 = $2C00`); eq(rd(0x2010), 0x42, `${tag} $20: $2000 != $2400`);
        w(R(0xB000, 3), 0x24); eq(rd(0x2410), 0x42, `${tag} $24 horizontal: $2400 = $2000`); eq(rd(0x2810), 0x43, `${tag} $24: $2800 = page 1`);
        w(R(0xB000, 3), 0x28); eq(rd(0x2C10), 0x42, `${tag} $28 single screen, page 0`);
        w(R(0xB000, 3), 0x2C); eq(rd(0x2010), 0x43, `${tag} $2C single screen, page 1`);
        // nametables from CHR ROM: R6 = 8, R7 = 20; mode 0 MM0 -> banks 8, 9, 20, 21
        w(R(0xE000, 2), 8); w(R(0xE000, 3), 20);
        w(R(0xB000, 3), 0x30);
        eq(rd(0x2005), ntOf(5), `${tag} $2000 reads CHR bank 8`);
        eq(rd(0x2410), 0xEE, `${tag} $2400 reads CHR bank 9 (R6 odd)`);
        eq(rd(0x2810), 0xDD, `${tag} $2800 reads CHR bank 20 (R7 even)`);
        wr(0x2005, 0x77); eq(rd(0x2005), ntOf(5), `${tag} CHR-ROM nametable ignores writes`);
        eq(nes.ppu.vram[0x10], 0x42, `${tag} CIRAM untouched behind ROM nametables`);
        // mode 2 with ROM: R6, R7, R6, R7 with bit 0 as written
        w(R(0xB000, 3), 0x32); eq(rd(0x2410), 0xDD, `${tag} mode 2: $2400 = R7`); eq(rd(0x2805), ntOf(5), `${tag} mode 2: $2800 = R6`);
        // savestate through the full core
        const st = JSON.parse(JSON.stringify(nes.saveState()));
        const c2 = newCore(); c2.nes.loadROM(rom.buffer, { name: 'vrc6test.nes' }); c2.nes.loadState(st);
        const b2 = bus(c2.nes);
        eq(b2.rd(0x2410), 0xDD, `${tag} full-core savestate keeps the ROM nametables`);
        b2.w(R(0xB000, 3), 0x20); eq(b2.rd(0x2810), 0x42, `${tag} full-core savestate keeps CIRAM`);
        // rendering from the CHR-ROM nametable (all four nametables = bank 8: mode 0 MM2, R6 even)
        w(R(0xB000, 3), 0x38);
        wr(0x3F00, 0x0F); w(0x2007, 0x16); w(0x2007, 0x2A); w(0x2007, 0x12);
        w(0x2000, 0x00); w(0x2005, 0); w(0x2005, 0); w(0x2001, 0x0A);
        nes.stepFrame(); nes.stepFrame();
        const fb = nes.ppu.frameBuffer, pc = nes.ppu.paletteColors;
        let bad = 0;
        for (let y = 8; y < 232; y += 7) for (let x = 0; x < 256; x += 5) {
            if (fb[y * 256 + x] !== pc[ntOf((y >> 3) * 32 + (x >> 3))]) bad++;
        }
        eq(bad, 0, `${tag} rendered background comes from the CHR-ROM nametable`);
        // a plain mapper afterwards gets plain CIRAM again
        nes.loadROM(buildRom(0, 32, 8, {}).buffer, { name: 'nrom.nes' });
        ok(nes.ppu.ntMem === nes.ppu.vram && nes.ppu.vram.length === 4096, `${tag} then NROM: ntMem is plain vram`);
    }
}

// ============================ VRC2 latch ====================================
function vrc2Latch() {
    // mapper 23 submapper 3 = VRC2b: the latch is readable (Contra (J), Ganbare Goemon 2)
    let { nes } = newCore();
    nes.loadROM(buildRom(23, 128, 128, { sub: 3 }).buffer, { name: 'vrc2b.nes' });
    let b = bus(nes);
    b.w(0x6000, 0x01);
    nes.cpu.bus = 0x60; eq(nes.cpuRead(0x6000), 0x61, 'VRC2b: LDA $6000 returns $60 | latch');
    nes.cpu.bus = 0x61; eq(nes.cpuRead(0x6100), 0x61, 'VRC2b: LDA $6100 returns $60 | latch');
    b.w(0x6800, 0xFE);
    nes.cpu.bus = 0x60; eq(nes.cpuRead(0x6000), 0x60, 'VRC2b: latch cleared');
    nes.cpu.bus = 0x70; eq(nes.cpuRead(0x7000), 0x70, 'VRC2b: $7000 is open bus');
    // mapper 22 = VRC2a: read-back pin grounded
    ({ nes } = newCore());
    nes.loadROM(buildRom(22, 128, 128, { nes2: false }).buffer, { name: 'vrc2a.nes' });
    b = bus(nes); b.w(0x6000, 0x01);
    nes.cpu.bus = 0x61; eq(nes.cpuRead(0x6000), 0x60, 'VRC2a: bit 0 reads 0, bits 7-1 open bus');
    // a header that declares RAM gets RAM
    for (const [opts, tag] of [[{ sub: 3, battery: true, ram: 0x70 }, 'battery RAM'], [{ sub: 3, ram: 0x07 }, 'NES 2.0 volatile RAM']]) {
        ({ nes } = newCore());
        nes.loadROM(buildRom(23, 128, 128, opts).buffer, { name: 'vrc2ram.nes' });
        b = bus(nes); b.w(0x6123, 0x5A); eq(b.r(0x6123), 0x5A, `VRC2b with ${tag}: plain RAM`);
    }
    // mapper 23 without a submapper stays the VRC4 superset with RAM
    ({ nes } = newCore());
    nes.loadROM(buildRom(23, 128, 128, { nes2: false }).buffer, { name: 'vrc4.nes' });
    b = bus(nes); b.w(0x6123, 0x5A); eq(b.r(0x6123), 0x5A, 'mapper 23 without submapper: RAM');
}

// ============================ MMC5 ==========================================
function mmc5BatteryAndPcm() {
    const fillPrg = prg => { prg.fill(0x5A); prg[prg.length - 8192 + 0x20] = 0x00; prg[prg.length - 8192 + 0x21] = 0xC3; };
    const load = opts => {
        const c = newCore();
        c.nes.loadROM(buildRom(5, 128, 128, Object.assign({ fillPrg }, opts)).buffer, { name: 'mmc5.nes' });
        return c.nes;
    };
    // battery RAM size
    let nes = load({ nes2: false, battery: true });
    eq(nes.mapper.battery, true, 'MMC5 battery flag');
    eq(nes.mapper.batteryRam.length, 65536, 'MMC5 iNES 1.0: the whole 64K superset is battery RAM');
    let b = bus(nes);
    b.w(0x5102, 2); b.w(0x5103, 1);                    // RAM write enable
    b.w(0x5113, 5); b.w(0x6010, 0xAB);                 // bank 5 at $6000
    b.w(0x5113, 0); b.w(0x6010, 0x12);
    eq(nes.mapper.batteryRam[5 * 8192 + 0x10], 0xAB, 'MMC5 bank 5 is part of the battery RAM');
    eq(nes.mapper.batteryRam[0x10], 0x12, 'MMC5 bank 0 is part of the battery RAM');
    eq(nes.mapper.prgRam[0x10], 0x12, 'MMC5 prgRam is still the first 8K');
    nes.mapper.batteryRam[3 * 8192 + 7] = 0x77;        // as the front end restores a save
    b.w(0x5113, 3); eq(b.r(0x6007), 0x77, 'MMC5 restored battery byte visible in bank 3');
    eq(load({ battery: true, ram: 0x90 }).mapper.batteryRam.length, 32768, 'MMC5 NES 2.0 32K NVRAM (EWROM)');
    eq(load({ battery: true, ram: 0x70 }).mapper.batteryRam.length, 8192, 'MMC5 NES 2.0 8K NVRAM (EKROM)');
    eq(load({ battery: true, ram: 0x77 }).mapper.batteryRam.length, 8192, 'MMC5 NES 2.0 8K + 8K (ETROM): only the first 8K has the battery');
    eq(load({ battery: true, ram: 0x00 }).mapper.batteryRam.length, 65536, 'MMC5 NES 2.0 without a size: superset');
    eq(load({ nes2: false }).mapper.battery, false, 'MMC5 without battery flag');

    // PCM: write mode, then read mode (NESdev "MMC5 audio")
    nes = load({ nes2: false });
    b = bus(nes);
    const m = nes.mapper;
    b.w(0x5010, 0x00); b.w(0x5011, 0x33); eq(m.pcm, 0x33, 'MMC5 PCM write mode: $5011 sets the DAC');
    eq(b.r(0x8010), 0x5A, 'PRG byte'); eq(m.pcm, 0x33, 'MMC5 PCM write mode: ROM reads do not touch the DAC');
    b.w(0x5010, 0x01);
    b.w(0x5011, 0x44); eq(m.pcm, 0x33, 'MMC5 PCM read mode: $5011 writes are ignored');
    b.r(0x8010); eq(m.pcm, 0x5A, 'MMC5 PCM read mode: a read from $8000-$BFFF sets the DAC');
    b.r(0x8021); eq(m.pcm, 0xC3, 'MMC5 PCM read mode: next byte');
    const lvl = m.audioOutput();
    b.r(0xC010); eq(m.pcm, 0xC3, 'MMC5 PCM read mode: $C000-$FFFF reads do nothing');
    b.w(0x5010, 0x81);
    b.r(0x8020); eq(m.pcm, 0xC3, 'MMC5 PCM read mode: a $00 byte leaves the DAC');
    eq(m.audioOutput(), lvl, 'MMC5 PCM level unchanged by the $00 byte');
    ok((nes.cpu.irqLine & 4) !== 0 || nes.cpu.irqPending || m.pcmTrip, 'MMC5 PCM $00 byte raises the IRQ flag');
    eq(b.r(0x5010) & 0x80, 0x80, 'MMC5 $5010 reads the PCM IRQ flag');
    eq(b.r(0x5010) & 0x80, 0x00, 'MMC5 $5010 read acknowledged it');
    b.r(0x8020); b.r(0x8010); eq(b.r(0x5010) & 0x80, 0x00, 'MMC5 a non-zero byte clears the PCM IRQ flag');
}

// ============================ VRC7 / OPLL ===================================
function vrc7Core() {
    const core = newCore(), nes = core.nes;
    // table values quoted from emu2413.c
    const sin = core.get('OPLL_FULLSIN'), exp = core.get('OPLL_EXP'), am = core.get('OPLL_AM'), tll = core.get('OPLL_TLL');
    eq([...sin.slice(0, 5)].join(), '2137,1731,1543,1419,1326', 'OPLL log-sin table start');
    eq(sin[255], 0, 'OPLL log-sin table: peak of the sine'); eq(sin[256], 0, 'OPLL log-sin table mirrored'); eq(sin[511], 2137, 'OPLL log-sin second quarter');
    eq(sin[512], 0x8000 | 2137, 'OPLL log-sin negative half'); eq(core.get('OPLL_HALFSIN')[600], 0xFFF, 'OPLL half-sine: silent negative half');
    eq([...exp.slice(0, 9)].join(), '0,3,6,8,11,14,17,20,22', 'OPLL exp table start');
    eq([...exp.slice(252)].join(), '1002,1007,1013,1018', 'OPLL exp table end');
    eq(am.length, 210, 'OPLL tremolo table length');
    eq([...am.slice(100, 110)].join(), '12,12,12,12,13,13,13,12,12,12', 'OPLL tremolo table peak (13 three times)');
    eq(am[7], 0, 'tremolo 0 x 8'); eq(am[8], 1, 'tremolo then 1'); eq(am[209], 0, 'tremolo ends at 0'); eq(am[202], 1, 'tremolo: 0 only 7 times at the end');
    // key scale level: octave 7, F top nibble 15 -> 21 dB; KSL 3 = full (/0.375), KSL 1 = a quarter
    eq(tll[(((7 << 4) | 15) << 2) | 3], 112, 'OPLL KSL 3 at the top: 42 half-dB / 0.375');
    eq(tll[(((7 << 4) | 15) << 2) | 1], 26, 'OPLL KSL 1 at the top: (42 >> 2) / 0.375');
    eq(tll[(((3 << 4) | 15) << 2) | 3], 48, 'OPLL KSL 4 octaves lower: 42 - 24 = 18 half-dB');
    eq(tll[(((0 << 4) | 15) << 2) | 3], 0, 'OPLL KSL clamps at 0');

    nes.loadROM(buildRom(85, 128, 128, {}).buffer, { name: 'vrc7.nes' });
    const m = nes.mapper, a = m.audio;
    const opll = (reg, val) => { m.cpuWrite(0x9010, reg); m.cpuWrite(0x9030, val); };
    const run = n => { for (let i = 0; i < n; i++) m.cpuClock(36); };
    const CAR = 1, MOD = 0;
    // silent modulator (TL 63, AR 0), sustained sine carrier; the test sets AR/DR/SL/RR of the carrier
    const patch = (ardr, slrr, carFlags) => {
        opll(0x00, 0x20); opll(0x01, carFlags === undefined ? 0x21 : carFlags); opll(0x02, 0x3F); opll(0x03, 0x00);
        opll(0x04, 0x00); opll(0x05, ardr); opll(0x06, 0x00); opll(0x07, slrr);
    };
    const keyOn = (fnum, block, sus) => { opll(0x10, fnum & 0xFF); opll(0x30, 0x00); opll(0x20, (sus ? 0x20 : 0) | 0x10 | (block << 1) | (fnum >> 8)); };
    const keyOff = (fnum, block, sus) => opll(0x20, (sus ? 0x20 : 0) | (block << 1) | (fnum >> 8));
    const STEP = [[0, 1, 0, 1, 0, 1, 0, 1], [0, 1, 0, 1, 1, 1, 0, 1], [0, 1, 1, 1, 0, 1, 1, 1], [0, 1, 1, 1, 1, 1, 1, 1]];

    // AR 15 skips the attack; decay rate 4 at octave 4 (rks = 2: rate 4, pattern 2) moves
    // 6 units per 8 * 2^9 samples
    patch(0xF4, 0xF0); keyOn(0x100, 4);
    eq(a.egOut[CAR], 127, 'OPLL carrier starts muted'); eq(a.egState[CAR], 5, 'OPLL key-on enters DAMP');
    run(2);
    eq(a.egState[CAR], 2, 'OPLL AR 15: straight to DECAY'); eq(a.egOut[CAR], 0, 'OPLL AR 15: full level at once');
    run(4096 * 5); eq(a.egOut[CAR], 30, 'OPLL decay rate 4: 6 units per 4096 samples');
    run(4096 * 3); eq(a.egOut[CAR], 48, 'OPLL decay rate 4 keeps its pace');
    eq(a.egOut[MOD], 127, 'OPLL modulator with AR 0 never opens');
    // decay rate 13 (pattern 2): 12 units per 16 samples; ends at SL 15 = attenuation 120
    keyOff(0x100, 4); a.reset(); patch(0xFD, 0xF0); keyOn(0x100, 4); run(2);
    const c0 = a.egCounter & 15; run((16 - c0) & 15); const e0 = a.egOut[CAR];
    run(80); eq(a.egOut[CAR] - e0, 60, 'OPLL decay rate 13: 12 units per 16 samples');
    run(400); eq(a.egOut[CAR], 120, 'OPLL decay stops at the sustain level (SL 15 = 120)'); eq(a.egState[CAR], 3, 'OPLL then SUSTAIN');
    run(2000); eq(a.egOut[CAR], 120, 'OPLL sustained patch holds');
    // percussive patch: after the decay it goes on at RR
    a.reset(); patch(0xFD, 0x48, 0x01); keyOn(0x100, 4); run(600);
    const p1 = a.egOut[CAR]; run(4096); ok(a.egOut[CAR] > p1, 'OPLL percussive patch keeps decaying at RR while keyed');
    // attack rate 8 (rks 2): on 4 of every 32 samples, e -= (e >> 4) + 1 where the pattern has a 1
    a.reset(); patch(0x80, 0x00); keyOn(0x100, 4);
    run(2); eq(a.egState[CAR], 1, 'OPLL ATTACK after the damp');
    let e = a.egOut[CAR], cnt = a.egCounter, mism = 0;
    for (let i = 0; i < 6000 && a.egState[CAR] === 1; i++) {
        run(1); cnt = (cnt + 1) & 0xFFFFF;
        if (e > 0 && (cnt & 31 & ~3) === 0 && STEP[2][(cnt >> 5) & 7]) e = Math.max(0, e - (e >> 4) - 1);
        if (a.egOut[CAR] !== e) mism++;
    }
    eq(mism, 0, 'OPLL attack rate 8 follows the counter pattern sample by sample');
    eq(a.egOut[CAR], 0, 'OPLL attack reaches full level'); ok(a.egState[CAR] === 2 || a.egState[CAR] === 3, 'OPLL attack is followed by decay');
    // re-trigger: the sounding note is damped (rate 12: 6 units per 16 samples) before the new attack
    keyOff(0x100, 4); keyOn(0x100, 4);
    eq(a.egState[CAR], 5, 'OPLL re-key: DAMP'); eq(a.egState[MOD], 5, 'OPLL re-key: modulator DAMP too');
    run(100); ok(a.egState[CAR] === 5 && a.egOut[CAR] > 20 && a.egOut[CAR] < 60, `OPLL damp fades the old note (attenuation ${a.egOut[CAR]} after 100 samples)`);
    run(300); ok(a.egState[CAR] !== 5, 'OPLL damp ends, the envelope restarts');
    // key off: carrier releases, the modulator's envelope stands still
    a.reset(); patch(0xF0, 0x07); opll(0x04, 0xF0); opll(0x02, 0x20); keyOn(0x100, 4); run(50);
    eq(a.egOut[MOD], 0, 'OPLL modulator open');
    keyOff(0x100, 4); eq(a.egState[CAR], 4, 'OPLL key-off: carrier RELEASE'); eq(a.egState[MOD] !== 4, true, 'OPLL key-off: modulator does not release');
    run(3000); eq(a.egOut[MOD], 0, 'OPLL modulator keeps its level after key-off'); ok(a.egOut[CAR] > 0, 'OPLL carrier released');
    // release rates: sustained patch RR 7 = percussive patch's fixed 7; channel sustain bit = rate 5
    const relAfter = (carFlags, rr, sus, n) => {
        a.reset(); patch(0xF0, rr, carFlags); keyOn(0x100, 4, sus); run(50); keyOff(0x100, 4, sus); run(n); return a.egOut[CAR];
    };
    eq(relAfter(0x01, 0x01, false, 3000), relAfter(0x21, 0x07, false, 3000), 'OPLL percussive patch releases at rate 7 whatever RR says');
    eq(relAfter(0x21, 0x0F, true, 6000), relAfter(0x21, 0x05, false, 6000), 'OPLL channel sustain bit: release rate 5');
    ok(relAfter(0x21, 0x0F, false, 200) > relAfter(0x21, 0x05, false, 200), 'OPLL RR 15 is faster than RR 5');
    // level: full-scale channel = one APU square (chosen mixing level); output is the inverted carrier / 2
    a.reset(); patch(0xF0, 0x00); keyOn(0x100, 4); run(20);
    let peak = 0, minV = 0, maxV = 0;
    for (let i = 0; i < 2000; i++) { run(1); const v = m.audioOutput(); peak = Math.max(peak, Math.abs(v)); minV = Math.min(minV, v); maxV = Math.max(maxV, v); }
    near(peak, 95.88 / (8128 / 15 + 100), 0.01, 'VRC7 full-scale channel = loudest APU square');
    near(-minV, maxV, 0.01, 'VRC7 sine is symmetric');
    // test register: bit 0 forces the envelope open, bit 2 holds the phase at 0, bit 1 resets the LFOs
    a.reset(); patch(0x00, 0x00); keyOn(0x100, 4); run(200);
    eq(m.audioOutput(), 0, 'OPLL AR 0: no sound');
    opll(0x0F, 0x01); let any = 0; for (let i = 0; i < 400; i++) { run(1); if (m.audioOutput() !== 0) any++; }
    ok(any > 300, 'OPLL test bit 0: envelope forced to full level');
    opll(0x0F, 0x05); run(4); const held = m.audioOutput(); let moved = 0; for (let i = 0; i < 200; i++) { run(1); if (m.audioOutput() !== held) moved++; }
    eq(moved, 0, 'OPLL test bit 2: phase held');
    opll(0x0F, 0x00); run(500); ok(a.pmCnt > 0 && a.amCnt > 0, 'LFOs run'); opll(0x0F, 0x02); run(3); eq(a.pmCnt + a.amCnt, 0, 'OPLL test bit 1: LFOs reset and held');
    opll(0x0F, 0x08); run(10); eq(a.pmCnt, 10 * 1024 & 8191, 'OPLL test bit 3: vibrato LFO 1024x'); eq(a.amCnt, 640, 'OPLL test bit 3: tremolo LFO 64x');
    // a savestate of the earlier core (no version tag) still loads: registers kept, notes off
    opll(0x0F, 0x00); a.reset(); patch(0xF0, 0x00); keyOn(0x16B, 4); run(100);
    const st = JSON.parse(JSON.stringify(m.saveState()));
    const audio = st.regs.audio; delete audio.v; delete audio.pg; delete audio.egState; delete audio.egOut; delete audio.key;
    ok(m.loadState(st), 'VRC7 state of the earlier core loads');
    eq(a.regs[0x10], 0x6B, 'old state: registers kept'); eq(a.regs[0x20] & 0x10, 0, 'old state: key bit cleared');
    run(50); eq(m.audioOutput(), 0, 'old state: silent until the next key-on');
    keyOn(0x16B, 4); run(100); ok(m.audioOutput() !== 0 || a.egOut[CAR] === 0, 'old state: next key-on plays');
}

// ============================ cycle timing ==================================
// Mapper IRQ counter (VRC4, cycle mode) against the CPU's interrupt poll: the counter is
// enabled by the write in cycle w and asserts in cycle f = w + (256 - latch); the IRQ
// sequence must follow the first instruction whose poll (end of its second-to-last
// cycle) comes at or after f - for every alignment of f within an instruction.
function mapperIrqCycle() {
    for (let L = 0xE8; L <= 0xF7; L++) {
        const code = [0xA9, L & 15, 0x8D, 0x00, 0xF0, 0xA9, L >> 4, 0x8D, 0x02, 0xF0, 0x58, 0xA9, 0x06, 0x8D, 0x04, 0xF0];
        // a mix of 2-, 3-, 4- and 5-cycle instructions: NOP, LDA zp, LDA abs, INC zp
        for (let i = 0; i < 40; i++) code.push(0xEA, 0xA5, 0x10, 0xAD, 0x00, 0x02, 0xE6, 0x10);
        const { nes } = newCore();
        nes.loadROM(buildRom(21, 128, 128, { nes2: false, code }).buffer, { name: 'vrc4irq.nes' });
        const cpu = nes.cpu;
        let wCycle = -1, taken = -1;
        const ends = [];
        for (let i = 0; i < 300 && taken < 0; i++) {
            if (cpu.PC === 0xE00D) wCycle = cpu.cycles + 3;          // STA $F004: the write is its 4th cycle
            cpu.step();
            ends.push(cpu.cycles);
            if (cpu.PC === 0xE800) taken = i;
        }
        const fire = wCycle + (256 - L);
        const firstEnd = ends.find(e => e - 2 >= fire && e > wCycle);
        eq(taken >= 0 ? ends[taken] - firstEnd : -1, 7, `VRC4 IRQ latch $${L.toString(16)}: taken right after the instruction polling at/after cycle w+${256 - L}`);
    }
}

// A mapper counter read through the bus sees the count of the read cycle itself (N163: +1 per CPU cycle)
function mapperCounterRead() {
    const { nes } = newCore();
    nes.loadROM(buildRom(19, 128, 128, {}).buffer, { name: 'n163.nes' });
    const b = bus(nes);
    b.w(0x5000, 0x00); b.w(0x5800, 0x80);              // counter = 0, enabled from the next cycle on
    const r1 = b.r(0x5000);                             // 4 cycles after the enabling write
    eq(r1, 4, 'N163 counter read 4 cycles after the enable: 4');
    nes.cpu.cycles += 9;
    eq(b.r(0x5000), r1 + 13, 'N163 counter read 13 cycles later: +13');
    nes.cpu.cycles += 1; eq(nes.cpuRead(0x5000), r1 + 14, 'N163 counter: one cycle, one count');
}

// CPU time passes (no instructions) until the PPU is on scanline sl at dot >= dot
function seek(nes, sl, dot) {
    for (let i = 0; i < 200000; i++) {
        nes.cpu.cycles++; nes.syncPPU();
        if (nes.ppu.scanline === sl && nes.ppu.cycle >= dot) return true;
    }
    return false;
}
// CNROM with tile 1 = colour 1 in CHR bank 0 and colour 2 in bank 1; sprites 0 and 1 on line 101
// (OAM y = 100) at x = 40 / 80, all other sprites further down
const spriteY = n => n < 2 ? 100 : 200 + (n & 31);
function spriteCore() {
    const { nes } = newCore();
    nes.loadROM(buildRom(3, 32, 16, { nes2: false, fillPrg: prg => prg.fill(0xFF), fillChr: chr => {
        for (let y = 0; y < 8; y++) { chr[16 + y] = 0xFF; chr[8192 + 24 + y] = 0xFF; }
    } }).buffer, { name: 'cnrom.nes' });
    nes.stepFrame(); nes.stepFrame();
    const b = bus(nes);
    b.wr(0x3F00, 0x0F); b.wr(0x3F11, 0x16); b.w(0x2007, 0x2A);
    b.w(0x2003, 0);
    for (let n = 0; n < 64; n++) { b.w(0x2004, spriteY(n)); b.w(0x2004, 1); b.w(0x2004, 0); b.w(0x2004, n === 0 ? 40 : n === 1 ? 80 : 0); }
    b.w(0x2000, 0x00); b.w(0x2005, 0); b.w(0x2005, 0); b.w(0x2006, 0); b.w(0x2006, 0); b.w(0x2001, 0x1E);
    return nes;
}

function spriteFetchDots() {
    const nes = spriteCore();
    const ppu = nes.ppu;
    // line 100 fetches the sprites of line 101: slot 0 at dots 261/263, slot 1 at 269/271
    ok(seek(nes, 100, 265), 'reached line 100'); ok(ppu.cycle >= 265 && ppu.cycle <= 268, `between the two sprite slots (dot ${ppu.cycle})`);
    nes.cpuWrite(0x8000, 0x01);                         // CHR bank 1 from here on
    seek(nes, 112, 0);
    const fb = ppu.frameBuffer, pc = ppu.paletteColors;
    eq(fb[101 * 256 + 43], pc[0x11], 'sprite slot 0 was fetched before the bank switch (colour 1)');
    eq(fb[101 * 256 + 83], pc[0x12], 'sprite slot 1 was fetched after the bank switch (colour 2)');
    eq(fb[102 * 256 + 43], pc[0x12], 'next line: both sprites from the new bank');
    eq(fb[102 * 256 + 83], pc[0x12], 'next line: slot 1 too');
    eq(fb[101 * 256 + 60], pc[0], 'backdrop between the sprites');
    // a switch after the last sprite fetch (dot 323) leaves the whole line on the old bank
    const n2 = spriteCore();
    seek(n2, 100, 323); n2.cpuWrite(0x8000, 0x01); seek(n2, 112, 0);
    eq(n2.ppu.frameBuffer[101 * 256 + 83], n2.ppu.paletteColors[0x11], 'switch after dot 320: line 101 still from the old bank');
    eq(n2.ppu.frameBuffer[102 * 256 + 83], n2.ppu.paletteColors[0x12], 'switch after dot 320: line 102 from the new bank');
    // savestate between the two slot fetches
    const n3 = spriteCore();
    seek(n3, 100, 265);
    const st = JSON.parse(JSON.stringify(n3.saveState()));
    const n4 = spriteCore(); n4.loadState(st); n4.cpuWrite(0x8000, 0x01); seek(n4, 112, 0);
    eq(n4.ppu.frameBuffer[101 * 256 + 43], n4.ppu.paletteColors[0x11], 'savestate inside the fetch window keeps slot 0');
    eq(n4.ppu.frameBuffer[101 * 256 + 83], n4.ppu.paletteColors[0x12], 'savestate inside the fetch window: slot 1 fetched after loading');
}

// $2004 while rendering: the OAM bus of the dot (NESdev "PPU sprite evaluation")
function oamBusRead() {
    const nes = spriteCore();
    const ppu = nes.ppu;
    const S0 = [100, 1, 0, 40], S1 = [100, 1, 0, 80];
    const expected = d => {
        if (d === 0) return spriteY(63);                              // line 99 found nothing: sprite 63's Y
        if (d <= 64) return 0xFF;                                     // secondary OAM clear
        if (d <= 72) return S0[(d - 65) >> 1];                        // sprite 0 in range: 4 bytes, 2 dots each
        if (d <= 80) return S1[(d - 73) >> 1];
        if (d <= 204) return spriteY(2 + ((d - 81) >> 1));            // sprites 2-63: Y only
        if (d <= 256) return spriteY(((d - 205) >> 1) & 63);          // all done: Y of sprite 0, 1, ...
        if (d <= 320) {
            const k = (d - 257) >> 3, j = Math.min((d - 257) & 7, 3);
            return k === 0 ? S0[j] : k === 1 ? S1[j] : (k === 2 && j === 0) ? spriteY(63) : 0xFF;
        }
        return 100;                                                   // first byte of secondary OAM
    };
    seek(nes, 99, 335);
    let bad = 0, seen = 0, first = '';
    const dots = new Set();
    for (let i = 0; i < 400 && ppu.scanline < 103; i++) {
        nes.cpu.cycles++;
        const v = nes.cpuRead(0x2004);
        if (ppu.scanline !== 100) continue;
        if (ppu.cycle === 0) continue;
        const d = ppu.cycle - 1; seen++;             // the last dot clocked before the read
        dots.add(d < 65 ? 'clear' : d < 257 ? 'eval' : d < 321 ? 'fetch' : 'idle');
        if (v !== expected(d)) { bad++; if (!first) first = `dot ${d}: got ${v}, expected ${expected(d)}`; }
    }
    ok(seen > 100 && dots.size === 4, `$2004 sampled across line 100 (${seen} reads)`);
    eq(bad, 0, `$2004 during rendering returns the OAM bus of the dot${first ? ' - ' + first : ''}`);
    // rendering off: plain OAM[OAMADDR]
    const b = bus(nes);
    b.w(0x2001, 0x00); b.w(0x2003, 4); eq(b.r(0x2004), 100, '$2004 with rendering off reads OAM[OAMADDR]');
}

// Sprite evaluation is a state machine with OAMADDR as its counter: it starts at the sprite
// OAMADDR points to at dot 65, and writes to $2004 while rendering only bump that counter
function oamAddrEvaluation() {
    const nes = spriteCore();
    const ppu = nes.ppu;
    const fb = ppu.frameBuffer, pc = ppu.paletteColors;
    seek(nes, 100, 20);
    nes.cpuWrite(0x2003, 4);                            // evaluation for line 101 starts at sprite 1
    seek(nes, 100, 258);
    eq(ppu.spriteCount, 1, 'OAMADDR = 4 at dot 65: sprite 0 is not evaluated');
    eq(ppu.sprite0Present, true, 'the first sprite evaluated takes the place of sprite 0');
    eq(ppu.oamAddr, 0, 'OAMADDR is 0 again during the sprite fetches');
    seek(nes, 112, 0);
    eq(fb[101 * 256 + 43], pc[0], 'line 101: sprite 0 missing');
    eq(fb[101 * 256 + 83], pc[0x11], 'line 101: sprite 1 shown');
    eq(fb[102 * 256 + 43], pc[0x11], 'line 102: sprite 0 back');
    // the counter runs through OAM during evaluation
    const n2 = spriteCore();
    seek(n2, 100, 67); eq(n2.ppu.oamAddr, 1, 'dot 66: sprite 0 in range, byte counter 1');
    seek(n2, 100, 73); eq(n2.ppu.oamAddr, 4, 'dot 72: sprite 0 copied, counter at sprite 1');
    seek(n2, 100, 83);
    const at = 8 + 4 * ((n2.ppu.cycle - 1 - 80) >> 1);    // sprites 0 and 1 copied (8 dots each), then 2 dots per sprite
    eq(n2.ppu.oamAddr, at, `after dot ${n2.ppu.cycle - 1}: sprites 0-${at / 4 - 1} done, counter at sprite ${at / 4}`);
    eq(n2.ppu.secondaryOam[0] + ',' + n2.ppu.secondaryOam[3] + ',' + n2.ppu.secondaryOam[7], '100,40,80', 'secondary OAM filled by the copy');
    // $2004 write while rendering: OAM unchanged, sprite counter + 1
    const before = n2.ppu.oam[12];
    n2.cpuWrite(0x2004, 0x55);
    eq(n2.ppu.oam[12], before, '$2004 write while rendering does not reach OAM');
    eq(n2.ppu.oamAddr, at + 4, '$2004 write while rendering bumps the sprite counter');
    // sprite overflow comes from the same state machine: 9 sprites on one line
    const n3 = spriteCore();
    const b = bus(n3);
    b.w(0x2001, 0); b.w(0x2003, 0);
    for (let n = 0; n < 64; n++) { b.w(0x2004, n < 9 ? 50 : 200); b.w(0x2004, 1); b.w(0x2004, 0); b.w(0x2004, n * 4); }
    b.w(0x2001, 0x1E);
    // 8 sprites copied in dots 65-128, the 9th one's Y read at 129 and compared at 130
    seek(n3, 50, 100);
    let lastClear = -1, firstSet = -1;
    while (n3.ppu.scanline === 50 && firstSet < 0) {
        if (n3.ppu.status & 0x20) firstSet = n3.ppu.cycle - 1; else lastClear = n3.ppu.cycle - 1;
        n3.cpu.cycles++; n3.syncPPU();
    }
    ok(lastClear < 130 && lastClear >= 127, `overflow flag clear up to dot 129 (seen clear after dot ${lastClear})`);
    ok(firstSet >= 130 && firstSet <= 132, `overflow flag set by dot 130 (seen set after dot ${firstSet})`);
    seek(n3, 50, 258); eq(n3.ppu.spriteCount, 8, 'eight sprites for the next line');
}

// run() has loops of its own for the visible dots and the vblank lines: the result must be
// the one of clocking every dot through dot()
function dotLoopEquivalence() {
    const hash = a => { let h = 0x811c9dc5; for (let i = 0; i < a.length; i++) { h ^= a[i]; h = Math.imul(h, 0x01000193); } return h >>> 0; };
    for (const mapper of [3, 4]) {
        const mk = slow => {
            const nes = mapper === 3 ? spriteCore() : (() => {
                const { nes } = newCore();
                nes.loadROM(buildRom(4, 32, 16, { nes2: false, fillChr: chr => { for (let i = 0; i < chr.length; i++) chr[i] = (i * 37) ^ (i >> 5); } }).buffer, { name: 'mmc3.nes' });
                nes.stepFrame(); nes.stepFrame();
                const b = bus(nes);
                for (let i = 0; i < 64; i++) b.wr(0x2000 + i * 7, i);
                b.w(0x2003, 0); for (let n = 0; n < 256; n++) b.w(0x2004, (n * 53) & 0xFF);
                b.w(0xC000, 20); b.w(0xC001, 0); b.w(0xE001, 0);           // MMC3 IRQ every 21 lines
                b.w(0x2000, 0x28); b.w(0x2005, 3); b.w(0x2005, 0); b.w(0x2001, 0x1E);
                return nes;
            })();
            if (slow) nes.ppu.run = function (k) { for (; k > 0; k--) this.dot(); };
            return nes;
        };
        const a = mk(false), b = mk(true);
        let same = true, irq = 0;
        for (let i = 0; i < 4 && same; i++) {
            for (const nes of [a, b]) {
                for (let k = 0; k < 9000; k++) { nes.cpu.cycles += 1 + (k % 5); nes.syncPPU(); if (k % 97 === 0) nes.cpuRead(0x2002); }
            }
            irq |= a.cpu.irqLine;
            same = hash(a.ppu.frameBuffer) === hash(b.ppu.frameBuffer) && a.ppu.status === b.ppu.status && a.ppu.v === b.ppu.v &&
                a.ppu.dotClock === b.ppu.dotClock && a.ppu.scanline === b.ppu.scanline && a.ppu.cycle === b.ppu.cycle &&
                a.cpu.irqLine === b.cpu.irqLine && (mapper !== 4 || a.mapper.irqCounter === b.mapper.irqCounter);
        }
        ok(same, `mapper ${mapper}: run() and dot-by-dot clocking give the same frames and state`);
        if (mapper === 4) ok(irq !== 0, 'MMC3 IRQ fired from the fetches\' A12 edges');
    }
}

// CPU/PPU alignment: a write of a CPU cycle lands 2 master clocks after a read of the same
// cycle - the same dot with alignment 0/1, one dot later with 2/3 (NTSC, 4 master clocks per dot)
function cpuPpuAlignment() {
    for (const a of [0, 1, 2, 3]) {
        const nes = spriteCore();
        nes.setAlignment(a);
        seek(nes, 50, 100);
        nes.cpu.cycles++; nes.cpuRead(0x2002);
        const readDot = nes.ppu.cycle;
        nes.cpuWrite(0x2005, 0);                         // the same CPU cycle
        eq(nes.ppu.cycle - readDot, a >= 2 ? 1 : 0, `alignment ${a}: write ${a >= 2 ? 'one dot after' : 'on the same dot as'} a read of its cycle`);
        nes.cpu.cycles++; nes.cpuRead(0x2002);
        eq(nes.ppu.cycle - readDot, 3, `alignment ${a}: the next cycle's read is 3 dots on`);
        const st = JSON.parse(JSON.stringify(nes.saveState()));
        const n2 = spriteCore(); n2.loadState(st);
        eq(n2.alignment, a, `alignment ${a} kept in the savestate`);
    }
    // PAL: 16 master clocks per CPU cycle, 5 per dot - the phase moves the cycles with 4 dots
    const pal = spriteCore();
    pal.setRegion('pal');
    let d0 = 0, dots = [];
    for (const a of [0, 3]) {
        pal.setAlignment(a);
        const c0 = pal.cpu.cycles, p0 = pal.dotFor(c0);
        const steps = [];
        for (let i = 1; i <= 5; i++) steps.push(pal.dotFor(c0 + i) - pal.dotFor(c0 + i - 1));
        eq(pal.dotFor(c0 + 5) - p0, 16, `PAL alignment ${a}: 16 dots per 5 CPU cycles`);
        dots.push(steps.join(''));
    }
    eq(dots[0], '33334', 'PAL alignment 0: the 4-dot cycle is the fifth');
    eq(dots[1], '34333', 'PAL alignment 3: the 4-dot cycle comes earlier');
}

// OAM corruption (optional): rendering switched off while the sprite logic addresses secondary
// OAM row r, then on again: the first 8 bytes of OAM overwrite the 8 bytes of row r
function oamCorruptionOption() {
    const run = (on, dot) => {
        const nes = spriteCore();
        nes.ppu.oamCorruption = on;
        seek(nes, 60, dot);
        const c = nes.ppu.cycle - 1;                     // last dot clocked before the write
        nes.cpuWrite(0x2001, 0x00);
        const mid = Array.from(nes.ppu.oam);
        nes.cpu.cycles += 20; nes.cpuWrite(0x2001, 0x1E);
        return { oam: nes.ppu.oam, mid, c };
    };
    const ref = run(false, 30);
    const off = Array.from(ref.oam);
    eq(ref.mid.join(), off.join(), 'option off: OAM untouched');
    const a = run(true, 30);                             // secondary OAM clear: row = (dot - 1) >> 1
    const row = (a.c - 1) >> 1;
    eq(a.mid.join(), off.join(), 'OAM is still intact while rendering is off');
    let good = true, others = true;
    for (let i = 0; i < 256; i++) {
        if ((i >> 3) === row) { if (a.oam[i] !== off[i & 7]) good = false; }
        else if (a.oam[i] !== off[i]) others = false;
    }
    ok(row > 0 && good, `rendering off at dot ${a.c} and on again: OAM row ${row} holds the bytes of row 0`);
    ok(others, 'all other rows unchanged');
    const b = run(true, 290);                            // sprite fetches: slot * 4 + byte
    const rowB = (((b.c - 257) >> 3) << 2) | Math.min((b.c - 257) & 7, 3);
    let goodB = true;
    for (let i = 0; i < 8; i++) if (b.oam[rowB * 8 + i] !== off[i]) goodB = false;
    ok(rowB > 0 && goodB, `rendering off at dot ${b.c} (sprite fetches): OAM row ${rowB} corrupted`);
    const c = run(true, 150);                            // during evaluation: no corruption
    eq(Array.from(c.oam).join(), off.join(), 'rendering off during evaluation (dots 65-256): no corruption');
}

// OAM DMA: every put cycle is a $2004 write at its own cycle; on rendering
// lines (rendering enabled) it stores nothing and only bumps OAMADDR by 4.
function oamDmaRendering() {
    const pattern = i => (i * 7 + 0x35) & 0xFF;
    const dma = (sl, dot, mask) => {
        const nes = spriteCore();
        const b = bus(nes);
        for (let i = 0; i < 256; i++) nes.ram[0x300 + i] = pattern(i);
        if (mask !== undefined) b.w(0x2001, mask);
        ok(seek(nes, sl, dot), `reached line ${sl}`);
        const before = Array.from(nes.ppu.oam);
        b.w(0x2003, 0);
        nes.cpu.cycles++; nes.cpuWrite(0x4014, 0x03); nes.cpu.cycles++;
        const c0 = nes.cpu.cycles;
        nes.cpu.oamDma();
        return { nes, before, oam: Array.from(nes.ppu.oam), cycles: nes.cpu.cycles - c0 };
    };
    const stored = r => { let k = 0; while (k < 256 && r.oam[k] === pattern(k)) k++; return k; };
    // vblank: all 256 bytes, OAMADDR back at 0
    let r = dma(245, 0);
    eq(stored(r), 256, 'DMA in vblank: all 256 bytes stored');
    eq(r.nes.ppu.oamAddr, 0, 'DMA in vblank: OAMADDR wrapped to 0');
    ok(r.cycles === 513 || r.cycles === 514, `DMA takes 513/514 cycles (${r.cycles})`);
    // visible line, rendering on: nothing stored
    r = dma(50, 100);
    eq(r.oam.join(), r.before.join(), 'DMA on a visible line with rendering on: OAM unchanged');
    // visible line, rendering off: all stored
    r = dma(50, 100, 0x00);
    eq(stored(r), 256, 'DMA on a visible line with rendering off: all 256 bytes stored');
    // starts one line before the pre-render line: the writes before it land, the rest are dropped
    const pre = spriteCore().ppu.preLine;
    r = dma(pre - 1, 0);
    const k = stored(r);
    ok(k >= 50 && k <= 60, `DMA into the pre-render line: the first ${k} bytes stored (~341 dots / 6 per byte)`);
    let rest = true;
    for (let i = k; i < 256; i++) if (r.oam[i] !== r.before[i]) rest = false;
    ok(rest, 'the bytes written on the pre-render line and later are dropped');
    // the same DMA with rendering off spans the frame start and stores everything
    r = dma(pre - 1, 0, 0x00);
    eq(stored(r), 256, 'the same DMA with rendering off: all stored');
}

// $2007 during rendering: coarse X and Y increment at once (PPUCTRL bit 2 ignored)
function ppuDataRendering() {
    const incX = v => (v & 0x1F) === 31 ? (v & ~0x1F) ^ 0x400 : v + 1;
    const incY = v => {
        if ((v & 0x7000) !== 0x7000) return v + 0x1000;
        v &= ~0x7000;
        let y = (v >> 5) & 31;
        if (y === 29) { y = 0; v ^= 0x800; } else if (y === 31) y = 0; else y++;
        return (v & ~0x3E0) | (y << 5);
    };
    const access = (sl, dot, ctrl, mask, v, write) => {
        const nes = spriteCore();
        const b = bus(nes);
        b.w(0x2000, ctrl);
        if (mask !== undefined) b.w(0x2001, mask);
        ok(seek(nes, sl, dot), `reached line ${sl}`);
        nes.cpu.cycles++;
        if (write) nes.syncPPUWrite(); else nes.syncPPU();
        if (v !== undefined) nes.ppu.v = v;
        const v0 = nes.ppu.v;
        if (write) nes.cpuWrite(0x2007, 0x5A); else nes.cpuRead(0x2007);
        return { v0, v1: nes.ppu.v, nes };
    };
    for (const write of [false, true]) {
        const tag = write ? 'write' : 'read';
        let r = access(50, 100, 0x04, undefined, undefined, write);
        eq(r.v1, incY(incX(r.v0)), `$2007 ${tag} on a visible line: coarse X + Y increment (v ${r.v0.toString(16)})`);
        r = access(50, 130, 0x00, undefined, 0x7000 | (29 << 5) | 31, write);
        eq(r.v1, 0x0C00, `$2007 ${tag} while rendering: both wrap (nametable bits toggled)`);
        r = access(50, 130, 0x00, undefined, 0x7000 | (31 << 5) | 5, write);
        eq(r.v1, 6, `$2007 ${tag} while rendering: coarse Y 31 wraps without toggling`);
        r = access(r.nes.ppu.preLine, 300, 0x04, undefined, 0x1234, write);
        eq(r.v1, incY(incX(0x1234)), `$2007 ${tag} on the pre-render line: coarse X + Y increment`);
        r = access(250, 100, 0x04, undefined, 0x2100, write);
        eq(r.v1, 0x2120, `$2007 ${tag} in vblank: +32`);
        r = access(50, 100, 0x00, 0x00, 0x2100, write);
        eq(r.v1, 0x2101, `$2007 ${tag} on a visible line, rendering off: +1`);
    }
}

// ============================ run ===========================================
for (const f of [vrc6Nametables, vrc2Latch, mmc5BatteryAndPcm, vrc7Core, mapperIrqCycle, mapperCounterRead, spriteFetchDots, oamBusRead, oamAddrEvaluation, dotLoopEquivalence, cpuPpuAlignment, oamCorruptionOption, oamDmaRendering, ppuDataRendering]) {
    try { f(); } catch (e) { failures++; console.log(`FAIL ${f.name} threw: ${e.stack}`); }
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
