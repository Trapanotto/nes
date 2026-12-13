#!/usr/bin/env node
// NES test-ROM runner (christopherpow/nes-test-roms). No dependencies.
// Usage: see tools/README.md ("Test-ROM runner").
//
// Result detection (chosen per ROM in tools/testroms.json):
//   blargg  - $6000 protocol: signature DE B0 61 at $6001-$6003, $6000 = $80 running, $81 = press reset,
//             else final result code (0 = pass); text at $6004. Read straight from mapper.prgRam (no side effects).
//   nestest - automation mode from $C000, trace compared line by line with nestest.log (CPU columns + CYC).
//   screen  - older ROMs that only print on screen: the nametable is decoded as ASCII tiles
//             (these ROMs use an ASCII-ordered CHR font) and searched for PASSED / FAILED #n / $nn / Error n.
//   visual  - no decodable output: run a fixed number of frames, report UNKNOWN plus a framebuffer hash.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT, loadJsSource, newNES } = require('./lib-load');

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
const VALUE_OPTS = new Set(['--suite-dir', '--filter', '--json', '--baseline', '--compare', '--manifest', '--group', '--frames', '--shots', '--core-root', '--fds-bios']);
const FLAG_OPTS = new Set(['--list', '--verbose', '--update-baseline', '--strict', '--help']);
const opts = {};
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_OPTS.has(a)) {
        if (i + 1 >= argv.length) { console.error('missing value for ' + a); process.exit(2); }
        opts[a.slice(2)] = argv[++i];
    } else if (FLAG_OPTS.has(a)) opts[a.slice(2)] = true;
    else { console.error('unknown option ' + a + ' (try --help)'); process.exit(2); }
}
if (opts.help) {
    console.log(`node tools/testroms.js [options]
  --suite-dir <dir>      test ROM collection (default: env NES_TEST_ROMS or <project>/test-roms/suite)
  --filter <substr>      only ROMs whose path contains the substring
  --group <name>         only one group (cpu, ppu, apu, mapper, input)
  --list                 list the selected ROMs and exit
  --verbose              print the ROM's text output under each row
  --json <file>          write machine-readable results
  --baseline <file>      baseline file (default tools/testroms-baseline.json), used with --update-baseline
  --update-baseline      store the current status per ROM (with --filter: only updates those ROMs)
  --compare <file>       exit 1 only if a ROM that passed in the baseline now fails/errors; lists improvements
  --strict               exit 1 if any ROM is not PASS, XFAIL or SKIP
  --frames <n>           override the frame limit of every ROM
  --core-root <dir>      load the core from <dir>/js instead of this checkout (e.g. a mutated copy, to validate the runner)
  --shots <dir>          write a PNG of the final frame for every UNKNOWN / TIMEOUT ROM
  --fds-bios <file>      FDS BIOS (8 KB) for the .fds entries (default: env NES_FDS_BIOS; without it they are SKIPped)
  --manifest <file>      default tools/testroms.json`);
    process.exit(0);
}

const manifestPath = path.resolve(opts.manifest || path.join(__dirname, 'testroms.json'));
const suiteDir = path.resolve(opts['suite-dir'] || process.env.NES_TEST_ROMS || path.join(ROOT, 'test-roms', 'suite'));
const DEFAULT_BASELINE = path.join(__dirname, 'testroms-baseline.json');

if (!opts.list && !fs.existsSync(suiteDir)) {
    console.error(`Test ROM suite not found: ${suiteDir}`);
    console.error('Get it with:');
    console.error('  git clone --depth 1 https://github.com/christopherpow/nes-test-roms test-roms/suite');
    console.error('or pass --suite-dir <dir> / set NES_TEST_ROMS.');
    process.exit(2);
}

// ---------------------------------------------------------------- manifest
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const DEFAULT_FRAMES = (manifest.defaults && manifest.defaults.frames) || 3000;
const entries = [];
for (const [group, list] of Object.entries(manifest.groups)) {
    for (const e of list) entries.push(Object.assign({ group, method: 'blargg' }, e, { key: e.id || e.path }));
}
let selected = entries;
if (opts.filter) selected = selected.filter(e => e.key.includes(opts.filter));
if (opts.group) selected = selected.filter(e => e.group === opts.group);

if (opts.list) {
    for (const e of selected) console.log(`${e.group.padEnd(7)} ${e.method.padEnd(8)} ${String(e.frames || DEFAULT_FRAMES).padStart(5)}  ${e.key}${e.region ? '  [' + e.region + ']' : ''}${e.note ? '  - ' + e.note : ''}`);
    console.log(`${selected.length} ROM(s)` + (manifest.skipped ? `, ${manifest.skipped.length} skipped (see manifest "skipped")` : ''));
    process.exit(0);
}

// FDS images (*.fds) boot through the FDS BIOS, which is not part of the repository
const FDS_BIOS_PATH = opts['fds-bios'] || process.env.NES_FDS_BIOS;
const FDS_BIOS = FDS_BIOS_PATH && !opts.list ? new Uint8Array(fs.readFileSync(path.resolve(FDS_BIOS_PATH))) : null;

// ---------------------------------------------------------------- helpers
const BUTTON_BITS = { A: 1, B: 2, SELECT: 4, START: 8, UP: 16, DOWN: 32, LEFT: 64, RIGHT: 128 };
function buttonMask(list) { return (list || []).reduce((m, n) => m | BUTTON_BITS[String(n).toUpperCase()], 0); }

function loadNes(code, file, entry) {
    const nes = newNES(code);
    const buf = fs.readFileSync(file);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    if (FDS_BIOS) nes.setFdsBios(FDS_BIOS);
    // Region from the manifest, else auto-detection (header, then file name) like the front end
    nes.loadROM(ab, { region: entry.region || 'auto', name: path.basename(file), mapperRev: entry.mapperRev });
    nes.running = true;
    nes.paused = false;
    return nes;
}

// The reset button: nes.reset() is a warm reset (RAM, VRAM and cartridge state survive).
function warmReset(nes) {
    nes.reset();
}

// Decode the 4 nametables as ASCII tiles (tile index == ASCII code in these ROMs' CHR fonts).
// ppu.ppuRead() in the nametable range is a plain array read (no side effects).
function screenLines(nes) {
    const out = [], seen = new Set();
    const ppu = nes.ppu;
    const first = ppu.ctrl & 3; // displayed nametable first
    for (let k = 0; k < 4; k++) {
        const nt = (first + k) & 3;
        for (let y = 0; y < 30; y++) {
            let s = '';
            for (let x = 0; x < 32; x++) {
                const v = ppu.ppuRead(0x2000 + nt * 0x400 + y * 32 + x);
                s += (v >= 32 && v < 127) ? String.fromCharCode(v) : (v === 0 ? ' ' : '?');
            }
            s = s.trim();
            if (s && !seen.has(s)) { seen.add(s); out.push(s); }
        }
    }
    return out;
}

// Some shells emit ANSI colour codes (ESC [ 0;37 m) into the $6004 text
function stripAnsi(s) { return s.replace(/\x1b?\[[0-9;]*m/g, ''); }

// Zero-terminated text at $6004 of the cartridge RAM
function readBlarggText(nes) {
    const r = nes.mapper.prgRam;
    let t = '';
    if (r) for (let i = 4; i < r.length && r[i]; i++) t += String.fromCharCode(r[i]);
    return stripAnsi(t.replace(/\r/g, ''));
}

function fbHash(nes) {
    const fb = nes.ppu.frameBuffer;
    return crypto.createHash('sha1').update(new Uint8Array(fb.buffer, fb.byteOffset, fb.byteLength)).digest('hex').slice(0, 12);
}

function oneLine(s, n) {
    s = s.replace(/\s*\n\s*/g, ' / ').replace(/\s+/g, ' ').replace(/^( \/ )+|( \/ )+$/g, '').trim();
    return n && s.length > n ? s.slice(0, n - 3) + '...' : s;
}

function codeText(entry, code) {
    const t = manifest.codeTables && manifest.codeTables[entry.codes || entry.key.replace(/#.*$/, '').replace(/\.nes$/i, '')];
    return t && t[String(code)] ? t[String(code)] : null;
}

// ---------------------------------------------------------------- methods
function runBlargg(nes, entry, limit) {
    const res = { frames: 0 };
    const mask = buttonMask(entry.buttons);
    let resets = 0, resetAt = -1, waitingClear = false, sawSig = false;
    for (let f = 1; f <= limit; f++) {
        nes.controller1.setButtons(mask);
        nes.stepFrame();
        res.frames = f;
        const r = nes.mapper.prgRam;
        if (!r || !(r[1] === 0xDE && r[2] === 0xB0 && r[3] === 0x61)) continue;
        sawSig = true;
        const st = r[0];
        if (st === 0x80) { waitingClear = false; continue; }
        if (st === 0x81) {
            if (waitingClear) continue; // stale value from before the reset
            if (resetAt < 0) resetAt = f + 10; // >= 100 ms
            else if (f >= resetAt) { warmReset(nes); resets++; waitingClear = true; resetAt = -1; if (resets > 8) break; }
            continue;
        }
        // final result; let the ROM finish printing
        for (let k = 0; k < 3; k++) { nes.stepFrame(); res.frames++; }
        const text = readBlarggText(nes);
        res.text = text;
        res.code = nes.mapper.prgRam[0];
        res.resets = resets;
        if (res.code === 0) { res.status = 'PASS'; res.message = oneLine(text.split('\n').filter(l => l.trim()).slice(-1)[0] || 'passed'); }
        else {
            res.status = 'FAIL';
            const desc = codeText(entry, res.code);
            res.message = `code ${res.code}: ` + (desc ? desc + ' | ' : '') + oneLine(text);
        }
        if (resets) res.message += ` [after ${resets} reset(s)]`;
        return res;
    }
    res.status = 'TIMEOUT';
    const r = nes.mapper.prgRam;
    const text = readBlarggText(nes);
    res.text = text;
    res.message = sawSig
        ? `still ${r[0] === 0x81 ? 'waiting for reset ($81)' : 'running ($6000=$' + r[0].toString(16) + ')'} after ${limit} frames` + (text ? ' | ' + oneLine(text) : '')
        : `no $6000 signature after ${limit} frames | screen: ${oneLine(screenLines(nes).join('\n'))}`;
    return res;
}

function detectScreenVerdict(lines, entry) {
    const joined = lines.join('\n');
    let m;
    if (entry && entry.lineVerdict) {
        // One line per sub-test with a pass/fail mark (fdsirqtests: "nn O vv name" / "nn X vv name");
        // the verdict needs all `count` lines on screen.
        const re = new RegExp(entry.lineVerdict.re), rows = lines.map(l => re.exec(l)).filter(Boolean);
        if (rows.length < entry.lineVerdict.count) return null;
        const bad = rows.filter(r => r[1] !== entry.lineVerdict.pass).map(r => r[2].trim());
        return bad.length ? { status: 'FAIL', code: bad.length, failed: bad } : { status: 'PASS', code: null, n: rows.length };
    }
    if (entry && entry.crcs) {
        // Shell ROMs that only print a CRC of their output (no verdict): the manifest lists the accepted values
        const crc = lines.find(l => /^[0-9A-F]{8}$/.test(l));
        if (!crc) return null;
        return entry.crcs.includes(crc) ? { status: 'PASS', code: null, crc } : { status: 'FAIL', code: null, crc };
    }
    if ((m = /FAILED:?\s*#?(\d+)/i.exec(joined))) return { status: 'FAIL', code: +m[1] };
    if ((m = /\bError\s+(\d+)/.exec(joined))) return { status: 'FAIL', code: +m[1] };
    if (/\bFAIL(ED)?\b/i.test(joined)) return { status: 'FAIL', code: null };
    if (/\bPASSED\b/i.test(joined)) return { status: 'PASS', code: 1 };
    // "$01" (old Blargg ROMs; 02.len_table prints "$II $ee $cc $02" - the code is the last byte)
    if ((m = /^(?:\$[0-9A-F]{2} ?)*\$([0-9A-F]{2})$/m.exec(joined))) { const c = parseInt(m[1], 16); return { status: c === 1 ? 'PASS' : 'FAIL', code: c }; }
    return null;
}

function runScreen(nes, entry, limit) {
    const res = { frames: 0 };
    const mask = buttonMask(entry.buttons);
    let lastText = null, changedAt = 0, verdict = null, lines = [];
    // entry.count: {pattern, min, max} - the ROM prints a number; judged in range (no PASSED text of its own)
    const info = entry.info || entry.count;
    const settle = info ? 90 : 20;
    for (let f = 1; f <= limit; f++) {
        nes.controller1.setButtons(mask);
        nes.stepFrame();
        res.frames = f;
        if (f % 5) continue;
        lines = screenLines(nes);
        const text = lines.join('\n');
        if (text !== lastText) { lastText = text; changedAt = f; verdict = info ? null : detectScreenVerdict(lines, entry); }
        else if ((verdict || (info && text)) && f - changedAt >= settle) break;
    }
    res.text = lines.join('\n');
    res.fb = fbHash(nes);
    if (entry.count) {
        const m = new RegExp(entry.count.pattern).exec(res.text);
        const max = entry.count.max === undefined ? Infinity : entry.count.max;
        if (/\bFAIL(ED)?\b/i.test(res.text)) { res.status = 'FAIL'; res.message = 'FAILED: ' + oneLine(res.text); }
        else if (!m) { res.status = 'TIMEOUT'; res.message = `no "${entry.count.pattern}" line after ${limit} frames | screen: ${oneLine(res.text) || '(blank)'}`; }
        else {
            const n = +m[1];
            res.status = (n >= (entry.count.min | 0) && n <= max) ? 'PASS' : 'FAIL';
            res.message = `${m[0].trim()} (accepted range ${entry.count.min | 0}..${max === Infinity ? 'any' : max})`;
        }
        return res;
    }
    if (entry.info) { res.status = 'UNKNOWN'; res.message = 'informational output, no pass/fail: ' + oneLine(res.text, 140); return res; }
    if (!verdict) {
        res.status = 'TIMEOUT';
        res.message = `no verdict after ${limit} frames | screen: ${oneLine(res.text) || '(blank)'}`;
        return res;
    }
    res.status = verdict.status;
    res.code = verdict.code;
    if (verdict.crc) {
        res.message = verdict.status === 'PASS' ? `output CRC ${verdict.crc} is an accepted value`
            : `output CRC ${verdict.crc}, expected ${entry.crcs.join(' or ')}` + (entry.crcNote ? ' (' + entry.crcNote + ')' : '');
        if (verdict.status === 'FAIL') res.message += ' | ' + oneLine(res.text);
    } else if (verdict.failed) res.message = `${verdict.failed.length} sub-test(s) failed: ${verdict.failed.join(', ')}`;
    else if (verdict.n) res.message = `all ${verdict.n} sub-tests passed`;
    else if (verdict.status === 'PASS') res.message = 'PASSED';
    else {
        const desc = verdict.code != null ? codeText(entry, verdict.code) : null;
        res.message = (verdict.code != null ? `code ${verdict.code}: ` : 'FAILED: ') + (desc ? desc + ' | ' : '') + oneLine(res.text);
    }
    return res;
}

function runVisual(nes, entry, limit) {
    const mask = buttonMask(entry.buttons);
    const from = entry.buttonsFrom | 0;     // optional: buttons pressed only from this frame on
    for (let f = 1; f <= limit; f++) { nes.controller1.setButtons(f >= from ? mask : 0); nes.stepFrame(); }
    const lines = screenLines(nes);
    const fb = fbHash(nes);
    // "known" maps framebuffer hashes (verified by eye once) to a verdict; anything else stays UNKNOWN
    const k = entry.known && entry.known[fb];
    if (k) return { frames: limit, status: k.status, fb, text: lines.join('\n'), message: k.message + ` [known screen ${fb}]` };
    return { frames: limit, status: 'UNKNOWN', fb, text: lines.join('\n'),
        message: `no decodable output; framebuffer ${fb} (needs visual check; --shots <dir> writes a PNG)` +
            (lines.length ? ' | screen: ' + oneLine(lines.join('\n'), 100) : ' (blank screen)') };
}

// DMC output-waveform tests (blargg's dmc_tests, written after Ant's DMC research): the ROMs draw nothing and
// always end with the same beep, the verdict is the DAC waveform. The DMC's 7-bit output level is observed per
// CPU cycle: "output steps" = level changes made by the output unit, "loads" = the ROM's $4011 writes (markers).
function runDmcWave(nes, entry, limit) {
    const dmc = nes.apu.dmc;
    const seq = [];              // {load:v} for $4011 writes, {up:bool} for output-unit steps
    const origLoad = dmc.writeDirectLoad.bind(dmc), origClock = dmc.clockTimer.bind(dmc);
    let prev = dmc.outputLevel;
    dmc.writeDirectLoad = function (v) { origLoad(v); seq.push({ load: v & 0x7F }); prev = dmc.outputLevel; };
    dmc.clockTimer = function () {
        origClock();
        if (dmc.outputLevel !== prev) { seq.push({ up: dmc.outputLevel > prev }); prev = dmc.outputLevel; }
    };
    for (let f = 1; f <= limit; f++) nes.stepFrame();
    dmc.writeDirectLoad = origLoad; dmc.clockTimer = origClock;
    const loads = seq.filter(e => e.load !== undefined);
    const groups = [];           // groups[i] = output steps after $4011 write i, before write i+1
    for (let i = 0, cur = null; i < seq.length; i++) {
        if (seq[i].load !== undefined) { cur = []; groups.push(cur); } else if (cur) cur.push(seq[i]);
    }
    const res = { frames: limit };
    res.text = `${loads.length} $4011 writes (${loads.map(l => '$' + l.load.toString(16)).join(' ')}), output steps per segment: ${groups.map(g => g.length).join(' ')}`;
    const alternates = g => g.every((e, i) => e.up === (i % 2 === 0));   // sample data $55: +2 -2 +2 -2 ...
    const fail = m => { res.status = 'FAIL'; res.message = m + ' | ' + res.text; return res; };
    const kind = entry.dmcWave;
    if (kind === 'retained') {
        // enable then disable at once: the byte already in the sample buffer is still played, all 8 bits
        if (loads.length !== 2) return fail('ROM did not complete (expected 2 $4011 writes)');
        if (groups[0].length !== 8 || !alternates(groups[0])) return fail('expected exactly 8 alternating output steps (the retained buffer byte $55)');
        res.status = 'PASS';
        res.message = 'DMC enabled then disabled at once still output the 8 bits of the buffered byte (8 alternating steps, then silence)';
    } else if (kind === 'latency') {
        // 4 x (start marker, enable, stop marker, disable): what is played after a stop is a whole number of bytes
        if (loads.length !== 10) return fail('ROM did not complete (expected 10 $4011 writes)');
        for (let i = 1; i <= 8; i += 2) {
            const g = groups[i].concat(groups[i + 1]);     // from the start marker up to the next start marker
            if (g.length === 0 || g.length % 8 || !alternates(g)) return fail(`run ${(i + 1) / 2}: ${g.length} output steps, expected a non-zero multiple of 8 (whole bytes)`);
        }
        res.status = 'PASS';
        res.message = 'in all 4 runs the output continued for a whole number of bytes after the DMC was stopped (output unit independent of the $4015 stop)';
    } else if (kind === 'status') {
        // 17-byte sample: the $4015 bit 4 / DMC IRQ flag changes when the 17th byte is fetched, i.e. right after the last bit
        // of byte 15 reached the DAC (120 steps); bytes 16 and 17 (16 steps) are still played after the marker
        if (loads.length !== 3) return fail('ROM did not complete (expected 3 $4011 writes)');
        if (groups[0].length !== 120 || !alternates(groups[0])) return fail(`marker after ${groups[0].length} output steps, expected 120 (15 bytes)`);
        if (groups[1].length !== 16 || !alternates(groups[1])) return fail(`${groups[1].length} output steps after the marker, expected 16 (bytes 16 and 17)`);
        res.status = 'PASS';
        res.message = 'status/IRQ flag changed right after byte 15 (120 steps); bytes 16 and 17 (16 steps) still played after it';
    } else { res.status = 'ERROR'; res.message = 'unknown dmcWave kind ' + kind; }
    return res;
}

function runNestest(nes, entry) {
    const logFile = path.join(suiteDir, entry.log);
    const log = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).filter(l => l.trim());
    const re = /^([0-9A-F]{4})\s+(.*?)\s+A:([0-9A-F]{2}) X:([0-9A-F]{2}) Y:([0-9A-F]{2}) P:([0-9A-F]{2}) SP:([0-9A-F]{2}).*?CYC:(\d+)/;
    const cpu = nes.cpu;
    // Automation mode: initial state of the log (also resets the interrupt latches)
    cpu.PC = 0xC000; cpu.A = 0; cpu.X = 0; cpu.Y = 0; cpu.SP = 0xFD;
    cpu.setFlags(0x24); cpu.irqInhibit = 1; cpu.nmiPending = false; cpu.irqPending = false; cpu.cycles = 7;
    const hex = (v, n) => v.toString(16).toUpperCase().padStart(n, '0');
    const res = { frames: 0, lines: log.length };
    for (let i = 0; i < log.length; i++) {
        const m = re.exec(log[i]);
        if (!m) throw new Error('cannot parse nestest.log line ' + (i + 1));
        const exp = { pc: parseInt(m[1], 16), a: parseInt(m[3], 16), x: parseInt(m[4], 16), y: parseInt(m[5], 16), p: parseInt(m[6], 16), sp: parseInt(m[7], 16), cyc: +m[8] };
        const got = { pc: cpu.PC, a: cpu.A, x: cpu.X, y: cpu.Y, p: cpu.getFlags(), sp: cpu.SP, cyc: cpu.cycles };
        const diffs = [];
        if (exp.pc !== got.pc) diffs.push(`PC ${hex(exp.pc, 4)}/${hex(got.pc, 4)}`);
        if (exp.a !== got.a) diffs.push(`A ${hex(exp.a, 2)}/${hex(got.a, 2)}`);
        if (exp.x !== got.x) diffs.push(`X ${hex(exp.x, 2)}/${hex(got.x, 2)}`);
        if (exp.y !== got.y) diffs.push(`Y ${hex(exp.y, 2)}/${hex(got.y, 2)}`);
        if ((exp.p & 0xCF) !== (got.p & 0xCF)) diffs.push(`P ${hex(exp.p, 2)}/${hex(got.p, 2)}`); // bits 4/5 do not exist in the register
        if (exp.sp !== got.sp) diffs.push(`SP ${hex(exp.sp, 2)}/${hex(got.sp, 2)}`);
        if (exp.cyc !== got.cyc) diffs.push(`CYC ${exp.cyc}/${got.cyc}`);
        if (diffs.length) {
            // The mismatch shows in the state *before* line i, so the instruction on line i-1 is the culprit
            const prev = i > 0 ? log[i - 1] : '(initial state)';
            const pm = i > 0 ? re.exec(prev) : null;
            res.status = 'FAIL';
            res.matched = i;
            res.message = `first mismatch at log line ${i + 1} (expected/actual: ${diffs.join(', ')}); ` +
                `matched ${i}/${log.length} lines; caused by line ${i}: ${pm ? hex(parseInt(pm[1], 16), 4) + ' ' + pm[2].replace(/\s+/g, ' ') : prev}`;
            res.text = `expected: ${log[i]}\nactual:   ${hex(got.pc, 4)}  A:${hex(got.a, 2)} X:${hex(got.x, 2)} Y:${hex(got.y, 2)} P:${hex(got.p, 2)} SP:${hex(got.sp, 2)} CYC:${got.cyc}`;
            return res;
        }
        cpu.step();
    }
    const r2 = nes.ram[2], r3 = nes.ram[3];
    res.matched = log.length;
    res.text = `$02=${hex(r2, 2)} $03=${hex(r3, 2)}`;
    if (r2 === 0 && r3 === 0) { res.status = 'PASS'; res.message = `all ${log.length} trace lines match; $02=$00 $03=$00`; }
    else { res.status = 'FAIL'; res.message = `trace matches (${log.length} lines) but result bytes $02=$${hex(r2, 2)} $03=$${hex(r3, 2)} (expected 00 00)`; }
    return res;
}

// Minimal PNG writer (2x scaled) for the 256x240 framebuffer (0xAABBGGRR words)
function writePng(file, fb) {
    const zlib = require('zlib');
    const W = 256, H = 240, sc = 2;
    const raw = Buffer.alloc((W * sc * 3 + 1) * H * sc);
    let o = 0;
    for (let y = 0; y < H * sc; y++) {
        raw[o++] = 0;
        for (let x = 0; x < W * sc; x++) { const p = fb[((y / sc) | 0) * W + ((x / sc) | 0)]; raw[o++] = p & 255; raw[o++] = (p >> 8) & 255; raw[o++] = (p >> 16) & 255; }
    }
    const tbl = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; tbl[n] = c >>> 0; }
    const crc = b => { let r = 0xFFFFFFFF; for (const x of b) r = tbl[(r ^ x) & 255] ^ (r >>> 8); return (r ^ 0xFFFFFFFF) >>> 0; };
    const chunk = (type, data) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
    const ih = Buffer.alloc(13); ih.writeUInt32BE(W * sc, 0); ih.writeUInt32BE(H * sc, 4); ih[8] = 8; ih[9] = 2;
    fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// ---------------------------------------------------------------- run
function runEntry(code, entry) {
    const file = path.join(suiteDir, entry.path);
    if (!fs.existsSync(file)) return { status: 'ERROR', message: 'ROM file not found: ' + file, frames: 0 };
    if (/\.fds$/i.test(file) && !FDS_BIOS) return { status: 'SKIP', message: 'FDS image: no --fds-bios <file> / NES_FDS_BIOS given', frames: 0 };
    const limit = opts.frames ? parseInt(opts.frames, 10) : (entry.frames || DEFAULT_FRAMES);
    try {
        const nes = loadNes(code, file, entry);
        let res;
        switch (entry.method) {
            case 'nestest': res = runNestest(nes, entry); break;
            case 'screen': res = runScreen(nes, entry, limit); break;
            case 'visual': res = runVisual(nes, entry, limit); break;
            case 'dmcwave': res = runDmcWave(nes, entry, limit); break;
            default: res = runBlargg(nes, entry, limit);
        }
        if (opts.shots && (res.status === 'UNKNOWN' || res.status === 'TIMEOUT')) {
            fs.mkdirSync(opts.shots, { recursive: true });
            writePng(path.join(opts.shots, entry.key.replace(/[^A-Za-z0-9.]+/g, '_') + '.png'), nes.ppu.frameBuffer);
        }
        return res;
    } catch (e) {
        return { status: 'ERROR', message: String(e && e.message || e).split('\n')[0] + ' @ ' + String((e && e.stack || '').split('\n')[1] || '').trim(), frames: 0 };
    }
}

const code = loadJsSource(opts['core-root'] ? path.resolve(opts['core-root']) : ROOT);
const t0 = Date.now();
const results = [];
for (const e of selected) {
    const t = Date.now();
    const r = runEntry(code, e);
    r.path = e.key; r.group = e.group; r.method = e.method; r.ms = Date.now() - t;
    if (e.region) r.region = e.region;
    // expectedFail: the ROM tests behaviour the emulator deliberately does not model (e.g. the other MMC3
    // revision). A FAIL is then reported as XFAIL, an unexpected PASS as XPASS.
    if (e.expectedFail && r.status === 'FAIL') { r.status = 'XFAIL'; r.message = `expected (${e.expectedFail}): ` + (r.message || ''); }
    else if (e.expectedFail && r.status === 'PASS') { r.status = 'XPASS'; r.message = `unexpected pass (expectedFail: ${e.expectedFail}): ` + (r.message || ''); }
    results.push(r);
}
const elapsed = (Date.now() - t0) / 1000;

// ---------------------------------------------------------------- report
const STATUSES = ['PASS', 'FAIL', 'XFAIL', 'XPASS', 'ERROR', 'TIMEOUT', 'UNKNOWN', 'SKIP'];
const W = Math.max(...results.map(r => r.path.length), 10);
const MSG = opts.verbose ? 400 : 110;
const totals = {};
for (const g of [...new Set(results.map(r => r.group))]) {
    console.log(`\n== ${g} ==`);
    const tg = Object.fromEntries(STATUSES.map(s => [s, 0]));
    for (const r of results.filter(x => x.group === g)) {
        tg[r.status]++;
        console.log(`${r.status.padEnd(7)} ${r.path.padEnd(W)}  ${oneLine(r.message || '', MSG)}`);
        if (opts.verbose && r.text) console.log(r.text.split('\n').map(l => '          | ' + l).join('\n'));
    }
    totals[g] = tg;
    console.log(`-- ${g}: ` + STATUSES.filter(s => tg[s]).map(s => `${tg[s]} ${s}`).join(', ') + ` (of ${results.filter(x => x.group === g).length})`);
}
const all = Object.fromEntries(STATUSES.map(s => [s, results.filter(r => r.status === s).length]));
console.log(`\nTOTAL: ${results.length} ROMs - ` + STATUSES.map(s => `${all[s]} ${s}`).join(', ') + `   (${elapsed.toFixed(1)} s)`);

if (opts.json) {
    fs.writeFileSync(opts.json, JSON.stringify({ suiteDir: suiteDir.replace(/\\/g, '/'), totals, all, results: results.map(r => ({
        path: r.path, group: r.group, method: r.method, region: r.region, status: r.status, message: r.message, code: r.code,
        frames: r.frames, fb: r.fb, text: r.text, matched: r.matched }))
    }, null, 2));
    console.log('wrote ' + opts.json);
}

// ---------------------------------------------------------------- baseline / compare
let exitCode = 0;
if (opts['update-baseline']) {
    const file = path.resolve(opts.baseline || DEFAULT_BASELINE);
    let base = { _comment: 'Status per test ROM as recorded by tools/testroms.js --update-baseline', results: {} };
    if (fs.existsSync(file)) { try { base = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* overwrite */ } }
    if (!opts.filter && !opts.group) base.results = {};
    for (const r of results) base.results[r.path] = r.status;
    base.results = Object.fromEntries(Object.entries(base.results).sort(([a], [b]) => (a < b ? -1 : 1)));
    fs.writeFileSync(file, JSON.stringify(base, null, 2) + '\n');
    console.log(`baseline written: ${file} (${Object.keys(base.results).length} ROMs)`);
}
if (opts.compare) {
    const base = JSON.parse(fs.readFileSync(path.resolve(opts.compare), 'utf8')).results;
    const regress = [], improve = [], fresh = [], skipped = [];
    for (const r of results) {
        const b = base[r.path];
        if (b === undefined) fresh.push(r);
        else if (r.status === 'SKIP') skipped.push(r);   // e.g. FDS without BIOS: not a regression
        else if (b === 'PASS' && r.status !== 'PASS') regress.push(r);
        else if (b !== 'PASS' && r.status === 'PASS') improve.push(r);
    }
    console.log(`\ncompare with ${opts.compare}:`);
    for (const r of improve) console.log(`  IMPROVED   ${r.path} (${base[r.path]} -> PASS)`);
    for (const r of fresh) console.log(`  NEW (not in baseline) ${r.path}: ${r.status}`);
    for (const r of skipped) console.log(`  SKIPPED    ${r.path}: ${r.message}`);
    for (const r of regress) console.log(`  REGRESSION ${r.path}: PASS -> ${r.status}: ${oneLine(r.message || '', 160)}`);
    console.log(regress.length ? `${regress.length} REGRESSION(S)` : `no regressions (${improve.length} improvement(s))`);
    if (regress.length) exitCode = 1;
}
if (opts.strict && all.PASS + all.XFAIL + all.SKIP !== results.length) exitCode = 1;
process.exit(exitCode);
