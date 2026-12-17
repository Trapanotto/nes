'use strict';
// Synthetic, spec-driven self-test for the Namco 129/163 (mapper 19) and
// Konami VRC7 (mapper 85) implementations in js/mappers.js.  Run from the
// project root:   node tools/n163-vrc7-selftest.js
// Fake ROMs with random bytes; every expectation is written out from the NESdev
// wiki rules (INES Mapper 019, Namco 163 audio, VRC7, VRC7 audio, VRC IRQ),
// not taken from the implementation.  Exit code != 0 on failure.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { loadJsSource, newNES } = require('./lib-load');

const NAMES = ['Mapper19', 'Mapper85'];
function loadClasses(file) {
    const ctx = vm.createContext({ IRQ_MAPPER: 4, console });
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
    const out = {};
    for (const n of NAMES) out[n] = vm.runInContext(`typeof ${n} === 'undefined' ? null : ${n}`, ctx);
    return out;
}
const C = loadClasses(path.join(__dirname, '..', 'js', 'mappers.js'));

// ---- helpers ----
let rngState = 12345;
function rnd() {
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
function fakeNes() {
    return { cpu: { cycles: 0, irqLine: 0, setIRQ(mask, on) { if (on) this.irqLine |= mask; else this.irqLine &= ~mask; } } };
}
function make(name, prgKB, chrKB, submapper) {
    const nes = fakeNes();
    const m = new C[name](nes);
    m.submapper = submapper | 0;
    const prg = randBytes(prgKB * 1024, 1000 + prgKB);
    const chr = randBytes(chrKB * 1024, 2000 + chrKB);
    m.load(prg, chr, 0, false);
    return { m, prg, chr, nes };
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
        if (failures < 60) console.log(`FAIL ${msg}: got ${actual}, expected ${expected} (+-${relTol * 100}%)`);
    }
}
const irqOn = t => (t.nes.cpu.irqLine & 4) !== 0;
function cyclesToIrq(t, limit) {
    for (let i = 1; i <= limit; i++) { t.m.cpuClock(1); if (irqOn(t)) return i; }
    return -1;
}
function checkPrg(t, banks8, msg) {
    const n = t.prg.length >> 13;
    for (let s = 0; s < 4; s++) {
        for (const off of [0, 1, 0x155, 0x1FFF]) {
            eq(t.m.cpuRead(0x8000 + s * 0x2000 + off), t.prg[(banks8[s] % n) * 8192 + off], `${msg} prg slot ${s} off ${off}`);
        }
    }
}
// expected source of one 1 KB pattern slot: ['chr', bank] or ['ciram', page]
function checkChrSlots(t, ciram, slots, msg) {
    const nch = t.chr.length >> 10;
    for (let s = 0; s < 8; s++) {
        for (const off of [0, 0x123, 0x3FF]) {
            const [kind, b] = slots[s];
            const exp = kind === 'chr' ? t.chr[(b % nch) * 1024 + off] : ciram[b * 1024 + off];
            eq(t.m.ppuRead(s * 0x400 + off), exp, `${msg} chr slot ${s} (${kind} ${b}) off ${off}`);
        }
    }
}

// ============================ Namco 163 =====================================
function n163Banking() {
    const t = make('Mapper19', 256, 256);     // 32 PRG banks, 256 CHR banks
    const m = t.m, w = (a, v) => m.cpuWrite(a, v);
    checkPrg(t, [0, 0, 0, 31], 'N163 power-on');
    // $E000 / $E800 / $F000: 6-bit 8 KB banks at $8000 / $A000 / $C000, $E000 fixed last
    w(0xE000, 5); w(0xE800, 7); w(0xF000, 9);
    checkPrg(t, [5, 7, 9, 31], 'N163 prg');
    w(0xE7FF, 0x40 | 0x3F); w(0xEFFF, 0xC0 | 30); w(0xF7FF, 0xC0 | 2);   // upper bits are not bank bits; register mirrors
    checkPrg(t, [63, 30, 2, 31], 'N163 prg masked/mirrors');
    eq(m.audio.disabled, true, 'N163 $E000 bit 6 disables sound');
    w(0xE000, 1); eq(m.audio.disabled, false, 'N163 $E000 bit 6 clear enables sound');

    // CHR: 8 registers at $8000 + n*$800 (any address in the $800 range)
    const regs = [3, 17, 100, 255 - 40, 0xDF, 1, 2, 0x80];
    for (let i = 0; i < 8; i++) w(0x8000 + i * 0x800 + (i * 0x111 & 0x7FF), regs[i]);
    const ciram = m.ntMem.subarray(0, 4096);
    checkChrSlots(t, ciram, regs.map(v => ['chr', v]), 'N163 chr');
    // $E0-$FF with $E800 bits 6/7 clear -> CIRAM page (value & 1)
    w(0xE800, 0x00);
    for (let i = 0; i < 8; i++) w(0x8000 + i * 0x800, 0xE0 + i);
    checkChrSlots(t, ciram, [0, 1, 2, 3, 4, 5, 6, 7].map(i => ['ciram', i & 1]), 'N163 chr ciram');
    m.ppuWrite(0x0405, 0x5A); eq(ciram[0x400 + 5], 0x5A, 'N163 CIRAM pattern slot is writable');
    eq(m.ppuRead(0x0C05), 0x5A, 'N163 CIRAM page shared between slots');
    // bit 6 set: $0000-$0FFF use CHR banks $E0-$E3, bit 7 clear: $1000-$1FFF still CIRAM
    w(0xE800, 0x40);
    checkChrSlots(t, ciram, [['chr', 0xE0], ['chr', 0xE1], ['chr', 0xE2], ['chr', 0xE3], ['ciram', 0], ['ciram', 1], ['ciram', 0], ['ciram', 1]], 'N163 E800=40');
    w(0xE800, 0x80);
    checkChrSlots(t, ciram, [['ciram', 0], ['ciram', 1], ['ciram', 0], ['ciram', 1], ['chr', 0xE4], ['chr', 0xE5], ['chr', 0xE6], ['chr', 0xE7]], 'N163 E800=80');
    checkPrg(t, [1, 0, 2, 31], 'N163 $E800 also sets the $A000 bank');
    const before = m.ppuRead(0x1005);
    m.ppuWrite(0x1005, before ^ 0xFF); eq(m.ppuRead(0x1005), before, 'N163 CHR ROM slot not writable');

    // Nametables $C000/$C800/$D000/$D800: < $E0 = CHR bank (read-only), >= $E0 = CIRAM page (bit 0), regardless of $E800
    w(0xE800, 0xC0);
    w(0xC000, 0x10); w(0xC800 + 0x7FF, 0xE1); w(0xD000, 0xFE); w(0xD800, 0xDF);
    eq(m.mirroring, 5, 'N163 mirroring = mapper-defined');
    eq(m.ntMap[0], 4096 + 0x10 * 1024, 'N163 nt0 -> CHR bank $10');
    eq(m.ntMap[1], 0x400, 'N163 nt1 -> CIRAM page 1');
    eq(m.ntMap[2], 0, 'N163 nt2 ($FE) -> CIRAM page 0');
    eq(m.ntMap[3], 4096 + 0xDF * 1024, 'N163 nt3 -> CHR bank $DF');
    eq(m.ntReadOnly, 0b1001, 'N163 CHR-ROM nametables are read-only');
    for (const off of [0, 0x3C0, 0x3FF]) {
        eq(m.ntMem[m.ntMap[0] + off], t.chr[0x10 * 1024 + off], `N163 nt0 data off ${off}`);
        eq(m.ntMem[m.ntMap[3] + off], t.chr[0xDF * 1024 + off], `N163 nt3 data off ${off}`);
    }
    // small CHR ROM: bank numbers wrap
    const u = make('Mapper19', 128, 32);     // 32 CHR banks
    u.m.cpuWrite(0xC000, 33); eq(u.m.ntMap[0], 4096 + 1 * 1024, 'N163 nt bank wraps modulo CHR size');
    u.m.cpuWrite(0x8000, 34); eq(u.m.ppuRead(0x10), u.chr[2 * 1024 + 0x10], 'N163 chr bank wraps modulo CHR size');
}

function n163PrgRam() {
    const t = make('Mapper19', 128, 128), m = t.m;
    const tryWrite = (wpv) => {
        m.cpuWrite(0xF800, wpv);
        const res = [];
        for (let k = 0; k < 4; k++) {
            const a = 0x6000 + k * 0x800 + 0x123;
            const old = m.cpuRead(a);
            m.cpuWrite(a, old ^ 0xA5);
            res.push(m.cpuRead(a) !== old ? 1 : 0);
        }
        return res.join('');
    };
    eq(tryWrite(0x40), '1111', 'N163 $F800=$40: all writable');
    eq(tryWrite(0x41), '0111', 'N163 $F800=$41: $6000-$67FF protected');
    eq(tryWrite(0x4A), '1010', 'N163 $F800=$4A: $6800 and $7800 protected');
    eq(tryWrite(0x4F), '0000', 'N163 $F800=$4F: all protected');
    eq(tryWrite(0x00), '0000', 'N163 $F800=$00: read-only');
    eq(tryWrite(0x50), '0000', 'N163 $F800=$50: read-only');
    eq(tryWrite(0xC0), '0000', 'N163 $F800=$C0: read-only (high nibble must be %0100)');
    m.battery = true;
    ok(m.batteryExtra && m.batteryExtra.length === 128 && m.batteryExtra === m.audio.ram, 'N163 battery covers the 128-byte internal RAM');
    m.battery = false; eq(m.batteryExtra, null, 'N163 no battery -> no extra');
    eq(m.prgRam.length, 8192, 'N163 prgRam 8K');
}

function n163Irq() {
    const mk = () => make('Mapper19', 128, 128);
    const set = (t, v, en) => { t.m.cpuWrite(0x5000, v & 0xFF); t.m.cpuWrite(0x5800, ((v >> 8) & 0x7F) | (en ? 0x80 : 0)); };
    for (const v of [0x7FFE, 0x7FF0, 0x7F00, 0x7000, 0x0000 + 0x7FFF - 5000]) {
        const t = mk(); set(t, v, true);
        eq(cyclesToIrq(t, 40000), 0x7FFF - v, `N163 irq after $7FFF-${v.toString(16)} cycles`);
    }
    let t = mk(); set(t, 0x1234, true);
    t.m.cpuClock(0x100);
    eq(t.m.readLow(0x5000), 0x34, 'N163 counter low read');
    eq(t.m.readLow(0x5800), 0x13, 'N163 counter high read (bit 7 = 0)');
    eq(t.m.readLow(0x57FF), 0x34, 'N163 $5000 mirror');
    eq(t.m.readLow(0x4020), -1, 'N163 $4020 open bus');
    // stops at $7FFF and stays asserted until a write
    t = mk(); set(t, 0x7FFD, true); t.m.cpuClock(1); eq(irqOn(t), false, 'N163 not yet');
    t.m.cpuClock(1); eq(irqOn(t), true, 'N163 asserted at $7FFF');
    t.m.cpuClock(1000); eq(t.m.readLow(0x5000) | (t.m.readLow(0x5800) << 8), 0x7FFF, 'N163 counter stops at $7FFF');
    t.m.readLow(0x5000); eq(irqOn(t), true, 'N163 read does not acknowledge');
    t.m.cpuWrite(0x5000, 0x7F); eq(irqOn(t), false, 'N163 $5000 write acknowledges');
    // chunked clocking crosses exactly
    t = mk(); set(t, 0x7FFF - 20, true);
    t.m.cpuClock(7); t.m.cpuClock(7); t.m.cpuClock(5); eq(irqOn(t), false, 'N163 chunk 19');
    t.m.cpuClock(7); eq(irqOn(t), true, 'N163 chunk crosses 20');
    // disabled: no counting, no irq
    t = mk(); set(t, 0x7FF0, false); t.m.cpuClock(100); eq(irqOn(t), false, 'N163 disabled no irq');
    eq(t.m.readLow(0x5000), 0xF0, 'N163 disabled counter frozen');
    // $5800 write acknowledges; writing $7FFF with enable does not assert
    t = mk(); set(t, 0x7FFE, true); t.m.cpuClock(5); t.m.cpuWrite(0x5800, 0xFF); eq(irqOn(t), false, 'N163 $5800 write acknowledges');
    t.m.cpuClock(10); eq(irqOn(t), false, 'N163 counter written as $7FFF stays silent');
    // savestate keeps the count
    t = mk(); set(t, 0x7000, true); t.m.cpuClock(1234);
    const st = t.m.saveState();
    const u = mk(); ok(u.m.loadState(st), 'N163 state loads');
    eq(cyclesToIrq(u, 10000), 0x7FFF - 0x7000 - 1234, 'N163 irq timing survives savestate');
}

function n163RamPort() {
    const t = make('Mapper19', 128, 128), m = t.m;
    m.cpuWrite(0xF800, 0x80 | 0x10);
    for (let i = 0; i < 4; i++) m.cpuWrite(0x4800, 0xA0 + i);
    for (let i = 0; i < 4; i++) eq(m.audio.ram[0x10 + i], 0xA0 + i, `N163 auto-increment write ${i}`);
    m.cpuWrite(0xF800, 0x10);
    m.cpuWrite(0x4FFF, 0x55); m.cpuWrite(0x4800, 0x66);
    eq(m.audio.ram[0x10], 0x66, 'N163 no auto-increment: same address');
    eq(m.audio.ram[0x11], 0xA1, 'N163 no auto-increment: next untouched');
    m.cpuWrite(0xF800, 0x80 | 0x11);
    eq(m.readLow(0x4800), 0xA1, 'N163 read 1'); eq(m.readLow(0x4800), 0xA2, 'N163 read 2 (auto-increment)');
    m.cpuWrite(0xF800, 0x12);
    eq(m.readLow(0x4800), 0xA2, 'N163 read no inc'); eq(m.readLow(0x4800), 0xA2, 'N163 read no inc again');
    // no wrap: the address stops at $7F
    m.cpuWrite(0xF800, 0x80 | 0x7E);
    m.cpuWrite(0x4800, 1); m.cpuWrite(0x4800, 2); m.cpuWrite(0x4800, 3);
    eq(m.audio.ram[0x7E], 1, 'N163 $7E'); eq(m.audio.ram[0x7F], 3, 'N163 stops at $7F'); eq(m.audio.ram[0x00], 0, 'N163 no wrap to $00');
    // $F800 address port does not change the PRG-RAM protection semantics of the same write
    m.cpuWrite(0xF800, 0x40); m.cpuWrite(0x6000, 0x12); eq(m.cpuRead(0x6000), 0x12, 'N163 $F800=$40 address 0x40 + RAM writable');
}

// N163 sound helpers
const CPU_HZ = 1789773;
function n163Setup(m, chan, freq, lenSamples, waveAddr, volume, count) {
    const b = 0x40 + (chan - 1) * 8, r = m.audio.ram;
    const L = (256 - lenSamples) / 4;
    r[b] = freq & 0xFF; r[b + 2] = (freq >> 8) & 0xFF; r[b + 4] = (L << 2) | ((freq >> 16) & 3);
    r[b + 1] = 0; r[b + 3] = 0; r[b + 5] = 0;
    r[b + 6] = waveAddr;
    r[b + 7] = (volume & 15) | (chan === 8 ? ((count - 1) << 4) : 0);
}
function writeSquareWave(m, nibbleAddr, len) {   // first half 15, second half 0 (4-bit samples, low nibble first)
    for (let i = 0; i < len; i++) {
        const a = nibbleAddr + i, s = i < len / 2 ? 15 : 0, byte = a >> 1;
        if (a & 1) m.audio.ram[byte] = (m.audio.ram[byte] & 0x0F) | (s << 4);
        else m.audio.ram[byte] = (m.audio.ram[byte] & 0xF0) | s;
    }
}
// Average period (CPU cycles) of the level signal from its rising edges. `count`: number of enabled channels;
// the output is time-multiplexed (15 cycles per channel), so the level is averaged over one round of them.
function measurePeriod(m, cycles, step, count) {
    let prev = m.audioOutput(), first = -1, last = -1, n = 0, mid = null;
    let lo = Infinity, hi = -Infinity;
    const levels = [];
    m.cpuClock(1000);                         // settle (outputs held from before a register change)
    if (count) {
        step = 15 * count;
        for (let c = 0; c < cycles; c += step) {
            let sum = 0;
            for (let k = 0; k < count; k++) { m.cpuClock(15); sum += m.audioOutput(); }
            levels.push(sum / count);
        }
    } else for (let c = 0; c < cycles; c += step) { m.cpuClock(step); levels.push(m.audioOutput()); }
    for (const v of levels) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    mid = (lo + hi) / 2;
    prev = levels[0];
    for (let i = 1; i < levels.length; i++) {
        const v = levels[i];
        if (prev < mid && v >= mid) { if (first < 0) first = i; last = i; n++; }
        prev = v;
    }
    return n > 1 ? (last - first) * step / (n - 1) : -1;
}

function n163Sound() {
    // level unit from the wiki: loudest 1-channel N163 square (225 steps p-p) is X dB above the loudest APU square
    const apuSq = 95.88 / (8128 / 15 + 100);
    const unitFor = db => apuSq * Math.pow(10, db / 20) / 225;
    let t = make('Mapper19', 128, 128), m = t.m;
    m.cpuWrite(0xE000, 0);
    // 1 channel, 16-sample square at nibble address 0, volume 15
    writeSquareWave(m, 0, 16);
    for (const freq of [0x8000, 0x1234, 0x3FFFF >> 2]) {
        n163Setup(m, 8, freq, 16, 0, 15, 1);
        const exp = 15 * 65536 * 16 * 1 / freq;         // CPU cycles per period: f = CPU*F / (15*65536*L*C)
        near(measurePeriod(m, Math.round(exp * 40), 1), exp, 0.01, `N163 1-ch period freq ${freq.toString(16)}`);
        near(CPU_HZ / measurePeriod(m, Math.round(exp * 40), 1), CPU_HZ * freq / (15 * 65536 * 16 * 1), 0.01, `N163 1-ch f freq ${freq.toString(16)}`);
    }
    // 4 channels enabled (C = 3: channels 5-8), only channel 8 audible, 32-sample wave
    writeSquareWave(m, 0x40, 32);
    for (const ch of [5, 6, 7]) n163Setup(m, ch, 0x1000, 32, 0, 0, 4);
    n163Setup(m, 8, 0x6000, 32, 0x40, 15, 4);
    let exp = 15 * 65536 * 32 * 4 / 0x6000;
    near(measurePeriod(m, Math.round(exp * 30), 3, 4), exp, 0.01, 'N163 4-ch period');
    // channel 5 alone audible with 4 channels: same formula
    n163Setup(m, 8, 0, 32, 0x40, 0, 4); n163Setup(m, 5, 0x9000, 32, 0x40, 15, 4);
    exp = 15 * 65536 * 32 * 4 / 0x9000;
    near(measurePeriod(m, Math.round(exp * 30), 3, 4), exp, 0.01, 'N163 4-ch period (channel 5 at $60)');
    // 8 channels, 18-bit frequency (bits 16-17 used)
    for (let ch = 1; ch <= 7; ch++) n163Setup(m, ch, 0, 32, 0, 0, 8);
    n163Setup(m, 8, 0x2C000, 32, 0x40, 15, 8);
    exp = 15 * 65536 * 32 * 8 / 0x2C000;
    near(measurePeriod(m, Math.round(exp * 30), 1, 8), exp, 0.01, 'N163 8-ch period, 18-bit frequency');

    // output level: 1 channel, constant sample s, volume v -> (s - 8) * v / 1 channel
    t = make('Mapper19', 128, 128); m = t.m;
    m.audio.ram.fill(0x33, 0, 8);               // samples all 3
    n163Setup(m, 8, 0x100, 16, 0, 9, 1);
    m.cpuClock(30);
    near(m.audioOutput(), (3 - 8) * 9 * unitFor(12), 1e-9, 'N163 level (3-8)*9, default 12 dB');
    // 2 channels: one after the other, 15 cycles each, at full level; the average is sum / 2
    m.audio.ram.fill(0xFF, 8, 16);              // samples 15 at nibble 16..31
    n163Setup(m, 7, 0x100, 16, 16, 4, 2);
    n163Setup(m, 8, 0x100, 16, 0, 9, 2);
    m.cpuClock(60);
    const runs = [];
    for (let i = 0; i < 300; i++) {
        m.cpuClock(1);
        const v = Math.round(m.audioOutput() / unitFor(12)), l = runs[runs.length - 1];
        if (l && l.v === v) l.n++; else runs.push({ v, n: 1 });
    }
    ok(runs.slice(1, -1).every(r => r.n === 15), 'N163 2-ch: 15 CPU cycles per channel');
    eq(runs.slice(1, 5).map(r => r.v).sort((a, b) => a - b).join(), '-45,-45,28,28', 'N163 2-ch: channels alternate at full level');
    near(m.audioMean(), ((3 - 8) * 9 + (15 - 8) * 4) / 2 * unitFor(12), 1e-9, 'N163 2-ch average = sum / 2');
    // 8 channels: order 8, 7, ... 1 (volume n on channel n, all samples 15)
    {
        const u = make('Mapper19', 128, 128).m;
        u.audio.ram.fill(0xFF, 0, 16);
        for (let ch = 1; ch <= 8; ch++) n163Setup(u, ch, 0, 16, 0, ch, 8);
        const seq = [];
        for (let i = 0; i < 16; i++) { u.cpuClock(15); seq.push(Math.round(u.audioOutput() / unitFor(12) / 7)); }
        eq(seq.join(), '8,7,6,5,4,3,2,1,8,7,6,5,4,3,2,1', 'N163 8-ch: output order 8 .. 1');
        // a state taken inside a slot continues with the same channel
        u.cpuClock(22);
        const w = make('Mapper19', 128, 128).m;
        w.loadState(JSON.parse(JSON.stringify(u.saveState())));
        eq(w.audioOutput(), u.audioOutput(), 'N163 state restores the channel on the DAC');
        const old = JSON.parse(JSON.stringify(u.saveState())); delete old.regs.audio.slot;
        ok(w.loadState(old), 'N163 state from before the multiplexed output loads');
    }
    // sound disable bit: silent and frozen
    const phaseBefore = m.audio.ram[0x79] | (m.audio.ram[0x7B] << 8);
    m.cpuWrite(0xE000, 0x40);
    eq(m.audioOutput(), 0, 'N163 disabled -> 0');
    m.cpuClock(300);
    eq(m.audioOutput(), 0, 'N163 disabled stays 0');
    eq(m.audio.ram[0x79] | (m.audio.ram[0x7B] << 8), phaseBefore, 'N163 disabled: phase frozen');
    m.cpuWrite(0xE000, 0x00); m.cpuClock(60);
    ok(m.audioOutput() !== 0, 'N163 re-enabled');
    // phase advance per update = freq: after k updates of a 1-channel setup phase = k*freq mod (len<<16)
    t = make('Mapper19', 128, 128); m = t.m;
    n163Setup(m, 8, 0x12345, 64, 0, 15, 1);
    m.cpuClock(15 * 10);
    const ph = m.audio.ram[0x79] | (m.audio.ram[0x7B] << 8) | (m.audio.ram[0x7D] << 16);
    eq(ph, (10 * 0x12345) % (64 << 16), 'N163 24-bit phase after 10 updates (15 cycles each)');
    // submappers: 2 = no expansion sound, 4/5 louder
    for (const [sub, db] of [[2, null], [3, 12], [4, 16.5], [5, 18.75]]) {
        const u = make('Mapper19', 128, 128, sub);
        u.m.audio.ram.fill(0x00, 0, 8);
        n163Setup(u.m, 8, 0x100, 16, 0, 15, 1);
        u.m.cpuClock(30);
        near(u.m.audioOutput() + 1, (db === null ? 0 : -8 * 15 * unitFor(db)) + 1, 1e-9, `N163 submapper ${sub} level`);
    }
}

function n163SaveState() {
    const t = make('Mapper19', 256, 256), m = t.m;
    m.cpuWrite(0xE000, 3); m.cpuWrite(0xE800, 0x40 | 4); m.cpuWrite(0xF000, 5);
    for (let i = 0; i < 8; i++) m.cpuWrite(0x8000 + i * 0x800, 0xE0 + i * 3);
    m.cpuWrite(0xC000, 7); m.cpuWrite(0xC800, 0xE1); m.cpuWrite(0xD000, 0xE0); m.cpuWrite(0xD800, 9);
    m.cpuWrite(0xF800, 0x40); m.cpuWrite(0x6100, 0x77);
    writeSquareWave(m, 0, 32);
    for (let i = 0; i < 32; i++) m.audio.ram[16 + i] = (i * 37) & 0xFF;
    n163Setup(m, 7, 0x5432, 32, 32, 11, 2);
    n163Setup(m, 8, 0x1234, 32, 0, 15, 2);
    m.cpuWrite(0x5000, 0x00); m.cpuWrite(0x5800, 0x80 | 0x70);
    m.cpuClock(1001);
    m.cpuWrite(0xF800, 0x80 | 0x05);
    const st = JSON.parse(JSON.stringify(m.saveState()));
    const u = make('Mapper19', 256, 256);
    ok(u.m.loadState(st), 'N163 savestate loads');
    checkPrg(u, [3, 4, 5, 31], 'N163 state prg');
    for (let s = 0; s < 8; s++) eq(u.m.chrMap[s], m.chrMap[s], `N163 state chr slot ${s}`);
    for (let s = 0; s < 4; s++) eq(u.m.ntMap[s], m.ntMap[s], `N163 state nt ${s}`);
    eq(u.m.ntReadOnly, m.ntReadOnly, 'N163 state nt read-only mask');
    eq(u.m.cpuRead(0x6100), 0x77, 'N163 state prg ram');
    eq(u.m.mirroring, 5, 'N163 state mirroring');
    eq(u.m.audio.addr, 5, 'N163 state ram address'); eq(u.m.audio.autoInc, true, 'N163 state auto-increment');
    // both continue identically, sample by sample
    let same = true;
    for (let i = 0; i < 3000; i++) {
        m.cpuClock(3); u.m.cpuClock(3);
        if (m.audioOutput() !== u.m.audioOutput() || irqOn(t) !== irqOn(u)) { same = false; break; }
    }
    ok(same, 'N163 audio + irq continue identically after a savestate round trip');
    // foreign state rejected
    const x = make('Mapper19', 256, 256);
    const foreign = JSON.parse(JSON.stringify(st)); foreign.mapper = 4;
    eq(x.m.loadState(foreign), false, 'N163 rejects foreign state');
    // CHR-RAM board: CHR RAM saved, nametables/pattern slots writable
    const r = make('Mapper19', 128, 0), rm = r.m;
    rm.cpuWrite(0x8000, 3); rm.ppuWrite(0x0010, 0x99); eq(rm.ppuRead(0x0010), 0x99, 'N163 CHR RAM writable');
    rm.cpuWrite(0xC000, 3); eq(rm.ntReadOnly & 1, 0, 'N163 CHR-RAM nametable writable');
    eq(rm.ntMem[rm.ntMap[0] + 0x10], 0x99, 'N163 CHR-RAM nametable shares CHR RAM');
    const rs = JSON.parse(JSON.stringify(rm.saveState()));
    const r2 = make('Mapper19', 128, 0); ok(r2.m.loadState(rs), 'N163 CHR-RAM state loads');
    eq(r2.m.ppuRead(0x0010), 0x99, 'N163 CHR RAM restored');
}

// Full-core check: mapper nametables seen by the PPU ($2007 and rendering).
function buildRom(mapper, prgKB, chrKB, submapper, fillChr, fillPrg) {
    const h = new Uint8Array(16);
    h.set([0x4E, 0x45, 0x53, 0x1A, prgKB / 16, chrKB / 8, (mapper & 15) << 4, (mapper & 0xF0) | 0x08]);
    h[8] = (submapper | 0) << 4;
    const prg = new Uint8Array(prgKB * 1024), chr = new Uint8Array(chrKB * 1024);
    fillPrg(prg); fillChr(chr);
    const rom = new Uint8Array(16 + prg.length + chr.length);
    rom.set(h); rom.set(prg, 16); rom.set(chr, 16 + prg.length);
    return rom;
}
function n163Ppu() {
    const code = loadJsSource();
    const nes = newNES(code);
    const ntOf = i => (i * 7 + (i >> 5)) & 3;
    const rom = buildRom(19, 128, 256, 0, chr => {
        // banks 0-3 = pattern table $0000-$0FFF: tile t is a solid block of colour (t & 3)
        for (let tile = 0; tile < 256; tile++) {
            for (let y = 0; y < 8; y++) {
                chr[tile * 16 + y] = (tile & 1) ? 0xFF : 0;
                chr[tile * 16 + 8 + y] = (tile & 2) ? 0xFF : 0;
            }
        }
        // bank 8 = a nametable: tile bytes ntOf(i), attributes 0
        for (let i = 0; i < 0x3C0; i++) chr[8 * 1024 + i] = ntOf(i);
        for (let i = 0; i < 1024; i++) chr[9 * 1024 + i] = 0xEE;
    }, prg => {
        const last = prg.length - 8192;
        prg[last] = 0x4C; prg[last + 1] = 0x00; prg[last + 2] = 0xE0;      // $E000: JMP $E000
        prg[prg.length - 4] = 0x00; prg[prg.length - 3] = 0xE0;            // reset vector
    });
    const info = nes.loadROM(rom.buffer, { name: 'n163test.nes' });
    eq(info.mapper, 19, 'N163 rom mapper 19');
    ok(nes.ppu.ntMem === nes.mapper.ntMem && nes.ppu.vram.buffer === nes.mapper.ntMem.buffer, 'PPU adopted the mapper nametable memory');
    // every access 4 CPU cycles apart (back-to-back $2007 reads would be merged)
    const w = (a, v) => { nes.cpu.cycles += 4; nes.cpuWrite(a, v); };
    const r = a => { nes.cpu.cycles += 4; return nes.cpuRead(a); };
    for (let i = 0; i < 4; i++) w(0x8000 + i * 0x800, i);             // $0000-$0FFF = CHR banks 0-3
    w(0xC000, 8); w(0xC800, 0xE0); w(0xD000, 0xE1); w(0xD800, 9);
    const rd = a => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); r(0x2007); return r(0x2007); };
    const wr = (a, v) => { w(0x2006, a >> 8); w(0x2006, a & 0xFF); w(0x2007, v); };
    eq(rd(0x2005), ntOf(5), '$2007 reads CHR-ROM nametable');
    eq(rd(0x2C10), 0xEE, '$2007 reads CHR bank 9 at $2C00');
    wr(0x2005, 0x77); eq(rd(0x2005), ntOf(5), 'CHR-ROM nametable ignores $2007 writes');
    wr(0x2410, 0x42); eq(rd(0x2410), 0x42, 'CIRAM page 0 writable via $2400');
    eq(nes.ppu.vram[0x10], 0x42, 'CIRAM page 0 = vram[0..$3FF]');
    wr(0x2810, 0x43); eq(nes.ppu.vram[0x410], 0x43, 'CIRAM page 1 via $2800');
    w(0xC800, 0xE1); eq(rd(0x2410), 0x43, 'nametable register switch takes effect');
    // savestate (full core) keeps CIRAM and the mapping
    const st = nes.saveState();
    const nes2 = newNES(code); nes2.loadROM(rom.buffer, { name: 'n163test.nes' }); nes2.loadState(JSON.parse(JSON.stringify(st)));
    const w2 = (a, v) => { nes2.cpu.cycles += 4; nes2.cpuWrite(a, v); };
    const r2 = a => { nes2.cpu.cycles += 4; return nes2.cpuRead(a); };
    const rd2 = a => { w2(0x2006, a >> 8); w2(0x2006, a & 0xFF); r2(0x2007); return r2(0x2007); };
    eq(rd2(0x2410), 0x43, 'full-core savestate: CIRAM + nametable mapping');
    eq(rd2(0x2005), ntOf(5), 'full-core savestate: CHR nametable');
    // rendering: background from the CHR-ROM nametable
    wr(0x3F00, 0x0F); w(0x2007, 0x16); w(0x2007, 0x2A); w(0x2007, 0x12);
    w(0x2000, 0x00); w(0x2005, 0); w(0x2005, 0); w(0x2001, 0x0A);
    nes.stepFrame(); nes.stepFrame();
    const fb = nes.ppu.frameBuffer, pc = nes.ppu.paletteColors;
    let bad = 0;
    for (let y = 8; y < 232; y += 7) {
        for (let x = 0; x < 256; x += 5) {
            const exp = pc[ntOf((y >> 3) * 32 + (x >> 3))];
            if (fb[y * 256 + x] !== exp) bad++;
        }
    }
    eq(bad, 0, 'rendered background comes from the CHR-ROM nametable');
    // a plain mapper afterwards gets plain CIRAM again
    const nrom = buildRom(0, 32, 8, 0, () => {}, prg => { prg[prg.length - 4] = 0; prg[prg.length - 3] = 0x80; prg[0] = 0x4C; prg[1] = 0; prg[2] = 0x80; });
    nes.loadROM(nrom.buffer, { name: 'nrom.nes' });
    ok(nes.ppu.ntMem === nes.ppu.vram && nes.ppu.vram.length === 4096, 'other mappers: ntMem is plain vram');
    eq(nes.mapperReadLow, false, 'other mappers: no $4020-$5FFF read hook');
    eq(nes.apu.expAudio, null, 'NROM: no expansion audio');
}

// ============================ VRC7 ==========================================
// second register of a pair: A4 ($x010) on VRC7a / submapper 2, A3 ($x008) on
// VRC7b / submapper 1; submapper 0 must accept both.
const VRC7_VARIANTS = [[0, 0x10], [0, 0x08], [1, 0x08], [2, 0x10]];
function vrc7Banking() {
    for (const [sub, B] of VRC7_VARIANTS) {
        const tag = `VRC7 sub${sub} +$${B.toString(16)}`;
        const t = make('Mapper85', 512, 256, sub), m = t.m, w = (a, v) => m.cpuWrite(a, v);
        checkPrg(t, [0, 0, 0, 63], `${tag} power-on`);
        w(0x8000, 5); w(0x8000 + B, 7); w(0x9000, 9);
        checkPrg(t, [5, 7, 9, 63], `${tag} prg`);
        w(0x8000, 0xFF); w(0x8000 + B, 0x40 | 3); w(0x9000, 0xC0 | 62);
        checkPrg(t, [63, 3, 62, 63], `${tag} prg 6-bit`);
        const chr = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0xFF];
        const addrs = [0xA000, 0xA000 + B, 0xB000, 0xB000 + B, 0xC000, 0xC000 + B, 0xD000, 0xD000 + B];
        for (let i = 0; i < 8; i++) w(addrs[i], chr[i]);
        for (let s = 0; s < 8; s++) for (const off of [0, 0x3FF]) {
            eq(m.ppuRead(s * 0x400 + off), t.chr[chr[s] * 1024 + off], `${tag} chr slot ${s}`);
        }
        // the other address line is not decoded on a fixed variant
        if (sub !== 0) {
            const other = B === 0x10 ? 0x08 : 0x10;
            w(0x8000 + other, 12); checkPrg(t, [12, 3, 62, 63], `${tag} $80${other.toString(16)} = PRG0 (line not decoded)`);
        }
        // $E000: mirroring, PRG-RAM enable
        for (const [v, mir] of [[0, 1], [1, 0], [2, 2], [3, 3]]) { w(0xE000, v); eq(m.mirroring, mir, `${tag} mirroring ${v}`); }
        w(0xE000, 0); w(0x6123, 0x5A); eq(m.cpuRead(0x6123), 0, `${tag} PRG RAM disabled at power-on/bit7=0`);
        w(0xE000, 0x80); w(0x6123, 0x5A); eq(m.cpuRead(0x6123), 0x5A, `${tag} PRG RAM enabled`);
        w(0xE000, 0x00); eq(m.cpuRead(0x6123), 0, `${tag} PRG RAM disabled again`);
        w(0xE000, 0x80); eq(m.cpuRead(0x6123), 0x5A, `${tag} PRG RAM kept`);
        // audio ports do not touch banking
        w(0x9010, 0x30); w(0x9030, 0x10);
        checkPrg(t, [12 * (sub !== 0) + 63 * (sub === 0), 3, 62, 63], `${tag} prg unchanged by audio writes`);
    }
}

function vrc7Irq() {
    for (const [sub, B] of VRC7_VARIANTS) {
        const tag = `VRC7 sub${sub} +$${B.toString(16)}`;
        const mk = () => make('Mapper85', 128, 128, sub);
        const latch = (t, v) => t.m.cpuWrite(0xE000 + B, v);
        const ctrl = (t, v) => t.m.cpuWrite(0xF000, v);
        const ack = t => t.m.cpuWrite(0xF000 + B, 0);
        for (const L of [0, 0x80, 0xF0, 0xFF]) {
            let t = mk(); latch(t, L); ctrl(t, 0x06);
            eq(cyclesToIrq(t, 400), 256 - L, `${tag} cycle mode latch ${L}`);
            t = mk(); latch(t, L); ctrl(t, 0x02);
            eq(cyclesToIrq(t, 40000), Math.ceil(341 * (256 - L) / 3), `${tag} scanline mode latch ${L}`);
        }
        let t = mk(); latch(t, 0xF0); ctrl(t, 0x07);
        eq(cyclesToIrq(t, 100), 16, `${tag} first irq`);
        ack(t); eq(irqOn(t), false, `${tag} ack clears`);
        eq(cyclesToIrq(t, 100), 16, `${tag} A=1 keeps counting from the reload`);
        t = mk(); latch(t, 0xF0); ctrl(t, 0x06); cyclesToIrq(t, 100); ack(t);
        eq(cyclesToIrq(t, 1000), -1, `${tag} A=0: disabled after ack`);
        t = mk(); latch(t, 0xF0); ctrl(t, 0x04); eq(cyclesToIrq(t, 1000), -1, `${tag} E=0 no irq`);
        t = mk(); latch(t, 0x20); ctrl(t, 0x02); t.m.cpuClock(5000);
        const st = JSON.parse(JSON.stringify(t.m.saveState()));
        const c1 = cyclesToIrq(t, 40000);
        const u = mk(); ok(u.m.loadState(st), `${tag} irq state loads`);
        eq(cyclesToIrq(u, 40000), c1, `${tag} irq timing survives savestate`);
    }
}

function vrc7SaveState() {
    const t = make('Mapper85', 512, 256, 0), m = t.m, w = (a, v) => m.cpuWrite(a, v);
    w(0x8000, 1); w(0x8010, 2); w(0x9000, 3);
    for (let i = 0; i < 8; i++) w([0xA000, 0xA010, 0xB000, 0xB010, 0xC000, 0xC010, 0xD000, 0xD010][i], 10 + i);
    w(0xE000, 0x83); w(0x6000, 0x99);
    const st = JSON.parse(JSON.stringify(m.saveState()));
    const u = make('Mapper85', 512, 256, 0);
    ok(u.m.loadState(st), 'VRC7 state loads');
    checkPrg(u, [1, 2, 3, 63], 'VRC7 state prg');
    for (let s = 0; s < 8; s++) eq(u.m.ppuRead(s * 0x400 + 7), t.chr[(10 + s) * 1024 + 7], `VRC7 state chr ${s}`);
    eq(u.m.mirroring, 3, 'VRC7 state mirroring'); eq(u.m.cpuRead(0x6000), 0x99, 'VRC7 state prg ram');
    const f = JSON.parse(JSON.stringify(st)); f.mapper = 24;
    eq(make('Mapper85', 512, 256, 0).m.loadState(f), false, 'VRC7 rejects foreign state');
    // header mirroring stays until the first $E000 write, also across a savestate
    const h = new C.Mapper85(fakeNes()); h.load(randBytes(65536, 5), randBytes(65536, 6), 0, false);
    const h2 = new C.Mapper85(fakeNes()); h2.load(randBytes(65536, 5), randBytes(65536, 6), 0, false);
    h2.loadState(JSON.parse(JSON.stringify(h.saveState()))); eq(h2.mirroring, 0, 'VRC7 header mirroring survives state');
}

// ---- VRC7 audio ----
const OPLL_HZ = 49716;                          // 3579545 / 72; one sample per 36 CPU cycles
function opll(m, reg, val) { m.cpuWrite(0x9010, reg); m.cpuWrite(0x9030, val); }
// custom patch: modulator silent (TL 63, AR 0 -> never leaves full attenuation), carrier sine with multiplier `mul`
function pureCustom(m, mul, opts) {
    opts = opts || {};
    opll(m, 0x00, 0x20);                       // mod: sustained, mul 1/2
    opll(m, 0x01, 0x20 | (mul & 15));          // car: sustained EG, multiplier
    opll(m, 0x02, 0x3F);                       // mod TL 63
    opll(m, 0x03, opts.halfSine ? 0x10 : 0x00);
    opll(m, 0x04, 0x00);                       // mod AR 0
    opll(m, 0x05, 0xF0);                       // car AR 15, DR 0
    opll(m, 0x06, 0x00);
    opll(m, 0x07, (opts.sl || 0) << 4 | (opts.rr === undefined ? 15 : opts.rr));
}
function keyOn(m, ch, fnum, block, inst, vol, sus) {
    opll(m, 0x10 + ch, fnum & 0xFF);
    opll(m, 0x30 + ch, (inst << 4) | vol);
    opll(m, 0x20 + ch, (sus ? 0x20 : 0) | 0x10 | (block << 1) | (fnum >> 8));
}
// one value per OPLL sample (36 CPU cycles): the average of the 18 DAC slots (2 cycles each)
function render(m, samples) {
    const out = new Float64Array(samples);
    for (let i = 0; i < samples; i++) {
        let sum = 0;
        for (let k = 0; k < 18; k++) { m.cpuClock(2); sum += m.audioOutput(); }
        out[i] = sum / 18;
    }
    return out;
}
// fundamental frequency (Hz) from interpolated rising zero crossings of the DC-free signal
function fundamental(x) {
    let mean = 0; for (const v of x) mean += v; mean /= x.length;
    let first = -1, last = -1, n = 0;
    for (let i = 1; i < x.length; i++) {
        const a = x[i - 1] - mean, b = x[i] - mean;
        if (a < 0 && b >= 0) {
            const t = i - 1 + a / (a - b);
            if (first < 0) first = t; last = t; n++;
        }
    }
    return n > 1 ? OPLL_HZ * (n - 1) / (last - first) : -1;
}
const peak = x => { let p = 0; for (const v of x) p = Math.max(p, Math.abs(v)); return p; };

function vrc7Pitch() {
    const t = make('Mapper85', 128, 128, 2), m = t.m;
    pureCustom(m, 1);
    for (const [fnum, block] of [[0x16B, 4], [0x100, 3], [0x1FF, 5], [0x0AC, 2], [0x123, 6], [0x181, 1]]) {
        keyOn(m, 0, fnum, block, 0, 0);
        const exp = OPLL_HZ * fnum / Math.pow(2, 19 - block);
        const x = render(m, Math.max(20000, Math.round(OPLL_HZ / exp * 60)));
        near(fundamental(x.subarray(500)), exp, 0.01, `VRC7 pitch F=${fnum} oct=${block}`);
        opll(m, 0x20, 0);
    }
    // multiplier table: 1/2, 1, 2, ... 10, 10, 12, 12, 15, 15
    const MUL = [0.5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10, 12, 12, 15, 15];
    for (const mul of [0, 2, 7, 10, 11, 12, 15]) {
        pureCustom(m, mul);
        keyOn(m, 1, 0x100, 2, 0, 0);
        const exp = OPLL_HZ * 0x100 * MUL[mul] / Math.pow(2, 17);
        near(fundamental(render(m, 30000).subarray(500)), exp, 0.01, `VRC7 multiplier ${mul}`);
        opll(m, 0x21, 0);
        render(m, 200);
    }
    // a built-in patch (Flute: carrier multiplier 1) still plays at the F-number pitch
    keyOn(m, 2, 0x16B, 4, 4, 0);
    near(fundamental(render(m, 40000).subarray(4000)), OPLL_HZ * 0x16B / Math.pow(2, 15), 0.01, 'VRC7 Flute pitch');
    opll(m, 0x22, 0);
    // all six channels respond, two channels sum
    for (let ch = 0; ch < 6; ch++) {
        const u = make('Mapper85', 128, 128, 0);
        pureCustom(u.m, 1);
        keyOn(u.m, ch, 0x100, 4, 0, 0);
        near(fundamental(render(u.m, 20000).subarray(500)), OPLL_HZ * 0x100 / Math.pow(2, 15), 0.01, `VRC7 channel ${ch}`);
    }
    // time-multiplexed DAC: 18 slots of 2 CPU cycles per sample, channels 1-3 in slots 6-8, 4-6 in 12-14, else 0
    for (let ch = 0; ch < 6; ch++) {
        const u = make('Mapper85', 128, 128, 0); pureCustom(u.m, 1); keyOn(u.m, ch, 0x1FF, 7, 0, 0);
        const used = new Set();
        let fresh = 0, prev = 0;
        for (let i = 1; i <= 36 * 500; i++) {       // the sample of cycles 36k .. 36k+35 is computed at 36k
            u.m.cpuClock(1);
            const v = u.m.audioOutput();
            if (v !== 0) { used.add(i % 36); if (v !== prev) fresh++; prev = v; }
        }
        const slot = ch < 3 ? 6 + ch : 9 + ch;
        eq([...used].sort((a, b) => a - b).join(), [2 * slot, 2 * slot + 1].join(), `VRC7 channel ${ch + 1} only in slot ${slot}`);
        ok(fresh <= 500 && fresh >= 400, `VRC7 channel ${ch + 1}: one value per 36 CPU cycles (${fresh} in 500 samples)`);
    }
}

function vrc7Envelope() {
    let t = make('Mapper85', 128, 128, 0), m = t.m;
    pureCustom(m, 1, { rr: 4 });
    keyOn(m, 0, 0x100, 4, 0, 0);
    render(m, 2000);
    const held = [peak(render(m, 2000)), peak(render(m, 2000))];
    ok(held[0] > 0, 'VRC7 note sounds');
    near(held[1], held[0], 0.02, 'VRC7 sustained envelope holds while keyed');
    // volume: 4 steps of 3 dB = 12 dB -> amplitude ratio 10^(-12/20)
    keyOn(m, 0, 0x100, 4, 0, 4);
    render(m, 2000);
    near(peak(render(m, 2000)) / held[0], Math.pow(10, -12 / 20), 0.03, 'VRC7 volume 4 = -12 dB');
    // key off: carrier releases at RR 4 -> decays monotonically to silence
    keyOn(m, 0, 0x100, 4, 0, 0); render(m, 2000);
    opll(m, 0x20, (4 << 1) | 1);               // key bit cleared, same octave / F-number
    const win = [];
    for (let k = 0; k < 12; k++) win.push(peak(render(m, 4000)));
    let mono = true;
    for (let k = 1; k < win.length; k++) if (!(win[k] < win[k - 1] || win[k] === 0)) mono = false;
    ok(mono, `VRC7 key-off decays monotonically (${win.map(v => v.toFixed(4)).join(' ')})`);
    ok(win[1] < held[0] * 0.9, 'VRC7 decay started');
    let silentAt = -1;
    for (let k = 0; k < 400 && silentAt < 0; k++) if (peak(render(m, 4000)) === 0) silentAt = k;
    ok(silentAt >= 0, 'VRC7 released note reaches silence');
    // faster release rate = faster decay; channel sustain bit forces release rate 5 (slower than RR 15)
    const decayAfter = (rr, sus) => {
        const u = make('Mapper85', 128, 128, 0);
        pureCustom(u.m, 1, { rr });
        keyOn(u.m, 0, 0x100, 4, 0, 0, sus); render(u.m, 2000);
        const before = peak(render(u.m, 1000));
        opll(u.m, 0x20, (sus ? 0x20 : 0) | (4 << 1) | 1);
        render(u.m, 300);
        return peak(render(u.m, 300)) / before;
    };
    ok(decayAfter(15, false) < decayAfter(8, false), 'VRC7 RR 15 decays faster than RR 8');
    ok(decayAfter(8, false) < decayAfter(4, false), 'VRC7 RR 8 decays faster than RR 4');
    ok(decayAfter(15, true) > decayAfter(15, false), 'VRC7 channel sustain (rate 5) decays slower than RR 15');
    near(decayAfter(15, true), decayAfter(5, false), 0.05, 'VRC7 channel sustain = release rate 5');
    // non-sustained (percussive) patch keeps decaying while the key is held
    t = make('Mapper85', 128, 128, 0); m = t.m;
    pureCustom(m, 1, { rr: 6 }); opll(m, 0x01, 0x01);   // carrier EG type percussive
    keyOn(m, 0, 0x100, 4, 0, 0); render(m, 500);
    const p1 = peak(render(m, 2000)); render(m, 6000); const p2 = peak(render(m, 2000));
    ok(p2 < p1 * 0.8, 'VRC7 percussive envelope decays while keyed');
    // decay to sustain level: SL 4 = 12 dB below the attack peak (DR 15 reaches it quickly)
    t = make('Mapper85', 128, 128, 0); m = t.m;
    pureCustom(m, 1, { sl: 4 }); opll(m, 0x05, 0xFF);
    keyOn(m, 0, 0x100, 4, 0, 0); render(m, 3000);
    near(peak(render(m, 2000)) / held[0], Math.pow(10, -12 / 20), 0.03, 'VRC7 sustain level 4 = -12 dB');
    // half-sine carrier: one half of the wave is silent (the chip outputs the inverted carrier,
    // so the remaining half is the negative one)
    t = make('Mapper85', 128, 128, 0); m = t.m;
    pureCustom(m, 1, { halfSine: true }); keyOn(m, 0, 0x100, 4, 0, 0);
    const hs = render(m, 4000).subarray(100);
    ok(Math.max(...hs) <= 0 && Math.min(...hs) < 0, 'VRC7 half-sine carrier');
    ok(hs.filter(v => v === 0).length > hs.length * 0.4, 'VRC7 half-sine: silent half');
}

function vrc7Silence() {
    const t = make('Mapper85', 128, 128, 0), m = t.m;
    pureCustom(m, 1); keyOn(m, 0, 0x100, 4, 0, 0);
    render(m, 1000); ok(peak(render(m, 500)) > 0, 'VRC7 playing');
    m.cpuWrite(0xE000, 0x40);
    eq(m.audioOutput(), 0, 'VRC7 $E000 bit 6 silences at once');
    eq(peak(render(m, 1000)), 0, 'VRC7 stays silent');
    keyOn(m, 0, 0x100, 4, 0, 0);
    m.cpuWrite(0xE000, 0x00);
    eq(peak(render(m, 1000)), 0, 'VRC7 writes while silenced are ignored, registers were cleared');
    pureCustom(m, 1); keyOn(m, 0, 0x100, 4, 0, 0);
    ok(peak(render(m, 1000)) > 0, 'VRC7 plays again after the reset bit is cleared');
    // bit 6 does not affect banking/mirroring/PRG RAM
    m.cpuWrite(0xE000, 0xC1); eq(m.mirroring, 0, 'VRC7 $E000 bit 6 with mirroring'); m.cpuWrite(0x6000, 0x31); eq(m.cpuRead(0x6000), 0x31, 'VRC7 $E000 bit 6 with PRG RAM');
}

function vrc7AudioState() {
    const t = make('Mapper85', 128, 128, 0), m = t.m;
    pureCustom(m, 3, { rr: 5 }); opll(m, 0x00, 0xE1); opll(m, 0x02, 0x10); opll(m, 0x03, 0x05); opll(m, 0x04, 0xF2);
    keyOn(m, 0, 0x16B, 4, 0, 2);
    keyOn(m, 1, 0x101, 3, 4, 0);                 // Flute (vibrato on carrier)
    keyOn(m, 2, 0x0F0, 5, 12, 1, true);
    render(m, 3333);
    opll(m, 0x21, 0x06);                          // channel 1 released mid-state
    m.cpuClock(17);                               // between two samples
    const st = JSON.parse(JSON.stringify(m.saveState()));
    const u = make('Mapper85', 128, 128, 0);
    ok(u.m.loadState(st), 'VRC7 audio state loads');
    eq(u.m.audioOutput(), m.audioOutput(), 'VRC7 output level restored');
    const a = render(m, 20000), b = render(u.m, 20000);
    let same = true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
    ok(same, 'VRC7 audio continues sample-identically after a savestate round trip');
    ok(peak(a) > 0, 'VRC7 state test is audible');
    // states without audio (from before VRC7 audio) still load: silent audio
    const old = JSON.parse(JSON.stringify(st)); delete old.regs.audio;
    const v = make('Mapper85', 128, 128, 0); ok(v.m.loadState(old), 'VRC7 state without audio loads');
    eq(peak(render(v.m, 1000)), 0, 'VRC7 state without audio is silent');
}

// Full core: header submapper reaches the mapper, audio is clocked by NES.stepFrame and mixed by the APU.
function vrc7FullCore() {
    const code = loadJsSource();
    const loop = prg => {
        const last = prg.length - 8192;
        prg[last] = 0x4C; prg[last + 1] = 0x00; prg[last + 2] = 0xE0;
        prg[prg.length - 4] = 0x00; prg[prg.length - 3] = 0xE0;
    };
    for (const sub of [0, 1, 2]) {
        const nes = newNES(code);
        const info = nes.loadROM(buildRom(85, 128, 128, sub, () => {}, loop).buffer, { name: 'vrc7test.nes' });
        eq(info.mapper, 85, 'VRC7 rom mapper 85');
        eq(nes.mapper.submapper, sub, `VRC7 NES 2.0 submapper ${sub} passed to the mapper`);
        eq(nes.apu.expAudio, nes.mapper, 'VRC7 expansion audio hooked into the APU');
    }
    const nes = newNES(code);
    nes.loadROM(buildRom(85, 128, 128, 0, () => {}, loop).buffer, { name: 'vrc7test.nes' });
    const w = (a, v) => { nes.cpu.cycles += 4; nes.cpuWrite(a, v); };
    const o = (r, v) => { w(0x9010, r); w(0x9030, v); };
    o(0x30, 0x40); o(0x10, 0x6B); o(0x20, 0x19);              // Flute, F=$16B, octave 4, key on
    let peakLevel = 0;
    for (let f = 0; f < 10; f++) { nes.stepFrame(); peakLevel = Math.max(peakLevel, Math.abs(nes.mapper.audioMean())); }
    ok(peakLevel > 0.01, `VRC7 audio runs through NES.stepFrame (peak ${peakLevel.toFixed(4)})`);
    eq(nes.apu.expLast, nes.mapper.audioOutput(), 'APU tracks the VRC7 level');
    const n2 = newNES(code);
    n2.loadROM(buildRom(19, 128, 128, 4, () => {}, loop).buffer, { name: 'n163test.nes' });
    eq(n2.mapper.submapper, 4, 'N163 submapper passed'); eq(n2.apu.expAudio, n2.mapper, 'N163 expansion audio hooked into the APU');
    eq(n2.mapperReadLow, true, 'N163 $4020-$5FFF read hook enabled');
    n2.cpuWrite(0xF800, 0x80); n2.cpuWrite(0x4800, 0x5A); n2.cpuWrite(0xF800, 0x00);
    n2.cpu.cycles += 4; eq(n2.cpuRead(0x4800), 0x5A, 'N163 $4800 readable through the CPU bus');
    eq(n2.cpuRead(0x4400), n2.cpu.bus, 'N163 $4400 open bus');
}

// ============================ run ===========================================
const tests = [n163Banking, n163PrgRam, n163Irq, n163RamPort, n163Sound, n163SaveState, n163Ppu,
    vrc7Banking, vrc7Irq, vrc7SaveState, vrc7Pitch, vrc7Envelope, vrc7Silence, vrc7AudioState, vrc7FullCore];
for (const f of tests) {
    try { f(); } catch (e) { failures++; console.log(`FAIL ${f.name} threw: ${e.stack}`); }
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
