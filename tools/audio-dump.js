#!/usr/bin/env node
// Headless audio dump + numeric analysis. No dependencies.
// Usage: node tools/audio-dump.js --rom <file.nes> [--frames N] [--out file.wav] [--apu path/to/apu.js]
//        [--synth] (also run a synthetic pulse-wave alias test)
// Runs a ROM with the same scripted input as headless.js, drains apu.audioBuffer after every frame and
// writes a 16-bit mono WAV, then prints DC offset, peak, clipping, sample-count continuity and spectral
// energy above 16 kHz (aliasing/noise indicator).
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const romFile = opt('--rom');
const frames = parseInt(opt('--frames', '1200'), 10);
const outWav = opt('--out');
const apuFile = opt('--apu', path.join(ROOT, 'js', 'apu.js'));
const synth = args.includes('--synth');
const startAt = parseInt(opt('--start', '0'), 10); // only analyse samples after this frame

function buttonsFor(f) {
    let b = 0;
    if ((f >= 120 && f <= 125) || (f >= 240 && f <= 245) || (f >= 360 && f <= 365)) b |= 1 << 3;
    if (f >= 400 && f <= 600) b |= (1 << 7) | (1 << 0);
    return b;
}

function newNES() {
    const files = ['palette', 'cpu', 'ppu', 'apu', 'mappers', 'mappers2', 'mappers3', 'mappers4', 'controller', 'nes'].map(f =>
        f === 'apu' ? apuFile : path.join(ROOT, 'js', f + '.js'));
    const code = files.map(f => fs.readFileSync(f, 'utf8')).join('\n;\n') + '\n;globalThis.__NES = NES;\n';
    const noop = () => {};
    const sandbox = { console, performance, setTimeout, clearTimeout,
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop } };
    sandbox.window = sandbox; sandbox.globalThis = sandbox;
    const ctx = vm.createContext(sandbox);
    vm.runInContext(code, ctx, { filename: 'bundle.js' });
    return new ctx.__NES();
}

// drain the ring buffer (works for old and new APU: same field names)
function drain(apu, out) {
    while (apu.bufferReadPos !== apu.bufferWritePos) {
        out.push(apu.audioBuffer[apu.bufferReadPos]);
        apu.bufferReadPos = (apu.bufferReadPos + 1) & apu.bufferMask;
    }
}

function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let cr = 1, ci = 0;
            for (let k = 0; k < len / 2; k++) {
                const a = i + k, b = a + len / 2;
                const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
                re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
                const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
            }
        }
    }
}

// averaged power spectrum with Hann window, N=8192
function spectrum(x, N = 8192) {
    const p = new Float64Array(N / 2);
    let cnt = 0;
    for (let s = 0; s + N <= x.length; s += N / 2) {
        const re = new Float64Array(N), im = new Float64Array(N);
        for (let i = 0; i < N; i++) re[i] = x[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
        fft(re, im);
        for (let k = 0; k < N / 2; k++) p[k] += re[k] * re[k] + im[k] * im[k];
        cnt++;
    }
    return { p, cnt, N };
}

function bandFrac(sp, sr, f0, f1) {
    let tot = 0, band = 0;
    for (let k = 1; k < sp.p.length; k++) {
        const f = k * sr / sp.N;
        tot += sp.p[k];
        if (f >= f0 && f < f1) band += sp.p[k];
    }
    return band / (tot || 1);
}

function writeWav(file, samples, sr) {
    const buf = Buffer.alloc(44 + samples.length * 2);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples.length * 2, 4); buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(samples.length * 2, 40);
    for (let i = 0; i < samples.length; i++) {
        const v = Math.max(-1, Math.min(1, samples[i]));
        buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
    }
    fs.writeFileSync(file, buf);
}

function analyse(label, x, sr, frameCount) {
    let sum = 0, peak = 0, clip = 0, sq = 0;
    for (const v of x) { sum += v; const a = Math.abs(v); if (a > peak) peak = a; if (a >= 0.999) clip++; sq += v * v; }
    const mean = sum / x.length, rms = Math.sqrt(sq / x.length - mean * mean);
    const expected = frameCount * sr / 60.0988;
    const sp = spectrum(x);
    console.log(`${label}: samples=${x.length} (expected ~${expected.toFixed(0)}, diff ${(x.length - expected).toFixed(0)}) ` +
        `DC=${mean.toFixed(5)} peak=${peak.toFixed(3)} rms=${rms.toFixed(4)} clipped=${clip}`);
    console.log(`   energy >10k=${(100 * bandFrac(sp, sr, 10000, 1e9)).toFixed(3)}%  >16k=${(100 * bandFrac(sp, sr, 16000, 1e9)).toFixed(3)}%  >20k=${(100 * bandFrac(sp, sr, 20000, 1e9)).toFixed(3)}%  <60Hz=${(100 * bandFrac(sp, sr, 0, 60)).toFixed(3)}%`);
    console.log(`   absolute band rms (x1e-3): >16k=${(1e3 * Math.sqrt(bandFrac(sp, sr, 16000, 1e9)) * rms).toFixed(3)}  >20k=${(1e3 * Math.sqrt(bandFrac(sp, sr, 20000, 1e9)) * rms).toFixed(3)}`);
}

if (romFile) {
    const nes = newNES();
    const buf = fs.readFileSync(romFile);
    nes.loadROM(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    nes.running = true; nes.paused = false;
    const apu = nes.apu;
    const samples = [];
    let startIdx = 0;
    for (let f = 1; f <= frames; f++) {
        nes.controller1.setButtons(buttonsFor(f));
        nes.stepFrame();
        drain(apu, samples);
        if (f === startAt) startIdx = samples.length;
    }
    const x = Float32Array.from(samples);
    const sr = apu.sampleRate;
    if (outWav) { writeWav(outWav, x, sr); console.log('wrote ' + outWav); }
    analyse(path.basename(romFile), x.subarray(startIdx), sr, frames - startAt);
}

if (synth) {
    // Synthetic alias test: pulse 1 square wave (50% duty), constant volume 15, fixed pitch.
    // Fundamental f0 = 1789773 / (16 * (period + 1)). Energy not at harmonics of f0 (below Nyquist) is alias/noise.
    for (const period of [200, 90, 40]) {
        const nes = newNES();
        const apu = nes.apu;
        apu.writeRegister(0x4015, 0x01);
        apu.writeRegister(0x4017, 0x40);
        apu.writeRegister(0x4000, 0xBF);   // duty 50%, halt, constant volume 15
        apu.writeRegister(0x4001, 0x08);   // sweep disabled
        apu.writeRegister(0x4002, period & 255);
        apu.writeRegister(0x4003, (period >> 8) | 0xF8);
        const samples = [];
        for (let f = 0; f < 120; f++) {
            for (let i = 0; i < 29780; i++) apu.step();
            drain(apu, samples);
        }
        const sr = apu.sampleRate;
        const x = Float32Array.from(samples).subarray(8192);
        const f0 = 1789773 / (16 * (period + 1));
        const sp = spectrum(x, 16384);
        let tot = 0, harm = 0;
        for (let k = 1; k < sp.p.length; k++) {
            const f = k * sr / sp.N; tot += sp.p[k];
            const h = Math.round(f / f0);
            if (h >= 1 && Math.abs(f - h * f0) < 3 * sr / sp.N) harm += sp.p[k];
        }
        console.log(`synth period=${period} f0=${f0.toFixed(1)}Hz: non-harmonic energy = ${(100 * (1 - harm / tot)).toFixed(4)}% (${(10 * Math.log10((1 - harm / tot) || 1e-12)).toFixed(1)} dB)`);
    }
}
