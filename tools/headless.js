#!/usr/bin/env node
// Headless NES regression / benchmark harness. No dependencies.
// Usage: see tools/README.md
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
function opt(name, hasVal = true) {
    const i = args.indexOf(name);
    if (i < 0) return hasVal ? undefined : false;
    return hasVal ? args[i + 1] : true;
}

const srcMode = opt('--src') || 'js';
const htmlPath = srcMode === 'html' ? args[args.indexOf('--src') + 2] : null;
const romDir = opt('--rom-dir') || process.env.NES_ROM_DIR || ROOT;
const recordFile = opt('--record');
const checkFile = opt('--check');
const bench = opt('--bench', false);
const dumpFrame = opt('--dump-frame') !== undefined ? parseInt(opt('--dump-frame'), 10) : null;
const outDir = opt('--out') || path.join(ROOT, 'tools', 'frames');
const fbFormat = opt('--fb-format') || 'rgb';
const framesN = opt('--frames') ? parseInt(opt('--frames'), 10) : 600;
const romFilter = opt('--rom');

const CHECKPOINTS = [60, 180, 300, 450, 600];
const JS_FILES = ['palette', 'cpu', 'ppu', 'apu', 'mappers', 'controller', 'nes'].map(f => 'js/' + f + '.js');

function loadSource() {
    let code;
    if (srcMode === 'html') {
        const html = fs.readFileSync(path.resolve(htmlPath), 'utf8');
        const m = html.match(/<script>([\s\S]*?)<\/script>/);
        if (!m) throw new Error('no inline <script> found');
        code = m[1].replace(/^\s*window\.onload\s*=\s*init\s*;?\s*$/m, '');
        // Main-application UI code needs DOM; cut it off at its banner (core classes end before it).
        const idx = code.indexOf('// Main Application');
        if (idx >= 0) code = code.slice(0, code.lastIndexOf('// ====', idx));
    } else {
        code = JS_FILES.map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n;\n');
    }
    return code + '\n;globalThis.__NES = NES;\n';
}

function makeContext() {
    const noop = () => {};
    const el = () => new Proxy(function () {}, { get: (t, k) => (k === 'style' ? {} : noop), set: () => true });
    const sandbox = {
        console,
        performance,
        localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
        document: { getElementById: el, createElement: el, addEventListener: noop },
        setTimeout, clearTimeout,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    return vm.createContext(sandbox);
}

function newNES(code) {
    const ctx = makeContext();
    vm.runInContext(code, ctx, { filename: 'nes-bundle.js' });
    return new ctx.__NES();
}

function fnv(arr) {
    const u8 = arr instanceof Uint8Array ? arr : new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    return crypto.createHash('sha1').update(u8).digest('hex').slice(0, 16);
}

function buttonsFor(f) {
    let b = 0;
    if ((f >= 120 && f <= 125) || (f >= 240 && f <= 245) || (f >= 360 && f <= 365)) b |= 1 << 3;
    if (f >= 400 && f <= 600) b |= (1 << 7) | (1 << 0);
    return b;
}

function listRoms() {
    let r = fs.readdirSync(romDir).filter(f => f.toLowerCase().endsWith('.nes')).sort();
    if (romFilter) r = r.filter(f => f.includes(romFilter));
    return r.map(f => path.join(romDir, f));
}

function loadRom(code, file) {
    const nes = newNES(code);
    const buf = fs.readFileSync(file);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    nes.loadROM(ab);
    nes.running = true;
    nes.paused = false;
    return nes;
}

// Framebuffer -> {w,h,rgb:Uint8Array}
function toRGB(fb) {
    const rgb = new Uint8Array(fb.length * 3);
    for (let i = 0; i < fb.length; i++) {
        const p = fb[i];
        if (fbFormat === 'abgr') { rgb[i * 3] = p & 255; rgb[i * 3 + 1] = (p >> 8) & 255; rgb[i * 3 + 2] = (p >> 16) & 255; }
        else { rgb[i * 3] = (p >> 16) & 255; rgb[i * 3 + 1] = (p >> 8) & 255; rgb[i * 3 + 2] = p & 255; }
    }
    return rgb;
}

function writeBMP(file, rgb, w, h) {
    const rowSize = w * 3 + ((4 - (w * 3) % 4) % 4);
    const buf = Buffer.alloc(54 + rowSize * h);
    buf.write('BM', 0); buf.writeUInt32LE(buf.length, 2); buf.writeUInt32LE(54, 10);
    buf.writeUInt32LE(40, 14); buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22);
    buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28); buf.writeUInt32LE(rowSize * h, 34);
    for (let y = 0; y < h; y++) {
        const o = 54 + (h - 1 - y) * rowSize;
        for (let x = 0; x < w; x++) {
            const s = (y * w + x) * 3;
            buf[o + x * 3] = rgb[s + 2]; buf[o + x * 3 + 1] = rgb[s + 1]; buf[o + x * 3 + 2] = rgb[s];
        }
    }
    fs.writeFileSync(file, buf);
}

function hashFB(nes) { return fnv(new Uint32Array(nes.ppu.frameBuffer)); }
function hashAudio(nes) {
    const a = nes.apu;
    if (!a || !a.audioBuffer) return null;
    const h = crypto.createHash('sha1');
    h.update(Buffer.from(a.audioBuffer.buffer, a.audioBuffer.byteOffset, a.audioBuffer.byteLength));
    h.update(String(a.bufferWritePos) + ':' + String(a.bufferReadPos));
    return h.digest('hex').slice(0, 16);
}

function runRom(code, file) {
    const nes = loadRom(code, file);
    const res = { checkpoints: {} };
    const maxFrame = Math.max(framesN, dumpFrame || 0);
    for (let f = 1; f <= maxFrame; f++) {
        nes.controller1.setButtons(buttonsFor(f));
        nes.stepFrame();
        if (CHECKPOINTS.includes(f)) res.checkpoints[f] = hashFB(nes);
        if (dumpFrame === f) {
            fs.mkdirSync(outDir, { recursive: true });
            const rgb = toRGB(nes.ppu.frameBuffer);
            const name = path.basename(file, '.nes').replace(/[^A-Za-z0-9]+/g, '_') + '_f' + f + '.bmp';
            writeBMP(path.join(outDir, name), rgb, 256, 240);
            const colors = new Set(Array.from(nes.ppu.frameBuffer));
            console.log(`dumped ${name} (${colors.size} distinct colours)`);
        }
    }
    res.ram = fnv(nes.ram);
    res.audio = hashAudio(nes);
    return res;
}

function runBench(code, file) {
    const nes = loadRom(code, file);
    let f = 0;
    for (; f < 300; f++) { nes.controller1.setButtons(buttonsFor(f)); nes.stepFrame(); }
    const t0 = performance.now();
    for (let i = 0; i < 1800; i++, f++) { nes.controller1.setButtons(buttonsFor(f % 600)); nes.stepFrame(); }
    const dt = performance.now() - t0;
    return 1800 / (dt / 1000);
}

function main() {
    const code = loadSource();
    const roms = listRoms();
    if (!roms.length) { console.error('no ROMs found in ' + romDir); process.exit(2); }
    console.log(`source: ${srcMode}${htmlPath ? ' ' + htmlPath : ''}, ${roms.length} ROM(s)`);
    let failed = 0;

    if (bench) {
        let sum = 0, n = 0;
        for (const r of roms) {
            const name = path.basename(r);
            try { const fps = runBench(code, r); console.log(`${name}: ${fps.toFixed(1)} fps`); sum += fps; n++; }
            catch (e) { failed++; console.log(`${name}: ERROR ${e.stack || e}`); }
        }
        if (n) console.log(`average: ${(sum / n).toFixed(1)} fps`);
        process.exit(failed ? 1 : 0);
    }

    const results = {};
    for (const r of roms) {
        const name = path.basename(r);
        try { results[name] = runRom(code, r); }
        catch (e) { results[name] = { error: String(e.stack || e) }; }
    }

    if (dumpFrame !== null && !recordFile && !checkFile) {
        for (const [n, r] of Object.entries(results)) if (r.error) { failed++; console.log(`${n}: ERROR ${r.error}`); }
        process.exit(failed ? 1 : 0);
    }
    if (recordFile) {
        for (const [n, r] of Object.entries(results)) if (r.error) { failed++; console.log(`${n}: ERROR ${r.error}`); }
        fs.writeFileSync(recordFile, JSON.stringify(results, null, 2));
        console.log(`recorded ${Object.keys(results).length} ROM(s) to ${recordFile}`);
        process.exit(failed ? 1 : 0);
    }
    if (checkFile) {
        const gold = JSON.parse(fs.readFileSync(checkFile, 'utf8'));
        for (const [n, g] of Object.entries(gold)) {
            const r = results[n];
            if (!r) { failed++; console.log(`FAIL ${n}: ROM not run`); continue; }
            if (r.error) { failed++; console.log(`FAIL ${n}: exception ${r.error}`); continue; }
            if (g.error) { console.log(`SKIP ${n}: golden has error`); continue; }
            const cmp = (label, a, b) => {
                const ok = a === b;
                if (!ok) failed++;
                console.log(`${ok ? 'PASS' : 'FAIL'} ${n} ${label}${ok ? '' : ` (expected ${b}, got ${a})`}`);
            };
            for (const cp of CHECKPOINTS) cmp('frame ' + cp, r.checkpoints[cp], g.checkpoints[cp]);
            cmp('ram', r.ram, g.ram);
            cmp('audio', r.audio, g.audio);
        }
        console.log(failed ? `${failed} FAILURE(S)` : 'ALL PASS');
        process.exit(failed ? 1 : 0);
    }
    console.log('nothing to do; use --record, --check, --bench or --dump-frame');
}
main();
