// ============================================================================
// Debugger: CPU registers, disassembly, stepping, breakpoints, memory viewer and
// PPU views (pattern tables, nametables, palettes, sprites).
//
// Costs nothing while closed: nothing is polled or drawn per frame. Breakpoints
// wrap `cpu.step` of the (single) CPU object while at least one exists; without
// breakpoints the CPU is untouched. A breakpoint stops execution by NOT running the
// instruction at that PC and setting ppu.frameReady, which ends nes.stepFrame()
// after the current instruction boundary; the front end then pauses and opens the
// panel. The PPU/APU run lazily behind the CPU (see js/nes.js), so PPU views during
// a stop can be a few dots behind the CPU - they are never advanced for the view.
// Memory is read without side effects: $2000-$5FFF are never read ("--"), and
// neither are ROM addresses of boards whose ROM reads have side effects.
// ============================================================================

// ---- 6502 disassembler (official opcodes; the rest is ".db") ----
const DBG_MODES = {
    imp: [0, ''], acc: [0, 'A'], imm: [1, '#$%1'], zp: [1, '$%1'], zpx: [1, '$%1,X'], zpy: [1, '$%1,Y'],
    abs: [2, '$%2'], abx: [2, '$%2,X'], aby: [2, '$%2,Y'], ind: [2, '($%2)'], izx: [1, '($%1,X)'], izy: [1, '($%1),Y'],
    rel: [1, '$%R']
};

// "opcode MNEMONIC mode" entries
const DBG_OPCODE_SPEC = (
    '00 BRK imp|01 ORA izx|05 ORA zp|06 ASL zp|08 PHP imp|09 ORA imm|0A ASL acc|0D ORA abs|0E ASL abs|' +
    '10 BPL rel|11 ORA izy|15 ORA zpx|16 ASL zpx|18 CLC imp|19 ORA aby|1D ORA abx|1E ASL abx|' +
    '20 JSR abs|21 AND izx|24 BIT zp|25 AND zp|26 ROL zp|28 PLP imp|29 AND imm|2A ROL acc|2C BIT abs|2D AND abs|2E ROL abs|' +
    '30 BMI rel|31 AND izy|35 AND zpx|36 ROL zpx|38 SEC imp|39 AND aby|3D AND abx|3E ROL abx|' +
    '40 RTI imp|41 EOR izx|45 EOR zp|46 LSR zp|48 PHA imp|49 EOR imm|4A LSR acc|4C JMP abs|4D EOR abs|4E LSR abs|' +
    '50 BVC rel|51 EOR izy|55 EOR zpx|56 LSR zpx|58 CLI imp|59 EOR aby|5D EOR abx|5E LSR abx|' +
    '60 RTS imp|61 ADC izx|65 ADC zp|66 ROR zp|68 PLA imp|69 ADC imm|6A ROR acc|6C JMP ind|6D ADC abs|6E ROR abs|' +
    '70 BVS rel|71 ADC izy|75 ADC zpx|76 ROR zpx|78 SEI imp|79 ADC aby|7D ADC abx|7E ROR abx|' +
    '81 STA izx|84 STY zp|85 STA zp|86 STX zp|88 DEY imp|8A TXA imp|8C STY abs|8D STA abs|8E STX abs|' +
    '90 BCC rel|91 STA izy|94 STY zpx|95 STA zpx|96 STX zpy|98 TYA imp|99 STA aby|9A TXS imp|9D STA abx|' +
    'A0 LDY imm|A1 LDA izx|A2 LDX imm|A4 LDY zp|A5 LDA zp|A6 LDX zp|A8 TAY imp|A9 LDA imm|AA TAX imp|AC LDY abs|AD LDA abs|AE LDX abs|' +
    'B0 BCS rel|B1 LDA izy|B4 LDY zpx|B5 LDA zpx|B6 LDX zpy|B8 CLV imp|B9 LDA aby|BA TSX imp|BC LDY abx|BD LDA abx|BE LDX aby|' +
    'C0 CPY imm|C1 CMP izx|C4 CPY zp|C5 CMP zp|C6 DEC zp|C8 INY imp|C9 CMP imm|CA DEX imp|CC CPY abs|CD CMP abs|CE DEC abs|' +
    'D0 BNE rel|D1 CMP izy|D5 CMP zpx|D6 DEC zpx|D8 CLD imp|D9 CMP aby|DD CMP abx|DE DEC abx|' +
    'E0 CPX imm|E1 SBC izx|E4 CPX zp|E5 SBC zp|E6 INC zp|E8 INX imp|E9 SBC imm|EA NOP imp|EC CPX abs|ED SBC abs|EE INC abs|' +
    'F0 BEQ rel|F1 SBC izy|F5 SBC zpx|F6 INC zpx|F8 SED imp|F9 SBC aby|FD SBC abx|FE INC abx'
).split('|');

const DBG_OPCODES = new Array(256).fill(null);
for (const entry of DBG_OPCODE_SPEC) {
    const [op, mnemonic, mode] = entry.split(' ');
    DBG_OPCODES[parseInt(op, 16)] = { mnemonic, mode };
}

function dbgHex(n, digits) {
    return n.toString(16).toUpperCase().padStart(digits, '0');
}

// Side-effect-free CPU bus read: a byte, or -1 where reading could change something (or nothing is there to see)
function peekCpu(nes, addr) {
    addr &= 0xFFFF;
    if (addr < 0x2000) return nes.ram[addr & 0x7FF];
    if (addr < 0x6000) return -1;                                  // PPU / APU / controller / mapper registers
    if (nes.mapper && nes.mapper.peek) return nes.mapper.peek(addr);      // FDS
    if (addr >= 0x8000 && nes.cpu.romSideEffects) return -1;       // ROM reads with side effects (MMC5-style boards)
    try {
        return nes.mapper.cpuRead(addr) & 0xFF;
    } catch (err) {
        return -1;
    }
}

// Disassembles the instruction at addr. `read(a)` returns a byte or -1.
// Returns {addr, len, bytes: [..], text, official}
function disassemble(read, addr) {
    addr &= 0xFFFF;
    const op = read(addr);
    if (op < 0) return { addr, len: 1, bytes: [-1], text: '???', official: false };
    const info = DBG_OPCODES[op];
    if (!info) return { addr, len: 1, bytes: [op], text: '.db $' + dbgHex(op, 2), official: false };
    const [extra, pattern] = DBG_MODES[info.mode];
    const bytes = [op];
    for (let i = 1; i <= extra; i++) bytes.push(read((addr + i) & 0xFFFF));
    let operand = '';
    if (bytes.some((b) => b < 0)) {
        operand = '$??';
    } else if (info.mode === 'rel') {
        const off = bytes[1] < 0x80 ? bytes[1] : bytes[1] - 256;
        operand = '$' + dbgHex((addr + 2 + off) & 0xFFFF, 4);
    } else {
        operand = extra === 0 ? pattern : extra === 1 ? pattern.replace('%1', dbgHex(bytes[1], 2)) : pattern.replace('%2', dbgHex(bytes[1] | (bytes[2] << 8), 4));
    }
    return { addr, len: 1 + extra, bytes, text: info.mnemonic + (operand ? ' ' + operand : ''), official: true };
}

// `before` instructions ahead of pc (found by trying start points that land exactly on pc), pc itself and `after` more
function disassembleAround(read, pc, before, after) {
    pc &= 0xFFFF;
    let lead = [];
    for (let back = 3 * before; back >= 1 && before > 0; back--) {
        const chain = [];
        let a = (pc - back) & 0xFFFF;
        while (a !== pc && chain.length < back + 1) {
            const d = disassemble(read, a);
            chain.push(d);
            a = (a + d.len) & 0xFFFF;
            if (a !== pc && ((a - pc) & 0xFFFF) < 0x8000) break;       // stepped over pc: not a valid start
        }
        if (a === pc) {
            lead = chain.slice(-before);
            break;
        }
    }
    const out = lead.slice();
    let a = pc;
    for (let i = 0; i <= after; i++) {
        const d = disassemble(read, a);
        out.push(d);
        a = (a + d.len) & 0xFFFF;
    }
    return out;
}

// "NV-BDIZC": upper case where set
function flagsText(p) {
    const names = 'NV-BDIZC';
    let s = '';
    for (let i = 0; i < 8; i++) s += (p >> (7 - i)) & 1 ? names[i] : names[i].toLowerCase();
    return s;
}

function registerText(nes) {
    const c = nes.cpu;
    const p = c.getFlags ? c.getFlags() : 0;
    const lines = [`A:${dbgHex(c.A, 2)}  X:${dbgHex(c.X, 2)}  Y:${dbgHex(c.Y, 2)}  SP:${dbgHex(c.SP, 2)}  PC:${dbgHex(c.PC, 4)}`,
        `P:${dbgHex(p, 2)}  ${flagsText(p)}   ZYKLEN:${c.cycles}`];
    const ppu = nes.ppu;
    if (typeof ppu.scanline === 'number') lines.push(`PPU  ZEILE:${ppu.scanline}  CTRL:${dbgHex(ppu.ctrl | 0, 2)}  MASK:${dbgHex(ppu.mask | 0, 2)}  V:${dbgHex((ppu.v | 0) & 0x7FFF, 4)}`);
    return lines.join('\n');
}

// Hex dump of `rows` x 16 bytes from start (a multiple of 16): "8000: 4C 00 80 -- ..  |L..|"
function hexDumpLines(nes, start, rows) {
    const lines = [];
    start &= 0xFFF0;
    for (let r = 0; r < rows; r++) {
        const base = (start + r * 16) & 0xFFFF;
        let hexPart = '', ascii = '';
        for (let i = 0; i < 16; i++) {
            const b = peekCpu(nes, base + i);
            hexPart += (b < 0 ? '--' : dbgHex(b, 2)) + (i === 7 ? '  ' : ' ');
            ascii += b >= 0x20 && b < 0x7F ? String.fromCharCode(b) : '.';
        }
        lines.push(`${dbgHex(base, 4)}: ${hexPart}|${ascii}|`);
    }
    return lines;
}

// ---- PPU views ----
function ppuPeek(nes, addr) {
    try {
        return nes.ppu.ppuRead(addr) & 0xFF;
    } catch (err) {
        return 0;
    }
}

// 0xAABBGGRR of palette RAM entry i (0-31), the canvas byte order of js/main.js
function paletteColorAbgr(nes, i) {
    const idx = (i & 3) === 0 ? i & 0x0F : i;                     // $3F10/14/18/1C mirror the backdrop entries
    const rgb = typeof PALETTE !== 'undefined' ? PALETTE[nes.ppu.palette[idx] & 0x3F] : 0;
    return (0xFF000000 | ((rgb & 0xFF) << 16) | (rgb & 0xFF00) | ((rgb >> 16) & 0xFF)) >>> 0;
}

function paletteImageData(nes, out) {                            // out: Uint32Array(16 * 2), background row then sprite row
    for (let i = 0; i < 32; i++) out[i] = paletteColorAbgr(nes, i);
}

// 128 x 128 pattern table `table` (0 / 1) with palette `pal` (0-3 background, 4-7 sprite) of the current palette RAM
function renderPatternTable(nes, table, pal, out) {
    const cols = [paletteColorAbgr(nes, 0)];
    for (let i = 1; i < 4; i++) cols.push(paletteColorAbgr(nes, pal * 4 + i));
    for (let tile = 0; tile < 256; tile++) {
        const ox = (tile & 15) * 8, oy = (tile >> 4) * 8;
        for (let row = 0; row < 8; row++) {
            const a = table * 0x1000 + tile * 16 + row;
            const lo = ppuPeek(nes, a), hi = ppuPeek(nes, a + 8);
            for (let col = 0; col < 8; col++) {
                const px = ((lo >> (7 - col)) & 1) | (((hi >> (7 - col)) & 1) << 1);
                out[(oy + row) * 128 + ox + col] = cols[px];
            }
        }
    }
}

// 512 x 480: the four nametables ($2000 top left, $2400 top right, ...) with the background pattern table of PPUCTRL
function renderNametables(nes, out) {
    const bgTable = (nes.ppu.ctrl & 0x10) ? 0x1000 : 0;
    const colors = [];
    for (let p = 0; p < 4; p++) {
        const c = [paletteColorAbgr(nes, 0)];
        for (let i = 1; i < 4; i++) c.push(paletteColorAbgr(nes, p * 4 + i));
        colors.push(c);
    }
    for (let nt = 0; nt < 4; nt++) {
        const base = 0x2000 + nt * 0x400;
        const ox = (nt & 1) * 256, oy = (nt >> 1) * 240;
        for (let ty = 0; ty < 30; ty++) {
            for (let tx = 0; tx < 32; tx++) {
                const tile = ppuPeek(nes, base + ty * 32 + tx);
                const attr = ppuPeek(nes, base + 0x3C0 + (ty >> 2) * 8 + (tx >> 2));
                const cols = colors[(attr >> (((ty & 2) << 1) | (tx & 2))) & 3];
                for (let row = 0; row < 8; row++) {
                    const a = bgTable + tile * 16 + row;
                    const lo = ppuPeek(nes, a), hi = ppuPeek(nes, a + 8);
                    const o = (oy + ty * 8 + row) * 512 + ox + tx * 8;
                    for (let col = 0; col < 8; col++) out[o + col] = cols[((lo >> (7 - col)) & 1) | (((hi >> (7 - col)) & 1) << 1)];
                }
            }
        }
    }
}

// Sprite list, one line per OAM entry: "00  X:10 Y:20  T:A4  P:2 H V BG"
function oamLines(nes) {
    const oam = nes.ppu.oam, lines = [];
    const tall = (nes.ppu.ctrl & 0x20) !== 0;
    for (let i = 0; i < 64; i++) {
        const y = oam[i * 4], t = oam[i * 4 + 1], a = oam[i * 4 + 2], x = oam[i * 4 + 3];
        const flags = [(a & 0x40) ? 'H' : '.', (a & 0x80) ? 'V' : '.', (a & 0x20) ? 'HINTEN' : 'VORNE'].join(' ');
        lines.push(`${String(i).padStart(2, '0')}  X:${dbgHex(x, 2)} Y:${dbgHex(y, 2)}  T:${dbgHex(t, 2)}${tall ? '*' : ' '} PAL:${a & 3}  ${flags}`);
    }
    return lines;
}

// ---- breakpoints and stepping ----
class Debugger {
    constructor() {
        this.nes = null;
        this.breakpoints = new Set();
        this.bpTable = new Uint8Array(0x10000);
        this.skipPc = -1;               // the instruction at this PC runs once without stopping (resume from a breakpoint)
        this.hitPc = -1;                // PC of the last breakpoint stop, -1 if none since the last resume / step
        this.onBreak = null;            // callback(pc) while stepFrame() is being cut short
        this.installed = null;          // original cpu.step while the wrapper is installed
    }

    attach(nes) {
        if (this.nes && this.nes !== nes) this.uninstall();
        this.nes = nes;
        this.sync();
    }

    addBreakpoint(pc) {
        pc &= 0xFFFF;
        this.breakpoints.add(pc);
        this.bpTable[pc] = 1;
        this.sync();
    }

    removeBreakpoint(pc) {
        pc &= 0xFFFF;
        this.breakpoints.delete(pc);
        this.bpTable[pc] = 0;
        this.sync();
    }

    toggleBreakpoint(pc) {
        if (this.breakpoints.has(pc & 0xFFFF)) this.removeBreakpoint(pc);
        else this.addBreakpoint(pc);
    }

    clearBreakpoints() {
        this.breakpoints.clear();
        this.bpTable.fill(0);
        this.sync();
    }

    sync() {
        if (!this.nes) return;
        if (this.breakpoints.size > 0) this.install();
        else this.uninstall();
    }

    install() {
        const cpu = this.nes.cpu;
        if (this.installed) return;
        const orig = cpu.step;
        const hadOwn = Object.prototype.hasOwnProperty.call(cpu, 'step');
        const dbg = this;
        const table = this.bpTable;
        cpu.step = function () {
            const pc = this.PC;
            if (pc === dbg.skipPc) {
                dbg.skipPc = -1;
            } else if (table[pc] === 1) {
                dbg.hitPc = pc;
                dbg.skipPc = pc;               // the next run starts by executing this instruction
                dbg.nes.ppu.frameReady = true; // ends nes.stepFrame() right after this call
                if (dbg.onBreak) dbg.onBreak(pc);
                return 0;
            }
            return orig.call(this);
        };
        this.installed = { orig, hadOwn };
    }

    uninstall() {
        if (!this.installed || !this.nes) return;
        const cpu = this.nes.cpu;
        if (this.installed.hadOwn) cpu.step = this.installed.orig; else delete cpu.step;
        this.installed = null;
    }

    // Runs one instruction (or interrupt sequence); breakpoints do not apply to a single step
    stepInstruction() {
        const cpu = this.nes.cpu;
        this.hitPc = -1;
        this.skipPc = -1;
        (this.installed ? this.installed.orig : cpu.step).call(cpu);
    }

    // The next run (stepFrame / loop) starts by executing the instruction at PC even if it has a breakpoint
    prepareResume() {
        this.hitPc = -1;
        this.skipPc = this.nes.cpu.PC;
    }

    read(addr) {
        return peekCpu(this.nes, addr);
    }
}

const dbg = new Debugger();

// ---------------------------------------------------------------------------
// Dialog (browser UI, uses the globals of js/main.js and js/dialogs.js)
// ---------------------------------------------------------------------------
const DEBUG_PANELS = ['cpu', 'mem', 'ppu'];
let debugMemStart = 0;
let debugPatternImages = null;      // [{ctx, img, view}] of the canvases, created on first use

function initDebuggerUi() {
    $('btn-debug').addEventListener('click', () => openDialog('dlg-debug'));
    dbg.onBreak = debugBreakHit;
    for (const name of DEBUG_PANELS) $('tab-dbg-' + name).addEventListener('click', () => showDebugPanel(name));
    $('btn-dbg-step').addEventListener('click', debugStepInstruction);
    $('btn-dbg-frame').addEventListener('click', debugStepFrame);
    $('btn-dbg-continue').addEventListener('click', debugContinue);
    $('btn-dbg-bp-add').addEventListener('click', addBreakpointFromForm);
    $('dbg-bp-input').addEventListener('keydown', (e) => {
        if (e.code === 'Enter' || e.code === 'NumpadEnter') {
            e.preventDefault();
            addBreakpointFromForm();
        }
    });
    $('btn-dbg-bp-clear').addEventListener('click', () => {
        dbg.clearBreakpoints();
        renderDebugger();
    });
    $('dbg-mem-addr').addEventListener('change', () => {
        const a = parseHexAddress($('dbg-mem-addr').value);
        if (a !== null) debugMemStart = a & 0xFF00;
        renderDebugMemory();
    });
    $('btn-dbg-mem-prev').addEventListener('click', () => { debugMemStart = (debugMemStart - 0x100) & 0xFF00; renderDebugMemory(); });
    $('btn-dbg-mem-next').addEventListener('click', () => { debugMemStart = (debugMemStart + 0x100) & 0xFF00; renderDebugMemory(); });
    $('dbg-pal').addEventListener('change', renderDebugPpu);
    // Letter keys only act inside the dialog and not while typing in a field
    $('dlg-debug').addEventListener('keydown', (e) => {
        if (isTextField(e.target) || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
        if (e.code === 'KeyS') { e.preventDefault(); debugStepInstruction(); }
        else if (e.code === 'KeyN') { e.preventDefault(); debugStepFrame(); }
        else if (e.code === 'KeyC') { e.preventDefault(); debugContinue(); }
    });
}

// "8005", "$8005" or "0x8005" -> 0..65535, else null
function parseHexAddress(text) {
    const m = /^\s*(?:\$|0x)?([0-9A-F]{1,4})\s*$/i.exec(String(text || ''));
    return m ? parseInt(m[1], 16) : null;
}

function debugReady() {
    return !!(nes && romHash);
}

function showDebugPanel(name) {
    for (const n of DEBUG_PANELS) {
        $('panel-dbg-' + n).classList.toggle('hidden', n !== name);
        $('tab-dbg-' + n).classList.toggle('active', n === name);
        $('tab-dbg-' + n).setAttribute('aria-selected', n === name ? 'true' : 'false');
    }
    renderDebugger();
}

function activeDebugPanel() {
    return DEBUG_PANELS.find((n) => !$('panel-dbg-' + n).classList.contains('hidden')) || 'cpu';
}

function setDebugMsg(text, isError) {
    const el = $('dbg-msg');
    el.textContent = text;
    el.classList.toggle('error', !!isError);
}

// Called by openDialog and after every step: draws the panel that is showing
function renderDebugger() {
    const ready = debugReady();
    for (const id of ['btn-dbg-step', 'btn-dbg-frame', 'btn-dbg-continue']) $(id).disabled = !ready;
    if (!ready) {
        $('dbg-regs').textContent = 'Kein Spiel geladen.';
        $('dbg-disasm').textContent = '';
        return;
    }
    dbg.attach(nes);
    const panel = activeDebugPanel();
    if (panel === 'cpu') renderDebugCpu();
    else if (panel === 'mem') renderDebugMemory();
    else renderDebugPpu();
}

function renderDebugCpu() {
    $('dbg-regs').textContent = registerText(nes);
    const pc = nes.cpu.PC;
    const box = $('dbg-disasm');
    box.textContent = '';
    for (const d of disassembleAround((a) => dbg.read(a), pc, 6, 14)) {
        const row = document.createElement('div');
        const isPc = d.addr === pc;
        const hasBp = dbg.breakpoints.has(d.addr);
        row.className = 'dbg-line' + (isPc ? ' pc' : '') + (hasBp ? ' bp' : '');
        const bytes = d.bytes.map((b) => (b < 0 ? '--' : dbgHex(b, 2))).join(' ');
        row.textContent = `${hasBp ? '*' : ' '}${isPc ? '>' : ' '} ${dbgHex(d.addr, 4)}  ${bytes.padEnd(8)}  ${d.text}`;
        row.title = 'Klicken: Breakpoint an / aus';
        row.addEventListener('click', () => {
            dbg.toggleBreakpoint(d.addr);
            renderDebugger();
        });
        box.appendChild(row);
    }
    renderBreakpointList();
}

function renderBreakpointList() {
    const box = $('dbg-bp-list');
    box.textContent = '';
    const list = Array.from(dbg.breakpoints).sort((a, b) => a - b);
    $('dbg-bp-empty').classList.toggle('hidden', list.length > 0);
    for (const pc of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sys-btn dbg-bp';
        btn.id = 'dbg-bp-' + dbgHex(pc, 4);
        btn.textContent = '$' + dbgHex(pc, 4) + ' ✕';
        btn.title = 'Breakpoint $' + dbgHex(pc, 4) + ' entfernen';
        btn.addEventListener('click', () => {
            dbg.removeBreakpoint(pc);
            renderDebugger();
        });
        box.appendChild(btn);
    }
}

function renderDebugMemory() {
    if (!debugReady()) return;
    $('dbg-mem-addr').value = dbgHex(debugMemStart, 4);
    $('dbg-mem').textContent = hexDumpLines(nes, debugMemStart, 16).join('\n');
}

function debugCanvas(id, w, h) {
    const cv = $(id);
    if (!debugPatternImages) debugPatternImages = {};
    let c = debugPatternImages[id];
    if (!c) {
        const cx = cv.getContext('2d');
        const img = cx.createImageData(w, h);
        c = debugPatternImages[id] = { cx, img, view: new Uint32Array(img.data.buffer) };
    }
    return c;
}

function renderDebugPpu() {
    if (!debugReady()) return;
    const pal = Math.max(0, Math.min(7, parseInt($('dbg-pal').value, 10) || 0));
    for (let t = 0; t < 2; t++) {
        const c = debugCanvas('dbg-pt' + t, 128, 128);
        renderPatternTable(nes, t, pal, c.view);
        c.cx.putImageData(c.img, 0, 0);
    }
    const nt = debugCanvas('dbg-nt', 512, 480);
    renderNametables(nes, nt.view);
    nt.cx.putImageData(nt.img, 0, 0);
    const pc = debugCanvas('dbg-palette', 16, 2);
    paletteImageData(nes, pc.view);
    pc.cx.putImageData(pc.img, 0, 0);
    $('dbg-oam').textContent = oamLines(nes).join('\n');
}

function addBreakpointFromForm() {
    const a = parseHexAddress($('dbg-bp-input').value);
    if (a === null) {
        setDebugMsg('Adresse als Hex eingeben, z. B. 8005 oder $C000.', true);
        return;
    }
    if (!debugReady()) {
        setDebugMsg('Zuerst ein Spiel laden.', true);
        return;
    }
    dbg.addBreakpoint(a);
    $('dbg-bp-input').value = '';
    setDebugMsg('Breakpoint bei $' + dbgHex(a, 4) + '.');
    renderDebugger();
}

function debugStepInstruction() {
    if (!debugReady()) return;
    dbg.attach(nes);
    dbg.stepInstruction();
    drawFrame();
    setDebugMsg('');
    renderDebugger();
}

// One emulated frame; a breakpoint inside it stops early and reports itself through debugBreakHit
function debugStepFrame() {
    if (!debugReady()) return;
    dbg.attach(nes);
    dbg.prepareResume();
    runFrame();
    drawFrame();
    if (dbg.hitPc < 0) setDebugMsg('');
    renderDebugger();
}

// Weiter: leaves the panel and runs normally; the first instruction ignores a breakpoint it stands on
function debugContinue() {
    if (!debugReady()) return;
    dbg.attach(nes);
    dbg.prepareResume();
    closeDialog('dlg-debug');
    if (nes.paused) {
        autoPaused = false;
        setPaused(false);
        setStatus('Running: ' + romName);
    }
}

// Breakpoint reached (inside nes.stepFrame, at an instruction boundary): pause and show the panel
function debugBreakHit(pc) {
    if (!nes.paused) setPaused(true);
    setStatus('Breakpoint bei $' + dbgHex(pc, 4));
    showOsd('BREAKPOINT $' + dbgHex(pc, 4));
    const dlg = $('dlg-debug');
    if (!dlg.open) openDialog('dlg-debug');
    showDebugPanel('cpu');
    setDebugMsg('Gestoppt bei Breakpoint $' + dbgHex(pc, 4) + ' (Anweisung noch nicht ausgeführt).');
}
