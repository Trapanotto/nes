'use strict';
// Full-core self-test for board details that need more than the mapper class:
//  - VRC6 nametables from CHR ROM / CIRAM pages through the PPU ($2007 and rendering)
//  - VRC2 1-bit latch at $6000 through the CPU bus (open bus bits)
//  - MMC5 battery RAM size (iNES 1.0 superset, NES 2.0 sizes) and PCM read mode
//  - VRC7 (OPLL) tables and envelope timing, checked against the rules and table
//    values of emu2413 (the reference this core follows)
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

// ============================ run ===========================================
for (const f of [vrc6Nametables, vrc2Latch, mmc5BatteryAndPcm, vrc7Core]) {
    try { f(); } catch (e) { failures++; console.log(`FAIL ${f.name} threw: ${e.stack}`); }
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
