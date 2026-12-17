'use strict';
// Synthetic, spec-driven self-test for the Famicom Disk System (MapperFDS in js/mappers.js).
// Run from the project root:  node tools/fds-selftest.js
// Needs NO real BIOS: a fake 8 KB BIOS of our own bytes is used (reset vector -> endless loop).
// Expected values are written out from the NESdev wiki rules ("Family Computer Disk System",
// "FDS disk format", "FDS file format", "FDS audio"), independently of the implementation.
// Exit code != 0 on failure.
const path = require('path');
const { loadJsSource, newNES } = require('./lib-load');

// --core-root <dir>: test <dir>/js instead (e.g. a deliberately broken copy, to check that the tests notice)
const ci = process.argv.indexOf('--core-root');
const CODE = loadJsSource(ci > 0 ? path.resolve(process.argv[ci + 1]) : path.resolve(__dirname, '..'));

let failures = 0, checks = 0;
function eq(actual, expected, msg) {
    checks++;
    if (actual !== expected) {
        failures++;
        if (failures < 60) console.log(`FAIL ${msg}: got ${actual}, expected ${expected}`);
    }
}
function ok(cond, msg) { eq(!!cond, true, msg); }
function throwsWith(fn, re, msg) {
    checks++;
    try { fn(); } catch (e) { if (re.test(String(e.message))) return e; failures++; console.log(`FAIL ${msg}: wrong error ${e.message}`); return e; }
    failures++; console.log(`FAIL ${msg}: no error thrown`);
    return null;
}

// ---- fake BIOS: $E000 JMP $E000 (reset), $E010 IRQ: LDA $4030 / INC $00 / RTI, $E020 NMI: RTI ----
function fakeBios() {
    const b = new Uint8Array(8192);
    b.set([0x4C, 0x00, 0xE0], 0x0000);
    b.set([0xAD, 0x30, 0x40, 0xE6, 0x00, 0x40], 0x0010);
    b[0x0020] = 0x40;
    b.set([0x20, 0xE0, 0x00, 0xE0, 0x10, 0xE0], 0x1FFA);   // NMI $E020, RESET $E000, IRQ $E010
    return b;
}

// ---- synthetic disk side: disk info, file amount, one file (header + data), per the FDS disk format ----
const FILE_SIZE = 300;
function makeSide(sideNo, seed) {
    const s = new Uint8Array(65500);
    let o = 0;
    s[o] = 1; for (let i = 0; i < 14; i++) s[o + 1 + i] = '*NINTENDO-HVC*'.charCodeAt(i);
    s[o + 0x15] = sideNo; o += 56;
    s[o] = 2; s[o + 1] = 1; o += 2;
    s[o] = 3; s[o + 1] = 0; s[o + 2] = 0;
    for (let i = 0; i < 8; i++) s[o + 3 + i] = 'TESTFILE'.charCodeAt(i);
    s[o + 11] = 0x00; s[o + 12] = 0x60; s[o + 13] = FILE_SIZE & 255; s[o + 14] = FILE_SIZE >> 8; s[o + 15] = 0; o += 16;
    s[o] = 4; let x = seed >>> 0;
    for (let i = 1; i <= FILE_SIZE; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; s[o + i] = x & 255; }
    return s;
}
function withHeader(sides) {
    const out = new Uint8Array(16 + sides.length * 65500);
    out.set([0x46, 0x44, 0x53, 0x1A, sides.length]);
    sides.forEach((s, i) => out.set(s, 16 + i * 65500));
    return out;
}
function rawImage(sides) {
    const out = new Uint8Array(sides.length * 65500);
    sides.forEach((s, i) => out.set(s, i * 65500));
    return out;
}
// Independent bitwise CRC-16/KERMIT (reflected 0x1021, init 0, no xor-out)
function kermit(bytes) {
    let crc = 0;
    for (const b of bytes) { crc ^= b; for (let k = 0; k < 8; k++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1; }
    return crc;
}

function boot(image) {
    const nes = newNES(CODE);
    nes.setFdsBios(fakeBios());
    nes.loadROM(image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength), { name: 'test.fds' });
    return nes;
}
// Bus access at CPU cycle c (the mapper syncs itself to the access cycle)
function wr(nes, c, addr, v) { nes.cpu.cycles = c; nes.mapper.cpuWrite(addr, v); }
// Bus read "now": in the cycle whose tick the mapper has just run
function rdNow(nes, addr) { nes.cpu.cycles = nes.mapper.clock - 1; return nes.cpuRead(addr); }
const irq = nes => (nes.cpu.irqLine & 4) !== 0;

const SIDE_A = makeSide(0, 1234), SIDE_B = makeSide(1, 999);

// ============================================================================
function testParsing() {
    const nes = newNES(CODE);
    const img = withHeader([SIDE_A, SIDE_B]);
    throwsWith(() => nes.loadROM(img.buffer, { name: 'x.fds' }), /BIOS/, 'FDS without BIOS fails with a BIOS message');
    const e = (() => { try { nes.loadROM(img.buffer, {}); } catch (err) { return err; } return null; })();
    eq(e && e.code, 'FDS_BIOS_MISSING', 'error code FDS_BIOS_MISSING');
    throwsWith(() => nes.setFdsBios(new Uint8Array(4096)), /8192/, 'BIOS of wrong length rejected');

    const MF = boot(img).mapper.constructor;
    let sides = MF.parseImage(withHeader([SIDE_A, SIDE_B]));
    eq(sides.length, 2, 'fwNES header: 2 sides');
    eq(sides[1][0x15], 1, 'side B data');
    sides = MF.parseImage(rawImage([SIDE_A, SIDE_B]));
    eq(sides && sides.length, 2, 'headerless image: 2 sides');
    eq(sides[0][1], 0x2A, 'headerless: side A starts with *NINTENDO-HVC*');
    eq(MF.parseImage(new Uint8Array(40976)), null, 'not FDS -> null');
    const ines = new Uint8Array(32); ines.set([0x4E, 0x45, 0x53, 0x1A]);
    eq(MF.parseImage(ines), null, 'iNES header -> null');
    // header side count larger than the data: clamp
    const short = withHeader([SIDE_A]); short[4] = 3;
    eq(MF.parseImage(short).length, 1, 'side count clamped to the data');

    const n1 = boot(withHeader([SIDE_A, SIDE_B])), n2 = boot(rawImage([SIDE_A, SIDE_B]));
    eq(n1.fdsSideCount(), 2, 'fdsSideCount (header)');
    eq(n2.fdsSideCount(), 2, 'fdsSideCount (raw)');
    eq(n1.fdsCurrentSide(), 0, 'side A inserted at power-on');
    ok(n1.isFDS(), 'isFDS');
    eq(n1.mapper.id, 20, 'mapper id 20');
    eq(n1.cpu.PC, 0xE000, 'CPU starts at the BIOS reset vector');
    // memory map
    const m = n1.mapper;
    m.cpuWrite(0x6000, 0x11); m.cpuWrite(0xDFFF, 0x22); m.cpuWrite(0xE000, 0x33);
    eq(m.cpuRead(0x6000), 0x11, 'PRG RAM $6000'); eq(m.cpuRead(0xDFFF), 0x22, 'PRG RAM $DFFF');
    eq(m.prgRam.length, 32768, '32 KB PRG RAM');
    eq(m.cpuRead(0xE000), 0x4C, 'BIOS at $E000 (not writable)');
    m.ppuWrite(0x1234, 0x5A); eq(m.ppuRead(0x1234), 0x5A, '8 KB CHR RAM');
}

// ============================================================================
function testStreamLayout() {
    const nes = boot(withHeader([SIDE_A]));
    const MF = nes.mapper.constructor;
    const st = MF.buildStream(SIDE_A);
    // 28300 bits of gap before the first block (3537 zero bytes), then start mark $80
    let firstNonZero = st.findIndex(b => b !== 0);
    eq(firstNonZero, 3537, 'lead-in gap 3537 bytes (28300 bits)');
    const blocks = [[0, 56], [56, 2], [58, 16], [74, 1 + FILE_SIZE]];
    let p = firstNonZero;
    blocks.forEach(([off, len], i) => {
        eq(st[p], 0x80, `block ${i + 1} start mark`);
        let same = true;
        for (let k = 0; k < len; k++) if (st[p + 1 + k] !== SIDE_A[off + k]) same = false;
        ok(same, `block ${i + 1} data`);
        const crc = kermit([0x80, ...SIDE_A.subarray(off, off + len)]);
        eq(st[p + 1 + len] | (st[p + 2 + len] << 8), crc, `block ${i + 1} CRC-16/KERMIT incl. start mark (LE)`);
        eq(kermit(st.subarray(p, p + len + 3)), 0, `block ${i + 1} CRC residue 0`);
        p += 1 + len + 2;
        let gap = 0;
        while (p < st.length && st[p] === 0) { gap++; p++; }
        if (i < 3) eq(gap, 122, `gap after block ${i + 1}: 122 bytes (976 bits)`);
        else ok(p === st.length, 'rest of the side is zero');
    });
    ok(st.length >= 65500 + 3537, 'stream holds a whole side');
    // round trip: stream -> side
    const back = MF.decodeStream(st);
    let same = back.length === 65500;
    for (let i = 0; i < 65500; i++) if (back[i] !== SIDE_A[i]) { same = false; break; }
    ok(same, 'decodeStream(buildStream(side)) == side');
}

// ============================================================================
// Timer: reload R, enable written in cycle w -> IRQ in the tick of cycle w+R+1 (counter
// decrements every cycle, IRQ when it is 0); repeat reloads; $4030 read / $4022 / $4023 acknowledge.
function testTimer() {
    const nes = boot(withHeader([SIDE_A]));
    const m = nes.mapper;
    wr(nes, 100, 0x4023, 0x83);
    for (const R of [0, 1, 5, 100, 1000, 0x1234]) {
        const w = 10000;
        wr(nes, w - 10, 0x4020, R & 255); wr(nes, w - 9, 0x4021, R >> 8);
        wr(nes, w, 0x4022, 0x02);              // enable, no repeat
        m.advance(w + R + 1);                  // ticks of cycles <= w+R
        ok(!irq(nes), `R=${R}: no IRQ before cycle w+R+1`);
        m.advance(w + R + 2);
        ok(irq(nes), `R=${R}: IRQ in cycle w+R+1`);
        eq(rdNow(nes, 0x4030) & 1, 1, `R=${R}: $4030 bit 0 set`);
        ok(!irq(nes), `R=${R}: $4030 read acknowledges`);
        m.advance(w + 3 * R + 20);
        ok(!irq(nes), `R=${R}: no repeat without the repeat bit`);
        wr(nes, w + 3 * R + 30, 0x4022, 0x00);
    }
    // repeat: fires every R+1 cycles
    const R = 50, w = 200000;
    wr(nes, w - 2, 0x4020, R); wr(nes, w - 1, 0x4021, 0);
    wr(nes, w, 0x4022, 0x03);
    const fires = [];
    for (let c = w + 1; c < w + 1 + 5 * (R + 1); c++) {
        m.advance(c + 1);
        if (irq(nes)) { fires.push(c); nes.cpu.cycles = c; nes.cpuRead(0x4030); }
    }
    eq(fires.join(','), [1, 2, 3, 4, 5].map(k => w + k * (R + 1)).join(','), 'repeat: IRQ every R+1 cycles');
    // $4022 with bit1 clear stops and acknowledges
    m.advance(w + 6 * (R + 1) + 1);
    ok(irq(nes), 'repeat still running');
    wr(nes, w + 6 * (R + 1) + 2, 0x4022, 0x00);
    ok(!irq(nes), '$4022 enable=0 acknowledges');
    m.advance(w + 20 * (R + 1));
    ok(!irq(nes), '$4022 enable=0 stops the counter');
    // writes to $4020/$4021 do not acknowledge; $4023 bit0 = 0 acknowledges and stops
    wr(nes, 300000, 0x4020, 0); wr(nes, 300001, 0x4022, 0x03);
    m.advance(300003); ok(irq(nes), 'R=0 + repeat: IRQ');
    wr(nes, 300003, 0x4020, 7); wr(nes, 300004, 0x4021, 0); ok(irq(nes), '$4020/$4021 do not acknowledge');
    wr(nes, 300005, 0x4023, 0x82); ok(!irq(nes), '$4023 bit0=0 acknowledges');
    m.advance(300100); ok(!irq(nes), '$4023 bit0=0 stops the timer');
    wr(nes, 300101, 0x4022, 0x02); m.advance(300200); ok(!irq(nes), '$4022 ignored while disk I/O disabled');
    wr(nes, 300201, 0x4023, 0x83);
    // the reload value survives an IRQ and is not reset by $4022=0
    wr(nes, 300300, 0x4020, 9); wr(nes, 300301, 0x4021, 0); wr(nes, 300302, 0x4022, 0x02);
    m.advance(300302 + 9 + 2); ok(irq(nes), 'reload 9 fires'); rdNow(nes, 0x4030);
    wr(nes, 300400, 0x4022, 0x00); wr(nes, 300500, 0x4022, 0x02);
    m.advance(300500 + 9 + 1); ok(!irq(nes), 'reload kept: not yet'); m.advance(300500 + 9 + 2); ok(irq(nes), 'reload kept: fires after R+1');
}

// CPU integration: the IRQ is taken after the instruction whose poll (end of its second-to-last cycle)
// is at or after the assertion cycle - checked with a NOP slide in PRG RAM and the BIOS IRQ handler.
function testTimerCpu() {
    for (const R of [10, 11, 12, 13, 40]) {
        const nes = boot(withHeader([SIDE_A]));
        const m = nes.mapper, cpu = nes.cpu;
        // $6000: LDA #lo STA $4020 LDA #0 STA $4021 LDA #$83 STA $4023 CLI LDA #2 STA $4022 NOP...
        const prog = [0xA9, R, 0x8D, 0x20, 0x40, 0xA9, 0x00, 0x8D, 0x21, 0x40, 0xA9, 0x83, 0x8D, 0x23, 0x40, 0x58,
            0xA9, 0x02, 0x8D, 0x22, 0x40];
        m.prgRam.set(prog, 0); m.prgRam.fill(0xEA, prog.length, 0x400);
        cpu.PC = 0x6000;
        let wCycle = -1, taken = -1, ends = [];
        for (let i = 0; i < 200 && taken < 0; i++) {
            const pc = cpu.PC;
            if (pc === 0x6000 + prog.length - 3) wCycle = cpu.cycles + 3;   // STA abs: the write is its 4th cycle
            cpu.step(); m.cpuClock();
            ends.push(cpu.cycles);
            if (cpu.PC === 0xE010) taken = i;
        }
        const f = wCycle + R + 1;                                  // assertion cycle
        // IRQ sequence starts after the first instruction end e with e - 2 >= f
        const firstEnd = ends.find(e => e - 2 >= f && e > wCycle);
        const seqEnd = ends[taken];
        eq(seqEnd - firstEnd, 7, `R=${R}: IRQ taken after the first instruction polling at/after the assertion`);
    }
}

// ============================================================================
// Drive + transfers on a synthetic disk: ready flag after spin-up, $80 start mark ends the gap without
// a transfer, then one byte every 149 1/3 CPU cycles (1792 master clocks) with the transfer IRQ,
// CRC check after the two CRC bytes.
function readBlocks(nes, startCycle, nBytesList, opts) {
    const m = nes.mapper;
    opts = opts || {};
    let c = startCycle;
    const out = [], times = [];
    const crcFlags = [];
    for (const n of nBytesList) {
        const bytes = [];
        wr(nes, c, 0x4025, 0xE5);                  // IRQ on, CRC enable, read, motor on, scan
        while (bytes.length < n + 2) {
            c++;
            m.advance(c);
            if (irq(nes)) {
                times.push(c);
                nes.cpu.cycles = c;
                const st = nes.cpuRead(0x4030);
                ok(st & 0x80, 'byte transfer flag in $4030 bit 7');
                ok(irq(nes), '$4030 read does not acknowledge the transfer IRQ');
                bytes.push(nes.cpuRead(0x4031));
                ok(!irq(nes), '$4031 read acknowledges the transfer IRQ');
                eq(nes.cpuRead(0x4030) & 0x80, 0, '$4031 read clears the transfer flag');
                if (bytes.length === n) wr(nes, c, 0x4025, 0xF5);   // CRC transfer for the last 2 bytes
            }
        }
        nes.cpu.cycles = c;
        crcFlags.push(nes.cpuRead(0x4030) & 0x10);
        out.push(bytes);
        wr(nes, c, 0x4025, 0xA5);                  // CRC/transfer disabled between blocks
    }
    return { blocks: out, times, crcFlags, cycle: c };
}

function testRead() {
    const nes = boot(withHeader([SIDE_A, SIDE_B]));
    const m = nes.mapper;
    wr(nes, 10, 0x4023, 0x83);
    nes.cpu.cycles = 20;
    eq(nes.cpuRead(0x4032) & 7, 2, '$4032 disk in, not ready, not protected while the motor is off');
    eq(nes.cpuRead(0x4033) & 0x80, 0, '$4033 battery bit reads 0 with the motor off');
    wr(nes, 100, 0x4025, 0x25);                    // motor on, scan, read
    nes.cpu.cycles = 101;
    eq(nes.cpuRead(0x4033) & 0x80, 0x80, '$4033 battery good with the motor on');
    eq(nes.cpuRead(0x4032) & 2, 2, 'not ready during spin-up');
    m.advance(100 + 60000);
    nes.cpu.cycles = 100 + 60000;
    eq(nes.cpuRead(0x4032) & 2, 0, 'ready after spin-up');
    const r = readBlocks(nes, 100 + 60000, [56, 2, 16, 1 + FILE_SIZE]);
    const exp = [[0, 56], [56, 2], [58, 16], [74, 1 + FILE_SIZE]];
    r.blocks.forEach((b, i) => {
        const [off, len] = exp[i];
        let same = true;
        for (let k = 0; k < len; k++) if (b[k] !== SIDE_A[off + k]) same = false;
        ok(same, `read block ${i + 1}: data`);
        const crc = kermit([0x80, ...SIDE_A.subarray(off, off + len)]);
        eq(b[len] | (b[len + 1] << 8), crc, `read block ${i + 1}: CRC bytes`);
        eq(r.crcFlags[i], 0, `read block ${i + 1}: $4030 bit 4 (CRC ok)`);
    });
    eq(r.blocks[0][0], 1, 'first byte after the start mark is the block code');
    // byte spacing: 149 1/3 cycles -> any 3 consecutive bytes of one block span exactly 448 cycles
    const d = []; for (let i = 1; i < 58; i++) d.push(r.times[i] - r.times[i - 1]);
    ok(d.every(x => x === 149 || x === 150), 'byte interval 149 or 150 cycles');
    eq(r.times[57] - r.times[0], 19 * 448, '57 intervals = 19 * 448 cycles (149 1/3 per byte)');

    // corrupt a data byte in the stream -> CRC error flag
    const n2 = boot(withHeader([SIDE_A]));
    n2.mapper.streams[0][3537 + 1 + 20] ^= 0x55;
    wr(n2, 10, 0x4023, 0x83); wr(n2, 100, 0x4025, 0x25); n2.mapper.advance(60100);
    const r2 = readBlocks(n2, 60100, [56]);
    eq(r2.crcFlags[0], 0x10, 'corrupted block: $4030 bit 4 (CRC error)');

    // transfer flag without IRQ enable (polling), no transfers while $4025 bit 6 = 0
    const n3 = boot(withHeader([SIDE_A]));
    wr(n3, 10, 0x4023, 0x83); wr(n3, 100, 0x4025, 0x25); n3.mapper.advance(60100);
    n3.mapper.advance(60100 + 4000 * 150);
    n3.cpu.cycles = 60100 + 4000 * 150;
    eq(n3.cpuRead(0x4030) & 0x80, 0, 'no transfer flag while $4025 bit 6 = 0');
    wr(n3, 60100 + 4000 * 150, 0x4025, 0x65);      // CRC/transfer on, IRQ off
    n3.mapper.advance(60100 + 4100 * 150);
    n3.cpu.cycles = 60100 + 4100 * 150;
    ok(n3.cpuRead(0x4030) & 0x80, 'transfer flag set (polling, no IRQ)');
    ok(!irq(n3), 'no IRQ with $4025 bit 7 = 0');
    // motor off -> not ready, the head stays where it is
    wr(n3, 60100 + 4101 * 150, 0x4025, 0x26);
    n3.cpu.cycles = 60100 + 4102 * 150;
    eq(n3.cpuRead(0x4032) & 2, 2, 'motor off: not ready');
    ok(n3.mapper.pos > 4000, 'motor off: head stays in the middle of the side');
    // mirroring via $4025 bit 3
    wr(n3, 1e6, 0x4025, 0x2E); eq(n3.mapper.mirroring, 0, '$4025 bit3=1: horizontal mirroring');
    wr(n3, 1e6 + 1, 0x4025, 0x26); eq(n3.mapper.mirroring, 1, '$4025 bit3=0: vertical mirroring');
    eq(n3.cpuRead(0x4030) & 0x08, 0, '$4030 bit 3 mirrors $4025 bit 3');
    // end of the side: ready flag back to 1, $4030 bit 6
    const n4 = boot(withHeader([SIDE_A]));
    wr(n4, 10, 0x4023, 0x83); wr(n4, 100, 0x4025, 0x25);
    const len = n4.mapper.streams[0].length;
    n4.mapper.advance(100 + 50000 + Math.ceil((len + 2) * 448 / 3) + 10);
    n4.cpu.cycles = n4.mapper.clock;
    eq(n4.cpuRead(0x4032) & 2, 2, 'end of side: not ready');
    eq(n4.cpuRead(0x4030) & 0x40, 0x40, 'end of side: $4030 bit 6 (end of head)');
}

// Drive mechanics: return of the head (16 cycles per byte), automatic next pass, scan dropped, motor stopped
function testDrive() {
    const SPIN = 50000, RET = 16, pass = len => Math.ceil(len * 448 / 3);
    const at = (nes, c) => { nes.mapper.advance(c); nes.cpu.cycles = c - 1; };       // reads then see the ticks of all cycles < c
    const notReady = nes => nes.cpuRead(0x4032) & 2;
    const start = () => { const n = boot(withHeader([SIDE_A])); wr(n, 10, 0x4023, 0x03); return n; };
    // one whole pass, then the head returns and the next pass starts with scan still set
    let nes = start(), m = nes.mapper;
    const len = m.streams[0].length;
    wr(nes, 100, 0x4025, 0x25);
    const begin = 100 + 1 + SPIN, end = begin + pass(len);
    at(nes, begin - 1); ok(notReady(nes), 'not ready one cycle before the start of the pass');
    at(nes, begin); ok(!notReady(nes), 'ready when the pass starts');
    at(nes, end - 1); ok(!notReady(nes), 'ready up to the last byte');
    at(nes, end); ok(notReady(nes), 'not ready from the end of the side on');
    eq(nes.cpuRead(0x4030) & 0x40, 0x40, 'end of head flag');
    at(nes, end + RET * len - 1); ok(notReady(nes), 'not ready while the head returns');
    at(nes, end + RET * len + 1); ok(!notReady(nes), 'next pass: ready again by itself');
    eq(nes.cpuRead(0x4030) & 0x40, 0, 'next pass: end of head flag clear');
    const r = readBlocks(nes, end + RET * len + 1, [56]);
    eq(r.blocks[0].slice(0, 56).join(), Array.from(SIDE_A.subarray(0, 56)).join(), 'next pass delivers the first block again');
    // transfers go on past the end (BIOS: truncated file detection)
    nes = start(); wr(nes, 100, 0x4025, 0x25); at(nes, end - 100000); wr(nes, end - 100000, 0x4025, 0x65);
    nes.mapper.gapEnded = true;
    at(nes, end + 1000); nes.cpuRead(0x4031); at(nes, end + 1200); eq(nes.cpuRead(0x4030) & 0x80, 0x80, 'byte transfers continue past the end');
    // motor stopped at byte ~1000: restart = spin-up + return from there
    nes = start(); m = nes.mapper; wr(nes, 100, 0x4025, 0x25); at(nes, begin + pass(1000));
    eq(m.pos, 1000, 'head position after 1000 bytes');
    let c = begin + pass(1000); wr(nes, c, 0x4025, 0x26); at(nes, c + 500000); eq(m.pos, 1000, 'motor off: the head does not move');
    c += 500000; wr(nes, c, 0x4025, 0x27); wr(nes, c + 10, 0x4025, 0x25);       // motor on, then scan (BIOS order)
    at(nes, c + 1 + SPIN + 1000 * RET - 1); ok(notReady(nes), 'restart: not ready while the head returns');
    at(nes, c + 1 + SPIN + 1000 * RET + 1); ok(!notReady(nes), 'restart: ready after spin-up and return'); ok(m.pos <= 1, 'restart: head at the start');
    // motor on without scan: the head waits at the start; scan starts the pass at once
    nes = start(); m = nes.mapper; wr(nes, 100, 0x4025, 0x27); at(nes, 300000); ok(notReady(nes), 'no scan: not ready'); eq(m.pos, 0, 'no scan: head waits');
    wr(nes, 300000, 0x4025, 0x25); at(nes, 300002); ok(!notReady(nes), 'scan with the motor at speed: ready at once');
    // scan dropped in the middle: not ready, no transfers, the head goes on to the end; scan again continues there
    at(nes, 300001 + pass(5000)); c = m.clock; const p0 = m.pos;
    wr(nes, c, 0x4025, 0x67); nes.cpuRead(0x4031); at(nes, c + pass(100)); ok(notReady(nes), 'scan dropped: not ready');
    eq(m.pos - p0, 100, 'scan dropped: the head keeps moving'); eq(nes.cpuRead(0x4030) & 0x80, 0, 'scan dropped: no transfers');
    wr(nes, m.clock, 0x4025, 0x25); nes.cpu.cycles = m.clock; ok(!notReady(nes), 'scan set again before the end: ready'); ok(m.pos >= p0 + 100, '... in the middle of the side');
    wr(nes, m.clock, 0x4025, 0x27); at(nes, m.clock + pass(len) + RET * len + 10); eq(m.pos, 0, 'scan dropped: head back at the start'); ok(notReady(nes), '... and waiting');
    // stepping one cycle at a time gives the same as one large step
    const a = start(), b = start();
    for (const n of [a, b]) { n.mapper.streams[0] = n.mapper.streams[0].slice(0, 400); wr(n, 100, 0x4025, 0x65); }
    const T = 100 + SPIN + 3 * (pass(400) + 400 * RET) + 777;
    for (let k = 101; k <= T; k++) a.mapper.advance(k);
    b.mapper.advance(T);
    for (const k of ['pos', 'headReturn', 'byteTimer', 'atEnd', 'scanning']) eq(a.mapper[k], b.mapper[k], `single steps = one step: ${k}`);
    // savestate while the head returns
    nes = start(); wr(nes, 100, 0x4025, 0x25); at(nes, end + 5000);
    const u = start(); u.loadState(JSON.parse(JSON.stringify(nes.saveState())));
    at(u, end + RET * len - 1); ok(notReady(u), 'loaded: still returning'); at(u, end + RET * len + 1); ok(!notReady(u), 'loaded: next pass at the same cycle');
}

// DRAM refresh watchdog: 4096 CPU cycles after $4023 bit 0 := 1 without free cycles -> $4030 bit 1 + IRQ ($4023 bit 7)
function testWatchdog() {
    const run = (body, enable, cycles) => {
        const nes = boot(withHeader([SIDE_A])), m = nes.mapper, cpu = nes.cpu;
        const prog = [0xA9, 0x00, 0x8D, 0x23, 0x40, 0xA9, enable, 0x8D, 0x23, 0x40, 0x58, ...body];   // $4023 := 0, := enable; CLI
        const loop = 0x6000 + prog.length - body.length;
        prog.push(0x4C, loop & 255, loop >> 8);
        m.prgRam.set(prog, 0);
        cpu.PC = 0x6000; nes.ram[0] = 0;
        let w = -1, irqAt = -1;
        const orig = m.updateIrq;
        m.updateIrq = function () { if (this.wdIrq && irqAt < 0) irqAt = this.clock - 1; orig.call(this); };
        while (cpu.cycles < (w < 0 ? 1e9 : w + cycles)) {
            if (cpu.PC === 0x6007 && w < 0) w = cpu.cycles + 3;
            cpu.step();
        }
        return { nes, w, irqAt, count: nes.ram[0] };
    };
    let r = run([], 0x83, 4200);
    eq(r.irqAt - r.w, 4096, 'JMP * in PRG RAM: watchdog IRQ after 4096 cycles');
    eq(r.count, 1, '... taken by the CPU and acknowledged by reading $4030');
    r = run([0xEE, 0x00, 0x90], 0x83, 4200);            // INC $9000: the writes at $8000-$DFFF count as RAM cycles too
    eq(r.irqAt - r.w, 4096, 'INC $9000 loop: every cycle is a PRG RAM cycle');
    eq(run([0xA5, 0x00], 0x83, 100000).irqAt, -1, 'one zero page access per loop keeps the refresh going');
    r = run([], 0x03, 20000);
    eq(r.irqAt, -1, '$4023 bit 7 = 0: no IRQ'); eq(r.nes.cpuRead(0x4030) & 2, 0, '... and no flag');
    // flag and acknowledge
    const mk = () => { const n = boot(withHeader([SIDE_A])); wr(n, 10, 0x4023, 0x83); n.mapper.ramAt.forEach((v, i, a) => { a[i] = -1; });
        for (let c = 11; c < 11 + 4096; c++) { n.mapper.ramAt[c & 1023] = c; n.mapper.advance(c + 1); } n.cpu.cycles = n.mapper.clock - 1; return n; };
    let n = mk(); ok(irq(n), 'IRQ line'); eq(n.cpuRead(0x4030) & 2, 2, '$4030 bit 1'); ok(!irq(n), '$4030 read acknowledges'); eq(n.cpuRead(0x4030) & 2, 0, 'bit 1 cleared');
    n = mk(); n.cpuWrite(0x4023, 0x03); ok(!irq(n), '$4023 bit 7 := 0 acknowledges');
    n = mk(); n.cpuWrite(0x4023, 0x82); ok(!irq(n), '$4023 bit 0 := 0 acknowledges'); eq(n.mapper.wdTimer, 4095, '... and resets the timer');
    // 128 free cycles reload the timer with 3245
    n = boot(withHeader([SIDE_A])); wr(n, 10, 0x4023, 0x83); n.mapper.advance(11 + 127); eq(n.mapper.wdTimer, 4095 - 127, '127 free cycles');
    n.mapper.advance(11 + 128); eq(n.mapper.wdTimer, 3245, '128 free cycles: reload');
    // state
    n = mk(); const u = boot(withHeader([SIDE_A])); u.loadState(JSON.parse(JSON.stringify(n.saveState()))); ok(irq(u), 'pending watchdog IRQ survives a state');
}

// ============================================================================
function testSides() {
    const nes = boot(withHeader([SIDE_A, SIDE_B]));
    const m = nes.mapper;
    wr(nes, 10, 0x4023, 0x83);
    nes.cpu.cycles = 20;
    eq(nes.cpuRead(0x4032) & 5, 0, 'disk inserted, writable');
    nes.fdsEject();
    eq(nes.fdsCurrentSide(), -1, 'eject: no side');
    eq(nes.cpuRead(0x4032) & 7, 7, 'eject: $4032 no disk, not ready, protected');
    ok(nes.fdsInsert(1), 'insert side B');
    eq(nes.fdsCurrentSide(), 1, 'insert while ejected is immediate');
    eq(nes.cpuRead(0x4032) & 1, 0, 'side B inserted');
    ok(!nes.fdsInsert(5), 'invalid side rejected');
    // swap while a disk is in: out for ~0.56 s, then the new side
    nes.cpu.cycles = 1000;
    nes.fdsInsert(0);
    eq(nes.fdsCurrentSide(), -1, 'swap: disk out first');
    m.advance(1000 + 900000);
    nes.cpu.cycles = 1000 + 900000;
    eq(nes.cpuRead(0x4032) & 1, 1, 'swap: still out after 0.5 s');
    m.advance(1000 + 1000001);
    nes.cpu.cycles = 1000 + 1000001;
    eq(nes.cpuRead(0x4032) & 1, 0, 'swap: new side in after the delay');
    eq(nes.fdsCurrentSide(), 0, 'swap: side A');
    // the new side's data is read
    wr(nes, 2000000, 0x4025, 0x25); m.advance(2000000 + 50001);
    nes.fdsEject(); nes.fdsInsert(1);
    wr(nes, 2100000, 0x4025, 0x26); wr(nes, 2100001, 0x4025, 0x25); m.advance(2100001 + 50001);
    const r = readBlocks(nes, 2100001 + 50001, [56]);
    eq(r.blocks[0][0x15], 1, 'reading side B gives side B data');
}

// ============================================================================
// Write mode, like the BIOS appends a file: after the last block, switch to write mode, gap (bit 6 = 0
// writes zeros), start mark $80, block bytes via $4024 on each transfer, then $4025 bit 4 -> the CRC.
function writeBlock(nes, c, bytes, gapBytes) {
    const m = nes.mapper;
    wr(nes, c, 0x4024, 0x00);
    wr(nes, c, 0x4025, 0xA1);                      // IRQ, write mode, motor on, scan, bit 6 = 0: gap
    let n = 0;
    while (n < gapBytes) { c++; m.advance(c); if (irq(nes)) { n++; wr(nes, c, 0x4024, 0x00); } }
    wr(nes, c, 0x4024, 0x80);
    wr(nes, c, 0x4025, 0xE1);                      // bit 6 = 1: data
    const queue = bytes.slice();
    let sent = -1;                                 // -1: start mark not yet out
    for (;;) {
        c++; m.advance(c);
        if (!irq(nes)) continue;
        if (sent >= 0 && sent === queue.length - 1) break;   // last byte went out
        sent++;
        wr(nes, c, 0x4024, queue[sent]);
    }
    wr(nes, c, 0x4025, 0xF1);                      // CRC transfer: the next two bytes are the CRC
    m.advance(c + 2 * 150 + 1);
    c += 2 * 150 + 1;
    wr(nes, c, 0x4025, 0x26);                      // motor off
    return c;
}

function testWrite() {
    const nes = boot(withHeader([SIDE_A, SIDE_B]));
    const m = nes.mapper;
    eq(nes.getDiskChanges(), null, 'fresh disk: no changes');
    wr(nes, 10, 0x4023, 0x83);
    wr(nes, 100, 0x4025, 0x25); m.advance(100 + 60000);
    const r = readBlocks(nes, 100 + 60000, [56, 2, 16, 1 + FILE_SIZE]);
    eq(nes.fdsWriteCount(), 0, 'no writes yet');
    const hdr = [3, 1, 5, ...'SAVEDATA'.split('').map(ch => ch.charCodeAt(0)), 0x00, 0x70, 4, 0, 0];
    const data = [4, 0xDE, 0xAD, 0xBE, 0xEF];
    let c = writeBlock(nes, r.cycle + 10, hdr, 15);
    ok(nes.fdsWriteCount() > 0, 'write counter advanced');
    // CRC of what was written: residue over [$80, block, crc] == 0
    const st = m.streams[0];
    const blocksEnd = 3537 + (1 + 56 + 2 + 122) + (1 + 2 + 2 + 122) + (1 + 16 + 2 + 122) + (1 + 1 + FILE_SIZE + 2);
    let p = blocksEnd; while (st[p] === 0) p++;
    eq(st[p], 0x80, 'written start mark');
    eq(p - blocksEnd >= 15, true, 'written gap before the start mark');
    let same = true; for (let k = 0; k < hdr.length; k++) if (st[p + 1 + k] !== hdr[k]) same = false;
    ok(same, 'written header block bytes');
    eq(kermit(st.subarray(p, p + 1 + hdr.length + 2)), 0, 'written CRC is valid (CRC-16/KERMIT incl. start mark)');
    // read everything back through the drive (motor restarted: head at the start): 5 blocks, all CRCs ok
    wr(nes, c + 21, 0x4025, 0x25); m.advance(c + 21 + 50001);
    const rb = readBlocks(nes, c + 21 + 50001, [56, 2, 16, 1 + FILE_SIZE, 16]);
    same = true; for (let k = 0; k < hdr.length; k++) if (rb.blocks[4][k] !== hdr[k]) same = false;
    ok(same, 'written block reads back through the drive');
    eq(rb.crcFlags.join(','), '0,0,0,0,0', 'all CRCs ok on read-back');
    // decoded image: side A gets the extra block after the original ones
    const img = nes.getDiskData();
    eq(img.length, 16 + 2 * 65500, 'getDiskData: header + 2 sides');
    eq(String.fromCharCode(...img.subarray(0, 4)), 'FDS\x1a', 'getDiskData: fwNES signature');
    const off = 16 + 74 + 1 + FILE_SIZE;
    same = true; for (let k = 0; k < hdr.length; k++) if (img[off + k] !== hdr[k]) same = false;
    ok(same, 'getDiskData: written block appended in the .fds layout');
    same = true; for (let k = 0; k < 74 + 1 + FILE_SIZE; k++) if (img[16 + k] !== SIDE_A[k]) same = false;
    ok(same, 'getDiskData: original blocks unchanged');
    for (let k = 0; k < 65500; k++) if (img[16 + 65500 + k] !== SIDE_B[k]) { same = false; break; }
    ok(same, 'getDiskData: side B unchanged');
    // changes diff: small, restores the stream on a fresh machine
    const diff = nes.getDiskChanges();
    ok(diff && diff.sides.length === 1 && diff.sides[0].side === 0, 'diff only for side A');
    const json = JSON.stringify(diff);
    ok(json.length < 400, `diff is small (${json.length} bytes JSON)`);
    const fresh = boot(withHeader([SIDE_A, SIDE_B]));
    ok(fresh.setDiskChanges(JSON.parse(json)), 'setDiskChanges accepts the diff');
    same = true; for (let k = 0; k < st.length; k++) if (fresh.mapper.streams[0][k] !== st[k]) { same = false; break; }
    ok(same, 'setDiskChanges restores the written stream');
    ok(!fresh.setDiskChanges({ v: 1, sides: [{ side: 7, len: 1, runs: [] }] }), 'invalid diff rejected');
    ok(!fresh.setDiskChanges({ v: 1, sides: [{ side: 0, len: st.length, runs: [[st.length - 1, 'AAAA']] }] }), 'out-of-range run rejected');
    ok(fresh.setDiskChanges(null), 'null diff = loaded image');
    eq(fresh.getDiskChanges(), null, 'after reset: no changes');
    // write protect: nothing written
    const wp = boot(withHeader([SIDE_A]));
    wp.mapper.writeProtect = true;
    wr(wp, 10, 0x4023, 0x83); wp.cpu.cycles = 20;
    eq(wp.cpuRead(0x4032) & 4, 4, 'write protect flag');
    wr(wp, 100, 0x4025, 0x25); wp.mapper.advance(60100);
    writeBlock(wp, 60100, hdr, 15);
    eq(wp.getDiskChanges(), null, 'write-protected disk unchanged');
}

// ============================================================================
// Savestate: JSON round trip, then identical continuation (timer IRQs + disk transfers driven by a program).
function testSavestate() {
    const prog = [
        0xA9, 0x40, 0x8D, 0x17, 0x40,          // LDA #$40 STA $4017  (no APU frame IRQ)
        0xA9, 0x83, 0x8D, 0x23, 0x40,          // LDA #$83 STA $4023
        0xA9, 0x40, 0x8D, 0x20, 0x40,          // LDA #$40 STA $4020
        0xA9, 0x01, 0x8D, 0x21, 0x40,          // LDA #$01 STA $4021  (reload $0140)
        0xA9, 0x03, 0x8D, 0x22, 0x40,          // LDA #$03 STA $4022  (enable + repeat)
        0xA9, 0x65, 0x8D, 0x25, 0x40,          // LDA #$65 STA $4025  (read, CRC/transfer on, motor, scan)
        0x58,                                  // CLI
        0xAD, 0x30, 0x40, 0x10, 0xFB,          // loop: LDA $4030 BPL loop   (wait for a byte)
        0xAD, 0x31, 0x40, 0xE6, 0x01,          // LDA $4031 INC $01
        0x91, 0x02, 0xE6, 0x02,                // STA ($02),Y INC $02
        0x4C, 0x1F, 0x60];                     // JMP loop ($601F)
    function make() {
        const nes = boot(withHeader([SIDE_A, SIDE_B]));
        nes.mapper.prgRam.set(prog, 0);
        nes.ram[2] = 0x00; nes.ram[3] = 0x70;
        nes.cpu.PC = 0x6000;
        return nes;
    }
    const a = make();
    for (let f = 0; f < 30; f++) a.stepFrame();
    a.mapper.streams[1][5000] = 0x77;          // pretend side B was written: must be in the state
    const state = JSON.parse(JSON.stringify(a.saveState()));
    const size = JSON.stringify(state).length, mapperSize = JSON.stringify(state.mapper).length;
    console.log(`savestate: ${size} bytes JSON (mapper part ${mapperSize}, disk diff ${JSON.stringify(state.mapper.disk).length})`);
    ok(mapperSize < 60000, 'mapper part of the state stays below 60 KB (RAM as base64, disk as diff)');
    for (let f = 0; f < 60; f++) a.stepFrame();
    const b = make();
    b.loadState(state);
    eq(b.mapper.streams[1][5000], 0x77, 'disk diff restored by loadState');
    for (let f = 0; f < 60; f++) b.stepFrame();
    ok(a.ram[1] > 0, 'program received disk bytes');
    eq(a.ram[0] > 0, true, 'timer IRQs were taken (BIOS handler INC $00)');
    eq(b.ram.join(), a.ram.join(), 'same CPU RAM after the same frames');
    eq(Buffer.from(b.mapper.prgRam).toString('hex'), Buffer.from(a.mapper.prgRam).toString('hex'), 'same PRG RAM');
    eq(b.cpu.cycles, a.cpu.cycles, 'same CPU cycle');
    eq(JSON.stringify(b.mapper.saveRegs()), JSON.stringify(a.mapper.saveRegs()), 'same mapper registers');
    // foreign / broken states are rejected without changes
    const c = make();
    ok(!c.mapper.loadState({ mapper: 4, prgRam: [] }), 'foreign mapper state rejected');
    ok(!c.mapper.loadState(Object.assign({}, state.mapper, { sides: 1 })), 'state of another disk rejected');
    ok(!c.mapper.loadState(Object.assign({}, state.mapper, { ram: 'xx' })), 'broken RAM rejected');
}

// ============================================================================
// Audio. Expected: f = CPU * pitch / 2^22 (period 2^22 / pitch CPU cycles), modulated pitch per the wiki
// formula, mod table stepping, envelope period 8 * (speed+1) * (master+1), level 2.4 x APU pulse max.
function audioMachine() {
    const nes = boot(withHeader([SIDE_A]));
    const m = nes.mapper;
    let c = 100;
    const w = (a, v) => { wr(nes, c++, a, v); };
    w(0x4023, 0x83);
    w(0x4089, 0x80);                                        // wave write enable
    for (let i = 0; i < 64; i++) w(0x4040 + i, i < 32 ? 63 : 0);
    w(0x4089, 0x00);                                        // master volume full, output on
    w(0x4080, 0x80 | 32);                                   // envelope off, gain 32
    w(0x408A, 0xE8);
    w(0x4087, 0x80);                                        // mod unit halted
    return { nes, m, w, at: () => c, setAt: v => { c = v; } };
}
// Measured period (CPU cycles) of the output: rising mid-level crossings over `len` cycles
function measurePeriod(t, len) {
    const m = t.m;
    let c = t.at();
    const step = 8;
    const vals = [];
    for (let k = 0; k < len; k += step) { c += step; m.advance(c); vals.push(m.audioOutput()); }
    t.setAt(c);
    const hi = vals.reduce((a, b) => Math.max(a, b), -Infinity), lo = vals.reduce((a, b) => Math.min(a, b), Infinity), mid = (hi + lo) / 2;
    const cross = [];
    for (let i = 1; i < vals.length; i++) if (vals[i - 1] < mid && vals[i] >= mid) {
        cross.push((i - 1 + (mid - vals[i - 1]) / (vals[i] - vals[i - 1])) * step);
    }
    if (cross.length < 3) return { period: NaN, amp: hi - lo, hi };
    return { period: (cross[cross.length - 1] - cross[0]) / (cross.length - 1), amp: hi - lo, hi };
}

function testAudio() {
    let t = audioMachine();
    ok(t.nes.apu.expAudio === t.m, 'FDS audio hooked into the APU mixer (apu.expAudio)');
    for (const P of [0x080, 0x200, 0x555, 0xFFF]) {
        t = audioMachine();
        t.w(0x4082, P & 255); t.w(0x4083, P >> 8);
        const r = measurePeriod(t, 2000000);
        const exp = 4194304 / P;
        ok(Math.abs(r.period / exp - 1) < 0.01, `pitch $${P.toString(16)}: period ${r.period.toFixed(1)} vs ${exp.toFixed(1)} cycles (f = CPU*p/2^22, within 1%)`);
    }
    // maximum level: sample 63, gain 32, master 0 -> 2.4 x one APU pulse at volume 15 (0.1488)
    t = audioMachine();
    t.w(0x4082, 0x20); t.w(0x4083, 0x00);                   // slow (~17 Hz): the 2 kHz low-pass settles
    let r = measurePeriod(t, 400000);
    ok(Math.abs(r.hi / (2.4 * 0.1488) - 1) < 0.01, `max level ${r.hi.toFixed(4)} = 2.4 x APU pulse max`);
    // master volume 2/3, 2/4, 2/5
    [[1, 2 / 3], [2, 2 / 4], [3, 2 / 5]].forEach(([mv, f]) => {
        const u = audioMachine();
        u.w(0x4089, mv); u.w(0x4082, 0x20); u.w(0x4083, 0x00);
        const q = measurePeriod(u, 400000);
        ok(Math.abs(q.hi / (2.4 * 0.1488 * f) - 1) < 0.01, `master volume ${mv}: x${f.toFixed(3)}`);
    });
    // gain 16 -> half amplitude; gain 63 clamps to 32
    for (const [g, f] of [[16, 0.5], [63, 1]]) {
        const u = audioMachine();
        u.w(0x4080, 0x80 | g); u.w(0x4082, 0x20); u.w(0x4083, 0x00);
        const q = measurePeriod(u, 400000);
        ok(Math.abs(q.hi / (2.4 * 0.1488 * f) - 1) < 0.01, `gain ${g}: x${f}`);
    }
    // $4089 bit 7 holds the output; $4083 bit 7 halts the wave
    t = audioMachine();
    t.w(0x4082, 0x00); t.w(0x4083, 0x02);
    t.m.advance(t.at() + 50000); t.setAt(t.at() + 50000);
    t.w(0x4083, 0x82);
    eq(t.m.audio.wavePos, 0, '$4083 bit 7 resets the wave position');
    t.m.advance(t.at() + 5000); t.setAt(t.at() + 5000);
    eq(t.m.audio.wavePos, 0, '$4083 bit 7 halts the wave');

    // $4083 bit 7: envelopes 4x faster, the output is the sample at $4040 and follows the gain at once
    t = audioMachine();
    t.w(0x408A, 0x01); t.w(0x4080, 0x80 | 0); t.w(0x4084, 0x80 | 0);
    t.w(0x4083, 0x80); t.w(0x4080, 0x40 | 3); t.w(0x4084, 0x40 | 7);       // volume 64, mod 128 cycles per step -> 16 and 32
    const h0 = t.at();
    t.m.advance(h0 + 16 * 8); eq(t.m.audio.volGain, 8, '$4083 bit 7: volume envelope 4x'); ok(Math.abs(t.m.audio.modGain - 4) <= 1, '$4083 bit 7: mod envelope 4x');
    t.setAt(h0 + 16 * 8); t.w(0x4080, 0x80 | 16); t.m.advance(t.at() + 20000); t.setAt(t.at() + 20000);
    ok(Math.abs(t.m.audioOutput() / (2.4 * 0.1488 / 2 * t.m.audio.wave[0] / 63) - 1) < 0.001, 'halted: level = sample at $4040 x gain');
    t.w(0x4083, 0xC0); t.w(0x4080, 0x00); t.m.advance(t.at() + 20000); eq(t.m.audio.volGain, 16, '$4083 bit 6 stops them in halt, too');

    // frequency modulation formula with a fixed counter (mod unit halted): pitch' = pitch * t / 64
    function modulated(counter, gain) {
        let x = counter * gain;
        if ((x & 0x0F) && !(x & 0x800)) x += 0x20;
        return ((x + 0x400) >> 4) & 0xFF;
    }
    for (const [cnt, g] of [[10, 20], [-10, 20], [63, 32], [-64, 32], [5, 3]]) {
        const u = audioMachine();
        u.w(0x4084, 0x80 | g); u.w(0x4085, cnt & 0x7F);
        u.w(0x4082, 0x00); u.w(0x4083, 0x02);
        const q = measurePeriod(u, 2000000);
        const exp = 4194304 * 64 / (0x200 * modulated(cnt, g));
        ok(Math.abs(q.period / exp - 1) < 0.01, `mod counter ${cnt} gain ${g}: period ${q.period.toFixed(1)} vs ${exp.toFixed(1)}`);
    }
    eq(modulated(10, 20), 78, 'formula check (10*20 -> 78)');
    eq(modulated(-10, 20), 51, 'formula check (-10*20 -> 51)');

    // mod table: 32 entries via $4088 (position += 2 per write), each entry applied twice, values
    // 0,+1,+2,+4,reset,-4,-2,-1, 7-bit wrap; $4087 bit 6 forces a step every 16 cycles.
    t = audioMachine();
    const table = [];
    for (let i = 0; i < 32; i++) table.push([3, 3, 3, 1, 2, 7, 5, 6, 4, 0, 3, 3, 3, 3, 3, 3][i % 16]);
    t.w(0x4087, 0x80);
    for (const v of table) t.w(0x4088, v);
    eq(t.m.audio.modPos, 0, '32 table writes return to the start');
    t.w(0x4085, 0x00);
    const STEP = [0, 1, 2, 4, 0, -4, -2, -1];
    const replay = (n, every) => {            // independent model: one table step per `every` ticks
        let e = 0;
        for (let k = 0; k < Math.floor(n / every); k++) {
            const v = table[(k % 64) >> 1];
            e = v === 4 ? 0 : e + STEP[v];
            if (e > 63) e -= 128; if (e < -64) e += 128;
        }
        return e;
    };
    t.w(0x4087, 0x40);                         // run, $4087 bit 6: a step on every tick (16 CPU cycles)
    let okF = true;
    for (let k = 1; k <= 200; k++) {
        t.m.audio.tick();
        if (t.m.audio.modCounter !== replay(k, 1)) { okF = false; console.log(`  forced tick ${k}: ${t.m.audio.modCounter} vs ${replay(k, 1)}`); break; }
    }
    ok(okF, 'forced steps: counter follows the table (each entry twice, 7-bit wrap, value 4 resets)');
    // with a mod pitch: the 12-bit accumulator carries every 4096 / M ticks
    t = audioMachine();
    t.w(0x4087, 0x80);
    for (const v of table) t.w(0x4088, v);
    t.w(0x4085, 0x00);
    const M = 0x400;
    t.w(0x4086, M & 255); t.w(0x4087, M >> 8);
    t.m.audio.modAcc = 0;
    let okP = true;
    for (let k = 1; k <= 512; k++) {
        t.m.audio.tick();
        if (t.m.audio.modCounter !== replay(k, 4096 / M)) { okP = false; console.log(`  tick ${k}: ${t.m.audio.modCounter} vs ${replay(k, 4)}`); break; }
    }
    ok(okP, 'mod pitch $400: one table step every 4 ticks (512 ticks)');
    t.w(0x4086, 0); t.w(0x4087, 0); const before = t.m.audio.modCounter;
    for (let k = 0; k < 100; k++) t.m.audio.tick();
    eq(t.m.audio.modCounter, before, 'mod pitch 0 stops the table counter');    // $4090 / $4092 reads; volume envelope: +1 every 8*(speed+1)*($408A+1) cycles, up to 32
    t = audioMachine();
    t.w(0x408A, 0x01);                                      // master speed 1 -> period 8*(s+1)*2
    t.w(0x4080, 0x80 | 5); t.w(0x4084, 0x80 | 7);
    t.nes.cpu.cycles = t.at();
    eq(t.nes.cpuRead(0x4090), 0x45, '$4090 = $40 | volume gain');
    eq(t.nes.cpuRead(0x4092), 0x47, '$4092 = $40 | mod gain');
    t.w(0x4080, 0x40 | 3);                                  // envelope up, speed 3 -> 64 cycles per step
    const e0 = t.at(), g0 = t.m.audio.volGain;
    t.m.advance(e0 + 64 * 10 - 1); eq(t.m.audio.volGain, g0 + 9, 'envelope: 9 steps after 10*64-1 cycles');
    t.m.advance(e0 + 64 * 10); eq(t.m.audio.volGain, g0 + 10, 'envelope: 10 steps after 10*64 cycles');
    t.m.advance(e0 + 64 * 100); eq(t.m.audio.volGain, 32, 'envelope stops at 32');
    t.w(0x4080, 0x00 | 0);                                  // down, speed 0 -> 16 cycles per step
    const e1 = t.at();
    t.m.advance(e1 + 16 * 40); eq(t.m.audio.volGain, 0, 'envelope down stops at 0');
    t.w(0x408A, 0x00); t.w(0x4080, 0x80 | 10); t.w(0x4080, 0x40);
    t.m.advance(t.at() + 100000); eq(t.m.audio.volGain, 10, '$408A = 0 disables the envelopes');
    // $4023 bit 1 = 0: generator reset, writes ignored
    t = audioMachine();
    t.w(0x4082, 0x00); t.w(0x4083, 0x02);
    t.m.advance(t.at() + 200000); t.setAt(t.at() + 200000);
    t.w(0x4023, 0x81);
    eq(t.m.audioOutput(), 0, '$4023 bit1=0: output 0');
    t.w(0x4089, 0x80); t.w(0x4040, 5); t.w(0x4089, 0x00);
    eq(t.m.audio.wave[0], 63, '$4023 bit1=0: audio writes ignored');
    // audio state in the savestate
    t = audioMachine();
    t.w(0x4082, 0x34); t.w(0x4083, 0x01);
    t.m.advance(t.at() + 12345);
    const st = JSON.parse(JSON.stringify(t.nes.saveState()));
    const u = audioMachine();
    u.nes.loadState(st);
    const a1 = [], a2 = [];
    for (let k = 1; k <= 2000; k++) { t.m.advance(t.m.clock + 7); u.m.advance(u.m.clock + 7); a1.push(t.m.audioOutput()); a2.push(u.m.audioOutput()); }
    eq(a2.join(), a1.join(), 'audio continues identically after a savestate round trip');
}

// ============================================================================
// Optional end-to-end test with the user's real BIOS (--fds-bios <file> / env NES_FDS_BIOS; skipped
// without): a synthetic disk boots through the BIOS, its program calls the documented BIOS disk API
// (AppendFile $E237, LoadFiles $E1F8; NESdev wiki "FDS BIOS") to append a file and load it back. The
// BIOS verifies what it wrote (CRC) itself. Then the disk changes are moved to a fresh machine
// (setDiskChanges), which boots again and finds the file there.
// The license data the BIOS checks (224 bytes at $ED37, file "KYODAKU-" at PPU $2800) is copied from the
// given BIOS file at runtime into the in-memory disk; nothing of the BIOS is stored in this file.
function testBiosEndToEnd() {
    const bi = process.argv.indexOf('--fds-bios');
    const biosPath = bi > 0 ? process.argv[bi + 1] : process.env.NES_FDS_BIOS;
    if (!biosPath) { console.log('BIOS end-to-end test skipped (no --fds-bios <file> / NES_FDS_BIOS)'); return; }
    const bios = new Uint8Array(require('fs').readFileSync(biosPath));
    const str = t => Array.from(t).map(ch => ch.charCodeAt(0));
    const s = new Uint8Array(65500);
    let o = 0;
    const put = a => { s.set(a, o); o += a.length; };
    const info = new Array(56).fill(0);
    info[0] = 1; str('*NINTENDO-HVC*').forEach((v, i) => { info[1 + i] = v; });
    info[0x10] = 0x54; info[0x11] = 0x53; info[0x12] = 0x54; info[0x13] = 0x20;   // name "TST"
    info[0x19] = 2;                                                               // boot files: IDs 0..2
    put(info);
    put([2, 3]);
    const file = (num, id, name, addr, data, type) => {
        put([3, num, id, ...str(name.padEnd(8)), addr & 255, addr >> 8, data.length & 255, data.length >> 8, type]);
        put([4, ...data]);
    };
    const code = new Array(0x120).fill(0);
    const prog = [0x78, 0xA2, 0xFF, 0x9A, 0xA9, 0x00, 0x8D, 0x00, 0x20,   // SEI LDX #$FF TXS LDA #0 STA $2000
        0x20, 0x37, 0xE2, 0x80, 0x60, 0x90, 0x60,                       // JSR AppendFile (DiskID $6080, header $6090)
        0x8D, 0x00, 0x03,                                               // STA $0300 (error)
        0x20, 0xF8, 0xE1, 0x80, 0x60, 0xB0, 0x60,                       // JSR LoadFiles (DiskID $6080, list $60B0)
        0x8D, 0x01, 0x03, 0x8C, 0x02, 0x03,                             // STA $0301 (error) STY $0302 (files loaded)
        0xA9, 0x5A, 0x8D, 0x03, 0x03];                                  // LDA #$5A STA $0303 (done)
    const loopAt = 0x6000 + prog.length;
    prog.push(0x4C, loopAt & 255, loopAt >> 8);
    prog.forEach((v, i) => { code[i] = v; });
    for (let i = 0; i < 10; i++) code[0x80 + i] = 0xFF;                 // Disk ID: $FF = do not compare
    [5, ...str('SAVEFILE'), 0x00, 0x70, 16, 0, 0, 0x00, 0x61, 0, 0].forEach((v, i) => { code[0x90 + i] = v; });
    code[0xB0] = 5; code[0xB1] = 0xFF;                                  // load list: file ID 5
    const payload = Array.from({ length: 16 }, (_, i) => (i * 17 + 3) & 255);
    payload.forEach((v, i) => { code[0x100 + i] = v; });
    file(0, 0, 'KYODAKU-', 0x2800, Array.from(bios.subarray(0x0D37, 0x0D37 + 224)), 2);
    file(1, 1, 'VECTORS', 0xDFF6, [0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60, 0x00, 0x60], 0);
    file(2, 2, 'CODE', 0x6000, code, 0);
    const image = withHeader([s]);
    const run = (changes) => {
        const nes = newNES(CODE);
        nes.setFdsBios(bios);
        nes.loadROM(image.buffer.slice(0), { name: 'e2e.fds' });
        if (changes) ok(nes.setDiskChanges(changes), 'e2e: disk changes restored');
        let f = 0;
        while (f < 2000 && nes.ram[0x303] !== 0x5A) { nes.stepFrame(); f++; }
        return { nes, frames: f };
    };
    const a = run(null);
    eq(a.nes.ram[0x303], 0x5A, 'e2e: program booted through the BIOS and finished');
    eq(a.nes.ram[0x300], 0, 'e2e: BIOS AppendFile succeeded (written, read back and CRC-checked by the BIOS)');
    eq(a.nes.ram[0x301], 0, 'e2e: BIOS LoadFiles succeeded');
    eq(a.nes.ram[0x302], 1, 'e2e: one file with ID 5 loaded');
    eq(Array.from(a.nes.mapper.prgRam.subarray(0x1000, 0x1010)).join(), payload.join(), 'e2e: loaded data = written data');
    const img = a.nes.getDiskData();
    eq(img[16 + 56 + 1], 4, 'e2e: file count on disk is 4');
    const changes = JSON.parse(JSON.stringify(a.nes.getDiskChanges()));
    console.log(`BIOS end-to-end: append + load in ${a.frames} frames, disk diff ${JSON.stringify(changes).length} bytes JSON`);
    const b = run(changes);                                             // next session: appends again, loads both
    eq(b.nes.ram[0x300], 0, 'e2e (restored disk): AppendFile succeeded');
    eq(b.nes.ram[0x302], 2, 'e2e (restored disk): the file written in the first session is still there');
}

testParsing();
testStreamLayout();
testTimer();
testTimerCpu();
testRead();
testDrive();
testWatchdog();
testSides();
testWrite();
testSavestate();
testAudio();
testBiosEndToEnd();

console.log(`${checks} checks, ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
