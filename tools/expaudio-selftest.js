#!/usr/bin/env node
// End-to-end check of the expansion audio (VRC6 / Sunsoft 5B) through the real nes.js + apu.js path.
// Builds tiny synthetic iNES images whose 6502 code programs one channel to a known period and then loops,
// runs them for a number of frames, and checks from the produced audio samples:
//   * the fundamental frequency equals the NESdev formula (rising zero crossings, within 1 %)
//   * the amplitude is plausible relative to an APU pulse (volume 15, 50 % duty) at the same frequency
//   * a savestate load while the expansion level is non-zero does not leave apu.expLast out of sync
// Exit code != 0 on failure. No ROMs needed.
'use strict';
const path = require('path');
const { loadJsSource, newNES } = require('./lib-load');

const CPU = 1789773;
const code = loadJsSource(path.resolve(__dirname, '..'));
let failures = 0;
const check = (cond, msg) => { if (!cond) { failures++; console.log('FAIL ' + msg); } else console.log('ok   ' + msg); };

// iNES image: 32 KB PRG (code at $E000, vectors -> $E000), 8 KB CHR. `writes` = [[addr, value], ...]
function buildRom(mapper, writes) {
    const prg = new Uint8Array(32768).fill(0xEA);
    const base = 0x6000;                       // $E000 within the 32 KB PRG (last 8 KB bank in every layout used here)
    const c = [0x78, 0xD8];                    // SEI, CLD
    for (const [a, v] of writes) c.push(0xA9, v, 0x8D, a & 0xFF, a >> 8);   // LDA #v ; STA a
    const loop = 0xE000 + c.length;
    c.push(0x4C, loop & 0xFF, loop >> 8);      // JMP loop
    prg.set(c, base);
    for (const vec of [0x7FFA, 0x7FFC, 0x7FFE]) { prg[vec] = 0x00; prg[vec + 1] = 0xE0; }
    const hdr = new Uint8Array(16);
    hdr.set([0x4E, 0x45, 0x53, 0x1A, 2, 1, ((mapper & 15) << 4) | 1, mapper & 0xF0]);
    const rom = new Uint8Array(16 + prg.length + 8192);
    rom.set(hdr, 0); rom.set(prg, 16);
    return rom.buffer;
}

function boot(rom) {
    const nes = newNES(code);
    nes.loadROM(rom);
    nes.running = true; nes.paused = false;
    return nes;
}

function drain(apu, out) {
    while (apu.bufferReadPos !== apu.bufferWritePos) {
        out.push(apu.audioBuffer[apu.bufferReadPos]);
        apu.bufferReadPos = (apu.bufferReadPos + 1) & apu.bufferMask;
    }
}

function record(nes, frames) {
    const s = [];
    for (let f = 0; f < frames; f++) { nes.stepFrame(); drain(nes.apu, s); }
    return s;
}

// mean-removed rising zero crossings (with hysteresis) -> frequency in Hz, plus RMS
function analyse(samples, sr) {
    const x = samples.slice(Math.floor(sr * 0.4));            // skip start-up
    let mean = 0; for (const v of x) mean += v; mean /= x.length;
    let peak = 0, sq = 0; for (const v of x) { const d = v - mean; sq += d * d; if (Math.abs(d) > peak) peak = Math.abs(d); }
    const th = peak * 0.1;
    let state = 0, first = -1, last = -1, n = 0;
    for (let i = 0; i < x.length; i++) {
        const d = x[i] - mean;
        if (state <= 0 && d > th) {
            if (state < 0) { if (first < 0) first = i; last = i; n++; }
            state = 1;
        } else if (d < -th) state = -1;
    }
    const freq = n > 1 ? (n - 1) * sr / (last - first) : 0;
    return { freq, rms: Math.sqrt(sq / x.length), peak, crossings: n };
}

const FRAMES = 90;

// reference: APU pulse 1, duty 50 %, constant volume 15, period p (f = CPU / (16 (p + 1)))
function apuPulse(p) {
    const nes = boot(buildRom(0, [[0x4015, 1], [0x4017, 0x40], [0x4000, 0xBF], [0x4001, 0x08], [0x4002, p & 255], [0x4003, (p >> 8) | 0xF8]]));
    return analyse(record(nes, FRAMES), nes.apu.sampleRate);
}

const T = 63;                              // VRC6 / APU pulse period -> 1747.9 Hz
const ref = apuPulse(T);
const refF = CPU / (16 * (T + 1));
check(Math.abs(ref.freq / refF - 1) < 0.01, `APU pulse reference ${ref.freq.toFixed(1)} Hz vs ${refF.toFixed(1)} Hz`);

for (const mapper of [24, 26]) {
    const swap = mapper === 26;
    const a = (base, i) => base | (swap ? ((i & 1) << 1) | (i >> 1) : i);
    // pulse 1: duty 7 (8/16), volume 15, 12 bit period T, enabled
    let nes = boot(buildRom(mapper, [[a(0x9003, 0), 0], [a(0x9000, 0), 0x7F], [a(0x9000, 1), T & 255], [a(0x9000, 2), 0x80 | (T >> 8)]]));
    let s = record(nes, FRAMES), r = analyse(s, nes.apu.sampleRate);
    check(Math.abs(r.freq / refF - 1) < 0.01, `mapper ${mapper} pulse: ${r.freq.toFixed(1)} Hz, expected CPU/(16(t+1)) = ${refF.toFixed(1)} Hz`);
    check(r.rms / ref.rms > 0.8 && r.rms / ref.rms < 1.25, `mapper ${mapper} pulse rms ${(r.rms / ref.rms).toFixed(3)} x APU pulse (50 %, vol 15)`);
    // sawtooth: rate 8, period T -> CPU / (14 (t+1))
    const sawF = CPU / (14 * (T + 1));
    nes = boot(buildRom(mapper, [[a(0xB000, 0), 8], [a(0xB000, 1), T & 255], [a(0xB000, 2), 0x80 | (T >> 8)]]));
    r = analyse(record(nes, FRAMES), nes.apu.sampleRate);
    check(Math.abs(r.freq / sawF - 1) < 0.01, `mapper ${mapper} saw: ${r.freq.toFixed(1)} Hz, expected CPU/(14(t+1)) = ${sawF.toFixed(1)} Hz`);
    check(r.rms > 0.05 * ref.rms && r.rms < 2 * ref.rms, `mapper ${mapper} saw rms ${(r.rms / ref.rms).toFixed(3)} x APU pulse`);

    // savestate load while the expansion level is non-zero: the APU's expansion level must be resynchronised
    nes = boot(buildRom(mapper, [[a(0x9000, 0), 0x8F], [a(0x9000, 2), 0x80]]));      // digitized volume 15: constant level
    record(nes, 10);
    const lvl = nes.mapper.audioOutput();
    check(lvl > 0, `mapper ${mapper} constant expansion level ${lvl.toFixed(4)} > 0`);
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const nes2 = boot(buildRom(mapper, []));
    nes2.loadState(st);
    check(nes2.apu.expLast === nes2.mapper.audioOutput() && nes2.apu.expLast > 0, `mapper ${mapper} savestate load: apu.expLast resynchronised`);
    const after = record(nes2, 2);
    // without a pop the filtered output right after the load stays small (the level is not a fresh step from 0)
    let m = 0; for (const v of after.slice(0, 200)) m = Math.max(m, Math.abs(v));
    check(m < 0.05, `mapper ${mapper} no pop after savestate load (peak ${m.toFixed(4)})`);
}

{   // Time-multiplexed outputs (N163, VRC7): through the band-limited resampler they must sound like the mix of the
    // channels. The same machine with the averaged level (audioMean) as output is the reference.
    const n163 = [[0xE000, 0x00], [0xF800, 0x80]];
    for (let i = 0; i < 16; i++) n163.push([0x4800, i < 8 ? 0xFF : 0x00]);             // 32 samples: square
    const f163 = 0x6000, chan = (f, v) => [f & 255, 0, (f >> 8) & 255, 0, (56 << 2) | (f >> 16), 0, 0, v];
    n163.push([0xF800, 0x80 | 0x68]);                                                    // channels 6-8, three enabled
    for (const b of [...chan(0x4000, 6), ...chan(0x5000, 6), ...chan(f163, 0x20 | 15)]) n163.push([0x4800, b]);
    const vrc7 = [[0xE000, 0x00]];
    for (const [r, v] of [[0x30, 0x40], [0x31, 0x44], [0x34, 0x42], [0x10, 0x6B], [0x11, 0xC0], [0x14, 0x20], [0x20, 0x19], [0x21, 0x18], [0x24, 0x1A]]) vrc7.push([0x9010, r], [0x9030, v]);
    for (const [name, mapper, writes, limit] of [['N163', 19, n163, 0.02], ['VRC7', 85, vrc7, 0.02]]) {
        const a = boot(buildRom(mapper, writes)), b = boot(buildRom(mapper, writes));
        b.mapper.audioOutput = () => b.mapper.audioMean();
        const sa = record(a, 60), sb = record(b, 60), n0 = 20000, n = 8192;
        check(sa.length === sb.length, `${name}: same number of samples`);
        // The slots shift every channel by less than a sample; compare the spectra below 5 kHz and above 16 kHz
        const spec = (s) => { const e = []; for (let k = 0; k < n / 2; k += 1) e.push(0); const re = new Float64Array(n), im = new Float64Array(n);
            for (let i = 0; i < n; i++) re[i] = s[n0 + i] * (0.42 - 0.5 * Math.cos(2 * Math.PI * i / n) + 0.08 * Math.cos(4 * Math.PI * i / n));
            for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
            for (let len = 2; len <= n; len <<= 1) for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) {
                const w = -2 * Math.PI * k / len, c = Math.cos(w), d = Math.sin(w), p = i + k, q = p + len / 2;
                const xr = re[q] * c - im[q] * d, xi = re[q] * d + im[q] * c; re[q] = re[p] - xr; im[q] = im[p] - xi; re[p] += xr; im[p] += xi; }
            for (let k = 0; k < n / 2; k++) e[k] = Math.hypot(re[k], im[k]); return e; };
        const ea = spec(sa), eb = spec(sb), lim = Math.round(5000 / a.apu.sampleRate * n);
        let diff = 0, ref = 0;
        for (let k = 8; k < lim; k++) { diff += (ea[k] - eb[k]) ** 2; ref += eb[k] ** 2; }
        const rel = Math.sqrt(diff / ref);
        check(ref > 0 && rel < limit, `${name}: multiplexed = mixed output below 5 kHz (difference ${(rel * 100).toFixed(2)} %)`);
        let noise = 0; for (let k = 8; k < n / 2; k++) if (ea[k] > 0) noise += Math.max(0, ea[k] - eb[k]) ** 2;
        console.log(`     ${name}: added energy over the whole band ${(10 * Math.log10(noise / ref)).toFixed(1)} dB`);
        // loading a state inside a slot starts from the average, not from the slot's level
        const c = boot(buildRom(mapper, [])); c.loadState(JSON.parse(JSON.stringify(a.saveState())));
        const after = record(c, 2), peakA = sa.slice(n0).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        const peakC = after.slice(0, 300).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        check(peakC < 2 * peakA + 0.01, `${name}: no pop after savestate load (peak ${peakC.toFixed(3)}, normal ${peakA.toFixed(3)})`);
    }
}

{   // Sunsoft 5B: channel A tone, mixer: tone A on, everything else off, volume 15, period P -> CPU / (32 P)
    const P = 32, f5 = CPU / (32 * P);
    const rom = buildRom(69, [[0xC000, 0], [0xE000, P & 255], [0xC000, 1], [0xE000, P >> 8], [0xC000, 7], [0xE000, 0x3E], [0xC000, 8], [0xE000, 15]]);
    let nes = boot(rom);
    let r = analyse(record(nes, FRAMES), nes.apu.sampleRate);
    check(Math.abs(r.freq / f5 - 1) < 0.01, `mapper 69 tone: ${r.freq.toFixed(1)} Hz, expected CPU/(32 P) = ${f5.toFixed(1)} Hz`);
    check(r.rms / ref.rms > 0.7 && r.rms / ref.rms < 1.5, `mapper 69 tone rms ${(r.rms / ref.rms).toFixed(3)} x APU pulse (50 %, vol 15; wiki gives no absolute level)`);

    // envelope: shape $0C (up sawtooth), period E: ramp of 32 steps every 16 E cycles -> CPU / (512 E)
    const E = 4, fe = CPU / (512 * E);
    nes = boot(buildRom(69, [[0xC000, 7], [0xE000, 0x3F], [0xC000, 8], [0xE000, 0x10], [0xC000, 11], [0xE000, E], [0xC000, 12], [0xE000, 0], [0xC000, 13], [0xE000, 0x0C]]));
    r = analyse(record(nes, FRAMES), nes.apu.sampleRate);
    check(Math.abs(r.freq / fe - 1) < 0.02, `mapper 69 envelope sawtooth: ${r.freq.toFixed(1)} Hz, expected CPU/(512 E) = ${fe.toFixed(1)} Hz`);

    // savestate while the 5B holds a non-zero DC level (tone and noise disabled, volume 15)
    nes = boot(buildRom(69, [[0xC000, 7], [0xE000, 0x3F], [0xC000, 8], [0xE000, 15]]));
    record(nes, 10);
    check(nes.mapper.audioOutput() > 0, 'mapper 69 constant level > 0');
    const st = JSON.parse(JSON.stringify(nes.saveState()));
    const nes2 = boot(buildRom(69, []));
    nes2.loadState(st);
    check(nes2.apu.expLast === nes2.mapper.audioOutput() && nes2.apu.expLast > 0, 'mapper 69 savestate load: apu.expLast resynchronised');
    const after = record(nes2, 2);
    let m = 0; for (const v of after.slice(0, 200)) m = Math.max(m, Math.abs(v));
    check(m < 0.05, `mapper 69 no pop after savestate load (peak ${m.toFixed(4)})`);
}

console.log(failures ? `${failures} FAILURES` : 'ALL PASS');
process.exit(failures ? 1 : 0);
