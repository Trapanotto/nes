// ============================================================================
// Further cartridge boards (registered into MAPPER_CLASSES of mappers.js)
//
// Everything lives in one function scope, so the class names here can never
// collide with classes of mappers.js; only MAPPER_CLASSES is touched (at the
// end).  Behaviour per the NESdev wiki page of each mapper; the header comment
// of each class names its registers and what is left out.
//
// Conventions (see mappers.js): mirroring 0 = horizontal, 1 = vertical,
// 2 = single-screen lower (CIRAM page 0, "1ScA"), 3 = single-screen upper
// ("1ScB"), 5 = mapper-defined (ntMap / ntReadOnly, see PPU.setNametableMemory).
// Bus conflicts (where the wiki lists them): the latch sees the written value
// ANDed with the PRG ROM byte at the written address.
// Boards without PRG RAM have prgRamEnabled = false ($6000-$7FFF reads 0, as
// for the other boards of mappers.js), unless noted.
// Delayed IRQs (TC0690, RAMBO-1): the IRQ line goes up in a later CPU cycle
// than the counter event; `irqAt` holds that absolute CPU cycle and the
// cpuClock hook (one call per CPU cycle, nes.apuCycle - 1 = current cycle)
// raises the line when it is reached.
// ============================================================================
(function () {
    'use strict';

    function setIrqLine(m, on) {
        const nes = m.nes;
        if (nes && nes.cpu) nes.cpu.setIRQ(IRQ_MAPPER, on);
    }

    // CPU open bus (last value on the data bus)
    function openBus(m, addr) {
        const cpu = m.nes && m.nes.cpu;
        return (cpu && typeof cpu.bus === 'number') ? cpu.bus & 0xFF : (addr >> 8) & 0xFF;
    }

    // Pattern table reads while the CHR chip is disabled (93, 185).  The wiki:
    // open bus, in theory the low address byte, but hardware varies and
    // Mighty Bomb Jack needs a non-zero value at $0000 - so $FF here.
    const CHR_OPEN_BUS = 0xFF;

    // CPU cycle being clocked inside cpuClock (nes.apuCycle already counts it)
    function clockCycle(m) {
        const nes = m.nes;
        return nes && typeof nes.apuCycle === 'number' ? nes.apuCycle - 1 : 0;
    }

    // CPU cycle of the PPU's current dot (for events raised by PPU A12)
    function ppuCycle(m) {
        const nes = m.nes;
        if (nes && nes.ppu && typeof nes.cycleForDot === 'function') return nes.cycleForDot(nes.ppu.dotClock);
        return nes && nes.cpu ? nes.cpu.cycles : 0;
    }

    // The core syncs the PPU and the mapper clock before mapper writes to
    // $4020-$5FFF and $8000-$FFFF, but not before writes to $6000-$7FFF (RAM).
    // Boards with registers there call lowSync() first, so a bank switch or
    // IRQ register write takes effect at its own cycle (as NES.cpuWrite does
    // for $8000+), and lowSyncDone() afterwards.
    function lowSync(m) {
        const nes = m.nes;
        if (!nes || typeof nes.syncPPUWrite !== 'function') return;
        if (nes.mapperClock) nes.syncAPU(nes.cpu.cycles + 1);
        nes.syncPPUWrite();
    }
    function lowSyncDone(m) {
        const nes = m.nes;
        if (nes && typeof nes.updateEventCycle === 'function') nes.updateEventCycle();
    }

    // ---- savestate helpers ----
    // spec: { key: mask } - mask > 0: number & mask; 0: boolean; -1: any finite
    // number (default -1).  Typed arrays are copied element-wise (masked).
    function saveKeys(m, spec, out) {
        const r = out || {};
        for (const k in spec) {
            const v = m[k];
            r[k] = ArrayBuffer.isView(v) ? stateArray(v) : v;
        }
        return r;
    }
    function loadKeys(m, r, spec) {
        r = r || {};
        for (const k in spec) {
            const cur = m[k], v = r[k], mask = spec[k];
            if (ArrayBuffer.isView(cur)) {
                cur.fill(0);
                if (isStateArray(v)) {
                    const n = Math.min(cur.length, v.length);
                    for (let i = 0; i < n; i++) cur[i] = mask > 0 ? (v[i] & mask) : (v[i] | 0);
                }
            } else if (mask === 0) {
                m[k] = !!v;
            } else if (mask === -1) {
                m[k] = (typeof v === 'number' && Number.isFinite(v)) ? v : -1;
            } else {
                m[k] = (v | 0) & mask;
            }
        }
    }

    // ========================================================================
    // Discrete latch boards: one register `reg`, written at $8000-$FFFF
    // (subclasses may use other addresses).  Power-on value 0.
    // ========================================================================
    class LatchBoard extends Mapper {
        constructor(nes, id, busConflicts) {
            super(nes);
            this.id = id;
            this.reg = 0;
            this.busConflicts = !!busConflicts;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
        }
        reset() { this.reg = 0; }
        setMirror(m) { if (!this.fourScreen) this.mirroring = m; }
        writeRegister(addr, val) {
            if (this.busConflicts) val &= this.cpuRead(addr);
            this.reg = val;
            this.updateBanks();
        }
        saveRegs() { return { reg: this.reg }; }
        loadRegs(r) { this.reg = r.reg & 0xFF; }
    }

    // ------------------------------------------------------------------------
    // Mapper 13 - CPROM (Videomation).  $8000-$FFFF [.... ..CC], bus conflicts:
    // 4 KB CHR RAM bank at PPU $1000; $0000-$0FFF fixed to RAM page 0.  16 KB
    // CHR RAM, 32 KB PRG unbanked, mirroring from the header (vertical).
    // ------------------------------------------------------------------------
    class Mapper13 extends LatchBoard {
        constructor(nes) { super(nes, 13, true); }
        load(prgRom, chrRom, mirroring, fourScreen) {
            if (!(chrRom && chrRom.length > 0)) this.chrRam = new Uint8Array(16384);
            super.load(prgRom, chrRom, mirroring, fourScreen);
        }
        updateBanks() {
            this.setPrg32(0);
            this.setChr4(0, 0);
            this.setChr4(1, this.reg & 3);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 70 (Bandai discrete).  $8000-$FFFF [PPPP CCCC], bus conflicts:
    // 16 KB PRG at $8000 (last bank fixed at $C000), 8 KB CHR.  Header mirroring.
    // ------------------------------------------------------------------------
    class Mapper70 extends LatchBoard {
        constructor(nes) { super(nes, 70, true); }
        updateBanks() {
            this.setPrg16(0, this.reg >> 4);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(this.reg & 0x0F);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 152 (Bandai/Taito discrete).  $8000-$FFFF [MPPP CCCC], bus
    // conflicts: M = single screen (0 lower, 1 upper), 16 KB PRG at $8000
    // (last fixed at $C000), 8 KB CHR.
    // ------------------------------------------------------------------------
    class Mapper152 extends LatchBoard {
        constructor(nes) { super(nes, 152, true); }
        updateBanks() {
            this.setPrg16(0, (this.reg >> 4) & 7);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(this.reg & 0x0F);
            this.setMirror((this.reg & 0x80) ? 3 : 2);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 78 (Irem 74HC161/32; Holy Diver, Uchuusen - Cosmo Carrier).
    // $8000-$FFFF [CCCC MPPP], bus conflicts: 16 KB PRG at $8000 (last fixed at
    // $C000), 8 KB CHR, M = mirroring: submapper 3 (Holy Diver) 0 horizontal /
    // 1 vertical; submapper 1 (Cosmo Carrier) 0 single lower / 1 single upper.
    // Without a submapper the iNES "alternative nametables" flag (flags 6 bit 3)
    // picks Holy Diver (as the wiki recommends); it is not four-screen here.
    // ------------------------------------------------------------------------
    class Mapper78 extends LatchBoard {
        constructor(nes) { super(nes, 78, true); this.holyDiver = false; }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const sub = this.submapper | 0;
            this.holyDiver = sub === 3 ? true : sub === 1 ? false : !!fourScreen;
            super.load(prgRom, chrRom, mirroring, false);
        }
        updateBanks() {
            this.setPrg16(0, this.reg & 7);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(this.reg >> 4);
            const m = (this.reg >> 3) & 1;
            this.mirroring = this.holyDiver ? (m ? 1 : 0) : (m ? 3 : 2);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 79 - AVE NINA-03 / NINA-06.  Register at $4100-$5FFF where
    // (addr & $E100) = $4100: [.... PCCC] P = 32 KB PRG, CCC = 8 KB CHR.  No bus
    // conflicts, header mirroring, no PRG RAM.  (Mapper 113 multicarts: not here.)
    // ------------------------------------------------------------------------
    class Mapper79 extends LatchBoard {
        constructor(nes) { super(nes, 79, false); }
        updateBanks() {
            this.setPrg32((this.reg >> 3) & 1);
            this.setChr8(this.reg & 7);
        }
        cpuWrite(addr, val) {
            if (addr < 0x6000 && (addr & 0xE100) === 0x4100) { this.reg = val; this.updateBanks(); }
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 86 - Jaleco JF-13 (Moero!! Pro Yakyuu).  $6000-$6FFF [.CPP ..CC]:
    // PP = 32 KB PRG, CHR 8 KB = C (bit 6) as bit 2, CC bits 1-0.  $7000-$7FFF
    // [..RS TTTT] uPD7756C speech chip (Upd7756 below), the lines as wired:
    // T = sample number (data port), S = /START (0 asserted), R = /RESET (0
    // asserted) - wiki "..RP TTTT"; MAME's NES driver plays T on (v & $30) =
    // $20.  No PRG RAM, no bus conflicts, header mirroring.
    // ------------------------------------------------------------------------
    class Mapper86 extends LatchBoard {
        constructor(nes) { super(nes, 86, false); this.speech = new Upd7756(); }
        reset() { super.reset(); this.speech.powerOn(); }
        // Sample ROM of the speech chip (Uint8Array or null), see NES.setSpeechRom;
        // with a ROM the board gets a cpuClock hook (chip clock) and audio output
        setSpeechRom(bytes) { attachSpeechRom(this, bytes, true); }
        updateBanks() {
            this.setPrg32((this.reg >> 4) & 3);
            this.setChr8(((this.reg >> 4) & 4) | (this.reg & 3));
        }
        writeRegister() {}
        writeLow(addr, val) {
            if (addr < 0x7000) { lowSync(this); this.reg = val; this.updateBanks(); lowSyncDone(this); return; }
            const sp = this.speech, clocked = sp.rom !== null;
            if (clocked) lowSync(this);         // the chip is ticked up to this write's cycle
            sp.writePort(val & 0x0F);
            sp.setReset(val & 0x20);
            sp.setStart(val & 0x10);
            if (clocked) lowSyncDone(this);
        }
        saveRegs() { return { reg: this.reg, speech: this.speech.save() }; }
        loadRegs(r) { this.reg = r.reg & 0xFF; this.speech.load(r.speech); }
    }

    // ------------------------------------------------------------------------
    // Mapper 72 - Jaleco JF-17 (Pinball Quest, Moero!! Juudou Warriors, Moero!!
    // Pro Tennis) and mapper 92 - JF-19 (Moero!! Pro Soccer, Moero!! Pro Yakyuu
    // '88).  $8000-$FFFF, bus conflicts: [PCRS DDDD].  P = 1 after P = 0 (rising
    // edge of the previous write's bit 7) loads D as the 16 KB PRG bank: mapper
    // 72 at $8000 ($C000 = last bank), mapper 92 at $C000 ($8000 = bank 0).  C
    // = 1 after 0 loads D as the 8 KB CHR bank.  R / S drive /RESET and /START
    // of the uPD7756C (Upd7756 above, as on mapper 86: 0 asserts), A4-A0 of the
    // write address is the sample number.  Header mirroring, no PRG RAM.
    // NESdev wiki; edges and the PRG layouts as in Mesen2 JalecoJf17_19 and
    // MAME's nes_jf17 (which plays sample A4-A0 on (data & $30) = $20, the
    // same polarity).  D uses all 4 bits on both boards (the wiki's PRG bit 4
    // for mapper 92 would collide with S; 256 KB need only 4 bits).
    // Without a sample ROM (NES.setSpeechRom) the chip stays silent.
    // ------------------------------------------------------------------------
    class Mapper72 extends LatchBoard {
        constructor(nes, id) {
            super(nes, id || 72, true);
            this.jf19 = this.id === 92;
            this.prg = 0; this.chr = 0;
            this.speech = new Upd7756();
        }
        reset() { super.reset(); this.prg = 0; this.chr = 0; this.speech.powerOn(); }
        setSpeechRom(bytes) { attachSpeechRom(this, bytes, true); }
        updateBanks() {
            if (this.jf19) { this.setPrg16(0, 0); this.setPrg16(1, this.prg); }
            else { this.setPrg16(0, this.prg); this.setPrg16(1, this.prgBanks16 - 1); }
            this.setChr8(this.chr);
        }
        writeRegister(addr, val) {
            val &= this.cpuRead(addr);
            const old = this.reg;
            if ((val & 0x80) && !(old & 0x80)) this.prg = val & 0x0F;
            if ((val & 0x40) && !(old & 0x40)) this.chr = val & 0x0F;
            this.reg = val;
            this.updateBanks();
            const sp = this.speech;
            sp.writePort(addr & 0x1F);
            sp.setReset(val & 0x20);
            sp.setStart(val & 0x10);
        }
        saveRegs() { return { reg: this.reg, prg: this.prg, chr: this.chr, speech: this.speech.save() }; }
        loadRegs(r) {
            this.reg = r.reg & 0xFF; this.prg = r.prg & 0x0F; this.chr = r.chr & 0x0F;
            this.speech.load(r.speech);
        }
    }
    class Mapper92 extends Mapper72 { constructor(nes) { super(nes, 92); } }

    // ------------------------------------------------------------------------
    // Mapper 89 - Sunsoft-2 on Sunsoft-3 board (Tenka no Goikenban: Mito Koumon).
    // $8000-$FFFF [CPPP MCCC], bus conflicts: 16 KB PRG at $8000 (last fixed),
    // 8 KB CHR = bit 7 as bit 3 + bits 2-0, M = single screen (0 lower, 1 upper).
    // ------------------------------------------------------------------------
    class Mapper89 extends LatchBoard {
        constructor(nes) { super(nes, 89, true); }
        updateBanks() {
            this.setPrg16(0, (this.reg >> 4) & 7);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(((this.reg >> 4) & 8) | (this.reg & 7));
            this.setMirror((this.reg & 8) ? 3 : 2);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 93 - Sunsoft-2 on Sunsoft-3R board (Fantasy Zone, Shanghai).
    // $8000-$FFFF [.PPP ...E], bus conflicts: 16 KB PRG at $8000 (last fixed),
    // E = CHR RAM enable (0: writes ignored, reads open bus, see CHR_OPEN_BUS).
    // Header mirroring.  Power-on register 0 (CHR disabled until written).
    // ------------------------------------------------------------------------
    class Mapper93 extends LatchBoard {
        constructor(nes) { super(nes, 93, true); }
        updateBanks() {
            this.setPrg16(0, (this.reg >> 4) & 7);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(0);
        }
        ppuRead(addr) {
            if (!(this.reg & 1)) return CHR_OPEN_BUS;
            addr &= 0x1FFF;
            return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        }
        ppuWrite(addr, val) { if (this.reg & 1) super.ppuWrite(addr, val); }
    }

    // ------------------------------------------------------------------------
    // Mapper 94 - HVC-UN1ROM (Senjou no Ookami).  $8000-$FFFF [...P PP..], bus
    // conflicts: 16 KB PRG at $8000 (last fixed).  CHR RAM, header mirroring.
    // ------------------------------------------------------------------------
    class Mapper94 extends LatchBoard {
        constructor(nes) { super(nes, 94, true); }
        updateBanks() {
            this.setPrg16(0, (this.reg >> 2) & 7);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(0);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 97 - Irem TAM-S1 (Kaiketsu Yanchamaru).  $8000-$BFFF [M..P PPPP]
    // (no bus conflicts): 16 KB PRG at $C000, $8000-$BFFF fixed to the LAST
    // bank; M = 0 horizontal, 1 vertical.  Writes to $C000-$FFFF do nothing.
    // ------------------------------------------------------------------------
    class Mapper97 extends LatchBoard {
        constructor(nes) { super(nes, 97, false); }
        updateBanks() {
            this.setPrg16(0, this.prgBanks16 - 1);
            this.setPrg16(1, this.reg & 0x1F);
            this.setChr8(0);
            this.setMirror((this.reg & 0x80) ? 1 : 0);
        }
        writeRegister(addr, val) { if (addr < 0xC000) super.writeRegister(addr, val); }
    }

    // ------------------------------------------------------------------------
    // Mapper 140 - Jaleco JF-11/JF-14.  $6000-$7FFF [..PP CCCC]: 32 KB PRG,
    // 8 KB CHR.  No PRG RAM (the register sits there), header mirroring.
    // ------------------------------------------------------------------------
    class Mapper140 extends LatchBoard {
        constructor(nes) { super(nes, 140, false); }
        updateBanks() {
            this.setPrg32((this.reg >> 4) & 3);
            this.setChr8(this.reg & 0x0F);
        }
        writeRegister() {}
        writeLow(addr, val) { lowSync(this); this.reg = val; this.updateBanks(); lowSyncDone(this); }
    }

    // ------------------------------------------------------------------------
    // Mapper 180 - UNROM with 74HC08 (Crazy Climber).  $8000-$FFFF [.... .PPP],
    // bus conflicts: $8000-$BFFF fixed to the FIRST 16 KB bank, $C000-$FFFF
    // switchable.  CHR RAM, header mirroring.
    // ------------------------------------------------------------------------
    class Mapper180 extends LatchBoard {
        constructor(nes) { super(nes, 180, true); }
        updateBanks() {
            this.setPrg16(0, 0);
            this.setPrg16(1, this.reg & 7);
            this.setChr8(0);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 184 - Sunsoft-1.  $6000-$7FFF [.HHH .LLL]: 4 KB CHR at $0000 = LLL,
    // at $1000 = 4 | HH (the upper bank always has CHR A14 set: banks 4-7;
    // games write bit 6 set).  32 KB PRG unbanked.  No PRG RAM.  The Fantasy
    // Zone (Sunsoft-4 PCB) PRG register variant is not supported.
    // ------------------------------------------------------------------------
    class Mapper184 extends LatchBoard {
        constructor(nes) { super(nes, 184, false); }
        updateBanks() {
            this.setPrg32(0);
            this.setChr4(0, this.reg & 7);
            this.setChr4(1, 4 | ((this.reg >> 4) & 3));
        }
        writeRegister() {}
        writeLow(addr, val) { lowSync(this); this.reg = val; this.updateBanks(); lowSyncDone(this); }
    }

    // ------------------------------------------------------------------------
    // Mapper 185 - CNROM with CHR ROM copy protection.  $8000-$FFFF
    // [..DC ..BA], AND-type bus conflicts.  8 KB CHR (fixed bank 0); the chip
    // select bits BA enable CHR ROM only for one value per NES 2.0 submapper:
    // 4 -> %00, 5 -> %01, 6 -> %10, 7 -> %11.  Submapper 0 (and 1-3): the wiki
    // heuristic - CHR ROM disabled for the first two PPU pattern reads after
    // power-on, enabled from then on (rendering is off at that point, so these
    // are the game's $2007 reads; the reset button does not restart it).
    // Disabled CHR reads return CHR_OPEN_BUS.  Security diodes D/C: not needed.
    // ------------------------------------------------------------------------
    class Mapper185 extends LatchBoard {
        constructor(nes) { super(nes, 185, true); this.chrReads = 0; this.enableValue = -1; }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const sub = this.submapper | 0;
            this.enableValue = sub >= 4 && sub <= 7 ? sub - 4 : -1;
            super.load(prgRom, chrRom, mirroring, fourScreen);
        }
        reset() { this.reg = 0; this.chrReads = 0; }
        updateBanks() { this.setPrg32(0); this.setChr8(0); }
        chrEnabled() {
            return this.enableValue < 0 ? this.chrReads >= 2 : (this.reg & 3) === this.enableValue;
        }
        ppuRead(addr) {
            if (!this.chrEnabled()) {
                if (this.enableValue < 0) this.chrReads++;
                return CHR_OPEN_BUS;
            }
            addr &= 0x1FFF;
            return this.chrData[this.chrMap[addr >> 10] + (addr & 0x3FF)];
        }
        ppuWrite(addr, val) { if (this.chrEnabled()) super.ppuWrite(addr, val); }
        saveRegs() { return { reg: this.reg, chrReads: this.chrReads }; }
        loadRegs(r) { this.reg = r.reg & 0xFF; this.chrReads = Math.min(2, r.chrReads | 0); }
    }

    // ------------------------------------------------------------------------
    // Mapper 232 - Camerica BF9096 (Quattro multicarts).  $8000-$BFFF
    // [...B B...] = 64 KB block, $C000-$FFFF [.... ..PP] = 16 KB page in it:
    // $8000 = block*4 + page, $C000 = block*4 + 3.  NES 2.0 submapper 1
    // (Aladdin Deck Enhancer) has the two block bits swapped.  CHR RAM, header
    // mirroring, no bus conflicts.
    // ------------------------------------------------------------------------
    class Mapper232 extends Mapper {
        constructor(nes) { super(nes); this.id = 232; this.block = 0; this.page = 0; this.aladdin = false; }
        load(prgRom, chrRom, mirroring, fourScreen) {
            this.aladdin = (this.submapper | 0) === 1;
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
        }
        reset() { this.block = 0; this.page = 0; }
        updateBanks() {
            this.setPrg16(0, this.block * 4 + this.page);
            this.setPrg16(1, this.block * 4 + 3);
            this.setChr8(0);
        }
        writeRegister(addr, val) {
            if (addr < 0xC000) {
                this.block = this.aladdin ? ((val >> 4) & 1) | ((val >> 2) & 2) : (val >> 3) & 3;
            } else {
                this.page = val & 3;
            }
            this.updateBanks();
        }
        saveRegs() { return { block: this.block, page: this.page }; }
        loadRegs(r) { this.block = r.block & 3; this.page = r.page & 3; }
    }

    // ========================================================================
    // MMC3 / Namco 108 relatives
    // ========================================================================

    // ------------------------------------------------------------------------
    // Mapper 118 - TxSROM (TKSROM, TLSROM; Armadillo, Pro Sport Hockey, ...).
    // MMC3 whose CHR A17 (bit 7 of a CHR bank value) drives CIRAM A10 instead of
    // the $A000 mirroring bit (writes to $A000 have no effect).  Nametable n
    // ($2000 + n * $400) takes the bit of the bank that maps the pattern
    // address $0000 + n * $400: CHR mode 0 -> R0 for $2000/$2400, R1 for
    // $2800/$2C00; CHR mode 1 ($8000 bit 7) -> R2..R5 one each.  Everything else
    // (PRG, IRQ, PRG RAM) is the Mapper4 code; CHR banks use bits 0-6.
    // ------------------------------------------------------------------------
    class Mapper118 extends Mapper4 {
        constructor(nes) {
            super(nes);
            this.id = 118;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
        }
        updateBanks() {
            super.updateBanks();
            const d = this.bankData;
            for (let i = 0; i < 4; i++) {
                const v = this.chrMode ? d[2 + i] : d[i >> 1];
                this.ntMap[i] = (v >> 7) << 10;
            }
            this.mirroring = 5;
            if (this.nes && this.nes.ppu) this.nes.ppu.nametablesChanged();
        }
        writeRegister(addr, val) {
            if ((addr & 0xE001) === 0xA000) return;
            super.writeRegister(addr, val);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 119 - TQROM (Pinbot, High Speed).  MMC3 with CHR ROM plus 8 KB CHR
    // RAM: bit 6 of a CHR bank value selects the RAM (1 KB page = bits 0-2),
    // otherwise CHR ROM bank = bits 0-5.  The RAM is kept after the ROM in one
    // array (`chrData`), saved as regs.tqRam.  Without CHR ROM in the file every
    // bank is RAM.  Everything else is the Mapper4 code.
    // ------------------------------------------------------------------------
    class Mapper119 extends Mapper4 {
        constructor(nes) {
            super(nes);
            this.id = 119;
            this.romLen = 0;
            this.tqRam = this.chrRam;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            if (chrRom && chrRom.length > 0) {
                const rom = Mapper.pad(chrRom, 1024);
                this.romLen = rom.length;
                super.load(prgRom, rom, mirroring, fourScreen);
                const all = new Uint8Array(rom.length + 8192);
                all.set(rom);
                this.chrData = all;
                this.tqRam = all.subarray(rom.length);
            } else {
                this.romLen = 0;
                super.load(prgRom, chrRom, mirroring, fourScreen);
                this.tqRam = this.chrRam;
            }
            this.updateBanks();
        }
        setChr1(slot, bank) {
            if (this.romLen === 0 || (bank & 0x40)) this.chrMap[slot] = this.romLen + ((bank & 7) << 10);
            else this.chrMap[slot] = ((bank & 0x3F) % this.chrBanks1) << 10;
        }
        ppuWrite(addr, val) {
            addr &= 0x1FFF;
            const o = this.chrMap[addr >> 10];
            if (o >= this.romLen) this.chrData[o + (addr & 0x3FF)] = val;
        }
        saveRegs() {
            const r = super.saveRegs();
            if (this.romLen) r.tqRam = stateArray(this.tqRam);
            return r;
        }
        loadRegs(r) {
            super.loadRegs(r);
            if (this.romLen && isStateArray(r.tqRam) && r.tqRam.length === 8192) this.tqRam.set(r.tqRam);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 76 - NAMCOT-3446 (Digital Devil Story: Megami Tensei).  Namco 108
    // ($8000 select / $8001 data, nothing at $A000-$FFFF): R2-R5 are 2 KB CHR
    // banks at $0000/$0800/$1000/$1800 (6 bits, 128 KB); R0/R1 unused; PRG as
    // Namco 108 (R6 $8000, R7 $A000, last two fixed).  Header mirroring.
    // ------------------------------------------------------------------------
    class Mapper76 extends Mapper206 {
        constructor(nes) { super(nes); this.id = 76; }
        updateBanks() {
            super.updateBanks();
            const d = this.bankData;
            for (let i = 0; i < 4; i++) {
                const v = d[2 + i] & 0x3F;
                this.setChr1(i * 2, v * 2);
                this.setChr1(i * 2 + 1, v * 2 + 1);
            }
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 88 - NAMCOT-3443/3433 (Namco 108 with PPU A12 on CHR A16): the
    // 2 KB banks R0/R1 ($0000-$0FFF) reach only the first 64 KB (bit 6 = 0),
    // the 1 KB banks R2-R5 ($1000-$1FFF) only the second (bit 6 = 1).
    // Everything else as mapper 206; header mirroring.
    // ------------------------------------------------------------------------
    class Mapper88 extends Mapper206 {
        constructor(nes) { super(nes); this.id = 88; }
        updateBanks() {
            super.updateBanks();
            const d = this.bankData;
            const r0 = d[0] & 0x3E, r1 = d[1] & 0x3E;
            this.setChr1(0, r0); this.setChr1(1, r0 + 1);
            this.setChr1(2, r1); this.setChr1(3, r1 + 1);
            for (let i = 0; i < 4; i++) this.setChr1(4 + i, (d[2 + i] & 0x3F) | 0x40);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 154 - NAMCOT-3453 (Devil Man): mapper 88 plus single-screen
    // mirroring from bit 6 of ANY write to $8000-$FFFF (0 lower, 1 upper).
    // ------------------------------------------------------------------------
    class Mapper154 extends Mapper88 {
        constructor(nes) { super(nes); this.id = 154; }
        writeRegister(addr, val) {
            if (!this.fourScreen) this.mirroring = (val & 0x40) ? 3 : 2;
            super.writeRegister(addr, val);
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 95 - NAMCOT-3425 (Dragon Buster).  Namco 108 whose CHR A15 (bit 5
    // of the bank value) drives CIRAM A10: R0 (2 KB at $0000) picks the CIRAM
    // page of $2000/$2400, R1 (2 KB at $0800) that of $2800/$2C00.  The CHR
    // banks themselves use the full value.  Everything else as mapper 206.
    // ------------------------------------------------------------------------
    class Mapper95 extends Mapper206 {
        constructor(nes) {
            super(nes);
            this.id = 95;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
        }
        updateBanks() {
            super.updateBanks();
            const d = this.bankData;
            const a = ((d[0] >> 5) & 1) << 10, b = ((d[1] >> 5) & 1) << 10;
            this.ntMap[0] = a; this.ntMap[1] = a; this.ntMap[2] = b; this.ntMap[3] = b;
            this.mirroring = 5;
            if (this.nes && this.nes.ppu) this.nes.ppu.nametablesChanged();
        }
    }

    // ========================================================================
    // Boards with IRQ counters (and other ASICs)
    // ========================================================================

    // ------------------------------------------------------------------------
    // Mapper 73 - Konami VRC3 (Salamander).  $F000 [.... .PPP] 16 KB PRG at
    // $8000 (last fixed); $8000/$9000/$A000/$B000 IRQ latch bits 0-3 / 4-7 /
    // 8-11 / 12-15; $C000 control [.... .MEA] (any write acknowledges; E set
    // reloads all 16 counter bits from the latch); $D000 acknowledge, E = A.
    // Counter: +1 per CPU cycle while E.  16-bit mode: overflow from $FFFF ->
    // IRQ, counter = latch.  8-bit mode (M): only the low byte counts; overflow
    // from $FF -> IRQ, low byte = latch low byte.  8 KB PRG RAM, CHR RAM,
    // header mirroring.
    // ------------------------------------------------------------------------
    class Mapper73 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 73;
            this.prg = 0; this.latch = 0; this.counter = 0;
            this.irqE = false; this.irqA = false; this.irqM = false;
        }
        reset() {
            this.prg = 0; this.latch = 0; this.counter = 0;
            this.irqE = false; this.irqA = false; this.irqM = false;
            setIrqLine(this, false);
        }
        updateBanks() {
            this.setPrg16(0, this.prg);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(0);
        }
        writeRegister(addr, val) {
            const v = val & 0x0F;
            switch (addr & 0xF000) {
                case 0x8000: this.latch = (this.latch & 0xFFF0) | v; break;
                case 0x9000: this.latch = (this.latch & 0xFF0F) | (v << 4); break;
                case 0xA000: this.latch = (this.latch & 0xF0FF) | (v << 8); break;
                case 0xB000: this.latch = (this.latch & 0x0FFF) | (v << 12); break;
                case 0xC000:
                    setIrqLine(this, false);
                    this.irqA = (val & 1) !== 0;
                    this.irqE = (val & 2) !== 0;
                    this.irqM = (val & 4) !== 0;
                    if (this.irqE) this.counter = this.latch;
                    break;
                case 0xD000:
                    setIrqLine(this, false);
                    this.irqE = this.irqA;
                    break;
                case 0xF000: this.prg = val & 7; this.updateBanks(); break;
            }
        }
        cpuClock(n) {
            if (!this.irqE) return;
            while (n-- > 0) {
                if (this.irqM) {
                    const lo = (this.counter & 0xFF) + 1;
                    if (lo > 0xFF) { this.counter = (this.counter & 0xFF00) | (this.latch & 0xFF); setIrqLine(this, true); }
                    else this.counter = (this.counter & 0xFF00) | lo;
                } else if (this.counter === 0xFFFF) {
                    this.counter = this.latch; setIrqLine(this, true);
                } else {
                    this.counter++;
                }
            }
        }
        saveRegs() { return saveKeys(this, Mapper73.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper73.KEYS); }
    }
    Mapper73.KEYS = { prg: 7, latch: 0xFFFF, counter: 0xFFFF, irqE: 0, irqA: 0, irqM: 0 };

    // ------------------------------------------------------------------------
    // Mapper 75 - Konami VRC1 (and Jaleco JF-20/22).  8 KB PRG: $8000 -> $8000,
    // $A000 -> $A000, $C000 -> $C000 (4 bits each), $E000 fixed to the last
    // bank.  $9000 [.... .BAM]: M mirroring (0 vertical, 1 horizontal; ignored
    // with four-screen), A / B = bit 4 of the 4 KB CHR bank at $0000 / $1000.
    // $E000 / $F000 [.... CCCC] low 4 bits of those CHR banks.  No PRG RAM.
    // ------------------------------------------------------------------------
    class Mapper75 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 75;
            this.prg = new Uint8Array(3);
            this.chr = new Uint8Array(2);
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
        }
        reset() { this.prg.fill(0); this.chr.fill(0); }
        updateBanks() {
            for (let i = 0; i < 3; i++) this.setPrg8(i, this.prg[i]);
            this.setPrg8(3, this.prgBanks8 - 1);
            this.setChr4(0, this.chr[0]);
            this.setChr4(1, this.chr[1]);
        }
        writeRegister(addr, val) {
            switch (addr & 0xF000) {
                case 0x8000: this.prg[0] = val & 0x0F; break;
                case 0xA000: this.prg[1] = val & 0x0F; break;
                case 0xC000: this.prg[2] = val & 0x0F; break;
                case 0x9000:
                    if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1;
                    this.chr[0] = (this.chr[0] & 0x0F) | ((val & 2) << 3);
                    this.chr[1] = (this.chr[1] & 0x0F) | ((val & 4) << 2);
                    break;
                case 0xE000: this.chr[0] = (this.chr[0] & 0x10) | (val & 0x0F); break;
                case 0xF000: this.chr[1] = (this.chr[1] & 0x10) | (val & 0x0F); break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper75.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper75.KEYS); }
    }
    Mapper75.KEYS = { prg: 0x0F, chr: 0x1F };

    // ========================================================================
    // NEC uPD7755C / uPD7756C ADPCM speech chip of the Jaleco boards (mapper
    // 18 $F003, mapper 86 $7000).  Port of the standalone ("master") mode of
    // MAME's src/devices/sound/upd7759.cpp (upd775x_device / upd7756_device,
    // BSD-3-Clause, by J. Buchmueller, M. Balfour, H. Cohen, O. Galibert and
    // A. Giles): the step and state tables, update_adpcm, the advance_state
    // machine with its clock counts (incl. the DRQ drop states the 7756 keeps
    // for timing), the RESET / START line edges and busy_r.  As in MAME's
    // 7756 the sample offsets are not shifted and there is no start delay.
    //   Sample ROM = the chip's internal mask ROM (not in the .nes file, the
    //   user supplies it, see NES.setSpeechRom): byte 0 = number of the last
    //   sample, bytes 1-4 = $5A $A5 $69 $55, then a big-endian word per sample
    //   at 5 + 2n = its offset; the byte at the offset is skipped (MAME's
    //   DUMMY2), the block headers follow:  $00 after a non-zero header = end;
    //   00dddddd = silence of (d + 1) * 1024 clocks (resets the decoder);
    //   01ffffff = 256 nibbles;  10ffffff nn = nn + 1 nibbles (an odd last
    //   nibble is dropped);  11---rrr = the next block is played r + 1 times.
    //   One nibble every 4 * (f + 1) clocks.
    //   Clock: 640 kHz (MAME's STANDARD_CLOCK), i.e. 160 kHz / (f + 1) per
    //   nibble.  The chip runs from its own resonator, so a phase accumulator
    //   turns CPU cycles (cpuClock hook, cpuHz = the APU's CPU clock of the
    //   region) into chip clocks.  As in MAME it only counts while busy.
    //   Without a sample ROM START is ignored: the chip stays idle (not busy)
    //   and silent.  BUSY is not readable by the CPU on these boards.
    //   Line timing (not in MAME; NESdev wiki, mappers 18 / 72 / 86), counted in
    //   CPU cycles: RESET acts once it has been asserted for 34 cycles (19 us), a
    //   shorter pulse does nothing; START is ignored until 23 cycles after RESET
    //   was released.  Own assumption: a START still asserted at that point then
    //   starts the sample (games that release RESET and assert START in one write).
    //   Left out: a START held past the end of a sample starting a random one
    //   (wiki, mapper 18 only).
    //   Output: 0 while idle, else the ADPCM accumulator (int16, unclamped
    //   as in MAME; the real DAC has 9 bits) times UPD7756_UNIT.
    // ========================================================================
    const UPD7756_STEP = new Int16Array([
        0, 0, 1, 2, 3, 5, 7, 10, 0, 0, -1, -2, -3, -5, -7, -10,
        0, 1, 2, 3, 4, 6, 8, 13, 0, -1, -2, -3, -4, -6, -8, -13,
        0, 1, 2, 4, 5, 7, 10, 15, 0, -1, -2, -4, -5, -7, -10, -15,
        0, 1, 3, 4, 6, 9, 13, 19, 0, -1, -3, -4, -6, -9, -13, -19,
        0, 2, 3, 5, 8, 11, 15, 23, 0, -2, -3, -5, -8, -11, -15, -23,
        0, 2, 4, 7, 10, 14, 19, 29, 0, -2, -4, -7, -10, -14, -19, -29,
        0, 3, 5, 8, 12, 16, 22, 33, 0, -3, -5, -8, -12, -16, -22, -33,
        1, 4, 7, 10, 15, 20, 29, 43, -1, -4, -7, -10, -15, -20, -29, -43,
        1, 4, 8, 13, 18, 25, 35, 53, -1, -4, -8, -13, -18, -25, -35, -53,
        1, 6, 10, 16, 22, 31, 43, 64, -1, -6, -10, -16, -22, -31, -43, -64,
        2, 7, 12, 19, 27, 37, 51, 76, -2, -7, -12, -19, -27, -37, -51, -76,
        2, 9, 16, 24, 34, 46, 64, 96, -2, -9, -16, -24, -34, -46, -64, -96,
        3, 11, 19, 29, 41, 57, 79, 117, -3, -11, -19, -29, -41, -57, -79, -117,
        4, 13, 24, 36, 50, 69, 96, 143, -4, -13, -24, -36, -50, -69, -96, -143,
        4, 16, 29, 44, 62, 85, 118, 175, -4, -16, -29, -44, -62, -85, -118, -175,
        6, 20, 36, 54, 76, 104, 144, 214, -6, -20, -36, -54, -76, -104, -144, -214]);
    const UPD7756_STATE = new Int8Array([-1, -1, 0, 0, 1, 2, 2, 3, -1, -1, 0, 0, 1, 2, 2, 3]);
    const UPD7756_CLOCK = 640000;
    const UPD7756_RESET_HOLD = 34, UPD7756_START_LOCK = 23;     // CPU cycles
    // Mixer level per accumulator step.  Not measured: full scale of the
    // 9-bit DAC (+-256) = +-0.25, about 1.7 APU pulses at volume 15.
    const UPD7756_UNIT = 1 / 1024;
    // chip states (MAME's enum order)
    const UPD_IDLE = 0, UPD_DROP_DRQ = 1, UPD_START = 2, UPD_FIRST_REQ = 3, UPD_LAST_SAMPLE = 4,
        UPD_DUMMY1 = 5, UPD_ADDR_MSB = 6, UPD_ADDR_LSB = 7, UPD_DUMMY2 = 8, UPD_BLOCK_HEADER = 9,
        UPD_NIBBLE_COUNT = 10, UPD_NIBBLE_MSN = 11, UPD_NIBBLE_LSN = 12;

    class Upd7756 {
        constructor() {
            this.rom = null;
            this.powerOn();
        }
        // Lines high (RESET / START not asserted), as MAME's constructor
        powerOn() {
            this.fifoIn = 0; this.resetLine = 1; this.startLine = 1;
            this.resetHold = 0;          // CPU cycles until an asserted RESET acts
            this.startLock = 0;          // CPU cycles until START is accepted after RESET
            this.deviceReset();
        }
        // MAME device_reset (upd775x + upd7756: DRQ low)
        deviceReset() {
            this.state = UPD_IDLE; this.clocksLeft = 0; this.nibblesLeft = 0; this.repeatCount = 0;
            this.postDrqState = UPD_IDLE; this.postDrqClocks = 0; this.reqSample = 0; this.lastSample = 0;
            this.blockHeader = 0; this.sampleRate = 0; this.firstValidHeader = 0; this.offset = 0;
            this.repeatOffset = 0; this.adpcmState = 0; this.adpcmData = 0; this.sample = 0; this.drq = 0;
            this.phase = 0;              // MAME m_pos
            this.level = 0;
        }
        // Sample ROM (Uint8Array or null); the chip starts idle
        setRom(bytes) {
            this.resetHold = 0; this.startLock = 0;
            this.rom = bytes && bytes.length ? new Uint8Array(bytes) : null;
            this.deviceReset();
        }
        busy() { return this.state !== UPD_IDLE; }
        readByte(a) { const r = this.rom; return a < r.length ? r[a] : 0; }

        // ---- lines (MAME port_w / reset_w / start_w, applied at once) ----
        writePort(v) { this.fifoIn = v & 0xFF; }
        // level 0 = asserted; resets the chip after UPD7756_RESET_HOLD cycles (lineClock)
        setReset(level) {
            const old = this.resetLine;
            this.resetLine = level ? 1 : 0;
            if (!this.rom || old === this.resetLine) return;
            if (old) { this.resetHold = UPD7756_RESET_HOLD; this.startLock = 0; }
            else { this.resetHold = 0; this.startLock = UPD7756_START_LOCK; }
        }
        // a falling edge while idle and out of reset starts sample fifoIn
        setStart(level) {
            const old = this.startLine;
            this.startLine = level ? 1 : 0;
            if (old && !this.startLine && this.startLock === 0) this.tryStart();
        }
        tryStart() {
            if (this.state === UPD_IDLE && !this.startLine && this.resetLine && this.rom) this.state = UPD_START;
        }
        // one CPU cycle of the RESET / START line timers
        lineClock() {
            if (this.resetHold > 0 && --this.resetHold === 0) this.deviceReset();
            if (this.startLock > 0 && --this.startLock === 0) this.tryStart();
        }

        updateAdpcm(d) {
            this.sample = ((this.sample + UPD7756_STEP[this.adpcmState * 16 + d]) << 16) >> 16;
            const s = this.adpcmState + UPD7756_STATE[d];
            this.adpcmState = s < 0 ? 0 : s > 15 ? 15 : s;
        }

        // MAME advance_state, standalone mode
        advance() {
            switch (this.state) {
                case UPD_IDLE:
                    this.clocksLeft = 4;
                    break;
                case UPD_DROP_DRQ:
                    this.drq = 0;
                    this.clocksLeft = this.postDrqClocks;
                    this.state = this.postDrqState;
                    break;
                case UPD_START:
                    this.reqSample = this.fifoIn;
                    this.clocksLeft = 70;
                    this.state = UPD_FIRST_REQ;
                    break;
                case UPD_FIRST_REQ:
                    this.drq = 1;
                    this.clocksLeft = 44;
                    this.state = UPD_LAST_SAMPLE;
                    break;
                case UPD_LAST_SAMPLE:
                    this.lastSample = this.readByte(0);
                    this.drq = 1;
                    this.clocksLeft = 28;
                    this.state = this.reqSample > this.lastSample ? UPD_IDLE : UPD_DUMMY1;
                    break;
                case UPD_DUMMY1:
                    this.drq = 1;
                    this.clocksLeft = 32;
                    this.state = UPD_ADDR_MSB;
                    break;
                case UPD_ADDR_MSB:
                    this.offset = this.readByte(this.reqSample * 2 + 5) << 8;
                    this.drq = 1;
                    this.clocksLeft = 44;
                    this.state = UPD_ADDR_LSB;
                    break;
                case UPD_ADDR_LSB:
                    this.offset |= this.readByte(this.reqSample * 2 + 6);
                    this.drq = 1;
                    this.clocksLeft = 36;
                    this.state = UPD_DUMMY2;
                    break;
                case UPD_DUMMY2:
                    this.offset++;
                    this.firstValidHeader = 0;
                    this.drq = 1;
                    this.clocksLeft = 36;
                    this.state = UPD_BLOCK_HEADER;
                    break;
                case UPD_BLOCK_HEADER: {
                    if (this.repeatCount) { this.repeatCount--; this.offset = this.repeatOffset; }
                    const h = this.blockHeader = this.readByte(this.offset++);
                    this.drq = 1;
                    switch (h & 0xC0) {
                        case 0x00:      // silence
                            this.clocksLeft = 1024 * ((h & 0x3F) + 1);
                            this.state = (h === 0 && this.firstValidHeader) ? UPD_IDLE : UPD_BLOCK_HEADER;
                            this.sample = 0;
                            this.adpcmState = 0;
                            break;
                        case 0x40:      // 256 nibbles
                            this.sampleRate = (h & 0x3F) + 1;
                            this.nibblesLeft = 256;
                            this.clocksLeft = 36;
                            this.state = UPD_NIBBLE_MSN;
                            break;
                        case 0x80:      // n nibbles
                            this.sampleRate = (h & 0x3F) + 1;
                            this.clocksLeft = 36;
                            this.state = UPD_NIBBLE_COUNT;
                            break;
                        default:        // repeat loop
                            this.repeatCount = (h & 7) + 1;
                            this.repeatOffset = this.offset;
                            this.clocksLeft = 36;
                            this.state = UPD_BLOCK_HEADER;
                            break;
                    }
                    if (h !== 0) this.firstValidHeader = 1;
                    break;
                }
                case UPD_NIBBLE_COUNT:
                    this.nibblesLeft = this.readByte(this.offset++) + 1;
                    this.drq = 1;
                    this.clocksLeft = 36;
                    this.state = UPD_NIBBLE_MSN;
                    break;
                case UPD_NIBBLE_MSN:
                    this.adpcmData = this.readByte(this.offset++);
                    this.updateAdpcm(this.adpcmData >> 4);
                    this.drq = 1;
                    this.clocksLeft = this.sampleRate * 4;
                    this.state = --this.nibblesLeft === 0 ? UPD_BLOCK_HEADER : UPD_NIBBLE_LSN;
                    break;
                case UPD_NIBBLE_LSN:
                    this.updateAdpcm(this.adpcmData & 15);
                    this.clocksLeft = this.sampleRate * 4;
                    this.state = --this.nibblesLeft === 0 ? UPD_BLOCK_HEADER : UPD_NIBBLE_MSN;
                    break;
            }
            if (this.drq) {
                this.postDrqState = this.state;
                this.postDrqClocks = this.clocksLeft - 21;
                this.state = UPD_DROP_DRQ;
                this.clocksLeft = 21;
            }
        }

        // n CPU cycles at cpuHz.  Per chip clock: one count down; at 0 the
        // next state (a negative count, MAME's postDrqClocks < 0, is carried
        // into the next state as MAME's sound_stream_update does).
        clock(n, cpuHz) {
            while (n > 0 && (this.resetHold | this.startLock) !== 0) {
                this.chipClock(1, cpuHz);
                this.lineClock();
                n--;
            }
            if (n > 0) this.chipClock(n, cpuHz);
        }
        chipClock(n, cpuHz) {
            if (this.state === UPD_IDLE) return;
            let ph = this.phase + n * UPD7756_CLOCK;
            if (ph < cpuHz) { this.phase = ph; return; }
            do {
                ph -= cpuHz;
                let left = this.clocksLeft - 1;
                while (left <= 0) {
                    this.clocksLeft = left;
                    this.advance();
                    if (this.state === UPD_IDLE) { left = 0; break; }
                    left += this.clocksLeft;
                }
                this.clocksLeft = left;
                if (this.state === UPD_IDLE) { ph = 0; break; }
            } while (ph >= cpuHz);
            this.phase = ph;
            this.level = this.state === UPD_IDLE ? 0 : this.sample * UPD7756_UNIT;
        }

        save() { return saveKeys(this, Upd7756.KEYS); }
        load(r) {
            if (!r || typeof r !== 'object') { this.powerOn(); return; }
            loadKeys(this, r, Upd7756.KEYS);
            if (this.state > UPD_NIBBLE_LSN) this.state = UPD_IDLE;
            if (this.postDrqState > UPD_NIBBLE_LSN) this.postDrqState = UPD_IDLE;
            this.sample = (this.sample << 16) >> 16;
            if (!(this.phase >= 0)) this.phase = 0;
            if (!this.rom) this.deviceReset();
            this.level = this.state === UPD_IDLE ? 0 : this.sample * UPD7756_UNIT;
        }
    }
    Upd7756.KEYS = { fifoIn: 0xFF, resetLine: 1, startLine: 1, resetHold: 0x3F, startLock: 0x1F, drq: 1, state: 0x0F, clocksLeft: -1,
        nibblesLeft: 0x1FF, repeatCount: 0x0F, postDrqState: 0x0F, postDrqClocks: -1, reqSample: 0xFF,
        lastSample: 0xFF, blockHeader: 0xFF, sampleRate: 0x7F, firstValidHeader: 1, offset: 0x1FFFF,
        repeatOffset: 0x1FFFF, adpcmState: 0x0F, adpcmData: 0xFF, sample: -1, phase: -1 };
    // Hooks installed on a mapper with the chip while a sample ROM is attached
    // (no ROM: no audio hook, and mapper 86 keeps running without cpuClock)
    function speechCpuHz(m) {
        const apu = m.nes && m.nes.apu;
        return (apu && apu.cpuClockRate) || 1789773;
    }
    function speechAudioOutput() { return this.speech.level; }
    function speechCpuClock(n) { this.speech.clock(n, speechCpuHz(this)); }
    function attachSpeechRom(m, bytes, ownClock) {
        m.speech.setRom(bytes);
        if (m.speech.rom) {
            m.audioOutput = speechAudioOutput;
            if (ownClock) m.cpuClock = speechCpuClock;
        } else {
            delete m.audioOutput;
            if (ownClock) delete m.cpuClock;
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 18 - Jaleco SS88006.  Registers decoded with mask $F003, all
    // 4-bit nibbles:  $8000/$8001 PRG $8000 (low nibble / high 2 bits),
    // $8002/$8003 PRG $A000, $9000/$9001 PRG $C000 ($E000 fixed to last);
    // $9002 bit 0 PRG RAM enable, bit 1 write enable;  $A000-$D003 eight 1 KB
    // CHR banks (low / high nibble pairs);  $E000-$E003 IRQ reload nibbles (LSB
    // first);  $F000 reload counter + acknowledge;  $F001 [.... SSSE] control
    // (E count, size: bit 3 4-bit, else bit 2 8-bit, else bit 1 12-bit, else
    // 16-bit) + acknowledge;  $F002 mirroring 0 H, 1 V, 2 single lower, 3 single
    // upper.  IRQ: while E, every CPU cycle the low `size` bits of the counter
    // count down (higher bits untouched); a wrap of that part raises the IRQ.
    // $F003 [NNNN NNSR] uPD7755C/7756C speech (some boards, e.g. JF-23/24/29/
    // 33; Upd7756 above): N = sample number (chip data port), S = 1 asserts
    // START, R = 1 asserts RESET (NESdev wiki; MAME's NES driver plays
    // sample N when the low bits are 10).  Simplification: PRG RAM starts
    // enabled and writable (power-on value of $9002 unknown).
    // ------------------------------------------------------------------------
    class Mapper18 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 18;
            this.prg = new Uint8Array(3);
            this.chr = new Uint8Array(8);
            this.reload = 0; this.counter = 0; this.ctl = 0;
            this.speech = new Upd7756();
        }
        reset() {
            this.prg.fill(0); this.chr.fill(0);
            this.reload = 0; this.counter = 0; this.ctl = 0;
            this.prgRamEnabled = true; this.prgRamWritable = true;
            this.speech.powerOn();
            setIrqLine(this, false);
        }
        // Sample ROM of the speech chip (Uint8Array or null), see NES.setSpeechRom
        setSpeechRom(bytes) { attachSpeechRom(this, bytes, false); }
        updateBanks() {
            for (let i = 0; i < 3; i++) this.setPrg8(i, this.prg[i]);
            this.setPrg8(3, this.prgBanks8 - 1);
            for (let i = 0; i < 8; i++) this.setChr1(i, this.chr[i]);
        }
        writeRegister(addr, val) {
            const v = val & 0x0F, a = addr & 0xF003;
            if (a >= 0xA000 && a < 0xE000) {
                const i = ((a - 0xA000) >> 11) | ((a >> 1) & 1);
                this.chr[i] = (a & 1) ? (this.chr[i] & 0x0F) | (v << 4) : (this.chr[i] & 0xF0) | v;
                this.updateBanks();
                return;
            }
            switch (a) {
                case 0x8000: this.prg[0] = (this.prg[0] & 0x30) | v; break;
                case 0x8001: this.prg[0] = (this.prg[0] & 0x0F) | ((v & 3) << 4); break;
                case 0x8002: this.prg[1] = (this.prg[1] & 0x30) | v; break;
                case 0x8003: this.prg[1] = (this.prg[1] & 0x0F) | ((v & 3) << 4); break;
                case 0x9000: this.prg[2] = (this.prg[2] & 0x30) | v; break;
                case 0x9001: this.prg[2] = (this.prg[2] & 0x0F) | ((v & 3) << 4); break;
                case 0x9002: this.prgRamEnabled = (val & 1) !== 0; this.prgRamWritable = (val & 2) !== 0; return;
                case 0xE000: case 0xE001: case 0xE002: case 0xE003: {
                    const s = (a & 3) * 4;
                    this.reload = (this.reload & ~(0xF << s) & 0xFFFF) | (v << s);
                    return;
                }
                case 0xF000: this.counter = this.reload; setIrqLine(this, false); return;
                case 0xF001: this.ctl = v; setIrqLine(this, false); return;
                case 0xF002: if (!this.fourScreen) this.mirroring = val & 3; return;
                case 0xF003: {        // speech: data port, then RESET, then START
                    const sp = this.speech;
                    sp.writePort(val >> 2);
                    sp.setReset(!(val & 1));
                    sp.setStart(!(val & 2));
                    return;
                }
                default: return;      // $9003
            }
            this.updateBanks();
        }
        cpuClock(n) {
            if (this.speech.rom !== null) this.speech.clock(n, speechCpuHz(this));
            const c = this.ctl;
            if (!(c & 1)) return;
            const mask = (c & 8) ? 0x000F : (c & 4) ? 0x00FF : (c & 2) ? 0x0FFF : 0xFFFF;
            while (n-- > 0) {
                const low = this.counter & mask;
                if (low === 0) setIrqLine(this, true);
                this.counter = (this.counter & ~mask & 0xFFFF) | ((low - 1) & mask);
            }
        }
        saveRegs() { const r = saveKeys(this, Mapper18.KEYS); r.speech = this.speech.save(); return r; }
        loadRegs(r) { loadKeys(this, r, Mapper18.KEYS); this.speech.load(r.speech); }
    }
    Mapper18.KEYS = { prg: 0x3F, chr: 0xFF, reload: 0xFFFF, counter: 0xFFFF, ctl: 0x0F,
        prgRamEnabled: 0, prgRamWritable: 0 };

    // ------------------------------------------------------------------------
    // Mapper 32 - Irem G-101 (Image Fight, Major League, Kaiketsu Yanchamaru 2).
    // Mask $F000: $8000 PRG0 (5 bits), $A000 PRG1 -> $A000; $9000 bit 0
    // mirroring (0 V, 1 H), bit 1 PRG mode: 0 = PRG0 at $8000 and the
    // second-last bank at $C000, 1 = swapped; $E000 = last bank.  $B000-$B007
    // (mask $F007) 1 KB CHR banks.  NES 2.0 submapper 1 (Major League): $9000
    // is not connected - one-screen upper mirroring (CIRAM A10 high), mode 0.
    // No IRQ on this chip.
    // ------------------------------------------------------------------------
    class Mapper32 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 32;
            this.prg = new Uint8Array(2);
            this.chr = new Uint8Array(8);
            this.prgMode = 0;
            this.majorLeague = false;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            this.majorLeague = (this.submapper | 0) === 1;
            super.load(prgRom, chrRom, mirroring, fourScreen);
            if (this.majorLeague) this.mirroring = 3;
        }
        reset() { this.prg.fill(0); this.chr.fill(0); this.prgMode = 0; }
        updateBanks() {
            const n = this.prgBanks8;
            if (this.prgMode) { this.setPrg8(0, n - 2); this.setPrg8(2, this.prg[0]); }
            else { this.setPrg8(0, this.prg[0]); this.setPrg8(2, n - 2); }
            this.setPrg8(1, this.prg[1]);
            this.setPrg8(3, n - 1);
            for (let i = 0; i < 8; i++) this.setChr1(i, this.chr[i]);
        }
        writeRegister(addr, val) {
            switch (addr & 0xF000) {
                case 0x8000: this.prg[0] = val & 0x1F; break;
                case 0x9000:
                    if (this.majorLeague) return;
                    if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1;
                    this.prgMode = (val >> 1) & 1;
                    break;
                case 0xA000: this.prg[1] = val & 0x1F; break;
                case 0xB000: this.chr[addr & 7] = val; break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper32.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper32.KEYS); if (this.majorLeague) this.prgMode = 0; }
    }
    Mapper32.KEYS = { prg: 0x1F, chr: 0xFF, prgMode: 1 };

    // ------------------------------------------------------------------------
    // Mapper 33 - Taito TC0190 / TC0350.  Mask $A003:  $8000 [.MPP PPPP] PRG
    // $8000 + M mirroring (0 V, 1 H);  $8001 PRG $A000;  $8002/$8003 2 KB CHR at
    // $0000/$0800 (8-bit values in 2 KB units, not LSB-masked);  $A000-$A003
    // 1 KB CHR at $1000-$1C00.  $C000/$E000 fixed to the last two banks.  No
    // IRQ, no PRG RAM.
    // ------------------------------------------------------------------------
    class Mapper33 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 33;
            this.prg = new Uint8Array(2);
            this.chr = new Uint8Array(6);
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
        }
        reset() { this.prg.fill(0); this.chr.fill(0); }
        updateBanks() {
            const n = this.prgBanks8;
            this.setPrg8(0, this.prg[0]); this.setPrg8(1, this.prg[1]);
            this.setPrg8(2, n - 2); this.setPrg8(3, n - 1);
            const c = this.chr;
            this.setChr1(0, c[0] * 2); this.setChr1(1, c[0] * 2 + 1);
            this.setChr1(2, c[1] * 2); this.setChr1(3, c[1] * 2 + 1);
            for (let i = 0; i < 4; i++) this.setChr1(4 + i, c[2 + i]);
        }
        writeRegister(addr, val) {
            switch (addr & 0xE003) {
                case 0x8000:
                    this.prg[0] = val & 0x3F;
                    if (this.id === 33 && !this.fourScreen) this.mirroring = (val & 0x40) ? 0 : 1;
                    break;
                case 0x8001: this.prg[1] = val & 0x3F; break;
                case 0x8002: this.chr[0] = val; break;
                case 0x8003: this.chr[1] = val; break;
                case 0xA000: case 0xA001: case 0xA002: case 0xA003: this.chr[2 + (addr & 3)] = val; break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper33.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper33.KEYS); }
    }
    Mapper33.KEYS = { prg: 0x3F, chr: 0xFF };

    // ------------------------------------------------------------------------
    // Mapper 48 - Taito TC0690 (and TC0190 + PAL16R4).  Banking as mapper 33
    // except that $8000 has no mirroring bit; $E000 bit 6 = mirroring (0 V,
    // 1 H).  IRQ (mask $E003): $C000 latch = value XOR $FF; $C001 clear counter
    // (reload on the next clock); $C002 enable; $C003 disable + acknowledge.
    // Counter clocked by PPU A12 rises like the MMC3 (Sharp "new" behaviour:
    // reload when 0 or after $C001, else decrement; IRQ when 0 after a clock),
    // but the IRQ line goes up 4 CPU cycles after the clocking A12 rise (the
    // wiki: ~4 cycles later than MMC3; games shake without it).
    // ------------------------------------------------------------------------
    class Mapper48 extends Mapper33 {
        constructor(nes) {
            super(nes);
            this.id = 48;
            this.irqLatch = 0; this.irqCounter = 0; this.irqReload = false; this.irqEnabled = false;
            this.irqAt = -1;
        }
        reset() {
            super.reset();
            this.irqLatch = 0; this.irqCounter = 0; this.irqReload = false; this.irqEnabled = false;
            this.irqAt = -1;
            setIrqLine(this, false);
        }
        writeRegister(addr, val) {
            switch (addr & 0xE003) {
                case 0xC000: this.irqLatch = val ^ 0xFF; return;
                case 0xC001: this.irqCounter = 0; this.irqReload = true; return;
                case 0xC002: this.irqEnabled = true; return;
                case 0xC003: this.irqEnabled = false; this.irqAt = -1; setIrqLine(this, false); return;
                case 0xE000: if (!this.fourScreen) this.mirroring = (val & 0x40) ? 0 : 1; return;
            }
            super.writeRegister(addr, val);
        }
        a12Rise() {
            if (this.irqCounter === 0 || this.irqReload) this.irqCounter = this.irqLatch;
            else this.irqCounter--;
            this.irqReload = false;
            if (this.irqCounter === 0 && this.irqEnabled) {
                this.irqAt = ppuCycle(this) + 4;
                if (this.nes && this.nes.apuCycle - 1 >= this.irqAt) { this.irqAt = -1; setIrqLine(this, true); }
            }
        }
        cpuClock(n) {
            if (this.irqAt >= 0 && clockCycle(this) >= this.irqAt) { this.irqAt = -1; setIrqLine(this, true); }
        }
        saveRegs() { return saveKeys(this, Mapper48.KEYS, super.saveRegs()); }
        loadRegs(r) { super.loadRegs(r); loadKeys(this, r, Mapper48.KEYS); }
    }
    Mapper48.KEYS = { irqLatch: 0xFF, irqCounter: 0xFF, irqReload: 0, irqEnabled: 0, irqAt: -1 };

    // ------------------------------------------------------------------------
    // Mapper 64 - Tengen RAMBO-1 (Klax, Skull & Crossbones, Hard Drivin', ...).
    // Mask $E001:  $8000 [CPK. RRRR] bank select (C CHR A12 inversion, P PRG
    // mode, K 1 KB CHR mode, R register);  $8001 bank data;  $A000 bit 0
    // mirroring (0 V, 1 H);  $C000 IRQ latch;  $C001 bit 0 IRQ mode (0 PPU A12,
    // 1 CPU cycles / 4) + request a reload on the next clock + reset the
    // prescaler;  $E000 disable + acknowledge;  $E001 enable.
    // CHR (C = 0): K = 0: R0 2 KB at $0000, R1 2 KB at $0800 (low bit ignored);
    // K = 1: R0, R8, R1, R9 1 KB each; R2-R5 at $1000-$1C00.  C = 1 swaps halves.
    // PRG: P = 0: R6, R7, RF, last;  P = 1: RF, R7, R6, last.
    // IRQ clock: after a $C001 write reload with the latch (ORed with 1 if
    // non-zero); else if 0 reload with the latch; else decrement; if now 0 and
    // enabled the IRQ follows - A12 mode: once M2 has fallen twice after the
    // A12 rise (2 CPU cycles), cycle mode: one CPU cycle after the clock.  The
    // prescaler clocks the counter every 4th CPU cycle in cycle mode; a $C001
    // write restarts it (next clock 4 cycles later).  A12 rises are ignored in
    // cycle mode.  The wiki's unverified "refined model" is not used.
    // ------------------------------------------------------------------------
    class Mapper64 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 64;
            this.regs = new Uint8Array(16);
            this.select = 0;
            this.irqLatch = 0; this.irqCounter = 0; this.irqReload = false; this.irqEnabled = false;
            this.cycleMode = false; this.prescaler = 0; this.irqAt = -1;
        }
        reset() {
            this.regs.fill(0); this.select = 0;
            this.irqLatch = 0; this.irqCounter = 0; this.irqReload = false; this.irqEnabled = false;
            this.cycleMode = false; this.prescaler = 0; this.irqAt = -1;
            setIrqLine(this, false);
        }
        updateBanks() {
            const r = this.regs, s = this.select, n = this.prgBanks8;
            if (s & 0x40) { this.setPrg8(0, r[15]); this.setPrg8(2, r[6]); }
            else { this.setPrg8(0, r[6]); this.setPrg8(2, r[15]); }
            this.setPrg8(1, r[7]);
            this.setPrg8(3, n - 1);
            const a = (s & 0x80) ? 4 : 0, b = a ^ 4;
            if (s & 0x20) {
                this.setChr1(a, r[0]); this.setChr1(a + 1, r[8]);
                this.setChr1(a + 2, r[1]); this.setChr1(a + 3, r[9]);
            } else {
                this.setChr1(a, r[0] & 0xFE); this.setChr1(a + 1, r[0] | 1);
                this.setChr1(a + 2, r[1] & 0xFE); this.setChr1(a + 3, r[1] | 1);
            }
            for (let i = 0; i < 4; i++) this.setChr1(b + i, r[2 + i]);
        }
        writeRegister(addr, val) {
            switch (addr & 0xE001) {
                case 0x8000: this.select = val; this.updateBanks(); break;
                case 0x8001: this.regs[this.select & 0x0F] = val; this.updateBanks(); break;
                case 0xA000: if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1; break;
                case 0xC000: this.irqLatch = val; break;
                case 0xC001:
                    this.cycleMode = (val & 1) !== 0;
                    this.irqReload = true;
                    this.prescaler = 0;
                    break;
                case 0xE000: this.irqEnabled = false; this.irqAt = -1; setIrqLine(this, false); break;
                case 0xE001: this.irqEnabled = true; break;
            }
        }
        // one counter clock; the IRQ (if due) goes up in CPU cycle `at`
        clockCounter(at) {
            if (this.irqReload) {
                this.irqReload = false;
                this.irqCounter = this.irqLatch ? (this.irqLatch | 1) : 0;
            } else if (this.irqCounter === 0) {
                this.irqCounter = this.irqLatch;
            } else {
                this.irqCounter--;
            }
            if (this.irqCounter === 0 && this.irqEnabled) {
                this.irqAt = at;
                if (this.nes && this.nes.apuCycle - 1 >= at) { this.irqAt = -1; setIrqLine(this, true); }
            }
        }
        a12Rise() {
            if (!this.cycleMode) this.clockCounter(ppuCycle(this) + 2);
        }
        cpuClock(n) {
            while (n-- > 0) {
                const now = clockCycle(this);
                if (this.irqAt >= 0 && now >= this.irqAt) { this.irqAt = -1; setIrqLine(this, true); }
                this.prescaler = (this.prescaler + 1) & 3;
                if (this.prescaler === 0 && this.cycleMode) this.clockCounter(now + 1);
            }
        }
        saveRegs() { return saveKeys(this, Mapper64.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper64.KEYS); }
    }
    Mapper64.KEYS = { regs: 0xFF, select: 0xFF, irqLatch: 0xFF, irqCounter: 0xFF, irqReload: 0, irqEnabled: 0,
        cycleMode: 0, prescaler: 3, irqAt: -1 };

    // ------------------------------------------------------------------------
    // Mapper 65 - Irem H3001 (Daiku no Gen San 2, Spartan X 2).  $8000 PRG0,
    // $A000 PRG1 ($A000-$BFFF), 8 KB each; $9000 bit 7 PRG layout: 0 = PRG0 at
    // $8000 and the second-last bank at $C000, 1 = swapped; $E000 = last bank.
    // Power-on PRG0 = 0, PRG1 = 1.  $9001 bits 7-6 mirroring: %00 V, %10 H, %x1
    // single screen (lower).  $9003 bit 7 IRQ enable + acknowledge; $9004 counter
    // = reload + acknowledge; $9005 / $9006 reload high / low.  $B000-$B007 1 KB
    // CHR banks.  IRQ: 16-bit down counter, -1 per CPU cycle while enabled and
    // non-zero; reaching 0 raises the IRQ and the counter stays at 0.
    // ------------------------------------------------------------------------
    class Mapper65 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 65;
            this.prg = new Uint8Array(2);
            this.chr = new Uint8Array(8);
            this.layout = 0;
            this.reload = 0; this.counter = 0; this.irqEnabled = false;
        }
        reset() {
            this.prg[0] = 0; this.prg[1] = 1; this.chr.fill(0); this.layout = 0;
            this.reload = 0; this.counter = 0; this.irqEnabled = false;
            setIrqLine(this, false);
        }
        updateBanks() {
            const n = this.prgBanks8;
            if (this.layout) { this.setPrg8(0, n - 2); this.setPrg8(2, this.prg[0]); }
            else { this.setPrg8(0, this.prg[0]); this.setPrg8(2, n - 2); }
            this.setPrg8(1, this.prg[1]);
            this.setPrg8(3, n - 1);
            for (let i = 0; i < 8; i++) this.setChr1(i, this.chr[i]);
        }
        writeRegister(addr, val) {
            switch (addr & 0xF000) {
                case 0x8000: this.prg[0] = val & 0x3F; break;
                case 0xA000: this.prg[1] = val & 0x3F; break;
                case 0xB000: this.chr[addr & 7] = val; break;
                case 0x9000:
                    switch (addr & 7) {
                        case 0: this.layout = val >> 7; break;
                        case 1:
                            if (!this.fourScreen) this.mirroring = (val & 0x40) ? 2 : (val & 0x80) ? 0 : 1;
                            return;
                        case 3: this.irqEnabled = (val & 0x80) !== 0; setIrqLine(this, false); return;
                        case 4: this.counter = this.reload; setIrqLine(this, false); return;
                        case 5: this.reload = (this.reload & 0x00FF) | (val << 8); return;
                        case 6: this.reload = (this.reload & 0xFF00) | val; return;
                        default: return;
                    }
                    break;
                default: return;
            }
            this.updateBanks();
        }
        cpuClock(n) {
            if (!this.irqEnabled || this.counter === 0) return;
            if (n >= this.counter) { this.counter = 0; setIrqLine(this, true); }
            else this.counter -= n;
        }
        saveRegs() { return saveKeys(this, Mapper65.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper65.KEYS); }
    }
    Mapper65.KEYS = { prg: 0x3F, chr: 0xFF, layout: 1, reload: 0xFFFF, counter: 0xFFFF, irqEnabled: 0 };

    // ------------------------------------------------------------------------
    // Mapper 67 - Sunsoft-3 (Fantasy Zone II, Mito Koumon).  Mask $F800:
    // $8800/$9800/$A800/$B800 2 KB CHR at $0000/$0800/$1000/$1800; $C800 IRQ
    // counter, written twice (high byte, then low byte); $D800 bit 4 counting
    // enable, any write resets the $C800 high/low toggle; $E800 mirroring 0 V,
    // 1 H, 2 single lower, 3 single upper; $F800 16 KB PRG at $8000 (last
    // fixed).  Any write with A11 = 0 (mask $8800 = $8000) acknowledges the IRQ.
    // IRQ: while enabled the counter counts down every CPU cycle; the wrap from
    // $0000 to $FFFF raises the IRQ and stops counting.  The external IRQ input
    // (unused by games) is not emulated.
    // ------------------------------------------------------------------------
    class Mapper67 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 67;
            this.chr = new Uint8Array(4);
            this.prg = 0;
            this.counter = 0; this.toggle = 0; this.irqEnabled = false;
        }
        reset() {
            this.chr.fill(0); this.prg = 0;
            this.counter = 0; this.toggle = 0; this.irqEnabled = false;
            setIrqLine(this, false);
        }
        updateBanks() {
            this.setPrg16(0, this.prg);
            this.setPrg16(1, this.prgBanks16 - 1);
            for (let i = 0; i < 4; i++) { this.setChr1(i * 2, this.chr[i] * 2); this.setChr1(i * 2 + 1, this.chr[i] * 2 + 1); }
        }
        writeRegister(addr, val) {
            if ((addr & 0x8800) === 0x8000) { setIrqLine(this, false); return; }
            switch (addr & 0xF800) {
                case 0x8800: this.chr[0] = val; break;
                case 0x9800: this.chr[1] = val; break;
                case 0xA800: this.chr[2] = val; break;
                case 0xB800: this.chr[3] = val; break;
                case 0xC800:
                    if (this.toggle) this.counter = (this.counter & 0xFF00) | val;
                    else this.counter = (this.counter & 0x00FF) | (val << 8);
                    this.toggle ^= 1;
                    return;
                case 0xD800: this.irqEnabled = (val & 0x10) !== 0; this.toggle = 0; return;
                case 0xE800: if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][val & 3]; return;
                case 0xF800: this.prg = val & 0x0F; break;
            }
            this.updateBanks();
        }
        cpuClock(n) {
            if (!this.irqEnabled) return;
            if (n > this.counter) { this.counter = 0xFFFF; this.irqEnabled = false; setIrqLine(this, true); }
            else this.counter -= n;
        }
        saveRegs() { return saveKeys(this, Mapper67.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper67.KEYS); }
    }
    Mapper67.KEYS = { chr: 0xFF, prg: 0x0F, counter: 0xFFFF, toggle: 1, irqEnabled: 0 };

    // ------------------------------------------------------------------------
    // Mapper 68 - Sunsoft-4 (After Burner, Maharaja, ...).  $8000/$9000/$A000/
    // $B000 2 KB CHR at $0000/$0800/$1000/$1800; $C000 / $D000 1 KB CHR ROM bank
    // for the low / high nametable (bit 7 forced to 1: the last 128 KB);
    // $E000 bits 1-0 mirroring (0 V, 1 H, 2 single low, 3 single high), bit 4
    // nametables from CHR ROM ($C000/$D000 banks, read-only) instead of CIRAM;
    // $F000 bits 3-0 16 KB PRG at $8000 (last fixed), bit 4 PRG RAM enable.
    // CHR ROM nametables go through ntMem = [CIRAM 4 KB | CHR] (as mapper 19).
    // Left out: the Nantettatte!! Baseball licensing timer / external option
    // ROM (NES 2.0 submapper 1) - that game is treated as a plain Sunsoft-4.
    // ------------------------------------------------------------------------
    class Mapper68 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 68;
            this.chr = new Uint8Array(4);
            this.nt = new Uint8Array(2);
            this.ctrl = 0; this.prg = 0;
            this.ntMem = null;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
            this.chrIsRam = false;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const hasChr = !!(chrRom && chrRom.length > 0);
            const chrLen = hasChr ? Math.ceil(chrRom.length / 1024) * 1024 : 8192;
            this.ntMem = new Uint8Array(4096 + chrLen);
            const view = this.ntMem.subarray(4096);
            if (hasChr) view.set(chrRom); else this.chrRam = view;
            this.chrIsRam = !hasChr;
            super.load(prgRom, hasChr ? view : null, mirroring, false);
            this.chrData = this.ntMem;
            this.updateBanks();
        }
        reset() { this.chr.fill(0); this.nt.fill(0); this.ctrl = 0; this.prg = 0; }
        chrOffset(bank) { return 4096 + ((bank % this.chrBanks1) << 10); }
        updateBanks() {
            this.setPrg16(0, this.prg & 0x0F);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.prgRamEnabled = (this.prg & 0x10) !== 0;
            for (let i = 0; i < 4; i++) {
                this.chrMap[i * 2] = this.chrOffset(this.chr[i] * 2);
                this.chrMap[i * 2 + 1] = this.chrOffset(this.chr[i] * 2 + 1);
            }
            const m = this.ctrl & 3;
            if (this.ctrl & 0x10) {
                const lo = this.chrOffset(this.nt[0] | 0x80), hi = this.chrOffset(this.nt[1] | 0x80);
                const sel = [[0, 1, 0, 1], [0, 0, 1, 1], [0, 0, 0, 0], [1, 1, 1, 1]][m];
                for (let i = 0; i < 4; i++) this.ntMap[i] = sel[i] ? hi : lo;
                this.ntReadOnly = this.chrIsRam ? 0 : 0x0F;
                this.mirroring = 5;
            } else {
                this.mirroring = [1, 0, 2, 3][m];
            }
            if (this.nes && this.nes.ppu) this.nes.ppu.nametablesChanged();
        }
        writeRegister(addr, val) {
            switch (addr & 0xF000) {
                case 0x8000: this.chr[0] = val; break;
                case 0x9000: this.chr[1] = val; break;
                case 0xA000: this.chr[2] = val; break;
                case 0xB000: this.chr[3] = val; break;
                case 0xC000: this.nt[0] = val & 0x7F; break;
                case 0xD000: this.nt[1] = val & 0x7F; break;
                case 0xE000: this.ctrl = val & 0x13; break;
                case 0xF000: this.prg = val & 0x1F; break;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper68.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper68.KEYS); }
    }
    Mapper68.KEYS = { chr: 0xFF, nt: 0x7F, ctrl: 0x13, prg: 0x1F };

    // ------------------------------------------------------------------------
    // Mappers 16 / 159 - Bandai FCG-1/2 and LZ93D50 (Dragon Ball, SD Gundam,
    // Dragon Ball Z, ...).  Registers (mask $000F): $x000-$x007 1 KB CHR banks,
    // $x008 16 KB PRG at $8000 (4 bits, last fixed), $x009 mirroring (0 V, 1 H,
    // 2 single lower, 3 single upper; the wiki's "0: horizontal arrangement" is
    // vertical mirroring, as in Mesen2), $x00A bit 0 IRQ counting + acknowledge,
    // $x00B / $x00C IRQ low / high byte, $x00D EEPROM (ignored).
    // FCG-1/2 (16 submapper 4): registers at $6000-$7FFF, $x00B/C write the
    // counter directly.  LZ93D50 (16 submapper 5, mapper 159): registers at
    // $8000-$FFFF, $x00B/C write a latch that $x00A copies into the counter.
    // Mapper 16 without submapper: both register ranges, each with its chip's
    // behaviour (each game uses only its own range).
    // IRQ: while counting, every CPU cycle: IRQ if the counter holds 0, then
    // decrement (wrapping); enabling with a zero counter raises it at once.
    // EEPROM (LZ93D50 only): $x00D write bit 7 read enable, bit 6 SDA, bit 5 SCL;
    // $6000-$7FFF read bit 4 = EEPROM data out, other bits open bus.  Mapper 16
    // (submapper 0 / 5) carries a 24C02 (256 bytes), mapper 159 (and the
    // deprecated 16.1) an X24C01 (128 bytes); FCG-1/2 (16.4) has none.  The
    // contents are exposed as `batteryExtra` (.sav) and are part of the savestate.
    // No PRG RAM on these boards (mapper 153 with its battery RAM: Mapper153
    // below; Datach 157: Mapper157 below).
    // ------------------------------------------------------------------------
    // Serial EEPROM state machines ported from Mesen2 (SourMesen/Mesen2,
    // Core/NES/Mappers/Bandai/Eeprom24C01.h, Eeprom24C02.h, BaseEeprom24C0X.h).
    // kind 2: 24C02 (chip address byte, word address, MSB first);
    // kind 1: X24C01 (7-bit address + R/W bit, LSB first, no chip address).
    const EE_IDLE = 0, EE_CHIPADDR = 1, EE_ADDR = 2, EE_READ = 3, EE_WRITE = 4, EE_SENDACK = 5, EE_WAITACK = 6;
    class BandaiEeprom {
        constructor(kind, data) {
            this.kind = kind; this.data = data;
            this.reset();
        }
        reset() {
            this.mode = EE_IDLE; this.nextMode = EE_IDLE;
            this.chipAddress = 0; this.address = 0; this.cur = 0;
            this.counter = 0; this.output = 1;
            this.prevScl = 0; this.prevSda = 0;
        }
        saveState() {
            return { mode: this.mode, nextMode: this.nextMode, chipAddress: this.chipAddress, address: this.address,
                cur: this.cur, counter: this.counter, output: this.output, prevScl: this.prevScl, prevSda: this.prevSda };
        }
        loadState(s) {
            s = s || {};
            this.mode = (s.mode | 0) % 7; this.nextMode = (s.nextMode | 0) % 7;
            this.chipAddress = s.chipAddress & 0xFF; this.address = s.address & 0xFF; this.cur = s.cur & 0xFF;
            this.counter = Math.min(8, s.counter | 0) & 15; this.output = s.output ? 1 : 0;
            this.prevScl = s.prevScl ? 1 : 0; this.prevSda = s.prevSda ? 1 : 0;
        }
        read() { return this.output; }
        // one line alone (Datach 24C01: own SCL, shared SDA), as Mesen2's WriteScl / WriteSda
        writeScl(scl) { this.write(scl, this.prevSda); }
        writeSda(sda) { this.write(this.prevScl, sda); }
        // writes one bit into `cur`-like field (name) at the current counter position
        putBit(name, v) {
            if (this.counter >= 8) return;
            const sh = this.kind === 2 ? 7 - this.counter : this.counter;
            this[name] = (this[name] & ~(1 << sh) & 0xFF) | (v << sh);
            this.counter++;
        }
        getBit() {
            if (this.counter >= 8) return;
            const sh = this.kind === 2 ? 7 - this.counter : this.counter;
            this.output = (this.cur >> sh) & 1;
            this.counter++;
        }
        write(scl, sda) {
            const k2 = this.kind === 2, mask = k2 ? 0xFF : 0x7F;
            if (this.prevScl && scl && sda < this.prevSda) {              // START
                this.mode = k2 ? EE_CHIPADDR : EE_ADDR;
                if (!k2) this.address = 0;
                this.counter = 0; this.output = 1;
            } else if (this.prevScl && scl && sda > this.prevSda) {       // STOP
                this.mode = EE_IDLE; this.output = 1;
            } else if (scl > this.prevScl) {                              // clock rise
                switch (this.mode) {
                    case EE_CHIPADDR: this.putBit('chipAddress', sda); break;
                    case EE_ADDR:
                        if (k2) this.putBit('address', sda);
                        else if (this.counter < 7) this.putBit('address', sda);
                        else if (this.counter === 7) {                    // 8th bit: R/W
                            this.counter = 8;
                            if (sda) { this.nextMode = EE_READ; this.cur = this.data[this.address & mask]; }
                            else this.nextMode = EE_WRITE;
                        }
                        break;
                    case EE_READ: this.getBit(); break;
                    case EE_WRITE: this.putBit('cur', sda); break;
                    case EE_SENDACK: this.output = 0; break;
                    case EE_WAITACK:
                        // as in Mesen2: 24C02 ACK (SDA low) continues the sequential read;
                        // X24C01 returns to idle on SDA low (kept as ported, see report)
                        if (!sda) {
                            if (k2) { this.nextMode = EE_READ; this.cur = this.data[this.address & mask]; }
                            else this.nextMode = EE_IDLE;
                        }
                        break;
                }
            } else if (scl < this.prevScl) {                              // clock fall
                switch (this.mode) {
                    case EE_CHIPADDR:
                        if (this.counter === 8) {
                            if ((this.chipAddress & 0xA0) === 0xA0) {
                                this.mode = EE_SENDACK; this.counter = 0; this.output = 1;
                                if (this.chipAddress & 1) { this.nextMode = EE_READ; this.cur = this.data[this.address & mask]; }
                                else this.nextMode = EE_ADDR;
                            } else { this.mode = EE_IDLE; this.counter = 0; this.output = 1; }
                        }
                        break;
                    case EE_ADDR:
                        if (this.counter === 8) {
                            if (k2) { this.counter = 0; this.mode = EE_SENDACK; this.nextMode = EE_WRITE; }
                            else this.mode = EE_SENDACK;
                            this.output = 1;
                        }
                        break;
                    case EE_READ:
                        if (this.counter === 8) { this.mode = EE_WAITACK; this.address = (this.address + 1) & mask; }
                        break;
                    case EE_WRITE:
                        if (this.counter === 8) {
                            this.data[this.address & mask] = this.cur;
                            this.address = (this.address + 1) & mask;
                            this.mode = EE_SENDACK; this.nextMode = k2 ? EE_WRITE : EE_IDLE;
                            if (k2) this.counter = 0;
                        }
                        break;
                    case EE_SENDACK:
                    case EE_WAITACK:
                        this.mode = this.nextMode; this.counter = 0; this.output = 1;
                        break;
                }
            }
            this.prevScl = scl; this.prevSda = sda;
        }
    }
    const EMPTY_BATTERY = new Uint8Array(0);

    class MapperBandai extends Mapper {
        constructor(nes, id) {
            super(nes);
            this.id = id;
            this.chr = new Uint8Array(8);
            this.prg = 0;
            this.irqEnabled = false; this.counter = 0; this.latch = 0;
            this.lowRegs = true; this.highRegs = true;
            this.eeprom = null; this.eepromData = EMPTY_BATTERY;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const sub = this.submapper | 0;
            this.lowRegs = this.id === 16 && sub !== 5;
            this.highRegs = this.id !== 16 || sub !== 4;
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.prgRamEnabled = false;
            // EEPROM: 159 and the deprecated 16.1 X24C01 (128 bytes), other LZ93D50 24C02 (256 bytes); fresh = $FF
            if (this.highRegs) {
                const kind = (this.id === 159 || sub === 1) ? 1 : 2;
                this.eepromData = new Uint8Array(kind === 1 ? 128 : 256).fill(0xFF);
                this.eeprom = new BandaiEeprom(kind, this.eepromData);
                this.battery = true;             // the front end persists batteryExtra only for battery boards
            } else { this.eeprom = null; this.eepromData = EMPTY_BATTERY; }
        }
        get batteryRam() { return EMPTY_BATTERY; }
        get batteryExtra() { return this.eeprom ? this.eepromData : null; }
        reset() {
            if (this.eeprom) this.eeprom.reset();
            this.chr.fill(0); this.prg = 0;
            this.irqEnabled = false; this.counter = 0; this.latch = 0;
            setIrqLine(this, false);
        }
        updateBanks() {
            this.setPrg16(0, this.prg);
            this.setPrg16(1, this.prgBanks16 - 1);
            for (let i = 0; i < 8; i++) this.setChr1(i, this.chr[i]);
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            if (addr >= 0x6000 && this.eeprom) return (openBus(this, addr) & 0xEF) | (this.eeprom.read() << 4);
            return openBus(this, addr);
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) { if (this.highRegs) this.reg(addr & 0x0F, val, true); }
            else if (addr >= 0x6000 && this.lowRegs) { lowSync(this); this.reg(addr & 0x0F, val, false); lowSyncDone(this); }
        }
        reg(r, val, lz) {
            if (r < 8) { this.chr[r] = val; this.updateBanks(); return; }
            switch (r) {
                case 8: this.prg = val & 0x0F; this.updateBanks(); break;
                case 9: if (!this.fourScreen) this.mirroring = [1, 0, 2, 3][val & 3]; break;
                case 10:
                    this.irqEnabled = (val & 1) !== 0;
                    if (lz) this.counter = this.latch;
                    setIrqLine(this, this.irqEnabled && this.counter === 0);
                    break;
                case 11:
                    if (lz) this.latch = (this.latch & 0xFF00) | val;
                    else this.counter = (this.counter & 0xFF00) | val;
                    break;
                case 12:
                    if (lz) this.latch = (this.latch & 0x00FF) | (val << 8);
                    else this.counter = (this.counter & 0x00FF) | (val << 8);
                    break;
                case 13:
                    // bit 7 read enable (not gated here: the data bit is always returned), bit 6 SDA, bit 5 SCL
                    if (lz && this.eeprom) this.eeprom.write((val >> 5) & 1, (val >> 6) & 1);
                    break;
            }
        }
        cpuClock(n) {
            if (!this.irqEnabled) return;
            while (n-- > 0) {
                if (this.counter === 0) setIrqLine(this, true);
                this.counter = (this.counter - 1) & 0xFFFF;
            }
        }
        saveRegs() {
            const r = saveKeys(this, MapperBandai.KEYS);
            r.ee = this.eeprom ? this.eeprom.saveState() : null;
            return r;
        }
        loadRegs(r) {
            const keep = this.eeprom && !(r && isStateArray(r.eepromData)) ? this.eepromData.slice() : null;
            loadKeys(this, r, MapperBandai.KEYS);
            if (keep) this.eepromData.set(keep);        // a state without EEPROM data leaves the save alone
            if (this.eeprom) this.eeprom.loadState(r && r.ee);
        }
    }
    MapperBandai.KEYS = { chr: 0xFF, prg: 0x0F, irqEnabled: 0, counter: 0xFFFF, latch: 0xFFFF, eepromData: 0xFF };
    class Mapper16 extends MapperBandai { constructor(nes) { super(nes, 16); } }
    class Mapper159 extends MapperBandai { constructor(nes) { super(nes, 159); } }

    // ------------------------------------------------------------------------
    // Mapper 153 - Bandai LZ93D50 with 8 KB battery-backed WRAM (Famicom Jump
    // II: Saikyou no 7-nin).  Registers at $8000-$FFFF (mask $800F) only:
    // $x000-$x003 bit 0 = outer 256 KB PRG bank (A18) for all of $8000-$FFFF;
    // $x008 inner 16 KB PRG bank at $8000 (4 bits), $C000 = inner bank 15 of
    // the outer bank; $x009 mirroring, $x00A-$x00C IRQ as the LZ93D50 (latch
    // copied into the counter by $x00A; see MapperBandai); $x00D bit 5 = WRAM
    // chip enable (1 enables; power-on 0).  WRAM at $6000-$7FFF, disabled it
    // reads open bus.  8 KB CHR RAM, unbanked ($x004-$x007 do nothing).
    // NESdev wiki; the outer bit per Mesen2 BandaiFcg is recomputed on every
    // CHR register write.
    // Own assumption: the hardware picks the outer bit from the CHR register
    // that the current PPU address selects (PA10/PA11; the wiki asks games to
    // write the same value to all four); here the last write to $x000-$x003
    // decides (Mesen2 ORs bit 0 of all eight registers).
    // Left out: the WRAM is zero at power-on (the wiki notes the game freezes on
    // zeroed WRAM until a soft reset - battery saves normally hold data).
    // ------------------------------------------------------------------------
    class Mapper153 extends MapperBandai {
        constructor(nes) { super(nes, 153); this.outer = 0; }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const battery = this.battery;
            super.load(prgRom, chrRom, mirroring, fourScreen);
            this.eeprom = null; this.eepromData = EMPTY_BATTERY;
            this.battery = battery;
            this.prgRamEnabled = false;
        }
        get batteryRam() { return this.prgRam; }
        reset() { super.reset(); this.outer = 0; this.prgRamEnabled = false; }
        updateBanks() {
            const o = this.outer << 4;
            this.setPrg16(0, o | this.prg);
            this.setPrg16(1, o | 15);
            this.setChr8(0);
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            if (addr >= 0x6000 && this.prgRamEnabled) return this.prgRam[addr - 0x6000];
            return openBus(this, addr);
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) this.reg(addr & 0x0F, val, true);
            else if (addr >= 0x6000 && this.prgRamEnabled) this.prgRam[addr - 0x6000] = val;
        }
        reg(r, val, lz) {
            if (r < 8) {
                this.chr[r] = val;
                if (r < 4) { this.outer = val & 1; this.updateBanks(); }
                return;
            }
            if (r === 13) { this.prgRamEnabled = (val & 0x20) !== 0; return; }
            super.reg(r, val, lz);
        }
        saveRegs() { const r = super.saveRegs(); r.outer = this.outer; r.prgRamEnabled = this.prgRamEnabled; return r; }
        loadRegs(r) { super.loadRegs(r); this.outer = (r && r.outer) & 1; this.prgRamEnabled = !!(r && r.prgRamEnabled); }
    }

    // ------------------------------------------------------------------------
    // Mapper 157 - Bandai Datach Joint ROM System (LZ93D50 in the main unit).
    // Registers at $8000-$FFFF (mask $800F): $x008 16 KB PRG at $8000 ($C000
    // last bank), $x009 mirroring, $x00A-$x00C IRQ as mapper 16 submapper 5
    // (MapperBandai), $x000-$x007 no CHR banking (8 KB CHR RAM).
    // EEPROMs (NESdev wiki): the main unit's 24C02 (256 bytes, all games): SCL =
    // $x00D bit 5, SDA = $x00D bit 6 (bit 7 read enable, not gated).  The
    // optional X24C01 on the game cartridge (128 bytes, Battle Rush): SCL = bit 3
    // of writes to $x000-$x003, SDA = the same $x00D bit 6.  Reads at
    // $6000-$7FFF: bit 4 = EEPROM data (both chips ANDed, open drain), bit 3 =
    // barcode reader, other bits open bus.  The 24C01 is present for NES 2.0
    // PRG-NVRAM = 128 bytes, and (as in Mesen2) for iNES headers - it only
    // answers on its own clock line, so other games never see it.
    // Battery: `batteryExtra` = 24C02 (256 bytes) followed by the 24C01 (128)
    // when present - one .sav, not the two files the wiki suggests.
    // Barcode reader (timing and bit stream per Mesen2 DatachBarcodeReader,
    // which matches FCEUX; the wiki gives none): inputBarcode(digits) with 8
    // (EAN-8), 13 (EAN-13) or 12 (UPC-A = EAN-13 with a leading 0) digits, or
    // inputBarcode(digits, 'upce') with 8 (UPC-E: number system 0 / 1, six
    // digits, check digit), and a valid check digit starts the scan at
    // the current CPU cycle; every 1000 CPU cycles the next element appears on
    // bit 3: 1 = light (space), 0 = dark (bar): 33 x light, guard 101, the
    // digits (EAN-13: digit 1 picks the L/G parity of digits 2-7; EAN-8: four
    // L digits), centre 01010, the right-hand R digits incl. the check digit,
    // guard 101, 32 x light (UPC-E: guard 101, six digits whose L/G parity
    // encodes number system and check digit, end guard 010101); afterwards (and before any scan) bit 3 reads 0.
    // Left out: the X24C01 bit order follows the existing port (LSB first, see
    // BandaiEeprom; the wiki says the chip is MSB first and the game sends LSB
    // first - only the byte order inside the .sav differs).  No source says which symbologies the games accept
    // (Mesen2 offers EAN-8 / EAN-13 only).
    // ------------------------------------------------------------------------
    const EAN_L = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
    const EAN_PARITY = ['LLLLLL', 'LLGLGG', 'LLGGLG', 'LLGGGL', 'LGLLGG', 'LGGLLG', 'LGGGLL', 'LGLGLG', 'LGLGGL', 'LGGLGL'];
    // UPC-E parity for number system 0 by check digit (number system 1: L and G swapped)
    const UPCE_PARITY = ['GGGLLL', 'GGLGLL', 'GGLLGL', 'GGLLLG', 'GLGGLL', 'GLLGGL', 'GLLLGG', 'GLGLGL', 'GLGLLG', 'GLLGLG'];
    class Mapper157 extends MapperBandai {
        constructor(nes) {
            super(nes, 157);
            this.eeprom2 = null;
            this.barcodeBits = EMPTY_BATTERY;   // one element per 1000 CPU cycles: 8 = light, 0 = dark
            this.barcodeStart = 0;              // CPU cycle of the first element
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            super.load(prgRom, chrRom, mirroring, fourScreen);
            const ext = this.prgNvramSize === 128 || this.prgNvramSize < 0;
            this.eepromData = new Uint8Array(ext ? 384 : 256).fill(0xFF);
            this.eeprom = new BandaiEeprom(2, this.eepromData.subarray(0, 256));
            this.eeprom2 = ext ? new BandaiEeprom(1, this.eepromData.subarray(256)) : null;
            this.battery = true;
        }
        reset() {
            super.reset();
            if (this.eeprom2) this.eeprom2.reset();
            this.barcodeBits = EMPTY_BATTERY; this.barcodeStart = 0;
        }
        updateBanks() {
            this.setPrg16(0, this.prg);
            this.setPrg16(1, this.prgBanks16 - 1);
            this.setChr8(0);
        }
        // Check digit of 7 or 12 digits (weights 3,1,3,... / 1,3,1,... from the left)
        static eanCheckDigit(d) {
            let sum = 0;
            for (let i = 0; i < d.length; i++) sum += d[i] * ((d.length - i) & 1 ? 3 : 1);
            return (10 - sum % 10) % 10;
        }
        // UPC-E (8 digits) -> the 12 digits of its UPC-A code (check digit as given), or null
        static upceExpand(s) {
            if (!/^[01]\d{7}$/.test(s)) return null;
            const d = s.slice(1, 7), x = d[5];
            const body = x <= '2' ? d.slice(0, 2) + x + '0000' + d.slice(2, 5) :
                x === '3' ? d.slice(0, 3) + '00000' + d.slice(3, 5) :
                    x === '4' ? d.slice(0, 4) + '00000' + d[4] : d.slice(0, 5) + '0000' + x;
            return s[0] + body + s[7];
        }
        static elements(m) {                                    // modules -> reader elements with the light margins
            const out = new Uint8Array(33 + m.length + 32).fill(8);
            for (let i = 0; i < m.length; i++) out[33 + i] = m[i] === '1' ? 0 : 8;
            return out;
        }
        static upceStream(s) {
            const a = Mapper157.upceExpand(s);
            if (!a || Mapper157.barcodeStream(a) === null) return null;     // wrong check digit
            const R = k => EAN_L[k].replace(/./g, b => b === '1' ? '0' : '1');
            let m = '101';
            for (let i = 0; i < 6; i++) {
                const k = +s[i + 1], even = (UPCE_PARITY[+s[7]][i] === 'G') === (s[0] === '0');
                m += even ? R(k).split('').reverse().join('') : EAN_L[k];
            }
            return Mapper157.elements(m + '010101');
        }
        // The element stream for an 8-, 12- or 13-digit code (string), or null if invalid
        static barcodeStream(text, kind) {
            let s = String(text);
            if (kind === 'upce') return Mapper157.upceStream(s);
            if (/^\d{12}$/.test(s)) s = '0' + s;                // UPC-A
            if (!/^(\d{8}|\d{13})$/.test(s)) return null;
            const d = Array.from(s, c => c.charCodeAt(0) - 48);
            if (Mapper157.eanCheckDigit(d.slice(0, -1)) !== d[d.length - 1]) return null;
            let m = '';                                         // modules: 1 = bar, 0 = space
            const R = k => EAN_L[k].replace(/./g, b => b === '1' ? '0' : '1');
            const G = k => R(k).split('').reverse().join('');
            m += '101';
            if (d.length === 13) {
                for (let i = 1; i <= 6; i++) m += EAN_PARITY[d[0]][i - 1] === 'L' ? EAN_L[d[i]] : G(d[i]);
                m += '01010';
                for (let i = 7; i <= 12; i++) m += R(d[i]);
            } else {
                for (let i = 0; i < 4; i++) m += EAN_L[d[i]];
                m += '01010';
                for (let i = 4; i < 8; i++) m += R(d[i]);
            }
            m += '101';
            return Mapper157.elements(m);
        }
        // Barcode reader: starts reading `digits` now; false if invalid
        inputBarcode(digits, kind) {
            const bits = Mapper157.barcodeStream(digits, kind);
            if (!bits) return false;
            this.barcodeBits = bits;
            this.barcodeStart = this.nes && this.nes.cpu ? this.nes.cpu.cycles : 0;
            return true;
        }
        barcodeBit() {
            const bits = this.barcodeBits;
            if (bits.length === 0) return 0;
            const c = this.nes && this.nes.cpu ? this.nes.cpu.cycles : 0;
            const i = Math.floor((c - this.barcodeStart) / 1000);
            return i >= 0 && i < bits.length ? bits[i] : 0;
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            if (addr < 0x6000) return openBus(this, addr);
            const e = this.eeprom.read() & (this.eeprom2 ? this.eeprom2.read() : 1);
            return (openBus(this, addr) & 0xE7) | (e << 4) | this.barcodeBit();
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000) this.reg(addr & 0x0F, val, true);
        }
        reg(r, val, lz) {
            if (r < 8) {
                this.chr[r] = val;
                if (r < 4 && this.eeprom2) this.eeprom2.writeScl((val >> 3) & 1);
                return;
            }
            if (r === 13) {
                const sda = (val >> 6) & 1;
                this.eeprom.write((val >> 5) & 1, sda);
                if (this.eeprom2) this.eeprom2.writeSda(sda);
                return;
            }
            super.reg(r, val, lz);
        }
        saveRegs() {
            const r = super.saveRegs();
            r.ee2 = this.eeprom2 ? this.eeprom2.saveState() : null;
            r.barcodeBits = stateArray(this.barcodeBits);
            r.barcodeStart = this.barcodeStart;
            return r;
        }
        loadRegs(r) {
            super.loadRegs(r);
            r = r || {};
            if (this.eeprom2) this.eeprom2.loadState(r.ee2);
            const b = r.barcodeBits;
            this.barcodeBits = isStateArray(b) && b.length <= 1024 ? Uint8Array.from(b, v => v ? 8 : 0) : EMPTY_BATTERY;
            this.barcodeStart = typeof r.barcodeStart === 'number' && Number.isFinite(r.barcodeStart) ? r.barcodeStart : 0;
        }
    }

    // ------------------------------------------------------------------------
    // Mapper 210 - Namco 175 (submapper 1) / Namco 340 (submapper 2).  Mask
    // $F800: $8000-$B800 1 KB CHR banks ($0000-$1C00); $C000 bit 0 PRG RAM
    // enable (175 only, power-on disabled); $E000 bits 0-5 PRG $8000, on the 340
    // bits 7-6 mirroring (0 single lower, 1 V, 2 single upper, 3 H); $E800 PRG
    // $A000; $F000 PRG $C000; $E000-$FFFF fixed to the last bank.  175: header
    // mirroring, 8 KB PRG RAM window; 340: no PRG RAM.  iNES 1.0 / submapper 0:
    // 175 if the battery bit is set, else 340 (the wiki's recommendation).
    // ------------------------------------------------------------------------
    class Mapper210 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 210;
            this.chr = new Uint8Array(8);
            this.prg = new Uint8Array(3);
            this.n175 = false;
        }
        load(prgRom, chrRom, mirroring, fourScreen) {
            const sub = this.submapper | 0;
            this.n175 = sub === 1 ? true : sub === 2 ? false : !!this.battery;
            super.load(prgRom, chrRom, mirroring, fourScreen);
        }
        reset() { this.chr.fill(0); this.prg.fill(0); this.prgRamEnabled = false; }
        updateBanks() {
            for (let i = 0; i < 3; i++) this.setPrg8(i, this.prg[i]);
            this.setPrg8(3, this.prgBanks8 - 1);
            for (let i = 0; i < 8; i++) this.setChr1(i, this.chr[i]);
        }
        writeRegister(addr, val) {
            const a = addr & 0xF800;
            if (a < 0xC000) { this.chr[(a - 0x8000) >> 11] = val; this.updateBanks(); return; }
            switch (a) {
                case 0xC000: if (this.n175) this.prgRamEnabled = (val & 1) !== 0; return;
                case 0xE000:
                    this.prg[0] = val & 0x3F;
                    if (!this.n175 && !this.fourScreen) this.mirroring = [2, 1, 3, 0][val >> 6];
                    break;
                case 0xE800: this.prg[1] = val & 0x3F; break;
                case 0xF000: this.prg[2] = val & 0x3F; break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper210.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper210.KEYS); if (!this.n175) this.prgRamEnabled = false; }
    }
    Mapper210.KEYS = { chr: 0xFF, prg: 0x3F, prgRamEnabled: 0 };

    // ------------------------------------------------------------------------
    // Mapper 80 - Taito X1-005 (Minelvaton Saga, Fudou Myouou Den, ...).
    // Registers at $7EF0-$7EFF, mirrored at $7E70-$7E7F (A7 ignored):
    // $7EF0/$7EF1 2 KB CHR at $0000/$0800 (bit 0 ignored); $7EF2-$7EF5 1 KB CHR
    // at $1000-$1C00; $7EF6 bit 0 mirroring (0 V, 1 H); $7EF8/$7EF9 internal RAM
    // enable ($A3 enables, anything else disables); $7EFA/$7EFB, $7EFC/$7EFD,
    // $7EFE/$7EFF 8 KB PRG at $8000 / $A000 / $C000 (6 bits); $E000 last bank.
    // 128 bytes internal (battery) RAM at $7F00-$7F7F, mirrored at $7F80-$7FFF
    // (kept in prgRam[0..127]).  Other $6000-$7FFF reads: open bus.  Mapper
    // 207's nametable wiring is not part of this class.
    // ------------------------------------------------------------------------
    class Mapper80 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 80;
            this.chr = new Uint8Array(6);
            this.prg = new Uint8Array(3);
            this.ramEnabled = false;
        }
        reset() { this.chr.fill(0); this.prg.fill(0); this.ramEnabled = false; }
        updateBanks() {
            for (let i = 0; i < 3; i++) this.setPrg8(i, this.prg[i]);
            this.setPrg8(3, this.prgBanks8 - 1);
            const c = this.chr;
            this.setChr1(0, c[0] & 0xFE); this.setChr1(1, c[0] | 1);
            this.setChr1(2, c[1] & 0xFE); this.setChr1(3, c[1] | 1);
            for (let i = 0; i < 4; i++) this.setChr1(4 + i, c[2 + i]);
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            if (addr >= 0x7F00 && this.ramEnabled) return this.prgRam[addr & 0x7F];
            return openBus(this, addr);
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000 || addr < 0x6000) return;
            if (addr >= 0x7F00) { if (this.ramEnabled) this.prgRam[addr & 0x7F] = val; return; }
            if ((addr & 0xFF70) !== 0x7E70) return;
            lowSync(this);
            this.writeReg(addr & 0x0F, val);
            lowSyncDone(this);
        }
        writeReg(r, val) {
            if (r < 6) { this.chr[r] = val; this.updateBanks(); return; }
            switch (r) {
                case 6: if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1; return;
                case 8: case 9: this.ramEnabled = val === 0xA3; return;
                case 10: case 11: this.prg[0] = val & 0x3F; break;
                case 12: case 13: this.prg[1] = val & 0x3F; break;
                case 14: case 15: this.prg[2] = val & 0x3F; break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper80.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper80.KEYS); }
    }
    Mapper80.KEYS = { chr: 0xFF, prg: 0x3F, ramEnabled: 0 };

    // ------------------------------------------------------------------------
    // Mapper 207 - Taito X1-005 with the chip's CHR A17 on CIRAM A10 (Fudou
    // Myouou Den), as TLSROM (118) to MMC3: bit 7 of $7EF0 selects the CIRAM
    // page of $2000/$2400, bit 7 of $7EF1 that of $2800/$2C00 (0 = page 0);
    // $7EF0/$7EF1 CHR banks use bits 6-0; $7EF6 (mirroring) is ignored.
    // Everything else (PRG, CHR $1000-$1FFF, the 128-byte RAM) as mapper 80.
    // NESdev wiki; which register drives which pair as in Mesen2 TaitoX1005.
    // ------------------------------------------------------------------------
    class Mapper207 extends Mapper80 {
        constructor(nes) {
            super(nes);
            this.id = 207;
            this.ntMap = new Int32Array(4);
            this.ntReadOnly = 0;
        }
        updateBanks() {
            super.updateBanks();
            const c = this.chr;
            this.setChr1(0, c[0] & 0x7E); this.setChr1(1, (c[0] & 0x7F) | 1);
            this.setChr1(2, c[1] & 0x7E); this.setChr1(3, (c[1] & 0x7F) | 1);
            const a = (c[0] >> 7) << 10, b = (c[1] >> 7) << 10;
            this.ntMap[0] = a; this.ntMap[1] = a; this.ntMap[2] = b; this.ntMap[3] = b;
            this.mirroring = 5;
            if (this.nes && this.nes.ppu) this.nes.ppu.nametablesChanged();
        }
        writeReg(r, val) { if (r !== 6) super.writeReg(r, val); }
    }

    // ------------------------------------------------------------------------
    // Mapper 82 - Taito X1-017 (SD Keiji Blader, Kyuukyoku Harikiri Stadium).
    // $7EF0/$7EF1 2 KB CHR (bit 0 ignored), $7EF2-$7EF5 1 KB CHR; $7EF6 bit 0
    // mirroring (0 V, 1 H), bit 1 CHR A12 inversion (0: 2 KB banks at $0000,
    // 1 KB at $1000; 1: swapped); RAM enables $7EF7 = $CA for $6000-$67FF,
    // $7EF8 = $69 for $6800-$6FFF, $7EF9 = $84 for $7000-$73FF (other values
    // disable); $7EFA/$7EFB/$7EFC 8 KB PRG at $8000/$A000/$C000 from bits 2-5;
    // $E000 last bank.  5 KB (battery) RAM in prgRam[0..$13FF].  Disabled or
    // missing RAM and $7400-$7FFF read open bus.  Left out: the chip's IRQ
    // registers ($7EFD-$7EFF; no game uses them).
    // ------------------------------------------------------------------------
    class Mapper82 extends Mapper {
        constructor(nes) {
            super(nes);
            this.id = 82;
            this.chr = new Uint8Array(6);
            this.prg = new Uint8Array(3);
            this.ctl = 0;
            this.ramEn = new Uint8Array(3);
        }
        reset() { this.chr.fill(0); this.prg.fill(0); this.ctl = 0; this.ramEn.fill(0); }
        updateBanks() {
            for (let i = 0; i < 3; i++) this.setPrg8(i, this.prg[i]);
            this.setPrg8(3, this.prgBanks8 - 1);
            const c = this.chr, a = (this.ctl & 2) ? 4 : 0, b = a ^ 4;
            this.setChr1(a, c[0] & 0xFE); this.setChr1(a + 1, c[0] | 1);
            this.setChr1(a + 2, c[1] & 0xFE); this.setChr1(a + 3, c[1] | 1);
            for (let i = 0; i < 4; i++) this.setChr1(b + i, c[2 + i]);
        }
        ramArea(addr) {             // 0-2, or -1 outside the RAM
            if (addr < 0x6800) return 0;
            if (addr < 0x7000) return 1;
            if (addr < 0x7400) return 2;
            return -1;
        }
        cpuRead(addr) {
            if (addr >= 0x8000) return this.prgRom[this.prgMap[(addr >> 13) & 3] + (addr & 0x1FFF)];
            if (addr >= 0x6000) {
                const a = this.ramArea(addr);
                if (a >= 0 && this.ramEn[a]) return this.prgRam[addr - 0x6000];
            }
            return openBus(this, addr);
        }
        cpuWrite(addr, val) {
            if (addr >= 0x8000 || addr < 0x6000) return;
            const a = this.ramArea(addr);
            if (a >= 0) { if (this.ramEn[a]) this.prgRam[addr - 0x6000] = val; return; }
            if (addr < 0x7EF0 || addr > 0x7EFF) return;
            lowSync(this);
            this.writeReg(addr & 0x0F, val);
            lowSyncDone(this);
        }
        writeReg(r, val) {
            if (r < 6) { this.chr[r] = val; this.updateBanks(); return; }
            switch (r) {
                case 6:
                    this.ctl = val & 3;
                    if (!this.fourScreen) this.mirroring = (val & 1) ? 0 : 1;
                    break;
                case 7: this.ramEn[0] = val === 0xCA ? 1 : 0; return;
                case 8: this.ramEn[1] = val === 0x69 ? 1 : 0; return;
                case 9: this.ramEn[2] = val === 0x84 ? 1 : 0; return;
                case 10: case 11: case 12: this.prg[r - 10] = (val >> 2) & 0x3F; break;
                default: return;
            }
            this.updateBanks();
        }
        saveRegs() { return saveKeys(this, Mapper82.KEYS); }
        loadRegs(r) { loadKeys(this, r, Mapper82.KEYS); }
    }
    Mapper82.KEYS = { chr: 0xFF, prg: 0x3F, ctl: 3, ramEn: 1 };

    Object.assign(MAPPER_CLASSES, {
        13: Mapper13, 16: Mapper16, 18: Mapper18, 32: Mapper32, 33: Mapper33, 48: Mapper48,
        64: Mapper64, 65: Mapper65, 67: Mapper67, 68: Mapper68, 70: Mapper70, 72: Mapper72, 73: Mapper73,
        75: Mapper75, 76: Mapper76, 78: Mapper78, 79: Mapper79, 80: Mapper80, 82: Mapper82,
        86: Mapper86, 88: Mapper88, 89: Mapper89, 92: Mapper92, 93: Mapper93, 94: Mapper94, 95: Mapper95,
        97: Mapper97, 118: Mapper118, 119: Mapper119, 140: Mapper140, 152: Mapper152, 153: Mapper153,
        154: Mapper154, 157: Mapper157, 159: Mapper159, 180: Mapper180, 184: Mapper184, 185: Mapper185,
        207: Mapper207, 210: Mapper210, 232: Mapper232
    });
})();
